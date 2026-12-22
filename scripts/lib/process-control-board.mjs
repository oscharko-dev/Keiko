// The notice board: one permanent GitHub issue. Its body is rewritten by every measurement, its
// comments carry one alarm each. An alarm that is still open is updated, never repeated, and it is
// handled only by a maintainer's comment that names the cause and the countermeasure.

import { CONTROL_KEY, DISAGREEMENT_KEY, MEASUREMENT_KEY } from "./process-control-plan.mjs";

const REPOSITORY_URL = "https://github.com/oscharko-dev/Keiko";

const BOT = "github-actions[bot]";
const MAINTAINERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const ALARM = /^<!-- process-control-alarm:([a-z0-9-]+)(:resolved)? -->/u;
const HANDLED = /^Handled:[ \t]*`?([a-z0-9-]+)`?[ \t]*$/mu;
// The unfilled placeholder of the template starts with `<` and answers nothing.
const CAUSE = /^Cause:[ \t]*[^\s<].{9,}$/mu;
const COUNTERMEASURE = /^Countermeasure:[ \t]*[^\s<].{9,}$/mu;
const EVIDENCE = /^- (?:#\d+|run \d+|since the last merge): (.+)$/gmu;

const marker = (key, resolved) =>
  `<!-- process-control-alarm:${key}${resolved ? ":resolved" : ""} -->`;

/** Run ids as links, so a maintainer reaches the failing job in one click; and the way back. */
const linked = (line) =>
  line.replaceAll(/\brun (\d+)\b/gu, `run [$1](${REPOSITORY_URL}/actions/runs/$1)`);
const unlinked = (body) => body.replaceAll(/\[(\d+)\]\([^)\s]*\)/gu, "$1");

/** The events an alarm lists, as the measurement names them. */
function listedEvents(body) {
  return [...unlinked(body).matchAll(EVIDENCE)].flatMap(([, events]) => events.split(", "));
}

function handledKey(comment) {
  // Only an alarm that waits for an answer has one. A quoted or copied alarm is no answer either.
  if (!MAINTAINERS.has(comment.author_association) || ALARM.test(comment.body)) return null;
  const body = comment.body.replaceAll("\r\n", "\n");
  return CAUSE.test(body) && COUNTERMEASURE.test(body) ? (HANDLED.exec(body)?.[1] ?? null) : null;
}

/** Every alarm on the board, oldest first, each with the answer that closed it or null. */
export function readBoard(comments) {
  const ordered = [...comments].sort(
    (left, right) =>
      Date.parse(left.created_at) - Date.parse(right.created_at) || left.id - right.id,
  );
  const alarms = [];
  for (const comment of ordered) {
    const match = comment.user?.login === BOT ? ALARM.exec(comment.body) : null;
    if (match !== null) {
      alarms.push({
        key: match[1],
        id: comment.id,
        at: comment.created_at,
        body: comment.body,
        resolved: match[2] !== undefined,
        handledAt: null,
      });
      continue;
    }
    const key = handledKey(comment);
    if (key === null || clearsItself(key)) continue;
    const open = alarms.findLast((alarm) => alarm.key === key && isOpen(alarm));
    if (open !== undefined) open.handledAt = comment.created_at;
  }
  return alarms;
}

export function isOpen(alarm) {
  return !alarm.resolved && alarm.handledAt === null;
}

/** Alarm key to its answered alarms: when, and which events they listed. */
export function answeredAlarms(board) {
  const answers = new Map();
  for (const { key, handledAt, body } of board) {
    if (handledAt === null) continue;
    const answer = { at: handledAt, events: listedEvents(body) };
    answers.set(key, [...(answers.get(key) ?? []), answer]);
  }
  return answers;
}

function alarmBody(alarm) {
  const close =
    alarm.clears === "handled"
      ? [
          "To close this alarm, a maintainer answers with these three lines:",
          "",
          "```text",
          `Handled: ${alarm.key}`,
          "Cause: <what let it happen>",
          "Countermeasure: <what now prevents it, with the pull request>",
          "```",
        ]
      : ["This alarm closes by itself as soon as the condition is gone."];
  return [
    marker(alarm.key, false),
    `### Alarm: ${alarm.title}`,
    "",
    ...alarm.evidence.map((line) => `- ${linked(line)}`),
    "",
    `**Reaction:** ${alarm.reaction}`,
    alarm.stopsReuse ? "\nWhile it is open, no local proof replaces a check on GitHub.\n" : "",
    ...close,
    "",
  ].join("\n");
}

function resolvedBody(alarm, at) {
  return `${alarm.body.replace(marker(alarm.key, false), marker(alarm.key, true))}\n**Closed by itself on ${at.slice(0, 16)}Z: the condition is gone.**\n`;
}

