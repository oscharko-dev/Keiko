// Proves the figures a project lead asks for against a real Jira with known contents (#4905): the
// report runs through the product's own connection, authority and tool dispatch, with no model.
// Usage: report-figures.mjs <private-session>
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { jiraOperationForTool } from "@oscharko-dev/keiko-connectors/jira-provider";
import { dispatchQualification } from "./api-qualification-runtime.mjs";
import { jsonRequest, prepareModelFreeChat, withModelFreeJira } from "./chat-read.mjs";
import { loadSession, requireLicense } from "./lab-client.mjs";
import { privateJson } from "./private-json.mjs";
import { seedReportFigures } from "./report-figures-seed.mjs";
import { LARGE_KEY, SMALL_KEY, expectedLarge, expectedSmall } from "./report-figures-plan.mjs";

const CRITERIA_TEMPLATE = [
  "---",
  "keiko: jira-issue-template",
  "version: 1",
  `project: ${SMALL_KEY}`,
  'issueType: "Story"',
  "activateOn: [create, edit]",
  "---",
  "# Synthetic story with acceptance criteria",
  "",
  "## Acceptance criteria",
  "",
  "What must be true when the story is done.",
].join("\n");

async function installTemplate(context) {
  await jsonRequest(context.origin, context.cookie, "figures-template", "/api/skills", {
    fileName: "figures-story.md",
    contentBase64: Buffer.from(`${CRITERIA_TEMPLATE}\n`).toString("base64"),
  });
}

/** One report, continued until Keiko has read the whole scope; returns the last tool result. */
export async function report(context, chat, args) {
  const operation = jiraOperationForTool("jira.report");
  const specification = {
    tool: "jira.report",
    identity: operation.definition.identity,
    mutation: false,
  };
  let next = args;
  for (let call = 0; call < 40; call += 1) {
    const attempted = await dispatchQualification(context, chat, specification, next);
    const data = attempted.dispatch.result?.data;
    // An answer that is still reading carries no report yet, only the id to continue with.
    const reading = data?.status === "reading";
    assert.ok(
      reading ? data.reportId : data?.report,
      `The report did not answer: ${JSON.stringify(data)?.slice(0, 600)}`,
    );
    if (!reading) return { ...data, calls: call + 1 };
    next = { reportId: data.reportId, ...(args.section ? { section: args.section } : {}) };
  }
  throw new Error("The report never finished reading");
}

const hoursToDays = (hours, perDay) => Math.round((hours / perDay) * 100) / 100;

export function checker(checks) {
  return (name, expected, actual) => {
    // Not a JSON comparison: it reads NaN and Infinity as a missing (null) figure.
    const passed = isDeepStrictEqual(expected, actual);
    checks.push({ name, passed, expected, actual });
  };
}

function projectChecks(check, scope, expected, data) {
  const { report: view } = data;
  const perDay = view.effort?.hoursPerDay;
  check(`${scope}: status`, "complete", data.status);
  check(`${scope}: issues`, expected.issues, view.progress.project.total);
  check(`${scope}: done`, expected.done, view.progress.project.done);
  check(`${scope}: unit`, "person-days", view.effort?.unit);
  check(`${scope}: open person days`, hoursToDays(expected.openHours, perDay), view.effort?.open);
  check(`${scope}: open without estimate`, expected.openUnestimated, view.effort?.unestimated);
}

/** The rows are compared by name below; this catches an extra or repeated one. */
function listedChecks(check, what, expected, actual) {
  check(what, expected.toSorted(), actual.toSorted());
}

export function assigneeChecks(check, scope, expected, data) {
  listedChecks(
    check,
    `${scope}: assignees listed`,
    Object.keys(expected),
    data.section.items.map((item) => item.name),
  );
  const rows = new Map(data.section.items.map((item) => [item.name, item]));
  for (const [name, want] of Object.entries(expected)) {
    const row = rows.get(name);
    check(
      `${scope}: open work of ${name || "(unassigned)"}`,
      { open: want.issues, seconds: want.openHours * 3600, unestimated: want.openUnestimated },
      row && { open: row.open, seconds: row.estimate, unestimated: row.unestimated },
    );
  }
}

