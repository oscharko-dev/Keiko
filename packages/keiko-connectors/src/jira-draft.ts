// Backlog drafts (#4178, Epic #4173): many related issues proposed together, approved once and
// created in dependency order. This module owns only Jira behavior — parsing, ordering, the
// human's deselection, each item's draft identity and the reconcile-then-create step. Durability,
// approval and authority stay server-owned: every item runs as its own journaled `jira.create`.

import {
  JIRA_FIELD_ID_PATTERN,
  JIRA_IDENTITY_CONFLICT_KEYS_MAX,
  JIRA_REQUIREMENT_REFERENCE_CHARS_MAX,
  isJiraDraftRef,
  projectJiraDescriptionInput,
  isSafeAtlassianIdentifier,
  type AtlassianConnectorWriteFailureReason,
  type JiraFieldMetadata,
  type JiraMutationAttempt,
  JIRA_REQUIREMENT_LABEL_PREFIX,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { JIRA_METADATA_MAX_VALUES } from "./jira-field-metadata.js";
import {
  compareJiraTraceSources,
  descriptionWithoutFooter,
  declaredJiraTraceSource,
  jiraDocumentScope,
  jiraTraceSource,
  matchesTracedDescription,
  type JiraTraceRequest,
  type JiraTraceSource,
  type JiraTraceSourceComparison,
  isGeneratedRequirementId,
} from "./jira-requirement-trace.js";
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
  /** Issues of the same title the person has said are other work; approval of the draft binds it. */
  readonly distinctFrom?: readonly string[];
}
export interface JiraDraftItem extends ParsedJiraDraftItem {
  /** The deterministic label this item leaves on its issue; see `withIdentities`. */
  readonly identity: string;
  /** A pre-description label can be reused only after checking the stored work. */
  readonly previousIdentity?: string;
  /** Occurrence among identical items of the same source, independent of other descriptions. */
  readonly occurrence?: number;
  /** Current labels in identical sibling order, retained even for deselected items. */
  readonly currentSlots?: ReadonlySet<string>;
  /** Exact historical labels claimed by this draft's identical siblings, before exclusions. */
  readonly historicalSlots?: ReadonlySet<string>;
  /**
   * Another item of the same draft has the same project, issue type, summary, parent and
   * description. Without a labels field that is all Jira can be compared by, so the two cannot be
   * told apart.
   */
  readonly unlabelledTwin: boolean;
  /** The draft holds identical work for the same declared requirements more than once. */
  readonly sourceTwin: boolean;
  /** The validated source requirements of this item, once its trace is resolved. */
  readonly source?: JiraTraceSource;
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
  "distinctFrom",
]);
/** Jira's create screens carry `labels` by default; the identity label is Keiko's own. */
export const JIRA_DRAFT_IDENTITY_PREFIX = "keiko-draft-";
const PRIOR_POSITION_PREFIX = `${JIRA_DRAFT_IDENTITY_PREFIX}prior-`;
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
  return Object.hasOwn(fields, "parent") ||
    (parent !== null && Object.hasOwn(fields, parent.fieldId)) ||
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

export function parseDistinctFrom(value: unknown): readonly string[] | null | undefined {
  if (value === undefined) return null;
  const list = asArray(value);
  const usable =
    list !== undefined &&
    list.length > 0 &&
    list.length <= JIRA_DISTINCT_FROM_MAX &&
    list.every((entry) => typeof entry === "string" && isSafeAtlassianIdentifier(entry));
  return usable ? list : undefined;
}

interface ItemRelations {
  readonly parent: JiraDraftParent | null;
  readonly links: ParsedJiraDraftItem["links"];
  readonly requirementIds: readonly string[] | null;
  readonly distinctFrom: readonly string[] | null;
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
  if (requirementIds === undefined) return "item-requirements";
  const distinctFrom = parseDistinctFrom(raw.distinctFrom);
  return distinctFrom === undefined
    ? "item-shape"
    : { parent, links, requirementIds, distinctFrom };
}

/** A list the item left out stays out, so it never enters the draft digest. */
function declared<Key extends "requirementIds" | "distinctFrom">(
  key: Key,
  list: readonly string[] | null,
): Partial<Record<Key, readonly string[]>> {
  return list === null ? {} : ({ [key]: list } as Partial<Record<Key, readonly string[]>>);
}

