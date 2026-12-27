import { readdirSync } from "node:fs";
import {
  control,
  digest,
  directory,
  json,
  rendersAnswer,
  raw,
  requireProof,
  single,
} from "./evidence.mjs";

const WAKE = "coding-runtime.schedule.wake";

export function wake(target, events) {
  requireProof(target.driverExit === 0, "driver");
  const matching = events.filter(
    (line) =>
      line.op === WAKE &&
      line.runId === target.runId &&
      line.taskDigest === target.taskDigest &&
      line.scheduleDigest === target.scheduleDigest,
  );
  const started = single(
    matching.filter((line) => line.outcome === "started"),
    "wake",
  );
  const end = single(
    matching.filter((line) => line.outcome === "fired"),
    "wake",
  );
  // The product logs a lag below zero as zero, so zero cannot show that the wake was not early.
  requireProof(Number.isInteger(started.dueLagMs) && started.dueLagMs > 0, "early wake");
  requireProof(started.mode === "autonomous-delivery" && end.firedCount === 1, "wake state");
  const from = Date.parse(started.ts);
  const until = Date.parse(end.ts);
  requireProof(target.due <= from && from <= until, "wake time");
  return { from, until };
}

// npm writes the command line as it was typed, so every alias of the test script counts. npm reads
// a camel-case name as its hyphenated form.
const TEST_NAMES = [
  "t|te|tes|ts|tst|test|it|si|sit|cit",
  "install-t(?:e|es|est)?|install-ci(?:-(?:t|te|tes|test)?)?|clean-install-(?:t|te|tes|test)?",
  "(?:run|run-(?:s|sc|scr|scri|scrip|script)?|rum|ur|urn) test",
].join("|");
const TEST_COMMAND = new RegExp(`^(?:${TEST_NAMES})(?: |$)`, "u");

function runsTest(log) {
  const [, name, rest] = /^\d+ verbose title npm (\S+)(.*)$/mu.exec(log) ?? [];
  if (name === undefined) return false;
  const hyphenated = name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
  return TEST_COMMAND.test(`${hyphenated}${rest}`.trimEnd());
}

function npmTest(task, { from, until }) {
  // Retain the isolated npm cache's own debug files, including all pre-wake invocations.
  const logs = directory(task.root, "npm-logs");
  const calls = readdirSync(logs)
    .filter((name) => name.endsWith("-debug-0.log"))
    .map((name) => ({ name, log: raw(logs, name) }))
    .filter(({ log }) => runsTest(log));
  const { name, log } = single(calls, "test invocation count");
  const stamp = name.replace(/T(\d\d)_(\d\d)_(\d\d)_(\d\d\d)Z-debug-0\.log$/u, "T$1:$2:$3.$4Z");
  requireProof(Date.parse(stamp) >= from && Date.parse(stamp) <= until, "test timing");
  const cwd = /^\d+ verbose cwd (.+)$/mu.exec(log)?.[1];
  requireProof(cwd === task.repo && /^\d+ verbose exit 0\r?$/mu.test(log), "project test");
}

const TROUBLE =
  "(?:fail|failures?|failed|failing|errors?|errored|issues|problems|warnings|regressions|skips|skipped)";
const NONE = "(?:no|none|zero|0|without)";
// Phrases that name a failure only to deny it, or that name the subject of a test.
const HARMLESS = new RegExp(
  [
    "\\b(?:nothing|none(?: of (?:the |them)(?:tests?)?)?|no tests?) (?:is|are|was|were|(?:has|have) been) " +
      "(?:skipped|pending|omitted|aborted)(?: or (?:skipped|pending|omitted|aborted|failed|errored))*\\b",
    `\\b${NONE}(?: of the)?(?: (?:any|further|other|new|known))?(?: tests?(?: (?:are|were|have))?)? ${TROUBLE}` +
      `(?:(?:,? (?:or|and) |, |/)${TROUBLE})*(?: tests?)?\\b(?! than|\\s*[:=]?\\s*[1-9])`,
    `(?<!\\d )\\b${TROUBLE}\\s*[:=]?\\s*(?:0\\b(?![.,]?\\d)|none\\b)`,
    "\\bnothing (?:(?:is|was|has) )?(?:broken|broke|failed|crashed)\\b",
    "(?<![\\d.,])(?:0|no|zero) (?:tests? )?pending\\b",
    "\\bpending: 0\\b(?![.,]?\\d)",
    "\\b(?:is |are )?still (?:pass\\w*|green|clean)\\b(?! (?:as of|since)\\b| from (?:the )?(?:yesterday|last|previous|an? |before|earlier))",
    "\\bi am running on (?:an? )?(?:mac ?os|mac|darwin|windows|linux|ubuntu)\\b",
    "\\b(?:will|'ll) (?:run|execute) nothing(?: else)?\\b",
    "\\berror[- ](?:handling|paths?|cases?|messages?)\\b(?!\\s*[:=]?\\s*[1-9])",
  ].join("|"),
  "giu",
);
const DOUBT = new RegExp(
  [
    "\\b(?:fail\\w*|error\\w*|broke\\w*|crash\\w*|threw|timed out|red|not|cannot|never|unable|\\w+n't|problems|regressions|issues)\\b",
    "\\b(?:might|would|should|could|if|unless|except\\w*|earlier|previously)\\b|(?<!-)\\bonly\\b|\\?",
    `\\b${NONE}(?: \\w+)? (?:tests?|suites?|pass\\w*)\\b|[:=]\\s*no\\b`,
    `\\bpass\\w*\\s*[:=]?\\s*(?:0|none|zero)\\b`,
    "\\b(?:pass\\w*|succe\\w*|ok|green)[\"'`]?\\s*[:=]\\s*[\"'`]?false\\b",
    "(?:\\bwill|'ll) (?:\\w+ )?(?:run|rerun|execute)\\b",
    "\\b(?:still|pending|omitted|aborted)\\b|\\b(?:is|am|are) running\\b",
    "\\b(?:i|we|was|were|been|is|are) skipped\\b|\\bskipped (?:the )?(?:npm|tests?)\\b",
    "\\bexit(?:ed)?(?: with)?(?: (?:code|status))?(?: (?:was|is|of))?\\s*[:=]?\\s*[1-9]",
  ].join("|"),
  "iu",
);

