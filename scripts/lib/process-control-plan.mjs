// The process control plan (docs/qa/instruments/process-control.json): its shape rules and the one
// evaluation that turns readings into alarms. The plan is code-reviewed, so a limit, an accepted
// rate or a phase boundary never moves without a pull request that says so.

import {
  FLOW_FREEZE,
  FLOW_SUBGROUP,
  phaseRates,
  referenceValue,
  walkCusum,
  walkFlow,
} from "./process-control-charts.mjs";
import {
  escapeOpportunities,
  flowRows,
  isRed,
  monitorState,
  runOpportunities,
} from "./process-control-sources.mjs";

export const PLAN_PATH = "docs/qa/instruments/process-control.json";
export const DISAGREEMENT_KEY = "proof-disagreement";
export const CONTROL_KEY = "full-control";
/** Before the name of a scheduled workflow that was red twice in a row. */
export const FAILING_PREFIX = "failing-";
export const MISSING_PREFIX = "missing-";
/** Posted by the workflow itself when this program could not measure at all. */
export const MEASUREMENT_KEY = "measurement";
export const FLOW_LIMITS_KEY = "flow-limits";
const HISTORY_DAYS = 60;
const DAY_MS = 86_400_000;
/** The flow limits must stand in the plan before the window leaves the start of the phase behind. */
const SETTLE_DAYS = HISTORY_DAYS - 14;
/** GitHub refuses a longer comment. Whatever is not listed is announced and stays counted. */
const LISTED = 300;
/**
 * How many of the newest groups of five can still raise a flow alarm. One measurement may follow the
 * other only after more than five merges, and the group in between must not go unnoticed.
 */
const RECENT_GROUPS = 3;
/** The marker of an alarm on the board carries the name of the workflow, in these letters only. */
const WORKFLOW_FILE = /^[a-z0-9-]+\.yml$/u;
const CHARTS = ["escaped-defects", "red-pull-request-runs", "unstable-tests"];
const FLOWS = ["lead-hours", "ci-runs", "review-threads", "final-head-attempts"];

function requirePlan(condition, message) {
  if (!condition) throw new TypeError(`process control plan: ${message}`);
}

const isTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const isText = (value) => typeof value === "string" && value.trim().length > 0;

function validateCharacteristic(entry) {
  referenceValue(entry);
  requirePlan(entry.limit > 0, `${entry.id} needs a limit above zero`);
  requirePlan(typeof entry.stopsReuse === "boolean", `${entry.id} must say whether it stops reuse`);
  for (const field of ["title", "opportunity", "reaction"]) {
    requirePlan(isText(entry[field]), `${entry.id} needs a ${field}`);
  }
}

function validateFlow(flow) {
  requirePlan(Object.keys(flow).join() === FLOWS.join(), `flow must be ${FLOWS.join(", ")}`);
  for (const [id, { title, centre, warning, action }] of Object.entries(flow)) {
    requirePlan(isText(title), `${id} needs a title`);
    requirePlan(centre < warning && warning < action, `${id} limits must rise`);
  }
}

function validateMonitor({ workflow, maxHours, stopsReuse, job, alarmsRed = false }) {
  requirePlan(typeof alarmsRed === "boolean", `${workflow} must say alarmsRed as true or false`);
  requirePlan(WORKFLOW_FILE.test(workflow), `${String(workflow)} is no workflow file`);
  requirePlan(Number.isFinite(maxHours) && maxHours > 0, `${workflow} needs maxHours above zero`);
  requirePlan(typeof stopsReuse === "boolean", `${workflow} must say whether it stops reuse`);
  requirePlan(job === undefined || isText(job), `${workflow} names an empty job`);
}

function validateGateChange({ at, pullRequest, change, switchBack }) {
  requirePlan(isTime(at), "every gate change needs a time");
  requirePlan(
    Number.isSafeInteger(pullRequest) && pullRequest > 0,
    "every gate change needs its pull request",
  );
  requirePlan(isText(change) && isText(switchBack), "every gate change needs text");
}

