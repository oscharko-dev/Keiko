// Seeds the two synthetic projects of report-figures-plan.mjs through Jira's own REST API, with three
// real sprints so that the changelog holds a real history. Idempotent per session: a seeded session
// keeps its receipt and is never written again.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { basicAuth, labRequest } from "./lab-client.mjs";
import {
  ASSIGNEES,
  CHANGED_ESTIMATE,
  LARGE_COUNT,
  LARGE_KEY,
  SMALL_ISSUES,
  SMALL_KEY,
  SMALL_SUBTASKS,
  largeIssue,
} from "./report-figures-plan.mjs";

const RECEIPT = "report-figures-seed.json";
const BULK_SIZE = 50;
const SCRUM = "com.pyxis.greenhopper.jira:gh-scrum-template";

async function admin(session, method, path, body, expected = [200, 201, 204]) {
  const refused = (why, cause) =>
    new TypeError(`Seed refused: ${method} ${path} ${why}`, { cause });
  const result = await labRequest(session, method, path, basicAuth(session, "admin"), body).catch(
    (error) => {
      throw refused("unreadable", error);
    },
  );
  if (!expected.includes(result.status)) throw refused(String(result.status));
  return result.value;
}

async function fieldIds(session) {
  const fields = await admin(session, "GET", "/rest/api/2/field");
  const id = (name) => fields.find((field) => field.name === name)?.id;
  const ids = { epicName: id("Epic Name"), epicLink: id("Epic Link") };
  assert.ok(ids.epicName && ids.epicLink, "The Scrum template provides the epic fields");
  return ids;
}

/** The time tracking field must be on the project's screens, or Jira refuses every estimate. */
async function offerTimeTracking(session, key) {
  const screens = await admin(session, "GET", "/rest/api/2/screens");
  for (const screen of screens.filter((entry) => entry.name.startsWith(`${key}:`))) {
    const tabs = await admin(session, "GET", `/rest/api/2/screens/${screen.id}/tabs`);
    const path = `/rest/api/2/screens/${screen.id}/tabs/${tabs[0].id}/fields`;
    const present = await admin(session, "GET", path);
    if (!present.some((field) => field.id === "timetracking"))
      await admin(session, "POST", path, { fieldId: "timetracking" });
  }
}

async function createProject(session, key) {
  await admin(session, "POST", "/rest/api/2/project", {
    key,
    name: `Synthetic report figures ${key}`,
    projectTypeKey: "software",
    projectTemplateKey: SCRUM,
    lead: "keiko-admin",
    // Without this Jira assigns an issue without assignee to the project lead.
    assigneeType: "UNASSIGNED",
  });
  await offerTimeTracking(session, key);
}

function issueFields(key, type, summary, who, hours) {
  return {
    project: { key },
    issuetype: { name: type },
    summary,
    ...(who === null ? {} : { assignee: { name: ASSIGNEES[who] } }),
    ...(hours === null ? {} : { timetracking: { originalEstimate: `${String(hours)}h` } }),
  };
}

async function createIssue(session, fields) {
  return (await admin(session, "POST", "/rest/api/2/issue", { fields })).key;
}

async function finish(session, issueKey, category = "done") {
  const path = `/rest/api/2/issue/${issueKey}/transitions`;
  const { transitions } = await admin(session, "GET", path);
  const target = transitions.find((entry) => entry.to.statusCategory.key === category);
  assert.ok(target, `No transition into ${category}`);
  await admin(session, "POST", path, { transition: { id: target.id } });
}

async function createSmallIssues(session, ids) {
  const keys = {};
  for (const epic of ["E1", "E2"])
    keys[epic] = await createIssue(session, {
      ...issueFields(SMALL_KEY, "Epic", `Synthetic ${epic}`, null, null),
      [ids.epicName]: epic,
    });
  for (const item of SMALL_ISSUES) {
    const first = item.id === CHANGED_ESTIMATE.id ? CHANGED_ESTIMATE.before : item.hours;
    keys[item.id] = await createIssue(session, {
      ...issueFields(SMALL_KEY, item.type, `Synthetic ${item.id}`, item.who, first),
      description: item.criteria
        ? "h2. Acceptance criteria\n\n* The synthetic result is visible."
        : "Synthetic description without criteria.",
      ...(item.epic === null ? {} : { [ids.epicLink]: keys[item.epic] }),
    });
  }
  for (const item of SMALL_SUBTASKS)
    keys[item.id] = await createIssue(session, {
      ...issueFields(SMALL_KEY, "Sub-task", `Synthetic ${item.id}`, item.who, item.hours),
      parent: { key: keys[item.parent] },
    });
  return keys;
}