/** An alarm that ends with its condition: a missing or red run, or a failed measurement. */
function clearsItself(key) {
  return (
    [CONTROL_KEY, MEASUREMENT_KEY, DISAGREEMENT_KEY].includes(key) || key.startsWith("missing-")
  );
}

/** What must change on the board: comments to add, to update and to mark as resolved. */
export function boardChanges(board, evaluation) {
  const open = new Map(board.filter(isOpen).map((alarm) => [alarm.key, alarm]));
  const signalling = new Set(evaluation.alarms.map(({ key }) => key));
  const changes = [];
  for (const alarm of evaluation.alarms) {
    const body = alarmBody(alarm);
    const existing = open.get(alarm.key);
    if (existing === undefined) changes.push({ kind: "create", key: alarm.key, body });
    else if (existing.body.trim() !== body.trim()) {
      changes.push({ kind: "update", key: alarm.key, id: existing.id, body });
    }
  }
  for (const alarm of open.values()) {
    if (signalling.has(alarm.key) || !clearsItself(alarm.key)) continue;
    changes.push({
      kind: "resolve",
      key: alarm.key,
      id: alarm.id,
      body: resolvedBody(alarm, evaluation.measuredAt),
    });
  }
  return changes;
}

/**
 * The keys open after this measurement: everything signalling now, plus every alarm that still
 * waits for its answer although the newest numbers look better.
 */
export function openKeys(board, evaluation) {
  const waiting = board.filter((alarm) => isOpen(alarm) && !clearsItself(alarm.key));
  return [
    ...new Set([...evaluation.alarms.map(({ key }) => key), ...waiting.map(({ key }) => key)]),
  ];
}

const VERDICTS = {
  worse: "worse than accepted",
  holds: "holds",
  "too-few": "too few data for a verdict",
};

function rate({ events, opportunities, interval, verdict }) {
  if (interval === null) return "no data yet";
  const range = `${interval.lower.toFixed(2)} to ${interval.upper.toFixed(2)}`;
  return `${String(events)} in ${String(opportunities)} (${(events / opportunities).toFixed(2)}, 95 %: ${range}), ${VERDICTS[verdict]}`;
}

function chartRows({ charts }) {
  return charts.map(
    ({ title, value, limit, phases, opportunity }) =>
      `| ${title} | ${value.toFixed(1)} of ${String(limit)} | ${rate(phases.at(-1))} | ${opportunity} |`,
  );
}

function monitorRows({ monitors }) {
  return monitors.map(({ workflow, hours, maxHours, conclusion }) => {
    const age = hours === null ? "none" : `${String(Math.floor(hours))} h ago, ${conclusion}`;
    return `| ${workflow} | ${age} | ${String(maxHours)} h |`;
  });
}

function phaseRows({ charts, gateChanges }) {
  return charts[0].phases.map((phase, index) => {
    const change = gateChanges.find(({ at }) => at === phase.at);
    const name =
      change === undefined ? "Start" : `#${String(change.pullRequest)}: ${change.change}`;
    return `| ${phase.at.slice(0, 16)}Z | ${name} | ${charts.map((entry) => rate(entry.phases[index])).join(" | ")} |`;
  });
}

function openRows(open, comments, issue) {
  if (open.length === 0) return ["None."];
  return open.map((key) => {
    const id = comments.get(key);
    if (id === undefined) return `- \`${key}\``;
    return `- [\`${key}\`](${REPOSITORY_URL}/issues/${String(issue)}#issuecomment-${String(id)})`;
  });
}

/**
 * The permanent issue text: open alarms first, then the state of every chart. `comments` maps an
 * alarm key to its comment.
 */
export function boardBody(evaluation, open, { issue, comments = new Map() }) {
  return [
    "The statistical process control of Keiko's delivery writes this page when the checks of a merge into `dev` have finished, and every six hours. How to read it: [`docs/qa/process-control.md`](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/process-control.md).",
    "",
    "## Open alarms",
    "",
    ...openRows(open, comments, issue),
    "",
    `Last measured: ${evaluation.measuredAt.slice(0, 16)}Z, ${String(evaluation.pulls)} merged pull requests since ${evaluation.from.slice(0, 16)}Z. If this time is more than 36 hours old, the control itself has stopped.`,
    "",
    "## Quality",
    "",
    "| Characteristic | Account | Since the newest gate change | Counted per |",
    "| --- | --- | --- | --- |",
    ...chartRows(evaluation),
    "",
    "## Before and after each gate change",
    "",
    `| From | Phase | ${evaluation.charts.map(({ title }) => title).join(" | ")} |`,
    `| --- | --- | ${evaluation.charts.map(() => "---").join(" | ")} |`,
    ...phaseRows(evaluation),
    "",
    "## Scheduled quality runs",
    "",
    "| Workflow | Newest finished run | Overdue after |",
    "| --- | --- | --- |",
    ...monitorRows(evaluation),
    "",
  ].join("\n");
}
