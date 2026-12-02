import type { JiraFieldMetadata } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  DEFAULT_ATLASSIAN_SYNC_BOUNDS,
  jiraTemplateGovernsWrites,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { mapWithConcurrency } from "@oscharko-dev/keiko-contracts/runtime/bounded-concurrency";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { asArray, asRecord } from "./atlassian-sync-classify.js";
import {
  gateJiraMutationByTemplates,
  type JiraIssueTemplateSource,
  type JiraIssueTemplateSet,
  type JiraTemplateGateResult,
} from "./jira-managed-template-gate.js";
import type { JiraAgileRequests } from "./jira-agile-request.js";
import type { AgileMutationInput } from "./jira-agile-inputs.js";
import { agileId, agileIssueKey, agileSprint, agileText } from "./jira-agile-projection.js";
import { AGILE_MALFORMED } from "./jira-agile-confirmation.js";

// Stable plugin identities, not localized or user-renamed field names (Atlassian DC constants).
const FIELD_TYPES: Readonly<Record<string, string>> = {
  sprint: "com.pyxis.greenhopper.jira:gh-sprint",
  epic: "com.pyxis.greenhopper.jira:gh-epic-link",
  name: "com.pyxis.greenhopper.jira:gh-epic-label",
  done: "com.pyxis.greenhopper.jira:gh-epic-status",
  color: "com.pyxis.greenhopper.jira:gh-epic-color",
};
const OK = { ok: true } as const;
const UNRESOLVED: JiraTemplateGateResult = {
  ok: false,
  reason: "field-validation",
  violations: [{ ruleId: "template-unreadable", subject: "Agile field mapping", template: "*" }],
};
interface ResolvedFields {
  readonly metadata: readonly JiraFieldMetadata[];
  readonly byNative: ReadonlyMap<string, string>;
}
function resolvedField(items: readonly unknown[], key: string): JiraFieldMetadata | undefined {
  const matches = items
    .map(asRecord)
    .filter((field) => asRecord(field?.schema)?.custom === FIELD_TYPES[key]);
  const field = matches.length === 1 ? matches[0] : undefined;
  if (
    field === undefined ||
    typeof field.id !== "string" ||
    !/^customfield_\d{1,32}$/u.test(field.id) ||
    !agileText(field.name)
  )
    return undefined;
  return {
    id: field.id,
    name: field.name,
    kind: "unsupported",
    required: false,
    hasDefaultValue: false,
    richText: false,
    operations: [],
  };
}
async function resolveFields(
  requests: JiraAgileRequests,
  keys: readonly string[],
): Promise<ResolvedFields | undefined> {
  if (keys.length === 0) return { metadata: [], byNative: new Map() };
  const response = await requests.issue("field", "GET", undefined, "json-array");
  if (!response.ok || response.items === undefined || response.items.length > 5000)
    return undefined;
  const metadata: JiraFieldMetadata[] = [];
  const byNative = new Map<string, string>();
  for (const key of keys) {
    const field = resolvedField(response.items, key);
    if (field === undefined) return undefined;
    byNative.set(key, field.id);
    metadata.push(field);
  }
  return { metadata, byNative };
}
function singleNativeMarker(value: string, marker: RegExp): string | undefined {
  const [first, duplicate] = value.matchAll(marker);
  return duplicate === undefined ? first?.[1] : undefined;
}

