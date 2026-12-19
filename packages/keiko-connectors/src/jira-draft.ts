// Backlog drafts (#4178, Epic #4173): many related issues proposed together, approved once and
// created in dependency order. This module owns only Jira behavior — parsing, ordering, the
// human's deselection, each item's draft identity and the reconcile-then-create step. Durability,
// approval and authority stay server-owned: every item runs as its own journaled `jira.create`.

import {
  JIRA_FIELD_ID_PATTERN,
  JIRA_REQUIREMENT_REFERENCE_CHARS_MAX,
  isJiraDraftRef,
  projectJiraDescriptionInput,
  isSafeAtlassianIdentifier,
  type AtlassianConnectorWriteFailureReason,
  type JiraFieldMetadata,
  type JiraMutationAttempt,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { JIRA_METADATA_MAX_VALUES } from "./jira-field-metadata.js";
import { matchesTracedDescription } from "./jira-requirement-trace.js";
import { compareByCodeUnit } from "./adf-to-text.js";
import { asArray, asRecord } from "./atlassian-sync-classify.js";
import { JIRA_ISSUE_LINKS_MAX, parseJiraIssueLinks } from "./jira-issue-links.js";
import type { JiraMutationRequest } from "./jira-managed-mutation-metadata.js";

/** A relation names an item of the same draft (`ref`) or an existing issue (`issueKey`). */
export interface JiraDraftTarget {
  readonly ref?: string;
  readonly issueKey?: string;
}
/** The field that carries the item's parent: `parent` for a sub-task, an Epic Link field, … */
export interface JiraDraftParent extends JiraDraftTarget {
  readonly fieldId: string;
}
export interface JiraDraftLink extends JiraDraftTarget {
  readonly type: string;
  readonly direction: "inward" | "outward";
}
interface ParsedJiraDraftItem {
  readonly ref: string;
  readonly projectId: string;
  readonly issueTypeId: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly parent?: JiraDraftParent;
  readonly links: readonly JiraDraftLink[];
  /** Explicit source requirements the item derives from; the server validates and traces them. */
  readonly requirementIds?: readonly string[];
}
export interface JiraDraftItem extends ParsedJiraDraftItem {
  /** The deterministic label this item leaves on its issue; see `withIdentities`. */
  readonly identity: string;
  /** A pre-description label can be reused only after checking the stored work. */
  readonly previousIdentity?: string;
  /** Occurrence among identical items, independent of other descriptions. */
  readonly occurrence?: number;
  /** Exact historical labels claimed by this draft's identical siblings, before exclusions. */
  readonly historicalSlots?: ReadonlySet<string>;
  /**
   * Another item of the same draft has the same project, issue type, summary and parent. Without a
   * labels field those are all Jira can be searched for, so the two cannot be told apart.
   */
  readonly unlabelledTwin: boolean;
}
/** Items in dependency order: every referenced item precedes the items that reference it. */
export interface JiraDraft {
  readonly items: readonly JiraDraftItem[];
}

/** References per item; one item may derive from several requirements. */
export const JIRA_REQUIREMENT_IDS_MAX = 8;
const FIELD_ID = new RegExp(JIRA_FIELD_ID_PATTERN, "u");
const NUMERIC_ID = /^\d{1,32}$/u;
const ITEM_KEYS: ReadonlySet<string> = new Set([
  "ref",
  "projectId",
  "issueTypeId",
  "fields",
  "parent",
  "links",
  "requirementIds",
]);
/** Jira's create screens carry `labels` by default; the identity label is Keiko's own. */
export const JIRA_DRAFT_IDENTITY_PREFIX = "keiko-draft-";
const DESCRIPTION_IDENTITY_PREFIX = `${JIRA_DRAFT_IDENTITY_PREFIX}v2-`;

function numericId(value: unknown): value is string {
  return typeof value === "string" && NUMERIC_ID.test(value);
}
function onlyKeys(value: Readonly<Record<string, unknown>>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key));
}
function target(value: Readonly<Record<string, unknown>>): JiraDraftTarget | undefined {
  const { ref, issueKey } = value;
  if (ref !== undefined && issueKey === undefined) return isJiraDraftRef(ref) ? { ref } : undefined;
  if (issueKey !== undefined && ref === undefined)
    return isSafeAtlassianIdentifier(issueKey) ? { issueKey } : undefined;
  return undefined;
}
function parseParent(value: unknown): JiraDraftParent | null | undefined {
  if (value === undefined) return null;
  const raw = asRecord(value);
  if (raw === undefined || !onlyKeys(raw, new Set(["fieldId", "ref", "issueKey"])))
    return undefined;
  const fieldId = raw.fieldId;
  const related = target(raw);
  if (typeof fieldId !== "string" || !FIELD_ID.test(fieldId) || related === undefined)
    return undefined;
  return { fieldId, ...related };
}
function parseLink(value: unknown): JiraDraftLink | undefined {
  const raw = asRecord(value);
  if (raw === undefined || !onlyKeys(raw, new Set(["type", "direction", "ref", "issueKey"])))
    return undefined;
  const related = target(raw);
  if (related === undefined) return undefined;
  // The shared link parser owns type and direction validation; a stand-in key passes its check.
  const checked = parseJiraIssueLinks([
    { type: raw.type, direction: raw.direction, issueKey: related.issueKey ?? "DRAFT-1" },
  ]);
  const link = checked?.[0];
  return link === undefined
    ? undefined
    : { type: link.type, direction: link.direction, ...related };
}
function parseLinks(value: unknown): readonly JiraDraftLink[] | undefined {
  if (value === undefined) return [];
  const input = asArray(value);
  if (input === undefined || input.length > JIRA_ISSUE_LINKS_MAX) return undefined;
  const links = input.map(parseLink);
  return links.every((link) => link !== undefined) ? links : undefined;
}
/** The routing field a key names in any letter case (a model writes `issueType`), if any. */
function routingFieldOf(id: string): "project" | "issuetype" | undefined {
  const lower = id.toLowerCase();
  return lower === "project" || lower === "issuetype" ? lower : undefined;
}
/** A routing field that restates the call's own numeric identity as `{ id }`, and nothing else. */
function restatesRouting(value: unknown, id: unknown): boolean {
  const record = asRecord(value);
  return (
    record !== undefined &&
    Object.keys(record).length === 1 &&
    (typeof record.id === "string" || typeof record.id === "number") &&
    String(record.id) === id
  );
}
export type JiraRoutedFields =
  | { readonly ok: true; readonly fields: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly fieldId: string };
