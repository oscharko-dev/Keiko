// The two synthetic projects whose figures a project lead's questions are proven against (#4905), and
// the figures they must give. Expected numbers are derived here from the plan alone, never from
// Keiko's report code.
export const SMALL_KEY = "RPTA";
export const LARGE_KEY = "RPTL";
export const LARGE_COUNT = 3000;

export const ASSIGNEES = Object.freeze({ assignee: "keiko-assignee", editor: "keiko-editor" });
/** The names Jira shows for those accounts, which is what the report lists. */
const DISPLAY_NAMES = Object.freeze({
  assignee: "Synthetic assignee",
  editor: "Synthetic editor",
});

/**
 * One row per issue. `hours` is the original estimate (null: none), `done` the status at the end,
 * `sprint` how the issue travels through the three sprints.
 */
export const SMALL_ISSUES = Object.freeze(
  [
    ["T1", "Story", "E1", "assignee", 8, true, "s1", true],
    ["T2", "Story", "E1", "editor", 32, true, "s1", false],
    ["T3", "Story", "E2", "assignee", 4, true, "s1-s2", true],
    ["T4", "Story", "E2", null, null, true, "s1", false],
    ["T5", "Story", "E1", "assignee", 12, false, "s1-reopened", true],
    ["T6", "Story", "E1", "editor", 8, true, "s2", false],
    ["T7", "Story", "E2", "assignee", 24, true, "s2", true],
    ["T8", "Story", null, "editor", 4, true, "s2-added", false],
    ["T9", "Story", null, "assignee", 8, false, "s2-removed", true],
    ["T10", "Story", "E1", "assignee", 16, false, "s3", false],
    ["T11", "Story", "E2", "editor", null, false, "s3", false],
    ["T12", "Story", "E1", null, 40, false, "backlog", true],
    ["T13", "Story", null, "assignee", null, false, "backlog", false],
    ["T14", "Task", null, "editor", 6, false, "backlog", false],
  ].map(([id, type, epic, who, hours, done, sprint, criteria]) =>
    Object.freeze({ id, type, epic, who, hours, done, sprint, criteria }),
  ),
);
/** Sub-tasks of T14; their estimates are their own and must not be counted twice. */
export const SMALL_SUBTASKS = Object.freeze([
  Object.freeze({ id: "ST1", parent: "T14", who: "assignee", hours: 2, done: false }),
  Object.freeze({ id: "ST2", parent: "T14", who: "editor", hours: 3, done: true }),
]);
/** T2 is estimated with this before its sprint closes and raised to its final value afterwards. */
export const CHANGED_ESTIMATE = Object.freeze({ id: "T2", before: 16 });

/** The large project: a fixed cycle, so every total is a plain count. */
export function largeIssue(index) {
  const who = ["assignee", "editor", null][index % 3];
  const hours = [null, 2, 4, 8, 16][index % 5];
  return { who, hours, done: index % 4 === 0 };
}

const sum = (items) => items.reduce((total, item) => total + (item.hours ?? 0), 0);
const open = (items) => items.filter((item) => !item.done);

function figures(items) {
  return {
    issues: items.length,
    done: items.length - open(items).length,
    totalHours: sum(items),
    openHours: sum(open(items)),
    openUnestimated: open(items).filter((item) => item.hours === null).length,
  };
}

/** Open work per person; an unassigned issue is listed under the empty name. */
function perAssignee(items) {
  const names = [...new Set(open(items).map((item) => item.who))];
  return Object.fromEntries(
    names.map((who) => {
      const own = open(items).filter((item) => item.who === who);
      return [who === null ? "" : DISPLAY_NAMES[who], figures(own)];
    }),
  );
}

/** The two epics are open, unassigned and unestimated issues of the project like any other. */
const EPIC_ISSUES = Object.freeze(
  ["E1", "E2"].map((id) => Object.freeze({ id, who: null, hours: null, done: false, epic: null })),
);

function sprint(committed, committedHours, completed, completedHours, rest) {
  return {
    committed,
    committedHours,
    completed,
    completedHours,
    notCompleted: 0,
    reopened: 0,
    added: 0,
    ...rest,
  };
}

export function expectedSmall() {
  const items = [...SMALL_ISSUES, ...SMALL_SUBTASKS, ...EPIC_ISSUES];
  const stories = SMALL_ISSUES.filter((item) => item.type === "Story");
  return {
    project: figures(items),
    assignees: perAssignee(items),
    epics: Object.fromEntries(
      ["E1", "E2"].map((epic) => [epic, figures(items.filter((item) => item.epic === epic))]),
    ),
    storiesWithoutCriteria: stories.filter((item) => !item.criteria).length,
    // Sprint 1: T1 to T5 committed, T3 carried over, T5 reopened after the close. T2 counts with
    // the estimate it had then. Sprint 2: T3, T6, T7 committed and T8 added after the start; the
    // removed T9 is not in Jira's lists any more, which the report says. Sprint 3 is running.
    sprints: [
      sprint(5, 8 + 16 + 4 + 12, 4, 8 + 16 + 12, { notCompleted: 1, reopened: 1 }),
      sprint(3, 4 + 8 + 24, 4, 4 + 8 + 24 + 4, { added: 1 }),
      sprint(2, 16, 0, 0, { notCompleted: 2 }),
    ],
  };
}

export function expectedLarge() {
  const items = Array.from({ length: LARGE_COUNT }, (_, index) => largeIssue(index));
  return { project: figures(items), assignees: perAssignee(items) };
}