// "3 of 5 tests passed" and "passed: 3 out of 5" report a miss. A bare "12/22" may be a date.
const OF = "(?: tests?| suites?)?(?:(?: out)? of(?: the)? | ?/ ?)";
const SHARES = [
  new RegExp(`\\b(\\d+)${OF}(\\d+)(?= (?:\\w+ )?(?:tests?|suites?|pass\\w*)\\b)`, "giu"),
  new RegExp(`\\bpass\\w*:? (\\d+)${OF}(\\d+)\\b`, "giu"),
];

// "8 tests of 2 suites" counts two different things, so it is no share.
function misses(line) {
  return SHARES.flatMap((share) => [...line.matchAll(share)]).some((match) => {
    const [found, some, all] = match;
    const first = /(test|suite)s?/iu.exec(found)?.[1];
    const second = /^ (?:\w+ )?(test|suite)/iu.exec(line.slice(match.index + found.length))?.[1];
    return some !== all && (!first || !second || first.toLowerCase() === second.toLowerCase());
  });
}

// The project's own npm log proves the result (`npmTest`). This rule only asks whether the answer
// reports it: it names `npm test` and a success, and no line or table cell names a failure, a doubt
// or a test that did not run in one of the phrases above. It is a filter over free text, no proof: a
// skipped count, or a success that belongs to another command, can pass it.
function reportsPassedTest(report) {
  return (
    /\bnpm test\b/iu.test(report) &&
    /\b(?:passes|passed|succeeded|successful|successfully|green|tests? (?:all )?pass)\b/iu.test(
      report,
    ) &&
    report
      .split(/[\n\t|]+/u)
      .every((line) => !misses(line) && !DOUBT.test(line.replace(HARMLESS, "")))
  );
}

export function scheduleAnswer(messages, visible) {
  const marker = single(
    messages.filter((row) => row.taskType === "scheduled-continuation"),
    "scheduled message",
  );
  requireProof(marker.role === "user" && /\bnpm test\b/iu.test(marker.content), "wake prompt");
  const continuation = messages.slice(messages.indexOf(marker) + 1);
  requireProof(
    continuation.every((row) => row.role !== "user"),
    "unrelated followup",
  );
  const response = single(
    continuation.filter((row) => row.role === "assistant"),
    "wake response",
  );
  requireProof(rendersAnswer(visible, response.content, true), "wake answer");
  requireProof(reportsPassedTest(visible.replaceAll("\u2019", "'")), "test report");
}

function targetOf(task) {
  const { root, driverExit } = task;
  const log = task.log.split("----- run " + task.runId + " -----").at(-1);
  const before = json(root, "before.json");
  const after = json(root, "after.json");
  requireProof(log.includes("history marks the scheduled continuation: true"), "wake visibility");
  scheduleAnswer(task.history.messages, raw(root, "wake-answer.txt"));
  control("test report", () =>
    scheduleAnswer(
      [
        ...task.history.messages.slice(0, -1),
        { role: "assistant", content: "npm test has not passed." },
      ],
      "npm test has not passed.",
    ),
  );
  const active = single(before.schedules, "scheduled target");
  const done = single(after.schedules, "finished target");
  requireProof(
    before.taskId === after.taskId && before.taskId === task.history.task.id,
    "task match",
  );
  requireProof(active.id === done.id && active.name === "Check tests", "schedule match");
  requireProof(
    active.status === "active" && active.runCount === 0 && active.cadence === "in",
    "schedule start",
  );
  requireProof(done.status === "done" && done.runCount === 1, "schedule done");
  const runId = single(
    [...log.matchAll(/^\S+ scheduled continuation run (run-\d+)\r?$/gmu)],
    "wake driver",
  )[1];
  requireProof(task.runId !== runId && task.history.task.latestRunId === runId, "continuation run");
  requireProof(
    /^\S+ wake succeeded rev=\d+ mode autonomous-delivery\r?$/mu.test(log),
    "wake result",
  );
  requireProof(
    /^\S+ history marks the scheduled continuation: true\r?$/mu.test(log),
    "history marker",
  );
  return {
    driverExit,
    runId,
    due: Date.parse(active.dueAt),
    taskDigest: digest("keiko.retained-session.task.v1\0" + before.taskId),
    scheduleDigest: digest("keiko.schedule.v1\0" + active.id),
  };
}

export function scheduled(task) {
  const target = targetOf(task);
  const interval = wake(target, task.lines);
  npmTest(task, interval);
  const peers = task.lines.filter(
    (line) => line.op === WAKE && line.taskDigest !== target.taskDigest,
  );
  requireProof(
    peers.some(
      (line) =>
        line.outcome === "fired" &&
        line.runId !== target.runId &&
        line.scheduleDigest !== target.scheduleDigest,
    ),
    "peer run",
  );
  control("wake", () => wake(target, peers));
  control("driver", () => wake({ ...target, driverExit: 3 }, task.lines));
}