/**
 * `fields` without a routing field (`project`, `issuetype`, in any letter case) that only repeats
 * the call's own `projectId` or `issueTypeId`: the same issue is asked for twice (S05 and S17 of
 * epic #4173: Qwen wrote `project` and `issueType` into every item, and Jira refused all 25). A
 * routing field naming anything else would override the routing and is named in the refusal.
 */
export function withoutRestatedJiraRouting(
  fields: Readonly<Record<string, unknown>>,
  routing: { readonly project: unknown; readonly issuetype: unknown },
): JiraRoutedFields {
  const kept: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(fields)) {
    const routed = routingFieldOf(id);
    if (routed === undefined) kept[id] = value;
    else if (!restatesRouting(value, routing[routed])) return { ok: false, fieldId: id };
  }
  return { ok: true, fields: kept };
}
function itemFields(
  value: unknown,
  parent: JiraDraftParent | null,
  routing: { readonly project: string; readonly issuetype: string },
): Readonly<Record<string, unknown>> | undefined {
  const raw = asRecord(value);
  if (raw === undefined) return undefined;
  const routed = withoutRestatedJiraRouting(raw, routing);
  if (!routed.ok) return undefined;
  const { fields } = routed;
  const summary = fields.summary;
  return (parent !== null && Object.hasOwn(fields, parent.fieldId)) ||
    typeof summary !== "string" ||
    summary.trim().length === 0
    ? undefined
    : fields;
}
const REQUIREMENT_ID_PATTERN = /^[A-Za-z0-9._:/-]+$/u;
/** Up to {@link JIRA_REQUIREMENT_IDS_MAX} plain reference strings; `undefined` when malformed. */
export function parseRequirementIds(value: unknown): readonly string[] | null | undefined {
  if (value === undefined) return null;
  const list = asArray(value);
  if (
    list === undefined ||
    list.length === 0 ||
    list.length > JIRA_REQUIREMENT_IDS_MAX ||
    !list.every(
      (entry) =>
        typeof entry === "string" &&
        entry.length <= JIRA_REQUIREMENT_REFERENCE_CHARS_MAX &&
        REQUIREMENT_ID_PATTERN.test(entry),
    )
  )
    return undefined;
  return list as readonly string[];
}

interface ItemRelations {
  readonly parent: JiraDraftParent | null;
  readonly links: ParsedJiraDraftItem["links"];
  readonly requirementIds: readonly string[] | null;
}

/** Why a draft was refused; the server turns each into one fixed instruction for the model. */
export type JiraDraftProblem =
  | "draft-shape"
  | "items-missing"
  | "item-shape"
  | "item-ref"
  | "item-ids"
  | "item-fields"
  | "item-parent"
  | "item-links"
  | "item-requirements"
  | "ref-duplicate"
  | "ref-self"
  | "ref-unknown"
  | "ref-cycle";
/** `item` is the 1-based position of the offending item, when one item is at fault. */
export interface JiraDraftRefusal {
  readonly ok: false;
  readonly problem: JiraDraftProblem;
  readonly item?: number;
}
export type JiraDraftCheck = { readonly ok: true; readonly draft: JiraDraft } | JiraDraftRefusal;
type Checked<Value> = { readonly ok: true; readonly value: Value } | JiraDraftRefusal;
function refuse(problem: JiraDraftProblem, index?: number): JiraDraftRefusal {
  return { ok: false, problem, ...(index === undefined ? {} : { item: index + 1 }) };
}

function parseRelations(raw: Record<string, unknown>): ItemRelations | JiraDraftProblem {
  const parent = parseParent(raw.parent);
  if (parent === undefined) return "item-parent";
  const links = parseLinks(raw.links);
  if (links === undefined) return "item-links";
  const requirementIds = parseRequirementIds(raw.requirementIds);
  return requirementIds === undefined ? "item-requirements" : { parent, links, requirementIds };
}

function parseItem(value: unknown): ParsedJiraDraftItem | JiraDraftProblem {
  const raw = asRecord(value);
  if (raw === undefined || !onlyKeys(raw, ITEM_KEYS)) return "item-shape";
  const { ref, projectId, issueTypeId } = raw;
  if (!isJiraDraftRef(ref)) return "item-ref";
  if (!numericId(projectId) || !numericId(issueTypeId)) return "item-ids";
  const relations = parseRelations(raw);
  if (typeof relations === "string") return relations;
  const { parent, links, requirementIds } = relations;
  const fields = itemFields(raw.fields, parent, { project: projectId, issuetype: issueTypeId });
  if (fields === undefined) return "item-fields";
  return {
    ref,
    projectId,
    issueTypeId,
    fields,
    links,
    ...(parent === null ? {} : { parent }),
    ...(requirementIds === null ? {} : { requirementIds }),
  };
}

