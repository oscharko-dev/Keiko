// How fast a team works its sprints off, computed by Keiko from each ticket's own change history
// (#4905). For every sprint of a board Keiko states what was in it when it started, what was added,
// what was done when it ended and what was reopened since. A running sprint is judged as of today.
// A ticket that was taken out of a sprint before it ended is in none of that sprint's figures: Jira
// keeps no list of them, and the report says so instead of counting the ones it happens to see.
import type { JiraReportStatusCategory } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { asArray, asRecord } from "./atlassian-sync-classify.js";
import type { JiraReportHttp } from "./jira-report-http.js";
import type { JiraReportFailure } from "./jira-report-metadata.js";

export const JIRA_REPORT_SPRINTS_DEFAULT = 6;
export const JIRA_REPORT_SPRINTS_MAX = 12;
/** Pages of 50 sprints read to find the latest ones; a board with more fails the report. */
const SPRINT_PAGES_MAX = 40;
const SPRINT_FIELD_KEY = "com.pyxis.greenhopper.jira:gh-sprint";

export interface JiraReportSprint {
  readonly id: number;
  readonly name: string;
  readonly state: "closed" | "active";
  readonly start: number;
  /** When a closed sprint was completed; the planned end of the active one. */
  readonly end: number;
}

export interface JiraReportSprintPlan {
  readonly sprints: readonly JiraReportSprint[];
  /** The instance's Sprint field. */
  readonly fieldId: string;
  /** Status ids to categories, to tell what was done at a moment in the past. */
  readonly categories: ReadonlyMap<string, JiraReportStatusCategory>;
  /** How the estimate field is named in a change history. */
  readonly estimateField: string;
  readonly estimateName: string | undefined;
  /** The second estimate field the search reads; the report may end up stating that one. */
  readonly alternate?: EstimateField;
  /** Sprints left out because Jira states no start or end for them. */
  readonly undated: number;
}

/** What one ticket was to one sprint it was still in at the end. */
export interface JiraReportSprintFact {
  readonly sprintId: number;
  readonly committed: boolean;
  readonly doneAtEnd: boolean;
  /** Done when the sprint ended, not done today. */
  readonly reopened: boolean;
  readonly estimateAtStart?: number;
  readonly estimateAtEnd?: number;
  readonly alternateAtStart?: number;
  readonly alternateAtEnd?: number;
}

export interface JiraReportSprintTrace {
  readonly facts: readonly JiraReportSprintFact[];
  /** Jira returned only part of the ticket's history, so its figures may be wrong. */
  readonly partialHistory: boolean;
}

export type JiraReportSprintRead =
  | { readonly kind: "plan"; readonly plan: JiraReportSprintPlan }
  | { readonly kind: "failed"; readonly reason: JiraReportFailure | "no-sprint-field" };

interface EstimateField {
  readonly field: string;
  readonly name: string | undefined;
}

interface Catalog {
  readonly id: string;
  readonly schemaKey?: string;
}

