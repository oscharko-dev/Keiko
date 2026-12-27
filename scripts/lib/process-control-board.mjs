// The notice board: one permanent GitHub issue. Its body is rewritten by every measurement, its
// comments carry one alarm each. An alarm that is still open is updated, never repeated, and it is
// handled only by a maintainer's comment that names the cause and the countermeasure.

import { cleanStreak, SHOWN } from "./process-control-reviews.mjs";
import {
  accountText,
  CONTROL_KEY,
  FAILING_PREFIX,
  MISSING_PREFIX,
  DISAGREEMENT_KEY,
  FLOW_LIMITS_KEY,
  MEASUREMENT_KEY,
} from "./process-control-plan.mjs";

const REPOSITORY_URL = "https://github.com/oscharko-dev/Keiko";

const BOT = "github-actions[bot]";
const ALARM = /^<!-- process-control-alarm:([a-z0-9-]+)(:resolved)? -->/u;
const HANDLED = /^Handled:[ \t]*`?([a-z0-9-]+)`?[ \t]*$/gmu;
// The unfilled placeholder of the template starts with `<` and answers nothing.
const CAUSE = /^Cause:[ \t]*[^\s<].{9,}$/mu;
const COUNTERMEASURE = /^Countermeasure:[ \t]*[^\s<].{9,}$/mu;
const EVIDENCE = /^- (?:#\d+|run \d+|since the last merge|Pull requests): (.+)$/gmu;
const GREW = /^<!-- process-control-grew:(\S+) -->$/mu;
/** Nobody reads a longer list and answers it within a minute, so an earlier answer did not see it. */
const READING_MS = 60_000;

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

/**
 * The alarms a comment answers, whoever wrote it. A quoted or copied alarm is no answer. When it names
 * several, each needs its own cause and countermeasure after its name.
 */
function handledKeys(comment) {
  if (ALARM.test(comment.body)) return [];
  const body = comment.body.replaceAll("\r\n", "\n");
  const names = [...body.matchAll(HANDLED)];
  const partOf = (index) =>
    names.length === 1 ? body : body.slice(names[index].index, names[index + 1]?.index);
  return names
    .filter((_, index) => CAUSE.test(partOf(index)) && COUNTERMEASURE.test(partOf(index)))
    .map(([, key]) => key);
}

/** Everyone who wrote an answer. Whether it counts depends on what they may do in the repository. */
export function answerAuthors(comments) {
  const people = comments.filter(
    (comment) => comment.user?.type !== "Bot" && handledKeys(comment).length > 0,
  );
  return [...new Set(people.map(({ user }) => user?.login).filter(Boolean))];
}

/** When the list of an alarm last got longer. Any other change of its text leaves this alone. */
const grewAt = ({ body, at }) => GREW.exec(body)?.[1] ?? at;

/**
 * Closes the open alarm `key` that `answer` names. An alarm that grew after the answer was written lists
 * events its author never saw, so that answer closes nothing.
 */
function closeAnswered(alarms, key, answer) {
  if (clearsItself(key)) return;
  const open = alarms.findLast((alarm) => alarm.key === key && isOpen(alarm));
  if (open === undefined || Date.parse(grewAt(open)) > Date.parse(answer.created_at)) return;
  open.handledAt = answer.created_at;
}

/**
 * Every alarm on the board, oldest first, each with the answer that closed it or null.
 * `maintainers` are the logins that may write to the repository; nobody else can close an alarm.
 */
export function readBoard(comments, maintainers) {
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
    if (!maintainers.has(comment.user?.login)) continue;
    for (const key of handledKeys(comment)) closeAnswered(alarms, key, comment);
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

/** Alarm key to the events its open alarm lists: they stay listed until somebody answers. */
export function waitingEvents(board) {
  return new Map(board.filter(isOpen).map(({ key, body }) => [key, listedEvents(body)]));
}

/** The mark of an updated alarm: now, when it lists something new, else the one it already had. */
function growthMark(existing, body, writtenAt) {
  const known = new Set(listedEvents(existing.body));
  if (listedEvents(body).some((event) => !known.has(event))) {
    return `<!-- process-control-grew:${new Date(writtenAt.getTime() + READING_MS).toISOString()} -->`;
  }
  return GREW.exec(existing.body)?.[0] ?? null;
}

/** The same alarm, updated. The mark stands behind the first line, by which an alarm is known. */
function updatedBody(existing, body, writtenAt) {
  const mark = growthMark(existing, body, writtenAt);
  if (mark === null) return body;
  const [first, ...rest] = body.split("\n");
  return [first, mark, ...rest].join("\n");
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

/** An alarm that ends with its condition, such as a missing run or a failed measurement. */
function clearsItself(key) {
  return (
    [CONTROL_KEY, MEASUREMENT_KEY, DISAGREEMENT_KEY, FLOW_LIMITS_KEY].includes(key) ||
    key.startsWith(MISSING_PREFIX) ||
    key.startsWith(FAILING_PREFIX)
  );
}

/**
 * Whether an open alarm without a signal waits on: for its answer, or, when the workflow gave no run
 * since it was red, for a run at all, because nobody has seen it green.
 */
function staysOpen({ key }, signalling) {
  if (!clearsItself(key)) return true;
  return (
    key.startsWith(FAILING_PREFIX) && signalling.has(key.replace(FAILING_PREFIX, MISSING_PREFIX))
  );
}

const signallingKeys = ({ alarms }) => new Set(alarms.map(({ key }) => key));

/** What must change on the board: comments to add, to update and to mark as resolved. */
export function boardChanges(board, evaluation, writtenAt) {
  const open = new Map(board.filter(isOpen).map((alarm) => [alarm.key, alarm]));
  const signalling = signallingKeys(evaluation);
  const changes = [];
  for (const alarm of evaluation.alarms) {
    const body = alarmBody(alarm);
    const existing = open.get(alarm.key);
    if (existing === undefined) {
      changes.push({ kind: "create", key: alarm.key, body });
      continue;
    }
    const updated = updatedBody(existing, body, writtenAt);
    if (existing.body.trim() !== updated.trim()) {
      changes.push({ kind: "update", key: alarm.key, id: existing.id, body: updated });
    }
  }
  for (const alarm of open.values()) {
    if (signalling.has(alarm.key) || staysOpen(alarm, signalling)) continue;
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
 * The keys open after this measurement: everything signalling now, plus every alarm that stays open
 * although the newest numbers look better.
 */
export function openKeys(board, evaluation) {
  const signalling = signallingKeys(evaluation);
  const waiting = board.filter((alarm) => isOpen(alarm) && staysOpen(alarm, signalling));
  return [...signalling.union(new Set(waiting.map(({ key }) => key)))];
}

const VERDICTS = {
  worse: "worse than accepted",
  holds: "holds",
  "too-few": "too few data for a verdict",
};

function rate({ events, opportunities, interval, verdict }, opportunity) {
  if (interval === null) {
    return events === 0 ? "no data yet" : `${String(events)} before the first ${opportunity}`;
  }
  const range = `${interval.lower.toFixed(2)} to ${interval.upper.toFixed(2)}`;
  return `${String(events)} in ${String(opportunities)} (${(events / opportunities).toFixed(2)}, 95 %: ${range}), ${VERDICTS[verdict]}`;
}

function chartRows({ charts }) {
  return charts.map(
    ({ title, value, limit, phases, opportunity }) =>
      `| ${title} | ${accountText(value)} of ${String(limit)} | ${rate(phases.at(-1), opportunity)} | ${opportunity} |`,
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
    return `| ${phase.at.slice(0, 16)}Z | ${name} | ${charts.map((entry) => rate(entry.phases[index], entry.opportunity)).join(" | ")} |`;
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

function reviewRows({ reviews, reviewer }) {
  if (reviews === null) return ["Could not be read this time. No chart or alarm depends on it."];
  if (reviews.length === 0) return ["No merge yet since the verdicts are written down."];
  const streak = Math.min(cleanStreak(reviews), reviewer.cleanMerges);
  return [
    `Merges in a row that the reviewer saw without a valid finding: ${String(streak)} of ${String(reviewer.cleanMerges)}.`,
    "",
    "| Pull request | Changed files | Valid | Refuted | No verdict | Saw the merged commit |",
    "| --- | --- | --- | --- | --- | --- |",
    ...reviews
      .slice(-SHOWN)
      .map(
        ({ label, files, valid, refuted, open, reviewed }) =>
          `| ${label} | ${String(files)} | ${String(valid)} | ${String(refuted)} | ${String(open)} | ${reviewed ? "yes" : "no"} |`,
      ),
  ];
}

/**
 * The permanent issue text: open alarms first, then the state of every chart. `comments` maps an
 * alarm key to its comment.
 */
export function boardBody(evaluation, open, { issue, comments = new Map() }) {
  return [
    "The statistical process control of Keiko's delivery writes this page when CodeQL, usually the last check of a merge into `dev`, has finished, after the nightly full control, and every six hours. How to read it: [`docs/qa/process-control.md`](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/process-control.md).",
    "",
    "## Open alarms",
    "",
    ...openRows(open, comments, issue),
    "",
    `Last measured: ${evaluation.measuredAt.slice(0, 16)}Z, ${String(evaluation.pulls)} merged pull requests since ${evaluation.from.slice(0, 16)}Z. Reading took ${String(evaluation.requests)} of the 1,000 requests an hour that GitHub allows all workflows together. If this time is more than 36 hours old, the control itself has stopped.`,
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
    "## What the automated reviewer still found",
    "",
    ...reviewRows(evaluation),
    "",
    "## Scheduled quality runs",
    "",
    "| Workflow | Newest finished run | Overdue after |",
    "| --- | --- | --- |",
    ...monitorRows(evaluation),
    "",
  ].join("\n");
}