/** Whether one value is a well-formed draft item; relations to other items are judged later. */
export function isJiraDraftItem(value: unknown): boolean {
  return typeof parseItem(value) !== "string";
}
/** The key a relation to a draft item stands for while that item has no key yet. */
export const JIRA_DRAFT_STAND_IN_KEY = "DRAFT-1";
/** One staged item as a run would read it; its real identity needs the whole draft. */
export function jiraDraftStagedItem(value: unknown): JiraDraftItem | undefined {
  const item = parseItem(value);
  if (typeof item === "string") return undefined;
  return {
    ...item,
    identity: `${JIRA_DRAFT_IDENTITY_PREFIX}${"0".repeat(20)}`,
    unlabelledTwin: false,
  };
}
/** Refs that staged items name as parent or link target but no staged item carries yet. */
export function unresolvedJiraDraftRefs(items: readonly unknown[]): readonly string[] {
  const parsed = items
    .map((item) => parseItem(item))
    .filter((item): item is ParsedJiraDraftItem => typeof item !== "string");
  const known = new Set(parsed.map((item) => item.ref));
  const wanted = parsed.flatMap((item) => jiraDraftDependencies(item));
  return [...new Set(wanted.filter((ref) => !known.has(ref)))].sort(compareByCodeUnit);
}
/** The draft items this item cannot be created before. */
export function jiraDraftDependencies(
  item: Pick<ParsedJiraDraftItem, "parent" | "links">,
): readonly string[] {
  const refs = [item.parent?.ref, ...item.links.map((link) => link.ref)];
  return [...new Set(refs.filter((ref): ref is string => ref !== undefined))];
}
/** The first item whose relation names itself or an item the draft does not contain. */
function brokenRelation(items: readonly ParsedJiraDraftItem[]): JiraDraftRefusal | undefined {
  const refs = new Set(items.map((item) => item.ref));
  for (const [index, item] of items.entries()) {
    const dependencies = jiraDraftDependencies(item);
    if (dependencies.includes(item.ref)) return refuse("ref-self", index);
    if (dependencies.some((dependency) => !refs.has(dependency)))
      return refuse("ref-unknown", index);
  }
  return undefined;
}
/** Stable dependency order (Kahn); a refusal for an unknown reference, a self-reference or a cycle. */
function dependencyOrder(
  items: readonly ParsedJiraDraftItem[],
): Checked<readonly ParsedJiraDraftItem[]> {
  const broken = brokenRelation(items);
  if (broken !== undefined) return broken;
  const pending = new Map(items.map((item) => [item.ref, jiraDraftDependencies(item)]));
  const ordered: ParsedJiraDraftItem[] = [];
  const placed = new Set<string>();
  while (ordered.length < items.length) {
    const next = items.find(
      (item) =>
        !placed.has(item.ref) && (pending.get(item.ref) ?? []).every((ref) => placed.has(ref)),
    );
    if (next === undefined) return refuse("ref-cycle");
    placed.add(next.ref);
    ordered.push(next);
  }
  return { ok: true, value: ordered };
}

/** The draft's items parsed in input order, or the first item that is malformed. */
function parseItems(input: readonly unknown[]): Checked<readonly ParsedJiraDraftItem[]> {
  const items: ParsedJiraDraftItem[] = [];
  for (const [index, value] of input.entries()) {
    const item = parseItem(value);
    if (typeof item === "string") return refuse(item, index);
    items.push(item);
  }
  return new Set(items.map((item) => item.ref)).size === items.length
    ? { ok: true, value: items }
    : refuse("ref-duplicate");
}

/** The validated draft in dependency order, or the closed reason it was refused. */
export function checkJiraDraft(args: Readonly<Record<string, unknown>>): JiraDraftCheck {
  if (!onlyKeys(args, new Set(["items"]))) return refuse("draft-shape");
  const input = asArray(args.items);
  if (input === undefined || input.length === 0) return refuse("items-missing");
  const parsed = parseItems(input);
  if (!parsed.ok) return parsed;
  const ordered = dependencyOrder(parsed.value);
  return ordered.ok ? { ok: true, draft: { items: withIdentities(ordered.value) } } : ordered;
}
/** Validated draft in dependency order, or undefined for any malformed or cyclic input. */
export function parseJiraDraft(args: Readonly<Record<string, unknown>>): JiraDraft | undefined {
  const checked = checkJiraDraft(args);
  return checked.ok ? checked.draft : undefined;
}

/** The human's deselection, extended to every item that depends on a deselected one. */
export function excludedJiraDraftRefs(
  draft: JiraDraft,
  deselected: readonly string[],
): ReadonlySet<string> {
  const refs = new Set(draft.items.map((item) => item.ref));
  const excluded = new Set(deselected.filter((ref) => refs.has(ref)));
  for (const item of draft.items)
    if (jiraDraftDependencies(item).some((ref) => excluded.has(ref))) excluded.add(item.ref);
  return excluded;
}

