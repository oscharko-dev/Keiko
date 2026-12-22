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
/** Posted by the workflow itself when this program could not measure at all. */
export const MEASUREMENT_KEY = "measurement";
export const FLOW_LIMITS_KEY = "flow-limits";
const HISTORY_DAYS = 60;
const DAY_MS = 86_400_000;
/** The flow limits must stand in the plan before the window leaves the start of the phase behind. */
const SETTLE_DAYS = HISTORY_DAYS - 14;
/** GitHub refuses a longer comment. Whatever is not listed is announced and stays counted. */
const LISTED = 300;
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
  for (const [id, { centre, warning, action }] of Object.entries(flow)) {
    requirePlan(centre < warning && warning < action, `${id} limits must rise`);
  }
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
  for (const monitor of plan.monitors) {
    requirePlan(monitor.maxHours > 0, `${monitor.workflow} needs maxHours above zero`);
    requirePlan(
      monitor.job === undefined || isText(monitor.job),
      `${monitor.workflow} names an empty job`,
    );
  }
  requirePlan(
    plan.monitors.some(({ workflow }) => workflow === plan.fullControl),
    "the full control run must be monitored",
  );
  for (const change of plan.gateChanges) {
    requirePlan(isTime(change.at), "every gate change needs a time");
    requirePlan(isText(change.change) && isText(change.switchBack), "every gate change needs text");
  }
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
  const inside = ({ at }) => Date.parse(at) > Date.parse(from) && Date.parse(at) <= now.getTime();
  const changes = plan.gateChanges.filter(inside);
  const answers = handled(characteristic.id);
  const marks = [...changes, ...answers.filter(inside)].map(({ at }) => ({ at }));
  return {
    ...characteristic,
    ...walkCusum(characteristic, unanswered(opportunities, answers), marks),
    phases: phaseRates(characteristic, opportunities, changes, from),
  };
}

/** The events the account holds. The answer closes exactly the listed ones, so a cut is said. */
function chartEvidence({ value, limit, points, contributors, detect, accepted, opportunity }) {
  const highest = Math.max(...points.map((point) => point.value));
  const cut = Math.max(0, contributors.length - LISTED);
  return [
    `The account reached ${highest.toFixed(1)}, the limit is ${String(limit)}; now it stands at ${value.toFixed(1)}. Accepted: ${String(accepted)} per ${opportunity}, to be detected: ${String(detect)}.`,
    ...contributors.slice(cut).map(({ label, events }) => `${label}: ${events.join(", ")}`),
    ...(cut === 0
      ? []
      : [
          `Not listed, because a comment has no room for them: ${String(cut)} older entries. An answer does not close them, they stay counted.`,
        ]),
  ];
}

/** The newest gate change before the alarm, with the way back; empty when there was none. */
function switchBack(plan, now) {
  const newest = plan.gateChanges
    .filter(({ at }) => Date.parse(at) <= now.getTime())
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))[0];
  if (newest === undefined) return [];
  return [
    `Newest gate change: #${String(newest.pullRequest)}. ${newest.change} Way back: ${newest.switchBack}`,
  ];
}