function time(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** When the sprint started and ended: its completion if closed, else the planned end. */
function periodOf(
  record: Record<string, unknown>,
  state: "closed" | "active",
): { readonly start: number; readonly end: number } | undefined {
  const start = time(record.startDate);
  const ended = state === "closed" ? (record.completeDate ?? record.endDate) : record.endDate;
  const end = time(ended);
  return start === undefined || end === undefined ? undefined : { start, end };
}

function sprintOf(value: unknown): JiraReportSprint | "undated" | undefined {
  const record = asRecord(value);
  const id = record?.id;
  const state = record?.state;
  if (record === undefined || typeof id !== "number") return undefined;
  if (state !== "closed" && state !== "active") return undefined;
  const period = periodOf(record, state);
  if (period === undefined) return "undated";
  const name = typeof record.name === "string" ? record.name.slice(0, 255) : String(id);
  return { id, name, state, ...period };
}

interface SprintList {
  readonly sprints: readonly JiraReportSprint[];
  readonly undated: number;
}

async function listSprints(
  http: JiraReportHttp,
  boardId: string,
): Promise<SprintList | JiraReportFailure> {
  const sprints: JiraReportSprint[] = [];
  let undated = 0;
  let startAt = 0;
  for (let page = 0; page < SPRINT_PAGES_MAX; page += 1) {
    const read = await http.getAgileRecord(
      `board/${boardId}/sprint?state=active,closed&startAt=${String(startAt)}&maxResults=50`,
    );
    if (!read.ok) return read.reason;
    const values = asArray(read.body.values);
    if (values === undefined) return "malformed-payload";
    for (const value of values) {
      const sprint = sprintOf(value);
      if (sprint === "undated") undated += 1;
      else if (sprint !== undefined) sprints.push(sprint);
    }
    startAt += values.length;
    if (read.body.isLast !== false || values.length === 0) return { sprints, undated };
  }
  return "malformed-payload";
}

/** The latest closed sprints and the running one, oldest first. */
function latest(sprints: readonly JiraReportSprint[], count: number): readonly JiraReportSprint[] {
  const byEnd = [...sprints].sort((left, right) => left.end - right.end || left.id - right.id);
  const closed = byEnd.filter((sprint) => sprint.state === "closed").slice(-count);
  return [...closed, ...byEnd.filter((sprint) => sprint.state === "active")];
}

const CATEGORIES: ReadonlySet<string> = new Set(["new", "indeterminate", "done"]);

async function statusCategories(
  http: JiraReportHttp,
): Promise<ReadonlyMap<string, JiraReportStatusCategory> | JiraReportFailure> {
  const read = await http.getArray("status");
  if (!read.ok) return read.reason;
  return new Map(
    read.items.flatMap((item): [string, JiraReportStatusCategory][] => {
      const status = asRecord(item);
      const key = asRecord(status?.statusCategory)?.key;
      const category = typeof key === "string" && CATEGORIES.has(key) ? key : "undefined";
      return typeof status?.id === "string"
        ? [[status.id, category as JiraReportStatusCategory]]
        : [];
    }),
  );
}

export interface JiraReportSprintQuery {
  readonly boardId: string;
  readonly count: number;
  readonly estimateFieldId: string | undefined;
  readonly estimateFieldName: string | undefined;
  readonly alternate?: { readonly id: string; readonly name: string };
}

export async function readJiraReportSprints(
  http: JiraReportHttp,
  query: JiraReportSprintQuery,
  catalog: readonly Catalog[] | undefined,
): Promise<JiraReportSprintRead> {
  const fieldId = catalog?.find((field) => field.schemaKey === SPRINT_FIELD_KEY)?.id;
  if (fieldId === undefined) return { kind: "failed", reason: "no-sprint-field" };
  const listed = await listSprints(http, query.boardId);
  if (typeof listed === "string") return { kind: "failed", reason: listed };
  const categories = await statusCategories(http);
  if (typeof categories === "string") return { kind: "failed", reason: categories };
  return {
    kind: "plan",
    plan: {
      sprints: latest(listed.sprints, query.count),
      fieldId,
      categories,
      estimateField: query.estimateFieldId ?? "timeoriginalestimate",
      estimateName: query.estimateFieldName,
      ...(query.alternate === undefined
        ? {}
        : { alternate: { field: query.alternate.id, name: query.alternate.name } }),
      undated: listed.undated,
    },
  };
}

export function jiraReportSprintClause(plan: JiraReportSprintPlan): string {
  return `sprint in (${plan.sprints.map((sprint) => String(sprint.id)).join(", ")})`;
}

/** Jira Data Center names a sprint as an object or as the text of one (`...[id=37,...]`). */
function currentSprintIds(value: unknown): readonly number[] {
  return (asArray(value) ?? []).flatMap((item) => {
    const id = asRecord(item)?.id;
    if (typeof id === "number") return [id];
    const text = typeof item === "string" ? /[[,]id=(\d+)[,\]]/u.exec(item)?.[1] : undefined;
    return text === undefined ? [] : [Number(text)];
  });
}

interface Change {
  readonly at: number;
  readonly from: string;
}

interface History {
  readonly sprint: readonly Change[];
  readonly status: readonly Change[];
  readonly estimate: readonly Change[];
  readonly alternate: readonly Change[];
  readonly partial: boolean;
}

type ChangeKind = "sprint" | "status" | "estimate" | "alternate";

function names(item: Record<string, unknown>, estimate: EstimateField | undefined): boolean {
  if (estimate === undefined) return false;
  const { field, fieldId } = item;
  return (
    fieldId === estimate.field ||
    field === estimate.field ||
    (estimate.name !== undefined && field === estimate.name)
  );
}

function fieldOfChange(
  item: Record<string, unknown>,
  plan: JiraReportSprintPlan,
): ChangeKind | undefined {
  const { field, fieldId } = item;
  if (fieldId === plan.fieldId || field === "Sprint") return "sprint";
  if (field === "status") return "status";
  if (names(item, { field: plan.estimateField, name: plan.estimateName })) return "estimate";
  return names(item, plan.alternate) ? "alternate" : undefined;
}

/** A number change states its value as text; ids are stated in `from`. */
function previous(item: Record<string, unknown>, kind: ChangeKind): string {
  const number = kind === "estimate" || kind === "alternate";
  const raw = number ? (item.from ?? item.fromString) : item.from;
  return typeof raw === "string" ? raw : "";
}

type Changes = Record<ChangeKind, Change[]>;

function addEntry(changes: Changes, entry: unknown, plan: JiraReportSprintPlan): void {
  const record = asRecord(entry);
  const at = time(record?.created);
  if (at === undefined) return;
  for (const raw of asArray(record?.items) ?? []) {
    const item = asRecord(raw);
    if (item === undefined) continue;
    const kind = fieldOfChange(item, plan);
    if (kind !== undefined) changes[kind].push({ at, from: previous(item, kind) });
  }
}

function historyOf(changelog: unknown, plan: JiraReportSprintPlan): History {
  const record = asRecord(changelog);
  const histories = asArray(record?.histories);
  const changes: Changes = { sprint: [], status: [], estimate: [], alternate: [] };
  for (const entry of histories ?? []) addEntry(changes, entry, plan);
  for (const list of Object.values(changes)) list.sort((left, right) => left.at - right.at);
  const total = record?.total;
  const partial =
    histories === undefined || (typeof total === "number" && total > histories.length);
  return { ...changes, partial };
}

/** A field's value at a moment: what the next change after it replaced, else today's. */
function valueAt(changes: readonly Change[], moment: number, current: string): string {
  return changes.find((change) => change.at > moment)?.from ?? current;
}

interface Today {
  readonly created: number;
  readonly sprints: string;
  readonly status: string;
  readonly estimate: string;
  readonly alternate: string;
}

function estimateValue(text: string): number | undefined {
  const value = text.trim() === "" ? Number.NaN : Number(text);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function memberAt(history: History, today: Today, sprint: number, moment: number): boolean {
  return (
    today.created <= moment &&
    valueAt(history.sprint, moment, today.sprints)
      .split(",")
      .some((id) => Number(id.trim()) === sprint)
  );
}

/** A number field at a moment, under the key a fact names it by; nothing where it held none. */
function numberAt<K extends string>(
  key: K,
  changes: readonly Change[],
  moment: number,
  current: string,
): Partial<Record<K, number>> {
  const value = estimateValue(valueAt(changes, moment, current));
  return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, number>>);
}

function estimatesOf(
  history: History,
  today: Today,
  start: number,
  end: number,
): Pick<
  JiraReportSprintFact,
  "estimateAtStart" | "estimateAtEnd" | "alternateAtStart" | "alternateAtEnd"
> {
  return {
    ...numberAt("estimateAtStart", history.estimate, start, today.estimate),
    ...numberAt("estimateAtEnd", history.estimate, end, today.estimate),
    ...numberAt("alternateAtStart", history.alternate, start, today.alternate),
    ...numberAt("alternateAtEnd", history.alternate, end, today.alternate),
  };
}

function factOf(
  sprint: JiraReportSprint,
  history: History,
  today: Today,
  plan: JiraReportSprintPlan,
): JiraReportSprintFact | undefined {
  // The end of a running sprint is only its plan: what it holds and what is done is judged today.
  const end = sprint.state === "active" ? Number.POSITIVE_INFINITY : sprint.end;
  if (!memberAt(history, today, sprint.id, end)) return undefined;
  const done = (statusId: string): boolean => plan.categories.get(statusId) === "done";
  const doneAtEnd = done(valueAt(history.status, end, today.status));
  return {
    sprintId: sprint.id,
    committed: memberAt(history, today, sprint.id, sprint.start),
    doneAtEnd,
    reopened: doneAtEnd && !done(today.status),
    ...estimatesOf(history, today, sprint.start, end),
  };
}

function todayOf(fields: Readonly<Record<string, unknown>>, plan: JiraReportSprintPlan): Today {
  const status = asRecord(fields.status)?.id;
  const text = (field: string | undefined): string => {
    const value = field === undefined ? undefined : fields[field];
    return typeof value === "number" ? String(value) : "";
  };
  return {
    created: time(fields.created) ?? 0,
    sprints: currentSprintIds(fields[plan.fieldId]).join(","),
    status: typeof status === "string" ? status : "",
    estimate: text(plan.estimateField),
    alternate: text(plan.alternate?.field),
  };
}

export function jiraReportSprintTrace(
  value: unknown,
  plan: JiraReportSprintPlan,
): JiraReportSprintTrace {
  const issue = asRecord(value);
  const fields = asRecord(issue?.fields) ?? {};
  const history = historyOf(issue?.changelog, plan);
  const today = todayOf(fields, plan);
  return {
    facts: plan.sprints.flatMap((sprint) => factOf(sprint, history, today, plan) ?? []),
    partialHistory: history.partial,
  };
}

export interface JiraReportSprintFigures {
  readonly id: number;
  readonly name: string;
  readonly state: "closed" | "active";
  /** Calendar dates in UTC. */
  readonly start: string;
  readonly end: string;
  readonly committed: number;
  readonly committedEstimate: number;
  readonly added: number;
  readonly completed: number;
  readonly completedEstimate: number;
  readonly notCompleted: number;
  readonly reopened: number;
  /** Tickets in the sprint at its end without an estimate. */
  readonly unestimated: number;
}

export interface JiraReportSprintSeries {
  readonly boardId: string;
  readonly sprints: readonly JiraReportSprintFigures[];
  /** Completed estimate per closed sprint on average; absent without a closed sprint. */
  readonly averageCompletedEstimate?: number;
  /** The same over the latest three closed sprints and over those before them, when both exist. */
  readonly latestAverage?: number;
  readonly earlierAverage?: number;
  readonly undated: number;
  /** Tickets whose history Jira returned only in part. */
  readonly partialHistories: number;
}

const LATEST = 3;

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function sum(values: readonly (number | undefined)[]): number {
  return round6(values.reduce<number>((total, value) => total + (value ?? 0), 0));
}

function figuresOf(
  sprint: JiraReportSprint,
  facts: readonly JiraReportSprintFact[],
): JiraReportSprintFigures {
  const committed = facts.filter((fact) => fact.committed);
  const completed = facts.filter((fact) => fact.doneAtEnd);
  const day = (moment: number): string => new Date(moment).toISOString().slice(0, 10);
  return {
    id: sprint.id,
    name: sprint.name,
    state: sprint.state,
    start: day(sprint.start),
    end: day(sprint.end),
    committed: committed.length,
    committedEstimate: sum(committed.map((fact) => fact.estimateAtStart)),
    added: facts.length - committed.length,
    completed: completed.length,
    completedEstimate: sum(completed.map((fact) => fact.estimateAtEnd)),
    notCompleted: facts.length - completed.length,
    reopened: completed.filter((fact) => fact.reopened).length,
    unestimated: facts.filter((fact) => fact.estimateAtEnd === undefined).length,
  };
}

function sprintMean(sprints: readonly JiraReportSprintFigures[]): number | undefined {
  if (sprints.length === 0) return undefined;
  return (
    Math.round((sum(sprints.map((item) => item.completedEstimate)) / sprints.length) * 100) / 100
  );
}

function averages(
  sprints: readonly JiraReportSprintFigures[],
  facts: readonly JiraReportSprintFact[],
): Pick<JiraReportSprintSeries, "averageCompletedEstimate" | "latestAverage" | "earlierAverage"> {
  const closed = sprints.filter((sprint) => sprint.state === "closed");
  const estimated = new Set(
    facts
      .filter((fact) => fact.doneAtEnd && fact.estimateAtEnd !== undefined)
      .map((fact) => fact.sprintId),
  );
  // Where no finished ticket was ever estimated, an average of zero would be an invented figure.
  if (!closed.some((sprint) => estimated.has(sprint.id))) return {};
  const all = sprintMean(closed);
  const recent = sprintMean(closed.slice(-LATEST));
  const earlier = sprintMean(closed.slice(0, -LATEST));
  return {
    ...(all === undefined ? {} : { averageCompletedEstimate: all }),
    ...(earlier === undefined || recent === undefined
      ? {}
      : { latestAverage: recent, earlierAverage: earlier }),
  };
}

export function jiraReportSprintSeries(
  boardId: string,
  plan: Pick<JiraReportSprintPlan, "sprints" | "undated">,
  traces: readonly JiraReportSprintTrace[],
): JiraReportSprintSeries {
  const facts = traces.flatMap((trace) => trace.facts);
  const sprints = plan.sprints.map((sprint) =>
    figuresOf(
      sprint,
      facts.filter((fact) => fact.sprintId === sprint.id),
    ),
  );
  return {
    boardId,
    sprints,
    ...averages(sprints, facts),
    undated: plan.undated,
    partialHistories: traces.filter((trace) => trace.partialHistory).length,
  };
}