function normalizedSummary(fields: Readonly<Record<string, unknown>>): string {
  const summary = fields.summary;
  return typeof summary === "string" ? summary.trim().replace(/\s+/gu, " ") : "";
}
/** A relation is what it points at: an existing issue's key, or the identity of a draft item. */
function relationScope(related: JiraDraftTarget, identities: ReadonlyMap<string, string>): string {
  return related.issueKey === undefined
    ? `item:${identities.get(related.ref ?? "") ?? ""}`
    : `issue:${related.issueKey}`;
}
function identitySignature(
  item: ParsedJiraDraftItem,
  identities: ReadonlyMap<string, string>,
  description: string,
): string {
  return canonicalise({
    ...(description.length === 0 ? {} : { description }),
    projectId: item.projectId,
    issueTypeId: item.issueTypeId,
    summary: normalizedSummary(item.fields),
    parent:
      item.parent === undefined
        ? null
        : { fieldId: item.parent.fieldId, scope: relationScope(item.parent, identities) },
    links: item.links
      .map((link) =>
        canonicalise({
          type: link.type,
          direction: link.direction,
          scope: relationScope(link, identities),
        }),
      )
      .sort(compareByCodeUnit),
  });
}
function draftDescription(item: ParsedJiraDraftItem): string {
  return projectJiraDescriptionInput(item.fields.description)?.text.replaceAll("\r\n", "\n") ?? "";
}

function identityLabel(signature: string, occurrence: number): string {
  const digest = sha256Hex(occurrence === 0 ? signature : canonicalise({ signature, occurrence }));
  return `${JIRA_DRAFT_IDENTITY_PREFIX}${digest.slice(0, 20)}`;
}

function nextOccurrence(occurrences: Map<string, number>, group: string): number {
  const occurrence = occurrences.get(group) ?? 0;
  occurrences.set(group, occurrence + 1);
  return occurrence;
}

/** Dependency order makes parent and link identities independent of the draft-local refs. */
function identityMap(
  ordered: readonly ParsedJiraDraftItem[],
  describe: (item: ParsedJiraDraftItem) => string,
  positions?: Map<string, number>,
): ReadonlyMap<string, string> {
  const identities = new Map<string, string>();
  const occurrences = new Map<string, number>();
  for (const item of ordered) {
    const signature = identitySignature(item, identities, describe(item));
    const occurrence = nextOccurrence(occurrences, signature);
    positions?.set(item.ref, occurrence);
    identities.set(item.ref, identityLabel(signature, occurrence));
  }
  return identities;
}

/** Only identical work depends on occurrence. Keep earlier labels readable across upgrades. */
function withIdentities(ordered: readonly ParsedJiraDraftItem[]): readonly JiraDraftItem[] {
  const positions = new Map<string, number>();
  const identities = identityMap(ordered, draftDescription, positions);
  const previous = identityMap(ordered, () => "");
  const slots = new Map<string, Set<string>>();
  const identified = ordered.map((item) => {
    const identity = identities.get(item.ref);
    const previousIdentity = previous.get(item.ref);
    if (identity === undefined || previousIdentity === undefined)
      throw new Error("Missing draft identity");
    const occurrence = positions.get(item.ref) ?? 0;
    const signature = identitySignature(item, identities, draftDescription(item));
    const historicalSlots = slots.get(signature) ?? new Set<string>();
    historicalSlots.add(previousIdentity);
    slots.set(signature, historicalSlots);
    return {
      ...item,
      historicalSlots,
      identity,
      ...(previousIdentity === identity ? {} : { previousIdentity }),
      ...(occurrence === 0 ? {} : { occurrence }),
    };
  });
  const searchable = identified.map((item) => unlabelledSignature(item, identities));
  const counts = new Map<string, number>();
  for (const signature of searchable) counts.set(signature, (counts.get(signature) ?? 0) + 1);
  return identified.map((item, index) => ({
    ...item,
    unlabelledTwin: (counts.get(searchable[index] ?? "") ?? 0) > 1,
  }));
}
/** What an unlabelled identity search can tell apart: links and order are invisible to it. */
function unlabelledSignature(
  item: ParsedJiraDraftItem,
  identities: ReadonlyMap<string, string>,
): string {
  return canonicalise({
    projectId: item.projectId,
    issueTypeId: item.issueTypeId,
    summary: normalizedSummary(item.fields),
    parent: item.parent === undefined ? null : relationScope(item.parent, identities),
  });
}
export function jiraDraftIdentity(item: JiraDraftItem): string {
  return item.identity;
}

/** The key of an issue a relation names; a draft item's key is known once it exists. */
function relatedKey(
  related: JiraDraftTarget,
  keys: ReadonlyMap<string, string>,
): string | undefined {
  return related.issueKey ?? (related.ref === undefined ? undefined : keys.get(related.ref));
}
/** The key the item's parent has, or undefined without a parent or while the parent has no key. */
export function jiraDraftParentKey(
  item: JiraDraftItem,
  keys: ReadonlyMap<string, string>,
): string | undefined {
  return item.parent === undefined ? undefined : relatedKey(item.parent, keys);
}

/** Relations resolved to issue keys; undefined while a referenced item has no key. */
export function resolveJiraDraftItem(
  item: JiraDraftItem,
  keys: ReadonlyMap<string, string>,
): CatalogJsonObject | undefined {
  const parentKey = jiraDraftParentKey(item, keys);
  const links = item.links.map((link) => ({
    type: link.type,
    direction: link.direction,
    issueKey: relatedKey(link, keys),
  }));
  if (
    (item.parent !== undefined && parentKey === undefined) ||
    links.some((link) => !link.issueKey)
  )
    return undefined;
  return {
    projectId: item.projectId,
    issueTypeId: item.issueTypeId,
    fields: {
      ...item.fields,
      ...(item.parent === undefined ? {} : { [item.parent.fieldId]: parentKey }),
    },
    ...(links.length === 0 ? {} : { links }),
  } as CatalogJsonObject;
}