async function createSprint(session, boardId, name, issueKeys) {
  const sprint = await admin(session, "POST", "/rest/agile/1.0/sprint", {
    name,
    originBoardId: boardId,
  });
  await admin(session, "POST", `/rest/agile/1.0/sprint/${sprint.id}/issue`, { issues: issueKeys });
  await delay(2000);
  await admin(session, "POST", `/rest/agile/1.0/sprint/${sprint.id}`, {
    state: "active",
    startDate: new Date().toISOString(),
    endDate: new Date(Date.now() + 14 * 86_400_000).toISOString(),
  });
  await delay(2000);
  return sprint.id;
}

async function closeSprint(session, sprintId) {
  await delay(2000);
  await admin(session, "POST", `/rest/agile/1.0/sprint/${sprintId}`, { state: "closed" });
  await delay(2000);
}

async function firstSprint(session, boardId, keys) {
  const members = ["T1", "T2", "T3", "T4", "T5"].map((id) => keys[id]);
  const sprint = await createSprint(session, boardId, "Figures 1", members);
  for (const id of ["T1", "T2", "T4", "T5"]) await finish(session, keys[id]);
  await closeSprint(session, sprint);
  // After the close: a reopened story and a raised estimate must not rewrite that sprint.
  await finish(session, keys.T5, "new");
  const item = SMALL_ISSUES.find((entry) => entry.id === CHANGED_ESTIMATE.id);
  await admin(session, "PUT", `/rest/api/2/issue/${keys[item.id]}`, {
    fields: { timetracking: { originalEstimate: `${String(item.hours)}h` } },
  });
}

async function secondSprint(session, boardId, keys) {
  const members = ["T3", "T6", "T7", "T9"].map((id) => keys[id]);
  const sprint = await createSprint(session, boardId, "Figures 2", members);
  await admin(session, "POST", `/rest/agile/1.0/sprint/${sprint}/issue`, { issues: [keys.T8] });
  await admin(session, "POST", "/rest/agile/1.0/backlog/issue", { issues: [keys.T9] });
  for (const id of ["T3", "T6", "T7", "T8"]) await finish(session, keys[id]);
  await closeSprint(session, sprint);
}

async function seedSmall(session, ids) {
  await createProject(session, SMALL_KEY);
  const boards = await admin(session, "GET", `/rest/agile/1.0/board?projectKeyOrId=${SMALL_KEY}`);
  const boardId = boards.values[0].id;
  const keys = await createSmallIssues(session, ids);
  await firstSprint(session, boardId, keys);
  await secondSprint(session, boardId, keys);
  await createSprint(
    session,
    boardId,
    "Figures 3",
    ["T10", "T11"].map((id) => keys[id]),
  );
  for (const item of SMALL_SUBTASKS.filter((entry) => entry.done))
    await finish(session, keys[item.id]);
  return { boardId, keys };
}

async function seedLarge(session) {
  await createProject(session, LARGE_KEY);
  const done = [];
  for (let start = 0; start < LARGE_COUNT; start += BULK_SIZE) {
    const rows = Array.from({ length: Math.min(BULK_SIZE, LARGE_COUNT - start) }, (_, offset) =>
      largeIssue(start + offset),
    );
    const created = await admin(session, "POST", "/rest/api/2/issue/bulk", {
      issueUpdates: rows.map((row, offset) => ({
        fields: issueFields(
          LARGE_KEY,
          "Task",
          `Synthetic bulk ${String(start + offset)}`,
          row.who,
          row.hours,
        ),
      })),
    });
    assert.equal(created.errors.length, 0, "Every bulk issue is created");
    done.push(...created.issues.filter((_, offset) => rows[offset].done).map((issue) => issue.key));
  }
  for (const issueKey of done) await finish(session, issueKey);
}

/** The receipt of an earlier seed, or a fresh seed of both projects. */
export async function seedReportFigures(session) {
  const path = join(session.directory, RECEIPT);
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  const small = await seedSmall(session, await fieldIds(session));
  await seedLarge(session);
  writeFileSync(path, JSON.stringify(small) + "\n", { mode: 0o600, flag: "wx" });
  return small;
}