/** Throws on a plan that could not judge; returns it unchanged otherwise. */
export function validatePlan(plan) {
  requirePlan(plan.schemaVersion === 1, "schemaVersion must be 1");
  requirePlan(Number.isSafeInteger(plan.noticeBoardIssue), "noticeBoardIssue must be a number");
  requirePlan(isTime(plan.start), "start must be a time");
  requirePlan(
    plan.characteristics.map(({ id }) => id).join() === CHARTS.join(),
    `characteristics must be ${CHARTS.join(", ")}`,
  );
  plan.characteristics.forEach(validateCharacteristic);
  validateFlow(plan.flow);
  requirePlan(
    isText(plan.reviewer?.login) &&
      isTime(plan.reviewer.since) &&
      Number.isSafeInteger(plan.reviewer.cleanMerges) &&
      plan.reviewer.cleanMerges > 0,
    "reviewer needs login, since and a whole number of cleanMerges",
  );
  requirePlan(
    typeof plan.flowLimitsSettled === "boolean",
    "flowLimitsSettled must be true or false",
  );
  plan.monitors.forEach(validateMonitor);
  requirePlan(
    plan.monitors.some(({ workflow }) => workflow === plan.fullControl),
    "the full control run must be monitored",
  );
  plan.gateChanges.forEach(validateGateChange);
  return plan;
}

/** The first moment read: the start of the phase, at most sixty days back. */
export function windowStart(plan, now) {
  const oldest = new Date(now.getTime() - HISTORY_DAYS * DAY_MS).toISOString();
  return Date.parse(plan.start) > Date.parse(oldest) ? plan.start : oldest;
}

function opportunitiesOf(id, data, from, controlRuns) {
  if (id === "escaped-defects") return escapeOpportunities({ ...data, controlRuns }, from);
  if (id === "red-pull-request-runs") {
    return runOpportunities({ ...data, runs: data.pullRuns }, from, isRed, "red run");
  }
  const recovered = (run) => data.recovered.has(run.id);
  return runOpportunities({ ...data, runs: data.ciRuns }, from, recovered, "recovered run");
}

/** Without the events an answered alarm listed; everything it did not list stays counted. */
function unanswered(opportunities, answers) {
  const answered = new Set(answers.flatMap(({ events }) => events));
  return opportunities.map((entry) => ({
    ...entry,
    events: entry.events.filter((event) => !answered.has(event)),
  }));
}

function chart(plan, characteristic, opportunities, { from, now, handled }) {
  const inWindow = ({ at }) => Date.parse(at) > Date.parse(from);
  const changes = plan.gateChanges.filter(
    (change) => inWindow(change) && Date.parse(change.at) <= now.getTime(),
  );
  const answers = handled(characteristic.id);
  // An answer may be newer than `now`: it is read last. Its events are gone, so its mark must count.
  const marks = [...changes, ...answers.filter(inWindow)].map(({ at }) => ({ at }));
  return {
    ...characteristic,
    ...walkCusum(characteristic, unanswered(opportunities, answers), marks),
    phases: phaseRates(characteristic, opportunities, changes, from),
  };
}

/** Cut, never rounded up: an account just below its limit must not read as if it had reached it. */
export const accountText = (value) => (Math.floor(value * 100 + 1e-6) / 100).toFixed(2);

/** The events the account holds. The answer closes exactly the listed ones, so a cut is said. */
function chartEvidence({ value, limit, points, contributors, detect, accepted, opportunity }) {
  const highest = Math.max(...points.map((point) => point.value));
  const [reached, current] = [accountText(highest), accountText(value)];
  const cut = Math.max(0, contributors.length - LISTED);
  return [
    `The account reached ${reached}, the limit is ${String(limit)}; now it stands at ${current}. Accepted: ${String(accepted)} per ${opportunity}, to be detected: ${String(detect)}.`,
    ...contributors.slice(cut).map(({ label, events }) => `${label}: ${events.join(", ")}`),
    ...(cut === 0
      ? []
      : [
          `Not listed, because a comment has no room for them: ${String(cut)} older entries. An answer does not close them, they stay counted.`,
        ]),
  ];
}