function labelsWritable(metadata: readonly JiraFieldMetadata[]): boolean {
  return metadata.some((field) => field.id === "labels" && field.operations.includes("set"));
}
/** The versioned digest is sufficient by itself when the field has only one slot. */
function primaryMarker(item: JiraDraftItem): string {
  return item.identity.replace(JIRA_DRAFT_IDENTITY_PREFIX, DESCRIPTION_IDENTITY_PREFIX);
}

/** The item's fields with its identity label added, when the create screen offers labels. */
export function withJiraDraftIdentity(
  fields: Readonly<Record<string, unknown>>,
  metadata: readonly JiraFieldMetadata[],
  item: JiraDraftItem,
): Readonly<Record<string, unknown>> {
  if (!labelsWritable(metadata)) return fields;
  // A malformed value stays as given so field validation refuses it; replacing it would send the
  // issue without the labels the caller asked for.
  if (fields.labels !== undefined && !Array.isArray(fields.labels)) return fields;
  const labels = (fields.labels ?? []) as readonly unknown[];
  const marker = primaryMarker(item);
  const compatibility =
    item.previousIdentity === undefined ? [item.identity] : [item.identity, item.previousIdentity];
  const required = labels.includes(marker) ? [] : [marker];
  const extra = compatibility.filter((label) => !labels.includes(label));
  // Keep the versioned identity even when no compatibility aliases fit. Field
  // validation still decides whether all user, trace and required labels fit.
  const available = JIRA_METADATA_MAX_VALUES - labels.length - required.length;
  return {
    ...fields,
    labels: [...labels, ...(extra.length <= available ? extra : []), ...required],
  };
}

const JQL_BACKSLASH = String.raw`\\`;
const JQL_QUOTE = String.raw`\"`;
function jqlString(value: string): string {
  return `"${value.replaceAll("\\", JQL_BACKSLASH).replaceAll('"', JQL_QUOTE)}"`;
}
function identityQuery(item: JiraDraftItem, label: string | undefined): string {
  const scope = `project = ${item.projectId} AND issuetype = ${item.issueTypeId}`;
  if (label === item.identity)
    return `${scope} AND (labels = ${jqlString(label)} OR labels = ${jqlString(primaryMarker(item))})`;
  if (label !== undefined) return `${scope} AND labels = ${jqlString(label)}`;
  // Without a labels field the exact summary is the identity; Jira's text match is only a filter.
  const phrase = '"' + normalizedSummary(item.fields) + '"';
  return `${scope} AND summary ~ ${jqlString(phrase)}`;
}
function searchCandidates(
  request: JiraMutationRequest,
  item: JiraDraftItem,
  label: string | undefined,
  includeLabels = false,
): Promise<Candidates> {
  const fields = ["summary", "description"];
  if (label !== undefined || includeLabels) fields.push("labels");
  if (includeLabels) fields.push("issuelinks");
  if (item.parent !== undefined) fields.push(item.parent.fieldId);
  return collectCandidates(
    request,
    new URLSearchParams({
      jql: identityQuery(item, label),
      fields: fields.join(","),
      maxResults: String(JIRA_DRAFT_SEARCH_PAGE_SIZE),
    }),
    0,
    [],
  );
}
function issueKeyOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const key = asRecord(value)?.key;
  return typeof key === "string" ? key : undefined;
}
function sameIssueScope(
  fields: Readonly<Record<string, unknown>>,
  item: JiraDraftItem,
  parentKey: string | undefined,
): boolean {
  if (normalizedSummary(fields) !== normalizedSummary(item.fields)) return false;
  return (
    item.parent === undefined ||
    (parentKey !== undefined && issueKeyOf(fields[item.parent.fieldId]) === parentKey)
  );
}
interface FoundIssue {
  readonly key: string;
  readonly id: string;
}
/** A search candidate whose required identity (key and numeric id) was validated. */
interface Candidate extends FoundIssue {
  readonly fields: Readonly<Record<string, unknown>>;
}
function candidateOf(value: unknown): Candidate | undefined {
  const issue = asRecord(value);
  const key = issue?.key;
  const id = issue?.id;
  if (!isSafeAtlassianIdentifier(key) || !numericId(id)) return undefined;
  return { key, id, fields: asRecord(issue?.fields) ?? {} };
}
/** Every candidate of a page with its identity, or undefined while any one of them lacks it. */
function candidatesOf(issues: readonly unknown[]): readonly Candidate[] | undefined {
  const candidates = issues.map(candidateOf);
  return candidates.every((candidate) => candidate !== undefined) ? candidates : undefined;
}
/** A search hit alone cannot establish which work the issue holds. */
function matchesStoredWork(
  candidate: Candidate,
  item: JiraDraftItem,
  parentKey: string | undefined,
): boolean {
  const { fields } = candidate;
  if (!sameIssueScope(fields, item, parentKey)) return false;
  const stored = fields.description ?? "";
  if (typeof stored !== "string") return false;
  const text = stored.replaceAll("\r\n", "\n");
  return matchesTracedDescription(text, draftDescription(item));
}