export function epicChecks(check, expected, keys, data) {
  listedChecks(
    check,
    `${SMALL_KEY}: epics listed`,
    Object.keys(expected).map((name) => keys[name]),
    data.section.items.map((item) => item.key),
  );
  for (const [name, want] of Object.entries(expected)) {
    const epic = data.section.items.find((item) => item.key === keys[name]);
    check(
      `${SMALL_KEY}: epic ${name}`,
      { total: want.issues, done: want.done, open: want.openHours * 3600 },
      epic && {
        total: epic.members.total,
        done: epic.members.done,
        open: epic.members.estimate?.remaining,
      },
    );
  }
}

async function smallChecks(context, chat, check, small) {
  const expected = expectedSmall();
  const scope = { projectKey: SMALL_KEY };
  const summary = await report(context, chat, scope);
  projectChecks(check, SMALL_KEY, expected.project, summary);
  check(
    `${SMALL_KEY}: stories without acceptance criteria`,
    expected.storiesWithoutCriteria,
    summary.report.compliance.issuesWithDeviations,
  );
  const people = await report(context, chat, { ...scope, section: "assignees" });
  assigneeChecks(check, SMALL_KEY, expected.assignees, people);
  const epics = await report(context, chat, { ...scope, section: "epics" });
  epicChecks(check, expected.epics, small.keys, epics);
  return sprintChecks(context, chat, check, small, expected.sprints);
}

async function sprintChecks(context, chat, check, small, expected) {
  const data = await report(context, chat, {
    sprintBoardId: small.boardId,
    sprintCount: 2,
    section: "sprints",
  });
  check("sprints: count", expected.length, data.section.items.length);
  data.section.items
    .toSorted((a, b) => String(a.name).localeCompare(String(b.name)))
    .forEach((item, index) => {
      check(`sprint ${String(index + 1)}: ${item.name}`, expected[index], sprintRow(item));
    });
  const summary = await report(context, chat, { sprintBoardId: small.boardId, sprintCount: 2 });
  check("sprints: average done", 4.75, summary.report.effort?.perSprint);
  check(
    "sprints: says what a removed ticket means",
    true,
    summary.report.figures.includes("taken out of a sprint before it ended"),
  );
  return data.section.items;
}

function sprintRow(item) {
  return {
    committed: item.committed,
    committedHours: item.committedEstimate / 3600,
    completed: item.completed,
    completedHours: item.completedEstimate / 3600,
    notCompleted: item.notCompleted,
    reopened: item.reopened,
    added: item.added,
  };
}

async function largeChecks(context, chat, check) {
  const expected = expectedLarge();
  const summary = await report(context, chat, { projectKey: LARGE_KEY });
  projectChecks(check, LARGE_KEY, expected.project, summary);
  const people = await report(context, chat, { projectKey: LARGE_KEY, section: "assignees" });
  assigneeChecks(check, LARGE_KEY, expected.assignees, people);
  return { calls: summary.calls, completeness: summary.report.completeness };
}

async function prove(context, small) {
  context.actor = "api";
  await installTemplate(context);
  const chat = await prepareModelFreeChat(context, "api");
  context.qualificationChat = chat;
  const checks = [];
  const check = checker(checks);
  const sprints = await smallChecks(context, chat, check, small);
  const large = await largeChecks(context, chat, check);
  return { checks, sprints, large };
}

async function main(directory) {
  const session = loadSession(directory);
  await requireLicense(session);
  const small = await seedReportFigures(session);
  let outcome;
  await withModelFreeJira({
    session,
    baselineTemplates: false,
    run: async (context) => {
      outcome = await prove(context, small);
    },
  });
  privateJson(join(directory, "report-figures-result.json"), outcome);
  const failed = outcome.checks.filter((entry) => !entry.passed);
  for (const entry of failed) console.log(JSON.stringify(entry));
  console.log(
    JSON.stringify({
      operation: "jira-report-figures",
      checks: outcome.checks.length,
      failed: failed.length,
      large: outcome.large,
    }),
  );
  if (failed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length > 0) throw new TypeError("Usage: report-figures.mjs <session>");
  await main(directory);
}
