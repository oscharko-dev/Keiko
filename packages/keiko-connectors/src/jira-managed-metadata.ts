import type {
  JiraFieldMetadata,
  JiraFieldReference,
  JiraMutationFailureDetail,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type {
  CatalogJsonObject,
  CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { asArray, asRecord } from "./atlassian-sync-classify.js";
import {
  JIRA_METADATA_MAX_FIELDS,
  parseJiraFieldMetadata,
  type JiraMetadataResult,
} from "./jira-field-metadata.js";

/**
 * The read failures that carry Jira's own explanation. The model-facing `data` of a failure holds only
 * `fieldErrors` and `messages`, so who refused cannot ride in it; it is remembered here, out of band,
 * by the very result object (#4357 AC3). A model cannot forge it and it is never serialized.
 */
const FROM_JIRA = new WeakSet<ManagedMcpToolResult>();
/** A refused read carries Jira's own bounded explanation (an invalid JQL, say) when it gave one. */
export function jiraReadFailure(
  reason: string,
  detail?: JiraMutationFailureDetail,
): ManagedMcpToolResult {
  const result: ManagedMcpToolResult = {
    data: {
      outcome: "failed",
      reason,
      ...(detail?.fieldErrors === undefined
        ? {}
        : { fieldErrors: detail.fieldErrors.map((error) => ({ ...error })) }),
      ...(detail?.messages === undefined ? {} : { messages: [...detail.messages] }),
    },
    isError: true,
  };
  if (detail?.fromJira === true) FROM_JIRA.add(result);
  return result;
}
/** The detail of a failed read, with the fact that Jira wrote it when this very result says so. */
export function jiraReadFailureDetail(
  result: ManagedMcpToolResult,
  detail: JiraMutationFailureDetail | undefined,
): JiraMutationFailureDetail | undefined {
  return detail !== undefined && FROM_JIRA.has(result) ? { ...detail, fromJira: true } : detail;
}
function referenceProjection(value: JiraFieldReference): CatalogJsonObject {
  return {
    ...(value.id === undefined ? {} : { id: value.id }),
    ...(value.name === undefined ? {} : { name: value.name }),
    ...(value.accountId === undefined ? {} : { accountId: value.accountId }),
    ...(value.label === undefined ? {} : { label: value.label }),
  };
}
function fieldProjection(field: JiraFieldMetadata): CatalogJsonObject {
  return {
    id: field.id,
    name: field.name,
    required: field.required,
    hasDefaultValue: field.hasDefaultValue,
    kind: field.kind,
    richText: field.richText,
    operations: [...field.operations],
    ...(field.allowedValues === undefined
      ? {}
      : { allowedValues: field.allowedValues.map(referenceProjection) }),
    ...(field.schemaType === undefined ? {} : { schemaType: field.schemaType }),
  };
}
export function metadataItems(value: unknown): readonly CatalogJsonObject[] | undefined {
  const parsed = parseJiraFieldMetadata(value);
  return parsed.ok ? parsed.fields.map(fieldProjection) : undefined;
}
export function parseJiraFieldMap(value: unknown): JiraMetadataResult {
  const fields = asRecord(value);
  if (fields === undefined) return { ok: false, reason: "malformed-metadata" };
  if (Object.keys(fields).length > JIRA_METADATA_MAX_FIELDS)
    return { ok: false, reason: "bounds-exceeded" };
  return parseJiraFieldMetadata(
    Object.entries(fields).map(([id, value]) => ({ ...asRecord(value), fieldId: id })),
  );
}
export function editMetadataItems(value: unknown): readonly CatalogJsonObject[] | undefined {
  const parsed = parseJiraFieldMap(value);
  return parsed.ok ? parsed.fields.map(fieldProjection) : undefined;
}

function issueType(value: unknown): CatalogJsonObject | undefined {
  const raw = asRecord(value);
  if (
    raw === undefined ||
    typeof raw.id !== "string" ||
    !/^\d{1,32}$/u.test(raw.id) ||
    typeof raw.name !== "string" ||
    raw.name.length === 0 ||
    raw.name.length > 255 ||
    typeof raw.subtask !== "boolean"
  )
    return undefined;
  return { id: raw.id, name: raw.name, subtask: raw.subtask };
}
export function issueTypeItems(value: unknown): readonly CatalogJsonObject[] | undefined {
  const values = asArray(value);
  return values === undefined ? undefined : projectJiraCollection(values, 100, issueType, "id");
}

interface JiraProjectDirectoryEntry extends CatalogJsonObject {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

function projectText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function projectDirectoryEntry(value: unknown): JiraProjectDirectoryEntry | undefined {
  const raw = asRecord(value);
  if (
    raw === undefined ||
    !projectText(raw.id, 64) ||
    !projectText(raw.key, 64) ||
    !projectText(raw.name, 255)
  )
    return undefined;
  return { id: raw.id, key: raw.key, name: raw.name };
}

const JIRA_PROJECT_DIRECTORY_MAX = 5_000;

/** Jira Data Center's native project directory is unpaginated. */
export function jiraProjectDirectory(
  items: readonly unknown[] | undefined,
):
  | { readonly ok: true; readonly projects: readonly JiraProjectDirectoryEntry[] }
  | { readonly ok: false; readonly reason: "malformed-payload" | "bounds-exceeded" } {
  if (items === undefined) return { ok: false, reason: "malformed-payload" };
  if (items.length > JIRA_PROJECT_DIRECTORY_MAX) return { ok: false, reason: "bounds-exceeded" };
  const projects = projectJiraCollection(
    items,
    JIRA_PROJECT_DIRECTORY_MAX,
    projectDirectoryEntry,
    "id",
  );
  if (projects === undefined) return { ok: false, reason: "malformed-payload" };
  projects.sort((left, right) => left.key.localeCompare(right.key, "en"));
  return { ok: true, projects };
}

export function localJiraPage(
  items: readonly CatalogJsonObject[],
  startAt: number,
  maxResults: number,
): ManagedMcpToolResult {
  const page = items.slice(startAt, startAt + maxResults);
  const next = startAt + page.length;
  return {
    data: {
      outcome: "succeeded",
      items: page,
      startAt,
      total: items.length,
      ...(next < items.length ? { nextStartAt: next } : {}),
    },
  };
}
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
function totalMatches(total: unknown, start: number, count: number, last: boolean): boolean {
  if (total === undefined) return true;
  if (!integer(total, 0, 1000000)) return false;
  const end = start + count;
  return last === end >= total && (count === 0 || end <= total);
}
/** Normalize known DC page envelopes; never combine fields from different formats. */
export function jiraMetadataPageLast(
  body: Record<string, unknown>,
  count: number,
  start: number,
  max: number,
): boolean | undefined {
  const currentKeys = ["startAt", "maxResults", "isLast"] as const;
  const legacyKeys = ["start", "size", "last"] as const;
  const current = currentKeys.some((key) => Object.hasOwn(body, key));
  if (current && legacyKeys.some((key) => Object.hasOwn(body, key))) return undefined;
  const keys = current ? currentKeys : legacyKeys;
  const [offset, size, last] = keys.map((key) => body[key]);
  if (offset !== start || !integer(size, count, max) || typeof last !== "boolean") return undefined;
  if (!last && count === 0) return undefined;
  return totalMatches(body.total, start, count, last) ? last : undefined;
}
export function remoteJiraPage(
  body: Record<string, unknown>,
  items: readonly CatalogJsonObject[] | undefined,
  startAt: number,
  maxResults: number,
): ManagedMcpToolResult {
  const last =
    items === undefined ? undefined : jiraMetadataPageLast(body, items.length, startAt, maxResults);
  if (items === undefined || last === undefined) return jiraReadFailure("malformed-payload");
  return {
    data: {
      outcome: "succeeded",
      items,
      startAt,
      ...(typeof body.total === "number" ? { total: body.total } : {}),
      ...(last ? {} : { nextStartAt: startAt + items.length }),
    },
  };
}

/** One bounded, identity-unique projection for Jira collection endpoints. */
export function projectJiraCollection<T extends CatalogJsonObject>(
  values: readonly unknown[],
  max: number,
  project: (value: unknown) => T | undefined,
  identity: "id" | "name" | "key" | "directoryId",
): T[] | undefined {
  if (values.length > max) return undefined;
  const projected = values.map(project);
  if (projected.includes(undefined)) return undefined;
  const valid = projected.filter((value) => value !== undefined);
  return new Set(valid.map((value) => value[identity])).size === valid.length ? valid : undefined;
}

/** Only caller-owned field names are selected; absence stays unknown and false/zero/empty stay observed. */
export function projectJiraOptionalFields<K extends string>(
  raw: Record<string, unknown>,
  fields: readonly K[],
  project: (value: unknown, field: K) => CatalogJsonValue | undefined,
): CatalogJsonObject | undefined {
  const entries: [string, CatalogJsonValue][] = [];
  for (const field of fields) {
    const value = raw[field];
    if (value === undefined || value === null) continue;
    const projected = project(value, field);
    if (projected === undefined) return undefined;
    entries.push([field, projected]);
  }
  return Object.fromEntries(entries);
}