/** Candidates are read in pages of this size, up to the page ceiling below (500 candidates). */
export const JIRA_DRAFT_SEARCH_PAGE_SIZE = 50;
export const JIRA_DRAFT_SEARCH_PAGES_MAX = 10;
type Candidates =
  | { readonly ok: true; readonly candidates: readonly Candidate[] }
  | {
      readonly ok: false;
      readonly attempt: JiraMutationAttempt;
      readonly firstPageUnavailable: boolean;
    };
function refusedSearch(
  reason: AtlassianConnectorWriteFailureReason,
  firstPage = false,
): Candidates {
  return {
    ok: false,
    attempt: { ok: false, reason },
    firstPageUnavailable: firstPage && reason === "unavailable",
  };
}
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
interface SearchPage {
  /** The candidate count the page states, or null when it states none. */
  readonly total: number | null;
  readonly size: number;
}
function pageSize(value: unknown): number | undefined {
  const size = value === undefined ? JIRA_DRAFT_SEARCH_PAGE_SIZE : count(value);
  return size === 0 ? undefined : size;
}
function pageTotal(value: unknown): number | null | undefined {
  return value === undefined ? null : count(value);
}
function consistentPage(
  startAt: number,
  served: number,
  size: number,
  total: number | null,
): boolean {
  if (served > size) return false;
  if (total === null) return true;
  // A page that ends before the total is reached must have served something, or the search stalls.
  return startAt + served <= total && (served > 0 || startAt >= total);
}
/**
 * The page's own statement of where it starts, how large a page Jira honours and how many
 * candidates exist, or undefined when that statement is missing, malformed or contradicts the
 * request or the page it came with. Such a page proves nothing about absence.
 */
function readSearchPage(
  body: Readonly<Record<string, unknown>> | undefined,
  startAt: number,
  served: number,
  expectedTotal?: number | null,
): SearchPage | undefined {
  const size = pageSize(body?.maxResults);
  const total = pageTotal(body?.total);
  if (expectedTotal !== undefined && expectedTotal !== total) return undefined;
  if (body?.startAt !== startAt || size === undefined || total === undefined) return undefined;
  return consistentPage(startAt, served, size, total)
    ? { total, size: Math.min(size, JIRA_DRAFT_SEARCH_PAGE_SIZE) }
    : undefined;
}
/** Where the next page starts, or undefined once the search is complete. */
function nextPageStart(page: SearchPage, startAt: number, served: number): number | undefined {
  if (served === 0) return undefined;
  const reached = startAt + served;
  // Without a total, a page shorter than the size Jira honours is the last one.
  if (page.total === null) return served < page.size ? undefined : reached;
  return reached < page.total ? reached : undefined;
}
/**
 * Every candidate of the search, page by page. A search that cannot be completed within the page
 * ceiling, or whose pages contradict themselves, is refused: deciding an item is absent from part
 * of the candidates would create a duplicate of an issue on a page that was never read.
 */
async function collectCandidates(
  request: JiraMutationRequest,
  base: URLSearchParams,
  startAt: number,
  collected: readonly Candidate[],
  expectedTotal?: number | null,
): Promise<Candidates> {
  const params = new URLSearchParams(base);
  params.set("startAt", String(startAt));
  const response = await request(`search?${params.toString()}`, "GET");
  if (!response.ok)
    return refusedSearch(response.reason, startAt === 0 && response.httpStatus === undefined);
  const issues = asArray(response.body?.issues);
  if (issues === undefined) return refusedSearch("malformed-payload");
  const page = readSearchPage(response.body, startAt, issues.length, expectedTotal);
  const candidates = candidatesOf(issues);
  if (page === undefined || candidates === undefined) return refusedSearch("malformed-payload");

  const all = [...collected, ...candidates];
  const next = nextPageStart(page, startAt, issues.length);
  if (next === undefined) return { ok: true, candidates: all };
  if (next >= JIRA_DRAFT_SEARCH_PAGES_MAX * JIRA_DRAFT_SEARCH_PAGE_SIZE)
    return refusedSearch("bounds-exceeded");
  return collectCandidates(request, base, next, all, page.total);
}

// Merging twins would create one issue where the draft asked for two, and a rerun could not tell
// which existing issue is which; refusing before anything is sent keeps both outcomes honest.
const UNLABELLED_TWIN: JiraMutationAttempt = {
  ok: false,
  reason: "conflict",
  detail: {
    messages: [
      "This create screen offers no labels field, so items with the same summary and parent cannot be told apart. Give each item a distinct summary.",
    ],
  },
};
export type JiraDraftReconciliation =
  | { readonly kind: "absent" }
  | { readonly kind: "existing"; readonly attempt: JiraMutationAttempt }
  | {
      readonly kind: "refused";
      readonly attempt: JiraMutationAttempt;
      readonly initialLookupUnavailable?: boolean;
    };
function reconcileCandidates(
  candidates: readonly Candidate[],
  item: JiraDraftItem,
  parentKey: string | undefined,
  labelled: boolean,
): JiraDraftReconciliation {
  const found = !labelled
    ? candidates.filter(({ fields }) => sameIssueScope(fields, item, parentKey))
    : candidates;
  const issue = found[0];
  if (issue === undefined) return { kind: "absent" };
  if (found.length > 1 || !matchesStoredWork(issue, item, parentKey))
    return { kind: "refused", attempt: { ok: false, reason: "conflict" } };
  return {
    kind: "existing",
    attempt: { ok: true, receipt: { issueKey: issue.key, issueId: issue.id } },
  };
}

/** Legacy labels grouped different descriptions and sometimes different parents. Only
 * positively distinct work may be ignored. Incomplete evidence remains a conflict. */