function legacyMatchesCurrentSprint(value: string, current: CatalogJsonObject): boolean {
  if (
    value.length > 4096 ||
    !/^com\.atlassian\.greenhopper\.service\.sprint\.Sprint@[0-9a-f]+\[/iu.test(value) ||
    !value.endsWith("]")
  )
    return false;
  const id = singleNativeMarker(value, /[[,]id=([^,\]]*)/gu);
  const state = singleNativeMarker(value, /[[,]state=([^,\]]*)/gu);
  return id === current.id && state?.toLowerCase() === current.state;
}

function matchesCurrentSprint(value: unknown, current: CatalogJsonObject): boolean {
  if (typeof value === "string") return legacyMatchesCurrentSprint(value, current);
  const sprint = agileSprint(value);
  return sprint !== undefined && sprint.id === current.id && sprint.state === current.state;
}

function coreProvesNoHistory(value: unknown, agileCurrent: unknown): boolean {
  const members = asArray(value);
  if (agileCurrent === undefined || agileCurrent === null)
    return value === null || members?.length === 0;
  const current = agileSprint(agileCurrent);
  return (
    current !== undefined &&
    (current.state === "active" || current.state === "future") &&
    members?.length === 1 &&
    matchesCurrentSprint(members[0], current)
  );
}

async function corroborateAbsentHistory(
  requests: JiraAgileRequests,
  issue: { readonly key: string; readonly id: string },
  fieldId: string,
  agileCurrent: unknown,
): Promise<readonly CatalogJsonObject[] | undefined> {
  const response = await requests.issue(`issue/${encodeURIComponent(issue.key)}?fields=${fieldId}`);
  if (!response.ok || response.status !== 200 || response.body?.key !== issue.key) return undefined;
  const fields = asRecord(response.body.fields);
  return agileId(response.body.id) === issue.id &&
    fields !== undefined &&
    Object.hasOwn(fields, fieldId) &&
    coreProvesNoHistory(fields[fieldId], agileCurrent)
    ? []
    : undefined;
}

function sprintHistoryProjection(
  body: Record<string, unknown>,
  expectedKey: string,
): { readonly id: string; readonly fields: Record<string, unknown> | undefined } | undefined {
  const id = agileId(body.id);
  if (id === undefined || body.key !== expectedKey) return undefined;
  const rawFields = body.fields;
  const fields = asRecord(rawFields);
  if (fields === undefined && rawFields !== undefined && rawFields !== null) return undefined;
  return { id, fields };
}

async function closedSprintHistory(
  requests: JiraAgileRequests,
  issueKey: string,
  fieldId: string,
): Promise<readonly CatalogJsonObject[] | undefined> {
  const response = await requests.agile(
    `issue/${encodeURIComponent(issueKey)}?fields=sprint,closedSprints`,
  );
  if (!response.ok || response.status !== 200 || response.body === undefined) return undefined;
  const projection = sprintHistoryProjection(response.body, issueKey);
  if (projection === undefined) return undefined;
  const { id, fields } = projection;
  if (fields !== undefined && Object.hasOwn(fields, "closedSprints")) return closedSprints(fields);
  // Data Center omits the closed history field when empty. Require corroboration from the
  // explicit core Sprint value before treating an omitted projection as empty.
  return corroborateAbsentHistory(requests, { key: issueKey, id }, fieldId, fields?.sprint);
}
function closedSprints(fields: Record<string, unknown>): readonly CatalogJsonObject[] | undefined {
  if (fields.closedSprints === null) return [];
  const raw = asArray(fields.closedSprints);
  if (raw === undefined || raw.length > 1000) return undefined;
  const sprints = raw.map(agileSprint);
  if (sprints.some((sprint) => sprint?.state !== "closed")) return undefined;
  return sprints.filter((sprint) => sprint !== undefined);
}
function epicChanges(
  input: AgileMutationInput,
  resolved: ResolvedFields,
): Readonly<Record<string, unknown>> | undefined {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input.body)) {
    const fieldId = key === "summary" ? "summary" : resolved.byNative.get(key);
    if (fieldId === undefined) return undefined;
    fields[fieldId] = value;
  }
  return fields;
}
function nativeKeys(input: AgileMutationInput): readonly string[] {
  if (input.operation === "jira.epic-update")
    return Object.keys(input.body).filter((key) => key !== "summary");
  return [input.operation === "jira.epic-move-issues" ? "epic" : "sprint"];
}
async function plannedFields(
  requests: JiraAgileRequests,
  input: AgileMutationInput,
  target: CatalogJsonObject | null,
  issueKey: string,
  resolved: ResolvedFields,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  if (input.operation === "jira.epic-update") return epicChanges(input, resolved);
  const epic = input.operation === "jira.epic-move-issues";
  const fieldId = resolved.byNative.get(epic ? "epic" : "sprint");
  if (fieldId === undefined) return undefined;
  if (epic)
    return target === null || !agileIssueKey(target.key) ? undefined : { [fieldId]: target.key };
  const history = await closedSprintHistory(requests, issueKey, fieldId);
  if (history === undefined) return undefined;
  // Semantic post-state uses Agile projections. Legacy values only corroborate absence.
  return { [fieldId]: target === null ? history : [...history, target] };
}
function needsAdmission(set: JiraIssueTemplateSet): boolean {
  return (
    set.unreadable > 0 || set.templates.some((template) => jiraTemplateGovernsWrites(template))
  );
}
function issueTargets(
  input: AgileMutationInput,
  target: CatalogJsonObject | null,
): readonly string[] {
  return input.issues ?? (agileIssueKey(target?.key) ? [target.key] : []);
}
async function gateIssue(
  requests: JiraAgileRequests,
  set: JiraIssueTemplateSet,
  input: AgileMutationInput,
  target: CatalogJsonObject | null,
  issueKey: string,
  resolved: ResolvedFields,
): Promise<JiraTemplateGateResult> {
  const fields =
    set.unreadable > 0 ? {} : await plannedFields(requests, input, target, issueKey, resolved);
  if (fields === undefined) return UNRESOLVED;
  return gateJiraMutationByTemplates({
    request: requests.issue,
    source: () => set,
    operation: "edit",
    metadata: resolved.metadata,
    validated: { fields, update: {} },
    target: { issueKey },
  });
}
/** Every issue in one native batch is admitted before its single POST; no alternate template engine. */
export async function gateJiraAgileIssueChange(
  requests: JiraAgileRequests,
  source: JiraIssueTemplateSource | undefined,
  input: AgileMutationInput,
  target: CatalogJsonObject | null,
): Promise<JiraTemplateGateResult> {
  const set = source?.();
  if (set === undefined) return OK;
  if (!needsAdmission(set)) return OK;
  const keys = issueTargets(input, target);
  if (keys.length === 0) return AGILE_MALFORMED;
  const resolved =
    set.unreadable > 0
      ? { metadata: [], byNative: new Map<string, string>() }
      : await resolveFields(requests, nativeKeys(input));
  if (resolved === undefined) return UNRESOLVED;
  const gates = await mapWithConcurrency(
    keys,
    DEFAULT_ATLASSIAN_SYNC_BOUNDS.maxConcurrency,
    (issueKey) => gateIssue(requests, set, input, target, issueKey, resolved),
    requests.signal,
  );
  return gates.find((gate) => !gate.ok) ?? OK;
}