/** When the newest of the listed defects happened, which can be long before the merge it counts at. */
function newestDefect(contributors) {
  const times = contributors.flatMap(({ at, events, times: known }) =>
    events.map((event) => Date.parse(known?.[event] ?? at)),
  );
  return new Date(Math.max(...times)).toISOString();
}

/**
 * The newest gate change before the newest defect, with the way back; empty when there was none. A
 * change that came after all of them let none of them through.
 */
function switchBack(plan, defectAt) {
  const newest = plan.gateChanges
    .filter(({ at }) => Date.parse(at) <= Date.parse(defectAt))
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))[0];
  if (newest === undefined) return [];
  return [
    `Newest gate change up to then: #${String(newest.pullRequest)}. ${newest.change} Way back: ${newest.switchBack}`,
  ];
}

function chartAlarms(plan, charts) {
  return charts
    .filter(({ signal }) => signal)
    .map((entry) => ({
      key: entry.id,
      title: entry.title,
      stopsReuse: entry.stopsReuse,
      evidence: [...chartEvidence(entry), ...switchBack(plan, newestDefect(entry.contributors))],
      reaction: entry.reaction,
      clears: "handled",
    }));
}

/**
 * The pull requests in groups of five that stay the same when the window moves: counted from the
 * start of the phase, so the first ones of the window may belong to a group that began before it.
 */
function wholeGroups(rows, before) {
  const started = (FLOW_SUBGROUP - (before % FLOW_SUBGROUP)) % FLOW_SUBGROUP;
  const own = rows.slice(started);
  return own.slice(0, own.length - (own.length % FLOW_SUBGROUP));
}

function flowChart([id, { title, ...limits }], judged, { ownLimits, handled, waiting }) {
  const walked = walkFlow(
    limits,
    judged.map((row) => row[id]),
    { ownLimits },
  );
  const answered = new Set(handled(`flow-${id}`).flatMap(({ events }) => events));
  const groups = walked.points.map((point, index) => ({
    ...point,
    pulls: judged
      .slice(index * FLOW_SUBGROUP, (index + 1) * FLOW_SUBGROUP)
      .map(({ label }) => label),
  }));
  const listed = new Set(waiting.get(`flow-${id}`) ?? []);
  const isNew = (index, signals) => index >= groups.length - RECENT_GROUPS && signals.length > 0;
  // An answer covers the five pull requests its alarm listed, not five others merged before it. Until
  // then the alarm keeps every group it has listed, also when newer ones follow or when the groups
  // before it have left the window and its row is no longer long enough for a signal.
  const raised = groups.filter(
    ({ signals, pulls }, index) =>
      (isNew(index, signals) || listed.has(pulls.at(-1))) && !answered.has(pulls.at(-1)),
  );
  return { id, title, ...walked, raised };
}

function flowCharts(plan, data, known) {
  const judged = wholeGroups(flowRows(data), data.pullsBefore);
  // Own limits come from the first groups of the phase. Without those they would be other limits.
  const ownLimits = !plan.flowLimitsSettled && data.pullsBefore === 0;
  return Object.entries(plan.flow).map((entry) =>
    flowChart(entry, judged, { ownLimits, ...known }),
  );
}