function differentLegacyWork(
  candidate: Candidate,
  item: JiraDraftItem,
  parentKey: string | undefined,
): boolean {
  const { fields } = candidate;
  if (normalizedSummary(fields) !== normalizedSummary(item.fields)) return false;
  if (item.parent !== undefined) {
    const parent = issueKeyOf(fields[item.parent.fieldId]);
    if (parent === undefined || parentKey === undefined) return false;
    if (parent !== parentKey) return true;
  }
  return (
    (fields.description === null || typeof fields.description === "string") &&
    !matchesStoredWork(candidate, item, parentKey)
  );
}

function distinctWork(
  candidate: Candidate,
  item: JiraDraftItem,
  parentKey: string | undefined,
): boolean {
  const labels = candidate.fields.labels;
  if (!Array.isArray(labels)) return false;
  const markers = labels.filter(
    (label): label is string =>
      typeof label === "string" && /^keiko-draft-v2-[0-9a-f]{20}$/u.test(label),
  );
  const first = markers[0];
  if (first === undefined) return differentLegacyWork(candidate, item, parentKey);
  const primary = first.replace(DESCRIPTION_IDENTITY_PREFIX, JIRA_DRAFT_IDENTITY_PREFIX);
  return markers.length === 1 && primary !== item.identity && labels.includes(primary);
}

/** Read each applicable generation completely. A shared key is one hit, two matching
 * keys are ambiguous even when one was written before description-aware identities. */
async function labelledCandidates(
  request: JiraMutationRequest,
  item: JiraDraftItem,
): Promise<Candidates> {
  const primary = await searchCandidates(request, item, item.identity);
  if (!primary.ok || item.previousIdentity === undefined) return primary;
  const previous = await searchCandidates(request, item, item.previousIdentity);
  if (!previous.ok) return { ...previous, firstPageUnavailable: false };
  const additional = previous.candidates.filter(
    (issue) => !primary.candidates.some(({ key, id }) => key === issue.key && id === issue.id),
  );
  return { ok: true, candidates: [...primary.candidates, ...additional] };
}

/** Unversioned digests need a scope check before they can identify historical work. */
function legacyLabels(fields: Readonly<Record<string, unknown>>): string[] {
  const labels = asArray(fields.labels) ?? [];
  if (
    labels.some(
      (label) => typeof label === "string" && label.startsWith(DESCRIPTION_IDENTITY_PREFIX),
    )
  )
    return [];
  return labels.filter(
    (label): label is string =>
      typeof label === "string" && /^keiko-draft-[0-9a-f]{20}$/u.test(label),
  );
}

/** The previous writer identified relations through the linked item's original label.
 * Read it from the resolved issue, independent of the current selection or order. */
async function legacyRelations(
  request: JiraMutationRequest,
  refs: readonly string[],
  keys: ReadonlyMap<string, string>,
  identities = new Map<string, string>(),
): Promise<ReadonlyMap<string, string> | undefined> {
  const [ref, ...rest] = refs;
  if (ref === undefined) return identities;
  const key = keys.get(ref);
  if (!isSafeAtlassianIdentifier(key)) return undefined;
  const response = await request(`issue/${encodeURIComponent(key)}?fields=labels`, "GET");
  if (!response.ok || response.body?.key !== key) return undefined;
  const labels = legacyLabels(asRecord(response.body.fields) ?? {});
  if (labels.length !== 1 || labels[0] === undefined) return undefined;
  return legacyRelations(request, rest, keys, identities.set(ref, labels[0]));
}

/** Number only historical positions occupied by this exact work. An earlier
 * differently described sibling must not shift a retry of two identical items. */
function legacyOccurrence(
  item: JiraDraftItem,
  eligible: readonly Candidate[],
  relations: ReadonlyMap<string, string>,
): readonly Candidate[] {
  const positions = new Map<string, Candidate[]>();
  for (const candidate of eligible) {
    for (const label of legacyLabels(candidate.fields)) {
      const group = positions.get(label) ?? [];
      group.push(candidate);
      positions.set(label, group);
    }
  }
  const signature = identitySignature(item, relations, "");
  const limit = JIRA_DRAFT_SEARCH_PAGES_MAX * JIRA_DRAFT_SEARCH_PAGE_SIZE;
  let rank = 0;
  for (let index = 0; index < limit; index++) {
    const group = positions.get(identityLabel(signature, index));
    if (group === undefined) continue;
    if (rank === (item.occurrence ?? 0)) {
      // A label still claimed by another identical item may represent a deselection.
      if (item.historicalSlots?.has(identityLabel(signature, index))) return [];
      return group;
    }
    rank++;
  }
  return [];
}

/** Convert only complete Jira links. A changed link on its own cannot prove
 * a different approval, so also verify the original label against that scope. */
function storedLink(value: unknown): unknown {
  const link = asRecord(value);
  if (!link || (link.inwardIssue === undefined) === (link.outwardIssue === undefined))
    return undefined;
  return {
    type: asRecord(link.type)?.name,
    direction: link.inwardIssue === undefined ? "outward" : "inward",
    issueKey: issueKeyOf(link.outwardIssue ?? link.inwardIssue),
  };
}
function matchesScopeDigest(labels: readonly string[], signature: string): boolean {
  const limit = JIRA_DRAFT_SEARCH_PAGES_MAX * JIRA_DRAFT_SEARCH_PAGE_SIZE;
  for (let index = 0; index < limit; index++) {
    if (labels.includes(identityLabel(signature, index))) return true;
  }
  return false;
}