function parseItem(value: unknown): ParsedJiraDraftItem | JiraDraftProblem {
  const raw = asRecord(value);
  if (raw === undefined || !onlyKeys(raw, ITEM_KEYS)) return "item-shape";
  const { ref, projectId, issueTypeId } = raw;
  if (!isJiraDraftRef(ref)) return "item-ref";
  if (!numericId(projectId) || !numericId(issueTypeId)) return "item-ids";
  const relations = parseRelations(raw);
  if (typeof relations === "string") return relations;
  const { parent, links, requirementIds, distinctFrom } = relations;
  const fields = itemFields(raw.fields, parent, { project: projectId, issuetype: issueTypeId });
  if (fields === undefined) return "item-fields";
  return {
    ref,
    projectId,
    issueTypeId,
    fields,
    links,
    ...(parent === null ? {} : { parent }),
    ...declared("requirementIds", requirementIds),
    ...declared("distinctFrom", distinctFrom),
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
    sourceTwin: false,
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

/** How one item spells each requirement it names: with its document, without it, or both ways. */
function spellings(item: ParsedJiraDraftItem): ReadonlyMap<string, string> {
  const forms = new Map<string, Set<string>>();
  for (const written of item.requirementIds ?? []) {
    const id = written.trim();
    const document = jiraDocumentScope(id);
    const bare = document === undefined ? undefined : id.slice(document.length + 1);
    const name = bare ?? id;
    forms.set(name, (forms.get(name) ?? new Set()).add(bare === undefined ? "bare" : "scoped"));
  }
  return new Map(
    [...forms].map(([name, form]) => [name, [...form].sort(compareByCodeUnit).join()]),
  );
}

/** What an item says apart from its requirements; its parent is the very item or issue it names. */
function writtenWork(item: ParsedJiraDraftItem): string {
  return canonicalise({
    projectId: item.projectId,
    issueTypeId: item.issueTypeId,
    summary: normalizedSummary(item.fields),
    parent: item.parent?.ref ?? item.parent?.issueKey ?? null,
    description: comparableText(draftDescription(item)),
  });
}

/**
 * The first item that writes a requirement the other way than an item that reads like it: with its
 * document on one and without on the other. Which of them an issue belongs to could then not be
 * told apart, so no such draft is written.
 */
function mixedSpelling(items: readonly ParsedJiraDraftItem[]): number {
  const seen = new Map<string, string>();
  return items.findIndex((item) => {
    const work = writtenWork(item);
    return [...spellings(item)].some(([name, form]) => {
      const key = canonicalise({ work, name });
      const earlier = seen.get(key);
      seen.set(key, form);
      return earlier !== undefined && earlier !== form;
    });
  });
}

/** The validated draft in dependency order, or the closed reason it was refused. */
export function checkJiraDraft(args: Readonly<Record<string, unknown>>): JiraDraftCheck {
  if (!onlyKeys(args, new Set(["items"]))) return refuse("draft-shape");
  const input = asArray(args.items);
  if (input === undefined || input.length === 0) return refuse("items-missing");
  const parsed = parseItems(input);
  if (!parsed.ok) return parsed;
  const mixed = mixedSpelling(parsed.value);
  if (mixed >= 0) return refuse("item-requirements", mixed);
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
/** What a person reads: without Keiko's own trace block and without layout differences. */
function comparableText(text: string): string {
  return descriptionWithoutFooter(text).trim().replace(/\s+/gu, " ");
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
): ReadonlyMap<string, string> {
  const identities = new Map<string, string>();
  const occurrences = new Map<string, number>();
  for (const item of ordered) {
    const signature = identitySignature(item, identities, describe(item));
    const occurrence = nextOccurrence(occurrences, signature);
    identities.set(item.ref, identityLabel(signature, occurrence));
  }
  return identities;
}

/** Items that name other requirements are no siblings, however alike they read. */
function siblingScope(signature: string, item: ParsedJiraDraftItem): string {
  const requirementIds = [...new Set(item.requirementIds)].sort(compareByCodeUnit);
  return canonicalise({ signature, requirementIds });
}

/**
 * Only identical work depends on occurrence. Keep earlier labels readable across upgrades. The
 * label counts every identical item of the draft; the position a recovery looks for counts only
 * the siblings of the same source, because issues of another source are never candidates.
 */
function withIdentities(ordered: readonly ParsedJiraDraftItem[]): readonly JiraDraftItem[] {
  const occurrences = new Map<string, number>();
  const identities = identityMap(ordered, draftDescription);
  const previous = identityMap(ordered, () => "");
  const slots = new Map<string, { current: Set<string>; historical: Set<string> }>();
  const identified = ordered.map((item) => {
    const identity = identities.get(item.ref);
    const previousIdentity = previous.get(item.ref);
    if (identity === undefined || previousIdentity === undefined)
      throw new Error("Missing draft identity");
    const signature = siblingScope(
      identitySignature(item, identities, draftDescription(item)),
      item,
    );
    const occurrence = nextOccurrence(occurrences, signature);
    const group = slots.get(signature) ?? {
      current: new Set<string>(),
      historical: new Set<string>(),
    };
    group.current.add(identity);
    group.historical.add(previousIdentity);
    slots.set(signature, group);
    return {
      ...item,
      currentSlots: group.current,
      historicalSlots: group.historical,
      identity,
      ...(previousIdentity === identity ? {} : { previousIdentity }),
      ...(occurrence === 0 ? {} : { occurrence }),
    };
  });
  const searchable = identified.map((item) => unlabelledSignature(item, identities));
  const unlabelled = repeated(searchable);
  const sourceTwins = repeated(
    identified.map((item, index) => siblingScope(searchable[index] ?? "", item)),
  );
  return identified.map((item, index) => ({
    ...item,
    unlabelledTwin: unlabelled[index] === true,
    sourceTwin: sourceTwins[index] === true,
  }));
}
/** Which entries occur more than once. */
function repeated(signatures: readonly string[]): readonly boolean[] {
  const counts = new Map<string, number>();
  for (const signature of signatures) counts.set(signature, (counts.get(signature) ?? 0) + 1);
  return signatures.map((signature) => (counts.get(signature) ?? 0) > 1);
}
/** What an unlabelled reconciliation can tell apart: links and order are invisible to it. */
function unlabelledSignature(
  item: ParsedJiraDraftItem,
  identities: ReadonlyMap<string, string>,
): string {
  return canonicalise({
    projectId: item.projectId,
    issueTypeId: item.issueTypeId,
    summary: normalizedSummary(item.fields),
    parent: item.parent === undefined ? null : relationScope(item.parent, identities),
    description: comparableText(draftDescription(item)),
  });
}
/** An item with the validated source requirements its trace names. */
export function withJiraDraftSource(
  item: JiraDraftItem,
  trace: Pick<JiraTraceRequest, "footer" | "labels"> | undefined,
): JiraDraftItem {
  return trace === undefined
    ? item
    : { ...item, source: jiraTraceSource(trace.footer, trace.labels) };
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

function versionMarkers(fields: Readonly<Record<string, unknown>>): string[] {
  const labels = asArray(fields.labels) ?? [];
  return labels.filter(
    (value): value is string =>
      typeof value === "string" && /^keiko-draft-v2-[0-9a-f]{20}$/u.test(value),
  );
}
function conflictingMarkers(fields: Readonly<Record<string, unknown>>, expected?: string): boolean {
  const markers = versionMarkers(fields);
  if (markers.length > 1) return true;
  return expected !== undefined && markers.some((marker) => marker !== expected);
}

function priorLabels(fields: Candidate["fields"]): readonly string[] {
  return (asArray(fields.labels) ?? []).filter(
    (label): label is string =>
      typeof label === "string" && label.startsWith(PRIOR_POSITION_PREFIX),
  );
}

/** The item's fields with its identity label added, when the create screen offers labels. */
export function withJiraDraftIdentity(
  fields: Readonly<Record<string, unknown>>,
  metadata: readonly JiraFieldMetadata[],
  item: JiraDraftItem,
  priorPosition?: string,
): Readonly<Record<string, unknown>> | undefined {
  if (!labelsWritable(metadata)) return fields;
  if (conflictingMarkers(fields, primaryMarker(item)) || priorLabels(fields).length > 0)
    return undefined;
  // A malformed value stays as given so field validation refuses it; replacing it would send the
  // issue without the labels the caller asked for.
  if (fields.labels !== undefined && !Array.isArray(fields.labels)) return fields;
  const labels = (fields.labels ?? []) as readonly unknown[];
  return { ...fields, labels: identityLabels(item, labels, priorPosition) };
}

function identityLabels(
  item: JiraDraftItem,
  labels: readonly unknown[],
  priorPosition: string | undefined,
): readonly unknown[] {
  const marker = primaryMarker(item);
  const compatibility =
    item.previousIdentity === undefined ? [item.identity] : [item.identity, item.previousIdentity];
  const required = labels.includes(marker) ? [] : [marker];
  if (priorPosition !== undefined) required.push(priorPosition);
  const extra = compatibility.filter((label) => !labels.includes(label));
  // Keep the versioned identity even when no compatibility aliases fit. Field
  // validation still decides whether all user, trace and required labels fit.
  const available = JIRA_METADATA_MAX_VALUES - labels.length - required.length;
  return [...labels, ...(extra.length <= available ? extra : []), ...required];
}

const JQL_BACKSLASH = String.raw`\\`;
const JQL_QUOTE = String.raw`\"`;
function jqlString(value: string): string {
  return `"${value.replaceAll("\\", JQL_BACKSLASH).replaceAll('"', JQL_QUOTE)}"`;
}
// A quote or a backslash inside the phrase is search syntax to Jira, which would refuse the whole
// query for good. The hits are compared by their words or exact text afterwards anyway.
function titlePhrase(fields: Readonly<Record<string, unknown>>): string {
  return `"${normalizedSummary(fields).replace(/["\\]/gu, " ")}"`;
}
function identityQuery(item: JiraDraftItem, label: string | undefined, issueKey?: string): string {
  const scope = `project = ${item.projectId} AND issuetype = ${item.issueTypeId}`;
  if (issueKey !== undefined) return `${scope} AND key = ${jqlString(issueKey)}`;
  if (label === item.identity)
    return `${scope} AND (labels = ${jqlString(label)} OR labels = ${jqlString(primaryMarker(item))})`;
  if (label !== undefined) return `${scope} AND labels = ${jqlString(label)}`;
  // Without a labels field the exact summary is the identity; Jira's text match is only a filter.
  return `${scope} AND summary ~ ${jqlString(titlePhrase(item.fields))}`;
}
interface SearchItem extends JiraDraftItem {
  readonly parentFields: readonly string[];
}

/** Equally titled issues a person can name as other work; a conflict shows five at a time. */
export const JIRA_DISTINCT_FROM_MAX = 50;

/** An issue Keiko marked: it is told apart by mark, description and parent, never by say-so. */
function markedByKeiko(candidate: Candidate): boolean {
  return (asArray(candidate.fields.labels) ?? []).some(
    (label) => typeof label === "string" && label.startsWith(JIRA_DRAFT_IDENTITY_PREFIX),
  );
}

/** Issues nobody marked that the person has said are other work are no candidates. */
function withoutDistinct(found: Candidates, distinct: readonly string[] | undefined): Candidates {
  if (!found.ok || distinct === undefined) return found;
  const candidates = found.candidates.filter(
    (issue) => markedByKeiko(issue) || !distinct.includes(issue.key),
  );
  return { ok: true, candidates };
}

async function searchCandidates(
  request: JiraMutationRequest,
  item: SearchItem,
  label: string | undefined,
  includeLabels = false,
  issueKey?: string,
): Promise<Candidates> {
  const fields = ["summary", "description", ...item.parentFields];
  if (label !== undefined || includeLabels) fields.push("labels");
  if (includeLabels) fields.push("issuelinks");
  const base = new URLSearchParams({
    jql: identityQuery(item, label, issueKey),
    fields: fields.join(","),
    maxResults: String(JIRA_DRAFT_SEARCH_PAGE_SIZE),
  });
  const found = await collectCandidates({ request, base, parentFields: item.parentFields }, 0, []);
  return withoutDistinct(found, item.distinctFrom);
}
function issueKeyOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const key = asRecord(value)?.key;
  return typeof key === "string" ? key : undefined;
}
function compareParent(stored: unknown, expected: unknown): "same" | "different" | "unknown" {
  if (stored === undefined || stored === null)
    return expected === undefined || expected === null ? "same" : "unknown";
  const actual = issueKeyOf(stored);
  if (!isSafeAtlassianIdentifier(actual)) return "unknown";
  if (expected === undefined || expected === null) return "different";
  const key = issueKeyOf(expected);
  if (!isSafeAtlassianIdentifier(key)) return "unknown";
  return key === actual ? "same" : "different";
}

function parentScope(
  fields: Readonly<Record<string, unknown>>,
  item: SearchItem,
  parentKey: string | undefined,
): "same" | "different" | "unknown" {
  if (item.parent && parentKey === undefined) return "unknown";
  for (const id of item.parentFields) {
    const expected = item.parent?.fieldId === id ? parentKey : item.fields[id];
    const comparison = compareParent(fields[id], expected);
    if (comparison !== "same") return comparison;
  }
  return "same";
}

function sameIssueScope(
  fields: Readonly<Record<string, unknown>>,
  item: SearchItem,
  parentKey: string | undefined,
): boolean {
  return (
    normalizedSummary(fields) === normalizedSummary(item.fields) &&
    parentScope(fields, item, parentKey) === "same"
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
function candidateOf(value: unknown, parentFields: readonly string[]): Candidate | undefined {
  const issue = asRecord(value);
  const key = issue?.key;
  const id = issue?.id;
  if (!isSafeAtlassianIdentifier(key) || !numericId(id)) return undefined;
  const fields = asRecord(issue?.fields) ?? {};
  if (parentFields.some((id) => compareParent(fields[id], undefined) === "unknown"))
    return undefined;
  return { key, id, fields };
}
/** Every candidate of a page with its identity, or undefined while any one of them lacks it. */
function candidatesOf(
  issues: readonly unknown[],
  parentFields: readonly string[],
): readonly Candidate[] | undefined {
  const candidates = issues.map((issue) => candidateOf(issue, parentFields));
  return candidates.every((candidate) => candidate !== undefined) ? candidates : undefined;
}
/** A search hit alone cannot establish which work the issue holds. */
function matchesStoredWork(
  candidate: Candidate,
  item: SearchItem,
  parentKey: string | undefined,
): boolean {
  const { fields } = candidate;
  if (!sameIssueScope(fields, item, parentKey)) return false;
  const stored = fields.description === null ? "" : fields.description;
  if (typeof stored !== "string") return false;
  const text = stored.replaceAll("\r\n", "\n");
  return matchesTracedDescription(text, draftDescription(item));
}

/** A read-only check runs before the server resolved the item's requirement ids. */
function unresolvedSource(item: SearchItem): JiraTraceSource {
  return item.requirementIds === undefined
    ? jiraTraceSource(draftDescription(item), item.fields.labels)
    : declaredJiraTraceSource(item.requirementIds);
}

function sourceOf(fields: Candidate["fields"], item: SearchItem): JiraTraceSourceComparison {
  return compareJiraTraceSources(
    item.source ?? unresolvedSource(item),
    jiraTraceSource(fields.description, fields.labels),
  );
}
/**
 * Whether an issue of the same source and work may count as the item's own. Where the draft holds
 * identical work twice, however its requirement ids are spelled, only the item's label decides it.
 */
function holdsPosition(fields: Candidate["fields"], item: SearchItem): boolean {
  if (!item.sourceTwin) return true;
  return [...(asArray(fields.labels) ?? []), ...currentLabels(fields)].includes(item.identity);
}

/**
 * Issues proven to derive from other source requirements are other work, however alike they read. So
 * is one with partly shared requirements that this run already settled for another item, or that
 * stands beside the item's own issue: the same requirements and work, still unassigned, and not
 * possibly that of an identical sibling.
 */
function sameSourceCandidates(
  found: Candidates,
  item: SearchItem,
  parentKey: string | undefined,
  assigned: ReadonlySet<string>,
): Candidates {
  if (!found.ok) return found;
  const ownIssueFound = found.candidates.some(
    (issue) =>
      !assigned.has(issue.key) &&
      sourceOf(issue.fields, item) === "same" &&
      holdsPosition(issue.fields, item) &&
      matchesStoredWork(issue, item, parentKey),
  );
  const otherWork = ({ key, fields }: Candidate): boolean => {
    const source = sourceOf(fields, item);
    return (
      source === "different" || (source === "overlapping" && (ownIssueFound || assigned.has(key)))
    );
  };
  return { ok: true, candidates: found.candidates.filter((issue) => !otherWork(issue)) };
}
/** Partly shared requirements prove neither the same nor other work. */
function overlappingSource(
  candidates: readonly Candidate[],
  item: SearchItem,
  parentKey: string | undefined,
): boolean {
  return candidates.some(
    (issue) =>
      sourceOf(issue.fields, item) === "overlapping" && matchesStoredWork(issue, item, parentKey),
  );
}
/**
 * Readable text that differs in more than layout proves other work, unless the issue names the
 * item's own requirements: then its text may have been edited since Keiko wrote it.
 */
function readablyDifferent(fields: Candidate["fields"], item: SearchItem): boolean {
  const stored = fields.description === null ? "" : fields.description;
  if (typeof stored !== "string" || sourceOf(fields, item) === "same") return false;
  const text = stored.replaceAll("\r\n", "\n");
  const submitted = draftDescription(item);
  return (
    !matchesTracedDescription(text, submitted) && comparableText(text) !== comparableText(submitted)
  );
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
  if (served > Math.min(size, JIRA_DRAFT_SEARCH_PAGE_SIZE)) return false;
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
function searchLimitReached(pageNumber: number, next: number): boolean {
  return (
    pageNumber >= JIRA_DRAFT_SEARCH_PAGES_MAX ||
    next >= JIRA_DRAFT_SEARCH_PAGES_MAX * JIRA_DRAFT_SEARCH_PAGE_SIZE
  );
}
/**
 * Every candidate of the search, page by page. A search that cannot be completed within the page
 * ceiling, or whose pages contradict themselves, is refused: deciding an item is absent from part
 * of the candidates would create a duplicate of an issue on a page that was never read.
 */
async function collectCandidates(
  search: {
    readonly request: JiraMutationRequest;
    readonly base: URLSearchParams;
    readonly parentFields: readonly string[];
  },
  startAt: number,
  collected: readonly Candidate[],
  expectedTotal?: number | null,
  pageNumber = 1,
): Promise<Candidates> {
  const params = new URLSearchParams(search.base);
  params.set("startAt", String(startAt));
  const response = await search.request(`search?${params.toString()}`, "GET");
  if (!response.ok)
    return refusedSearch(response.reason, startAt === 0 && response.httpStatus === undefined);
  const issues = asArray(response.body?.issues);
  if (issues === undefined) return refusedSearch("malformed-payload");
  const page = readSearchPage(response.body, startAt, issues.length, expectedTotal);
  const candidates = candidatesOf(issues, search.parentFields);
  if (page === undefined || candidates === undefined) return refusedSearch("malformed-payload");

  const all = [...collected, ...candidates];
  const next = nextPageStart(page, startAt, issues.length);
  if (next === undefined) return { ok: true, candidates: all };
  if (searchLimitReached(pageNumber, next)) return refusedSearch("bounds-exceeded");
  return collectCandidates(search, next, all, page.total, pageNumber + 1);
}

// Merging twins would create one issue where the draft asked for two, and a rerun could not tell
// which existing issue is which; refusing before anything is sent keeps both outcomes honest.
const UNLABELLED_TWIN: JiraMutationAttempt = {
  ok: false,
  reason: "conflict",
  detail: {
    messages: [
      "This create screen offers no labels field, so items with the same summary, parent and description cannot be told apart. Give each item a distinct summary or description.",
    ],
  },
};
export type JiraDraftReconciliation =
  | { readonly kind: "absent"; readonly priorPosition?: string }
  | { readonly kind: "existing"; readonly attempt: JiraMutationAttempt }
  | {
      readonly kind: "refused";
      readonly attempt: JiraMutationAttempt;
      readonly searchFailure?: "initial-unavailable" | "lookup-failed";
    };
/** A refused identity is something only the person can settle. Keep the candidate keys whole. */
function identityConflict(issues: readonly { readonly key: string }[]): JiraDraftReconciliation {
  const keys = [...new Set(issues.map(({ key }) => key))];
  const issueKeys = keys.slice(0, JIRA_IDENTITY_CONFLICT_KEYS_MAX);
  return {
    kind: "refused",
    attempt: {
      ok: false,
      reason: "conflict",
      detail: {
        needsPerson: true,
        identityConflict: { issueKeys, moreCount: keys.length - issueKeys.length },
      },
    },
  };
}

function mayMatchUnlabelledWork(
  fields: Candidate["fields"],
  item: SearchItem,
  parentKey: string | undefined,
): boolean {
  return sameIssueScope(fields, item, parentKey) && !readablyDifferent(fields, item);
}

function reconcileCandidates(
  candidates: readonly Candidate[],
  item: SearchItem,
  parentKey: string | undefined,
  labelled: boolean,
): JiraDraftReconciliation {
  const found = !labelled
    ? candidates.filter(({ fields }) => mayMatchUnlabelledWork(fields, item, parentKey))
    : candidates;
  const issue = found[0];
  if (issue === undefined) return { kind: "absent" };
  if (found.length > 1 || !matchesStoredWork(issue, item, parentKey))
    return identityConflict(found);
  return {
    kind: "existing",
    attempt: { ok: true, receipt: { issueKey: issue.key, issueId: issue.id } },
  };
}

/** Legacy labels grouped different descriptions and sometimes different parents. Only
 * positively distinct work may be ignored. Incomplete evidence remains a conflict. */
function differentLegacyWork(
  candidate: Candidate,
  item: SearchItem,
  parentKey: string | undefined,
): boolean {
  const { fields } = candidate;
  if (normalizedSummary(fields) !== normalizedSummary(item.fields)) return false;
  const relation = parentScope(fields, item, parentKey);
  if (relation !== "same") return relation === "different";
  return (
    (fields.description === null || typeof fields.description === "string") &&
    !matchesStoredWork(candidate, item, parentKey)
  );
}

function distinctWork(
  candidate: Candidate,
  item: SearchItem,
  parentKey: string | undefined,
): boolean {
  const labels = candidate.fields.labels;
  if (!Array.isArray(labels)) return false;
  const markers = versionMarkers(candidate.fields);
  const first = markers[0];
  if (first === undefined) return differentLegacyWork(candidate, item, parentKey);
  const primary = first.replace(DESCRIPTION_IDENTITY_PREFIX, JIRA_DRAFT_IDENTITY_PREFIX);
  return markers.length === 1 && primary !== item.identity && labels.includes(primary);
}

/** Read each applicable generation completely. A shared key is one hit, two matching
 * keys are ambiguous even when one was written before description-aware identities. */
async function labelledCandidates(
  request: JiraMutationRequest,
  item: SearchItem,
  parentKey: string | undefined,
  assigned: ReadonlySet<string>,
): Promise<Candidates> {
  const search = async (label: string): Promise<Candidates> =>
    sameSourceCandidates(await searchCandidates(request, item, label), item, parentKey, assigned);
  const primary = await search(item.identity);
  if (!primary.ok || item.previousIdentity === undefined) return primary;
  const previous = await search(item.previousIdentity);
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

type IdentityGeneration = "legacy" | "current";

function generationLabels(generation: IdentityGeneration): typeof legacyLabels {
  return generation === "current" ? currentLabels : legacyLabels;
}

/** Read the original relation labels from Jira when the current order no longer matches. */
async function storedRelations(
  request: JiraMutationRequest,
  refs: readonly string[],
  keys: ReadonlyMap<string, string>,
  generation: IdentityGeneration,
  identities = new Map<string, string>(),
): Promise<ReadonlyMap<string, string> | undefined> {
  const [ref, ...rest] = refs;
  if (ref === undefined) return identities;
  const key = keys.get(ref);
  if (!isSafeAtlassianIdentifier(key)) return undefined;
  const response = await request(`issue/${encodeURIComponent(key)}?fields=labels`, "GET");
  if (!response.ok || response.body?.key !== key) return undefined;
  const fields = asRecord(response.body.fields) ?? {};
  const labels = generationLabels(generation)(fields);
  if (labels.length !== 1 || labels[0] === undefined) return undefined;
  return storedRelations(request, rest, keys, generation, identities.set(ref, labels[0]));
}

function currentLabels(fields: Readonly<Record<string, unknown>>): string[] {
  return versionMarkers(fields).map((marker) =>
    marker.replace(DESCRIPTION_IDENTITY_PREFIX, JIRA_DRAFT_IDENTITY_PREFIX),
  );
}

function siblingSlots(item: JiraDraftItem, generation: IdentityGeneration): ReadonlySet<string> {
  const slots = generation === "current" ? item.currentSlots : item.historicalSlots;
  return slots ?? new Set<string>();
}

interface SiblingGroup {
  readonly positions: ReadonlyMap<number, readonly Candidate[]>;
  readonly outside: readonly Candidate[];
}

/** Both label generations describe the same ordered set of draft siblings. */
function siblingGroup(scope: ReconciliationScope, candidates: readonly Candidate[]): SiblingGroup {
  const { item, parentKey } = scope;
  const current = [...siblingSlots(item, "current")];
  const legacy = [...siblingSlots(item, "legacy")];
  const positions = new Map<number, Candidate[]>();
  const outside: Candidate[] = [];
  for (const issue of candidates) {
    if (!matchesStoredWork(issue, item, parentKey)) continue;
    const marker = currentLabels(issue.fields)[0];
    const label = marker ?? legacyLabels(issue.fields)[0];
    if (label === undefined) continue;
    const position = (marker === undefined ? legacy : current).indexOf(label);
    if (position < 0) outside.push(issue);
    else positions.set(position, [...(positions.get(position) ?? []), issue]);
  }
  return { positions, outside };
}

/** A new sibling created after recovering an older position records which
 * earlier issues were already accounted for. The digest never selects a key. */
function priorPositionLabel(identity: string, issues: readonly Candidate[]): string {
  const earlier = issues.map(({ key, id }) => canonicalise({ key, id })).sort(compareByCodeUnit);
  return PRIOR_POSITION_PREFIX + sha256Hex(canonicalise({ identity, earlier })).slice(0, 20);
}

/** A gap followed by an exact hit and a surviving out-of-range position could
 * shift every subsequent key. Only an explicit record of prior recovery can
 * distinguish it from a new sibling added after a successful recovery. */
function recoveryCandidates(
  item: JiraDraftItem,
  group: SiblingGroup,
  candidates: readonly Candidate[],
): readonly Candidate[] | undefined {
  if (group.outside.length === 0) return candidates;
  const slots = [...siblingSlots(item, "current")];
  const gap = slots.findIndex((_, index) => !group.positions.has(index));
  const occurrence = item.occurrence ?? 0;
  if (gap < 0 || gap > occurrence) return candidates;
  const later = new Set<Candidate>();
  for (const [index, identity] of slots.entries()) {
    if (index <= gap) continue;
    const hits = group.positions.get(index);
    if (!hits) continue;
    if (!confirmsEarlierIssues(hits, identity, group.outside)) return undefined;
    // A verified later create cannot displace its own predecessor in the ordering.
    if (index > occurrence) hits.forEach((issue) => later.add(issue));
  }
  return candidates.filter((issue) => !later.has(issue));
}

function confirmsEarlierIssues(
  hits: readonly Candidate[],
  identity: string,
  earlier: readonly Candidate[],
): boolean {
  const [issue] = hits;
  if (hits.length !== 1 || issue === undefined) return false;
  const labels = priorLabels(issue.fields);
  return labels.length === 1 && labels[0] === priorPositionLabel(identity, earlier);
}

/**
 * The texts an identical earlier approval can have been labelled with. A staged item carries its
 * trace footer in the description, so a new source revision, or the same item sent without a
 * footer, was labelled over another text of the same work: the stored one verifies itself.
 */
function submittedTexts(
  item: JiraDraftItem,
  eligible: readonly Candidate[],
  generation: IdentityGeneration,
): readonly string[] {
  if (generation === "legacy") return [""];
  const submitted = draftDescription(item);
  const stored = eligible.flatMap(({ fields }) =>
    typeof fields.description === "string" ? [fields.description.replaceAll("\r\n", "\n")] : [],
  );
  return [...new Set([submitted, descriptionWithoutFooter(submitted), ...stored])];
}

function* positionLabels(signatures: readonly string[]): Generator<string> {
  const limit = JIRA_DRAFT_SEARCH_PAGES_MAX * JIRA_DRAFT_SEARCH_PAGE_SIZE;
  for (const signature of signatures)
    for (let index = 0; index < limit; index++) yield identityLabel(signature, index);
}

/** Both label generations use the same ordering for identical work. A sparse
 * approval cannot take a position reserved for a different current sibling. */
function occurrenceMatches(
  item: JiraDraftItem,
  eligible: readonly Candidate[],
  relations: ReadonlyMap<string, string>,
  generation: IdentityGeneration,
): readonly Candidate[] | "reserved" | undefined {
  const positions = positionGroups(eligible, generationLabels(generation));
  const reserved = siblingSlots(item, generation);
  // Allow one distinct approval text per search page across the entire search.
  // Keep the full position range for each, or refuse before any partial match can win.
  const texts = submittedTexts(item, eligible, generation);
  if (texts.length > JIRA_DRAFT_SEARCH_PAGES_MAX) return undefined;
  const signatures = texts.map((text) => identitySignature(item, relations, text));
  let rank = 0;
  for (const label of positionLabels(signatures)) {
    const group = positions.get(label);
    if (group === undefined) continue;
    if (rank === (item.occurrence ?? 0)) {
      if (reserved.has(label)) return "reserved";
      return group;
    }
    rank++;
  }
  // An unaccounted position might be outside the searchable window. An
  // exhausted search is proof of absence only if every position was verified.
  return rank === positions.size ? [] : undefined;
}

function positionGroups(
  candidates: readonly Candidate[],
  read: (fields: Candidate["fields"]) => readonly string[],
): ReadonlyMap<string, readonly Candidate[]> {
  const positions = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    for (const label of read(candidate.fields)) {
      const group = positions.get(label) ?? [];
      group.push(candidate);
      positions.set(label, group);
    }
  }
  return positions;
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
/** One incomplete entry leaves the absence of an approved relation unproven. */
export function confirmedDraftLinks(value: unknown): readonly unknown[] | undefined {
  const links = asArray(value);
  return links?.every((entry) => parseJiraIssueLinks([storedLink(entry)]) !== undefined)
    ? links
    : undefined;
}
function matchesScopeDigest(labels: readonly string[], signature: string): boolean {
  const limit = JIRA_DRAFT_SEARCH_PAGES_MAX * JIRA_DRAFT_SEARCH_PAGE_SIZE;
  for (let index = 0; index < limit; index++) {
    if (labels.includes(identityLabel(signature, index))) return true;
  }
  return false;
}

// A prior trace revision may have changed the signed text. Only replay the exact
// stored approval when the trace writer explains the entire difference.
function verifiesScopeText(
  candidate: Candidate,
  scoped: JiraDraftItem,
  relations: ReadonlyMap<string, string>,
  labels: readonly string[],
): boolean {
  if (labels.length === 0) return false;
  const submitted = draftDescription(scoped);
  if (matchesScopeDigest(labels, identitySignature(scoped, relations, submitted))) return true;
  const stored = candidate.fields.description;
  if (typeof stored !== "string") return false;
  const text = stored.replaceAll("\r\n", "\n");
  return (
    text !== submitted &&
    matchesTracedDescription(text, submitted) &&
    matchesScopeDigest(labels, identitySignature(scoped, relations, text))
  );
}

/** An omitted field says nothing about live links. A versioned digest can
 * still prove the original approval had no links, independently of that field. */
function confirmedPlainApproval(
  candidate: Candidate,
  item: JiraDraftItem,
  relations: ReadonlyMap<string, string>,
): boolean {
  const marked = currentLabels(candidate.fields);
  if (item.links.length === 0 || marked.length !== 1) return false;
  return verifiesScopeText(candidate, { ...item, links: [] }, relations, marked);
}

function otherLinkScope(
  candidate: Candidate,
  item: JiraDraftItem,
  relations: ReadonlyMap<string, string>,
): boolean {
  if (candidate.fields.issuelinks === undefined)
    return confirmedPlainApproval(candidate, item, relations);
  const raw = asArray(candidate.fields.issuelinks);
  if (raw === undefined || raw.length > JIRA_ISSUE_LINKS_MAX) return false;
  const links = parseJiraIssueLinks(raw.map(storedLink));
  if (links?.length !== raw.length) return false;
  const stored = { ...item, links };
  const signature = identitySignature(stored, relations, "");
  if (signature === identitySignature(item, relations, "")) return false;
  const marked = currentLabels(candidate.fields);
  if (marked.length > 0) return verifiesScopeText(candidate, stored, relations, marked);
  const labels = legacyLabels(candidate.fields);
  return (
    matchesScopeDigest(labels, signature) || verifiesScopeText(candidate, stored, relations, labels)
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
  const selected = exact.length > 0 ? exact : occurrenceMatches(item, scoped, relations, "legacy");
  if (selected === "reserved" || selected === undefined) return undefined;
  const available = (issue: Candidate): boolean => !assigned.has(issue.key);
  const matches = selected.filter(available);
  if (matches.length === 0 && scoped.some(available)) return undefined;
  return matches;
}

interface ReconciliationScope {
  readonly request: JiraMutationRequest;
  readonly item: SearchItem;
  readonly parentKey: string | undefined;
  readonly keys: ReadonlyMap<string, string>;
  readonly assigned: ReadonlySet<string>;
}

async function currentSelection(
  scope: ReconciliationScope,
  direct: readonly Candidate[],
  candidates: readonly Candidate[],
): Promise<readonly Candidate[] | "reserved" | undefined> {
  const { item, request, keys, parentKey, assigned } = scope;
  const current = direct.filter(({ fields }) => {
    const labels = legacyLabels(fields);
    return labels.length === 0 || (draftDescription(item) !== "" && labels.includes(item.identity));
  });
  const marked = candidates.filter(
    (issue) => versionMarkers(issue.fields).length > 0 && matchesStoredWork(issue, item, parentKey),
  );
  if (current.length > 0) return current;
  if (!marked.some((issue) => !assigned.has(issue.key))) return [];
  const relations = await storedRelations(request, jiraDraftDependencies(item), keys, "current");
  if (relations === undefined) return undefined;
  const scoped = marked.filter((issue) => !otherLinkScope(issue, item, relations));
  return occurrenceMatches(item, scoped, relations, "current");
}

async function priorSelection(
  scope: ReconciliationScope,
  direct: readonly Candidate[],
  candidates: readonly Candidate[],
  current: readonly Candidate[],
): Promise<readonly Candidate[] | undefined> {
  const { request, item, parentKey, keys, assigned } = scope;
  const eligible = candidates.filter(
    (candidate) =>
      !current.includes(candidate) &&
      legacyLabels(candidate.fields).length > 0 &&
      normalizedSummary(candidate.fields) === normalizedSummary(item.fields) &&
      !differentLegacyWork(candidate, item, parentKey),
  );
  if (eligible.some(({ fields }) => legacyLabels(fields).length > 1)) return undefined;
  if (eligible.every((issue) => direct.includes(issue))) return eligible;
  const relations = await storedRelations(request, jiraDraftDependencies(item), keys, "legacy");
  if (relations === undefined) return undefined;
  return legacySelection(item, eligible, direct, relations, assigned);
}

/** Answers a later read cannot change: the related issue is gone or closed to this connection. */
const SETTLED_READ_FAILURES: ReadonlySet<AtlassianConnectorWriteFailureReason> = new Set([
  "not-found",
  "permission-denied",
]);

/** A relation Jira could not return is retried, never reported as a question for the person. */
function watchReads(scope: ReconciliationScope): {
  readonly scope: ReconciliationScope;
  readonly refusal: () => JiraDraftReconciliation | undefined;
} {
  let failure: AtlassianConnectorWriteFailureReason | undefined;
  return {
    scope: {
      ...scope,
      request: async (...args): ReturnType<ReconciliationScope["request"]> => {
        const response = await scope.request(...args);
        if (!response.ok && !SETTLED_READ_FAILURES.has(response.reason))
          failure ??= response.reason;
        return response;
      },
    },
    refusal: () =>
      failure === undefined
        ? undefined
        : {
            kind: "refused",
            attempt: { ok: false, reason: failure },
            searchFailure: "lookup-failed",
          },
  };
}

/** An unassigned summary hit that lost its identity markers: it may belong to any approval. */
function unidentifiedHit({ key, fields }: Candidate, assigned: ReadonlySet<string>): boolean {
  return (
    !assigned.has(key) && versionMarkers(fields).length === 0 && legacyLabels(fields).length === 0
  );
}

/** A subset can omit items that gave an earlier approval its position. Verify
 * both generations in one scope before assigning any key to a new reference. */
async function recoverSelection(
  scope: ReconciliationScope,
  direct: readonly Candidate[],
): Promise<JiraDraftReconciliation> {
  const { request, item, parentKey, assigned } = scope;
  const reads = watchReads(scope);
  const found = sameSourceCandidates(
    await searchCandidates(request, item, undefined, true),
    item,
    parentKey,
    assigned,
  );
  if (!found.ok) return { kind: "refused", attempt: found.attempt, searchFailure: "lookup-failed" };
  const additional = found.candidates.filter(
    (issue) => !direct.some(({ key, id }) => key === issue.key && id === issue.id),
  );
  const plausible = additional.filter(({ fields }) =>
    mayMatchUnlabelledWork(fields, item, parentKey),
  );
  const candidates = [...direct, ...additional];
  const unsettled = (): JiraDraftReconciliation =>
    reads.refusal() ?? identityConflict([...direct, ...plausible]);
  // An unassigned summary hit can have lost its identity markers. Its text alone
  // cannot establish which approval it represents or authorize another create.
  if (plausible.some((issue) => unidentifiedHit(issue, assigned))) return unsettled();
  if (overlappingSource(candidates, item, parentKey)) return unsettled();
  if (
    candidates.some(
      ({ fields }) =>
        sameIssueScope(fields, item, parentKey) &&
        fields.description !== null &&
        typeof fields.description !== "string",
    )
  )
    return unsettled();
  const group = siblingGroup(scope, candidates);
  const eligible = recoveryCandidates(item, group, candidates);
  if (eligible === undefined) return unsettled();
  if (direct.length > 0 && group.positions.size === candidates.length)
    return reconcileCandidates(direct, item, parentKey, true);
  const selected = await selectedSiblings(reads.scope, direct, eligible);
  if (selected === undefined) return unsettled();
  if (selected.length > 0) return reconcileCandidates(selected, item, parentKey, true);
  return absentSibling(item, group.outside, assigned);
}

async function selectedSiblings(
  scope: ReconciliationScope,
  direct: readonly Candidate[],
  candidates: readonly Candidate[],
): Promise<readonly Candidate[] | undefined> {
  const selection = await currentSelection(scope, direct, candidates);
  if (selection === undefined) return undefined;
  const current = selection === "reserved" ? [] : selection;
  const previous = await priorSelection(scope, direct, candidates, current);
  if (previous === undefined || (selection === "reserved" && previous.length === 0))
    return undefined;
  const selected = [...current, ...previous];
  if (selected.some((issue) => scope.assigned.has(issue.key) || conflictingMarkers(issue.fields)))
    return undefined;
  return selected;
}

function absentSibling(
  item: JiraDraftItem,
  earlier: readonly Candidate[],
  assigned: ReadonlySet<string>,
): JiraDraftReconciliation {
  if (
    !item.occurrence ||
    earlier.length === 0 ||
    !earlier.every((issue) => assigned.has(issue.key))
  )
    return { kind: "absent" };
  return { kind: "absent", priorPosition: priorPositionLabel(item.identity, earlier) };
}

/** A journaled settlement names an issue, never the position of a sibling. */
export interface JiraDraftSettlement {
  readonly issueKey: string;
  readonly issueId: string;
}
async function settledIssue(
  scope: ReconciliationScope,
  receipt: JiraDraftSettlement,
): Promise<JiraDraftReconciliation> {
  const { item, request, parentKey, assigned } = scope;
  const { issueKey, issueId } = receipt;
  if (!isSafeAtlassianIdentifier(issueKey) || !numericId(issueId)) return identityConflict([]);
  if (assigned.has(issueKey)) return identityConflict([{ key: issueKey }]);
  const found = await searchCandidates(request, item, undefined, true, issueKey);
  if (!found.ok) return { kind: "refused", attempt: found.attempt };
  const [issue] = found.candidates;
  if (issue === undefined) return { kind: "absent" };
  if (issue.key !== issueKey || issue.id !== issueId || conflictingMarkers(issue.fields))
    return identityConflict(found.candidates);
  return reconcileCandidates(found.candidates, item, parentKey, true);
}

function searchItem(item: JiraDraftItem, metadata: readonly JiraFieldMetadata[]): SearchItem {
  const parentFields = new Set(["parent"]);
  for (const field of metadata) if (field.epicLink) parentFields.add(field.id);
  if (item.parent) parentFields.add(item.parent.fieldId);
  return { ...item, parentFields: [...parentFields] };
}

function ambiguousMatches(
  matches: readonly Candidate[],
  item: SearchItem,
  parentKey: string | undefined,
  assigned: ReadonlySet<string>,
): boolean {
  return (
    matches.some((issue) => assigned.has(issue.key) || conflictingMarkers(issue.fields)) ||
    overlappingSource(matches, item, parentKey)
  );
}

// A generated reference as a model may quote it in a summary: document scope, id and criterion.
const QUOTED_REFERENCE = /(?:[0-9a-f]{1,64}:)?DRV-[A-P]{8}(?:[#/]AC\d{1,3})?/gu;

// What Jira's text index keeps as one word; anything else in a word splits or drops it there.
const PLAIN_WORD = /^[\p{L}\p{N}\p{M}]+$/u;

function bareSummary(fields: Readonly<Record<string, unknown>>): string {
  const summary = normalizedSummary(fields).normalize("NFC").toLowerCase();
  return summary.replace(new RegExp(QUOTED_REFERENCE.source, "giu"), " ");
}

/** The words of a summary without any generated reference, compared to tell equal titles. */
function summaryWords(fields: Readonly<Record<string, unknown>>): string {
  return (bareSummary(fields).match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).join(" ");
}

const EDGE_PUNCTUATION = /[^\p{L}\p{N}\p{M}]/u;

/** Linear on purpose: a regular expression anchored at the end backtracks over a long word. */
function withoutEdgePunctuation(word: string): string {
  const characters = Array.from(word);
  let start = 0;
  let end = characters.length;
  while (start < end && EDGE_PUNCTUATION.test(characters[start] ?? "")) start += 1;
  while (end > start && EDGE_PUNCTUATION.test(characters[end - 1] ?? "")) end -= 1;
  return characters.slice(start, end).join("");
}

/**
 * Only whole plain words go to Jira: a possessive, contraction or number is indexed differently,
 * and a required word Jira never stored would hide the issue. The comparison above stays exact.
 */
function searchWords(fields: Readonly<Record<string, unknown>>): string {
  return bareSummary(fields)
    .split(/[\s\-/]+/u)
    .map(withoutEdgePunctuation)
    .filter((word) => PLAIN_WORD.test(word))
    .join(" ");
}

/** Whether a rename of the item's requirement ids could hide an issue it already has. */
function idsMayBeRenamed(item: SearchItem): boolean {
  const summary = normalizedSummary(item.fields);
  if (summary.search(QUOTED_REFERENCE) >= 0) return true;
  return [...(item.source ?? unresolvedSource(item)).requirements].some((label) =>
    isGeneratedRequirementId(label.slice(JIRA_REQUIREMENT_LABEL_PREFIX.length)),
  );
}

/** Another requirement of the very same document is other work, however alike it is titled. */
function otherRequirementOfSameDocument(candidate: Candidate, item: SearchItem): boolean {
  const theirs = jiraTraceSource(candidate.fields.description, candidate.fields.labels).documents;
  const ours = (item.source ?? unresolvedSource(item)).documents;
  return theirs.size > 0 && theirs.size === ours.size && [...theirs].every((doc) => ours.has(doc));
}

function titleSearchFailed(
  attempt: JiraMutationAttempt,
  renamed: boolean,
): JiraDraftReconciliation | undefined {
  // More matches than Keiko reads would refuse an ordinary title for ever; only a renamed id waits.
  if (!renamed && !attempt.ok && attempt.reason === "bounds-exceeded") return undefined;
  const settled =
    !attempt.ok &&
    (attempt.reason === "bounds-exceeded" || SETTLED_READ_FAILURES.has(attempt.reason));
  return settled
    ? identityConflict([])
    : { kind: "refused", attempt, searchFailure: "lookup-failed" };
}

/**
 * The identity search only finds what Keiko marked and can still recognise: an issue written by hand,
 * or marked before a Pod was added again with new ids, is none of that. So before an item is
 * created, the titles of its project and type are compared. A title alone proves nothing either way:
 * a hit, like a search that cannot be completed, goes to the person.
 */
async function sameTitledIssue(
  request: JiraMutationRequest,
  item: SearchItem,
  assigned: ReadonlySet<string>,
  labelled: boolean,
): Promise<JiraDraftReconciliation | undefined> {
  const words = summaryWords(item.fields);
  const renamed = idsMayBeRenamed(item);
  // A renamed id stands somewhere in the title, so only its other words can be asked for. Any other
  // title is asked for as written, which stays narrow however common its words are.
  const query = renamed ? searchWords(item.fields) : titlePhrase(item.fields);
  // Without labels and with stable ids there is nothing a title would add to the identity search.
  if (words === "" || (!renamed && !labelled)) return undefined;
  // A renamed id's title with nothing Jira can be asked for proves no absence: the person settles it.
  // An ordinary title like that would be refused even in an empty project, so it is not compared.
  if (query === "") return renamed ? identityConflict([]) : undefined;
  // A renamed item keeps its type; an issue written by hand may have any type of the project.
  const type = renamed ? ` AND issuetype = ${item.issueTypeId}` : "";
  const base = new URLSearchParams({
    jql: `project = ${item.projectId}${type} AND summary ~ ${jqlString(query)}`,
    fields: ["summary", "description", "labels", ...item.parentFields].join(","),
    maxResults: String(JIRA_DRAFT_SEARCH_PAGE_SIZE),
  });
  const found = await collectCandidates({ request, base, parentFields: item.parentFields }, 0, []);
  // A refused or endless search is for the person; anything passing is retried. Neither creates.
  if (!found.ok) return titleSearchFailed(found.attempt, renamed);
  const hits = found.candidates.filter(
    (issue) =>
      !assigned.has(issue.key) &&
      (renamed || (labelled && !markedByKeiko(issue))) &&
      summaryWords(issue.fields) === words &&
      !otherRequirementOfSameDocument(issue, item),
  );
  return hits.length === 0 ? undefined : identityConflict(hits);
}

/** Find exactly one matching issue before a draft, single or bulk create or recovery. */
async function reconcileByIdentity(
  request: JiraMutationRequest,
  draft: JiraDraftItem,
  metadata: readonly JiraFieldMetadata[],
  parentKey: string | undefined,
  keys: ReadonlyMap<string, string> = new Map(),
  mode: "approval" | "settled" | JiraDraftSettlement = "approval",
): Promise<JiraDraftReconciliation> {
  const item = searchItem(draft, metadata);
  const assigned = new Set(keys.values());
  if (typeof mode === "object")
    return settledIssue({ request, item, parentKey, keys, assigned }, mode);
  if (!labelsWritable(metadata)) return searchBySummary(request, item, parentKey, assigned);
  const found = await labelledCandidates(request, item, parentKey, assigned);
  if (!found.ok)
    return {
      kind: "refused",
      attempt: found.attempt,
      searchFailure: found.firstPageUnavailable ? "initial-unavailable" : "lookup-failed",
    };
  const matches = found.candidates.filter((issue) => !distinctWork(issue, item, parentKey));
  if (ambiguousMatches(matches, item, parentKey, assigned)) return identityConflict(matches);
  // A read-only identity lookup without a journal cannot infer shifted positions.
  if (mode === "settled") return reconcileCandidates(matches, item, parentKey, true);
  if (
    matches.some(
      ({ fields }) =>
        !Array.isArray(fields.labels) ||
        normalizedSummary(fields) !== normalizedSummary(item.fields),
    )
  )
    return reconcileCandidates(matches, item, parentKey, true);
  return recoverSelection({ request, item, parentKey, keys, assigned }, matches);
}

/** The identity search, and behind an absence the comparison of titles. */
export async function reconcileJiraDraftItem(
  request: JiraMutationRequest,
  draft: JiraDraftItem,
  metadata: readonly JiraFieldMetadata[],
  parentKey: string | undefined,
  keys: ReadonlyMap<string, string> = new Map(),
  mode: "approval" | "settled" | JiraDraftSettlement = "approval",
): Promise<JiraDraftReconciliation> {
  const known = await reconcileByIdentity(request, draft, metadata, parentKey, keys, mode);
  if (known.kind !== "absent" || mode !== "approval") return known;
  const item = searchItem(draft, metadata);
  const settledAsOther = new Set([...keys.values(), ...(draft.distinctFrom ?? [])]);
  return (await sameTitledIssue(request, item, settledAsOther, labelsWritable(metadata))) ?? known;
}

async function searchBySummary(
  request: JiraMutationRequest,
  item: SearchItem,
  parentKey: string | undefined,
  assigned: ReadonlySet<string>,
): Promise<JiraDraftReconciliation> {
  if (item.unlabelledTwin) return { kind: "refused", attempt: UNLABELLED_TWIN };
  if (item.parent !== undefined && parentKey === undefined) return { kind: "absent" };
  const found = sameSourceCandidates(
    await searchCandidates(request, item, undefined),
    item,
    parentKey,
    assigned,
  );
  if (!found.ok) return { kind: "refused", attempt: found.attempt };
  return overlappingSource(found.candidates, item, parentKey)
    ? identityConflict(
        found.candidates.filter(({ fields }) => mayMatchUnlabelledWork(fields, item, parentKey)),
      )
    : reconcileCandidates(found.candidates, item, parentKey, false);
}