/** Own limits live only as long as the window reaches back to the start: the plan must take them. */
function flowLimitAlarms(plan, flow, { pullsBefore }, now) {
  const age = (now.getTime() - Date.parse(plan.start)) / DAY_MS;
  // Every chart freezes at its own fiftieth mean, and a group without a reading brings it none.
  const means = flow.map(({ points }) => points.filter(({ mean }) => mean !== null).length);
  const settled = Math.min(...means) >= FLOW_FREEZE;
  if (plan.flowLimitsSettled || !(settled || age >= SETTLE_DAYS)) return [];
  const known = pullsBefore === 0;
  const listed = flow.map(({ id, limits: { centre, warning, action } }) => {
    const [middle, high, highest] = [centre, warning, action].map((limit) => limit.toFixed(2));
    return `${id}: centre ${middle}, warning ${high}, action ${highest}`;
  });
  return [
    {
      key: FLOW_LIMITS_KEY,
      title: "The flow limits must be written into the plan",
      stopsReuse: false,
      evidence: known
        ? listed
        : [
            "The pull requests that set the own limits have left the window. Until the plan has them, its older and wider limits judge. If this comment is older than that, its edit history has the last values.",
          ],
      reaction: known
        ? `Write these limits into ${PLAN_PATH} where they are lower, and set flowLimitsSettled to true.`
        : `Take the limits from the edit history, write the lower ones into ${PLAN_PATH}, and set flowLimitsSettled to true. Without a history, confirm the limits of the plan that way.`,
      clears: "by itself",
    },
  ];
}

/** What one group looked like; one that was listed earlier stays, also without a signal or a reading. */
function flowEvidence({ mean, action, signals, pulls }) {
  const reason = signals.join("; ") || "listed earlier, waits for an answer";
  const state =
    mean === null
      ? `The readings of these five pull requests are no longer complete (${reason}).`
      : `Mean of five pull requests: ${accountText(mean)}, action limit ${action.toFixed(2)} (${reason}).`;
  return [state, `Pull requests: ${pulls.join(", ")}`];
}

function flowAlarms(flow) {
  return flow
    .filter(({ raised }) => raised.length > 0)
    .map(({ id, title, raised }) => ({
      key: `flow-${id}`,
      title,
      stopsReuse: false,
      evidence: raised.flatMap(flowEvidence),
      reaction: "Say what made these pull requests slower or more expensive, and remove it.",
      clears: "handled",
    }));
}

function monitorAlarms(monitors) {
  return monitors
    .filter(({ overdue }) => overdue)
    .map(({ workflow, hours, maxHours, stopsReuse }) => ({
      key: `${MISSING_PREFIX}${workflow.replace(/\.yml$/u, "")}`,
      title: `No finished run of ${workflow}`,
      stopsReuse,
      // Without the age: it grows every hour and would rewrite the same alarm all day.
      evidence: [
        hours === null
          ? "None of its last hundred runs finished and judged. A run that was cancelled, got no runner, lost its machine or ended without a verdict counts as missing."
          : `The newest run that finished and judged started more than ${String(maxHours)} hours ago. A run that was cancelled, got no runner, lost its machine or ended without a verdict counts as missing.`,
      ],
      reaction:
        "Start the workflow again and find out who or what stopped it. If it stops the same way again, the work itself is the cause.",
      clears: "by itself",
    }));
}

const jobList = (title, names) => (names.length === 0 ? [] : [`${title}: ${names.join(", ")}`]);

/** A scheduled run nobody repairs hides the next defect behind its red. The full control has its own alarm. */
function failingAlarms(plan, monitors) {
  // A watched signal has its own alarm after one red run (redAlarms), under the same key.
  const watched = new Set(
    plan.monitors.filter(({ alarmsRed }) => alarmsRed).map(({ workflow }) => workflow),
  );
  return monitors
    .filter(
      ({ workflow, staysRed, overdue }) =>
        workflow !== plan.fullControl && !watched.has(workflow) && staysRed !== null && !overdue,
    )
    .map(({ workflow, run, staysRed }) => ({
      key: `${FAILING_PREFIX}${workflow.replace(/\.yml$/u, "")}`,
      title: `${workflow} was red twice in a row`,
      stopsReuse: false,
      evidence: [
        `Newest run: ${String(run)}.`,
        ...jobList("Red again", staysRed.again),
        ...jobList("Red only in the newest run", staysRed.joined),
      ],
      reaction:
        "Name the cause of every red job, product or test, and repair it. While it stays red, nobody sees the next defect.",
      clears: "by itself",
    }));
}