function otherLinkScope(
  candidate: Candidate,
  item: JiraDraftItem,
  relations: ReadonlyMap<string, string>,
): boolean {
  const raw = asArray(candidate.fields.issuelinks);
  if (raw === undefined || raw.length > JIRA_ISSUE_LINKS_MAX) return false;
  const links = parseJiraIssueLinks(raw.map(storedLink));
  if (links?.length !== raw.length) return false;
  const stored = { ...item, links };
  const signature = identitySignature(stored, relations, "");
  if (signature === identitySignature(item, relations, "")) return false;
  const labels = legacyLabels(candidate.fields);
  if (matchesScopeDigest(labels, signature)) return true;
  // A bare digest can also include the description. Verify it only against
  // the exact submitted text, with the same resolved parent and stored links.
  const description = draftDescription(item);
  return (
    description !== "" &&
    matchesScopeDigest(labels, identitySignature(stored, relations, description))
  );
}

function legacySelection(
  item: JiraDraftItem,
  eligible: readonly Candidate[],
  direct: readonly Candidate[],
  relations: ReadonlyMap<string, string>,
  assigned: ReadonlySet<string>,
): readonly Candidate[] | undefined {
  const scoped = eligible.filter(
    (issue) => direct.includes(issue) || !otherLinkScope(issue, item, relations),
  );
  const exact = scoped.filter((issue) => direct.includes(issue));
  const selected = exact.length > 0 ? exact : legacyOccurrence(item, scoped, relations);
  const available = (issue: Candidate): boolean => !assigned.has(issue.key);
  const matches = selected.filter(available);
  if (matches.length === 0 && scoped.some(available)) return undefined;
  return matches;
}

/** A subset can omit items that gave an earlier approval its position. Search
 * by scope and verify the historical signature even on a current hit, so a
 * second key from a different generation remains an explicit conflict. */
async function recoverLegacySelection(
  request: JiraMutationRequest,
  item: JiraDraftItem,
  parentKey: string | undefined,
  keys: ReadonlyMap<string, string>,
  direct: readonly Candidate[],
): Promise<JiraDraftReconciliation> {
  const current = direct.filter(({ fields }) => {
    const labels = legacyLabels(fields);
    return labels.length === 0 || (draftDescription(item) !== "" && labels.includes(item.identity));
  });
  const found = await searchCandidates(request, item, undefined, true);
  if (!found.ok) return { kind: "refused", attempt: found.attempt };
  const additional = found.candidates.filter(
    (issue) => !direct.some(({ key, id }) => key === issue.key && id === issue.id),
  );
  const eligible = [...direct, ...additional].filter(
    (candidate) =>
      !current.includes(candidate) &&
      legacyLabels(candidate.fields).length > 0 &&
      normalizedSummary(candidate.fields) === normalizedSummary(item.fields) &&
      !differentLegacyWork(candidate, item, parentKey),
  );
  if (eligible.length === 0) return reconcileCandidates(current, item, parentKey, true);
  const conflict = { kind: "refused", attempt: { ok: false, reason: "conflict" } } as const;
  if (eligible.some(({ fields }) => legacyLabels(fields).length > 1)) return conflict;
  const assigned = new Set(keys.values());
  // An exact hit already binds its relation identity. Check the actual parent
  // key below. A parent without a labels field need not supply a label.
  if (eligible.every((issue) => direct.includes(issue))) {
    if (eligible.some((issue) => assigned.has(issue.key))) return conflict;
    return reconcileCandidates([...current, ...eligible], item, parentKey, true);
  }
  const relations = await legacyRelations(request, jiraDraftDependencies(item), keys);
  if (relations === undefined) return conflict;
  const matches = legacySelection(item, eligible, direct, relations, assigned);
  if (matches === undefined) return conflict;
  return reconcileCandidates([...current, ...matches], item, parentKey, true);
}

/** Find exactly one matching issue before a draft, single or bulk create or recovery. */
export async function reconcileJiraDraftItem(
  request: JiraMutationRequest,
  item: JiraDraftItem,
  metadata: readonly JiraFieldMetadata[],
  parentKey: string | undefined,
  keys: ReadonlyMap<string, string> = new Map(),
): Promise<JiraDraftReconciliation> {
  if (!labelsWritable(metadata)) return searchBySummary(request, item, parentKey);
  const found = await labelledCandidates(request, item);
  if (!found.ok)
    return {
      kind: "refused",
      attempt: found.attempt,
      initialLookupUnavailable: found.firstPageUnavailable,
    };
  const matches = found.candidates.filter((issue) => !distinctWork(issue, item, parentKey));
  if (
    matches.some(
      ({ fields }) =>
        !Array.isArray(fields.labels) ||
        normalizedSummary(fields) !== normalizedSummary(item.fields),
    )
  )
    return reconcileCandidates(matches, item, parentKey, true);
  return recoverLegacySelection(request, item, parentKey, keys, matches);
}

async function searchBySummary(
  request: JiraMutationRequest,
  item: JiraDraftItem,
  parentKey: string | undefined,
): Promise<JiraDraftReconciliation> {
  if (item.unlabelledTwin) return { kind: "refused", attempt: UNLABELLED_TWIN };
  if (item.parent !== undefined && parentKey === undefined) return { kind: "absent" };
  const found = await searchCandidates(request, item, undefined);
  return found.ok
    ? reconcileCandidates(found.candidates, item, parentKey, false)
    : { kind: "refused", attempt: found.attempt };
}