function chartAlarms(plan, charts, now) {
  return charts
    .filter(({ signal }) => signal)
    .map((entry) => ({
      key: entry.id,
      title: entry.title,
      stopsReuse: entry.stopsReuse,
      evidence: [...chartEvidence(entry), ...switchBack(plan, now)],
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

function flowChart([id, { title, ...limits }], judged, { ownLimits, handled }) {
  const walked = walkFlow(
    limits,
    judged.map((row) => row[id]),
    { ownLimits },
  );
  // An answer covers the five pull requests its alarm listed, not five others merged before it.
  const newest = judged.at(-1)?.label;
  const answered = handled(`flow-${id}`).some(({ events }) => events.includes(newest));
  return {
    id,
    title,
    ...walked,
    signals: answered ? [] : walked.signals,
    pulls: judged.slice(-FLOW_SUBGROUP).map(({ label }) => label),
  };
}

function flowCharts(plan, data, handled) {
  const judged = wholeGroups(flowRows(data), data.pullsBefore);
  // Own limits come from the first groups of the phase. Without those they would be other limits.
  const ownLimits = !plan.flowLimitsSettled && data.pullsBefore === 0;
  return Object.entries(plan.flow).map((entry) => flowChart(entry, judged, { ownLimits, handled }));
}

/** Own limits live only as long as the window reaches back to the start: the plan must take them. */
function flowLimitAlarms(plan, flow, { pullsBefore }, now) {
  const age = (now.getTime() - Date.parse(plan.start)) / DAY_MS;
  const settled = Math.max(...flow.map(({ points }) => points.length)) >= FLOW_FREEZE;
  if (plan.flowLimitsSettled || !(settled || age >= SETTLE_DAYS)) return [];
  const listed = flow.map(({ id, limits: { centre, warning, action } }) => {
    const [middle, high, highest] = [centre, warning, action].map((limit) => limit.toFixed(2));
    return `${id}: centre ${middle}, warning ${high}, action ${highest}`;
  });
  return [
    {
      key: FLOW_LIMITS_KEY,
      title: "The flow limits must be written into the plan",
      stopsReuse: false,
      evidence:
        pullsBefore === 0
          ? listed
          : [
              "The pull requests that set the own limits have left the window. Until the plan has them, its older and wider limits judge. If this comment is older than that, its edit history has the last values.",
            ],
      reaction: `Write these limits into ${PLAN_PATH} where they are lower, and set flowLimitsSettled to true.`,
      clears: "by itself",
    },
  ];
}

function flowAlarms(flow) {
  return flow
    .filter(({ signals }) => signals.length > 0)
    .map(({ id, title, signals, points, limits, pulls }) => ({
      key: `flow-${id}`,
      title,
      stopsReuse: false,
      evidence: [
        `Mean of the last five pull requests: ${points.at(-1).mean.toFixed(1)}, action limit ${limits.action.toFixed(1)} (${signals.join("; ")}).`,
        `Pull requests: ${pulls.join(", ")}`,
      ],
      reaction: "Say what made these five pull requests slower or more expensive, and remove it.",
      clears: "handled",
    }));
}

function monitorAlarms(monitors) {
  return monitors
    .filter(({ overdue }) => overdue)
    .map(({ workflow, hours, maxHours, stopsReuse }) => ({
      key: `missing-${workflow.replace(/\.yml$/u, "")}`,
      title: `No finished run of ${workflow}`,
      stopsReuse,
      // Without the age: it grows every hour and would rewrite the same alarm all day.
      evidence: [
        hours === null
          ? "None of its last hundred runs finished. A cancelled run counts as missing."
          : `Its newest finished run is older than ${String(maxHours)} hours. A cancelled run counts as missing.`,
      ],
      reaction: "Start the workflow again and find out who or what stopped it.",
      clears: "by itself",
    }));
}

function controlAlarms(plan, control, now) {
  if (control.conclusion === null || control.conclusion === "success") return [];
  return [
    {
      key: CONTROL_KEY,
      title: "The full control run on dev is red",
      stopsReuse: true,
      evidence: [
        `Run ${String(control.run)} ended with ${control.conclusion}.`,
        ...switchBack(plan, now),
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
 * board, each with the time and the events it listed; `proofs` are the local-CI comparisons, when a reader has them.
 */
export function evaluate(plan, data, { now, answers = new Map(), proofs = [] }) {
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
  const flow = flowCharts(plan, data, handled);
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
      ...chartAlarms(plan, charts, now),
      ...proofAlarms(proof),
      ...controlAlarms(plan, control, now),
      ...monitorAlarms(monitors),
      ...flowAlarms(flow),
      ...flowLimitAlarms(plan, flow, data, now),
    ],
  };
}