// A scheduled signal nobody waits for must not turn red in silence.
function redAlarms(plan, monitors) {
  const watched = new Set(
    plan.monitors.filter(({ alarmsRed }) => alarmsRed).map(({ workflow }) => workflow),
  );
  return monitors
    .filter(({ workflow, conclusion }) => watched.has(workflow) && isRed({ conclusion }))
    .map(({ workflow, run, stopsReuse }) => ({
      key: `failing-${workflow.replace(/\.yml$/u, "")}`,
      title: `${workflow} is red`,
      stopsReuse,
      evidence: [`Run ${String(run)} ended red.`],
      reaction: "Read the run, repair the cause on dev and start the workflow again.",
      clears: "by itself",
    }));
}

function controlAlarms(plan, control) {
  if (control.conclusion === null || control.conclusion === "success") return [];
  return [
    {
      key: CONTROL_KEY,
      title: "The full control run on dev is red",
      stopsReuse: true,
      evidence: [
        `Run ${String(control.run)} ended with ${control.conclusion}.`,
        ...switchBack(plan, control.redSince),
      ],
      reaction:
        "Name the failing job. If the pull request showed it green or skipped it, the gate let a defect through; if the job is unstable, repair it.",
      clears: "by itself",
    },
  ];
}

/** Local proofs that said green where GitHub said red; one is enough. */
function proofState(proofs) {
  const compared = proofs.filter(
    ({ local, github }) => local === "success" && github !== "not-run",
  );
  return {
    compared: compared.length,
    heads: new Set(compared.map(({ head }) => head)).size,
    unstable: compared.filter(
      ({ github, githubFirst }) => github === "success" && githubFirst === "failure",
    ).length,
    disagreements: compared.filter(({ github }) => github === "failure"),
  };
}

function proofAlarms({ disagreements }) {
  if (disagreements.length === 0) return [];
  return [
    {
      key: DISAGREEMENT_KEY,
      title: "A local proof was green where GitHub was red",
      stopsReuse: true,
      evidence: disagreements.map(
        ({ pr, job, githubRun }) => `#${String(pr)}: ${job}, run ${String(githubRun)}`,
      ),
      reaction:
        "Keep proof reuse off until the difference between the two environments is found and removed.",
      clears: "by itself",
    },
  ];
}

/**
 * One evaluation of everything read. `answers` maps an alarm key to its answered alarms on the notice
 * board, each with the time and the events it listed; `waiting` maps it to what its open alarm lists; `proofs` are the local-CI comparisons, when a reader has them.
 */
export function evaluate(
  plan,
  data,
  { now, answers = new Map(), waiting = new Map(), proofs = [] },
) {
  const from = windowStart(plan, now);
  const handled = (key) => answers.get(key) ?? [];
  const controlRuns = data.monitors.get(plan.fullControl);
  const charts = plan.characteristics.map((characteristic) =>
    chart(plan, characteristic, opportunitiesOf(characteristic.id, data, from, controlRuns), {
      from,
      now,
      handled,
    }),
  );
  const flow = flowCharts(plan, data, { handled, waiting });
  const monitors = plan.monitors.map((monitor) =>
    monitorState(monitor, data.monitors.get(monitor.workflow), now),
  );
  const control = monitors.find(({ workflow }) => workflow === plan.fullControl);
  const proof = proofState(proofs);
  return {
    measuredAt: now.toISOString(),
    from,
    pulls: data.pulls.length,
    charts,
    flow,
    monitors,
    proof,
    reviewer: plan.reviewer,
    gateChanges: plan.gateChanges,
    alarms: [
      ...chartAlarms(plan, charts),
      ...proofAlarms(proof),
      ...controlAlarms(plan, control),
      ...monitorAlarms(monitors),
      ...failingAlarms(plan, monitors),
      ...redAlarms(plan, monitors),
      ...flowAlarms(flow),
      ...flowLimitAlarms(plan, flow, data, now),
    ],
  };
}
