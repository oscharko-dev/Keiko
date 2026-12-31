// Source traceability of created and edited issues (#4179, Epic #4173).
//
// The server validates an item's explicit `requirementIds` and hands the connector the resulting
// labels and footer. This module only applies them to what the current create or edit screen
// offers, and says exactly what it applied: a label the screen cannot take or a description it
// cannot write is reported as dropped, never counted as traced.

import {
  JIRA_REQUIREMENT_CRITERION_LABEL_PREFIX,
  JIRA_REQUIREMENT_DOCUMENT_LABEL_PREFIX,
  JIRA_REQUIREMENT_LABEL_PREFIX,
  JIRA_REQUIREMENT_REVISION_LABEL_PREFIX,
  JIRA_REQUIREMENT_TRACE_CRITERION_LINE,
  JIRA_REQUIREMENT_TRACE_DIGEST_LINE,
  JIRA_REQUIREMENT_TRACE_FOOTER_START,
  JIRA_REQUIREMENT_TRACE_FOOTER_END,
  JIRA_REQUIREMENT_TRACE_REFERENCE_LINE,
  type JiraFieldMetadata,
  type JiraMutationAttempt,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { REQUIREMENT_DOCUMENT_SCOPE_PATTERN } from "@oscharko-dev/keiko-contracts/runtime/qualityIntelligence/index";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { asArray, asRecord } from "./atlassian-sync-classify.js";
import { JIRA_METADATA_MAX_UPDATES } from "./jira-field-metadata.js";
import { readJiraMutationIssue } from "./jira-mutation-confirmation.js";
import type { JiraMutationRequest } from "./jira-managed-mutation-metadata.js";

/** What of the requested trace reached the issue. */
export interface JiraTraceOutcome {
  readonly labelsApplied: boolean;
  readonly footerApplied: boolean;
  readonly droppedLabels: readonly string[];
}

export interface JiraTraceRequest {
  readonly labels: readonly string[];
  /**
   * Plain text appended to the description; it starts with {@link JiraTraceRequest.footerStart}
   * and ends with the line {@link JiraTraceRequest.footerEnd}, so a later edit replaces exactly
   * that block and keeps every human paragraph around it.
   */
  readonly footer: string;
  readonly footerStart: string;
  readonly footerEnd: string;
  /** On an edit, existing labels with one of these prefixes that the trace does not keep are removed. */
  readonly replaceLabelPrefixes: readonly string[];
  /** Called once with the final outcome, whether or not the write later succeeds. */
  readonly report?: (outcome: JiraTraceOutcome) => void;
}

function settable(metadata: readonly JiraFieldMetadata[], id: string, operation: string): boolean {
  return metadata.some(
    (field) => field.id === id && (field.operations as readonly string[]).includes(operation),
  );
}

function joinParagraphs(parts: readonly string[]): string {
  return parts.filter((part) => part.trim().length > 0).join("\n\n");
}

/** A marker owns whole lines, never a substring of a human paragraph or a longer heading. */
function markerPositions(text: string, marker: string): readonly number[] {
  if (marker.length === 0) return [];
  const positions: number[] = [];
  let at = text.indexOf(marker);
  while (at >= 0) {
    const end = at + marker.length;
    const beginsLine = at === 0 || text[at - 1] === "\n";
    const endsLine = end === text.length || text[end] === "\n";
    if (beginsLine && endsLine) positions.push(at);
    at = text.indexOf(marker, at + 1);
  }
  return positions;
}

/** More than one start or end cannot establish which block belongs to this source update. */
function ownedFooterBlock(
  text: string,
  trace: Pick<JiraTraceRequest, "footerStart" | "footerEnd">,
): readonly [start: number, end: number] | undefined {
  const starts = markerPositions(text, trace.footerStart);
  const ends = markerPositions(text, trace.footerEnd);
  const start = starts[0];
  const end = ends[0];
  if (starts.length !== 1 || ends.length !== 1 || start === undefined || end === undefined)
    return undefined;
  return end > start + trace.footerStart.length ? [start, end + trace.footerEnd.length] : undefined;
}

const TRACE_MARKERS = {
  footerStart: JIRA_REQUIREMENT_TRACE_FOOTER_START,
  footerEnd: JIRA_REQUIREMENT_TRACE_FOOTER_END,
} as const;

/** The one complete block that ends the text, whatever ambiguous markers stand before it. */
function trailingFooterBlock(text: string): readonly [start: number, end: number] | undefined {
  const start = markerPositions(text, TRACE_MARKERS.footerStart).at(-1);
  if (start === undefined) return undefined;
  const block = ownedFooterBlock(text.slice(start), TRACE_MARKERS);
  return block?.[1] === text.length - start ? [start, text.length] : undefined;
}

/**
 * Replay the writer on the submitted text with the footer the stored text carries. The writer has
 * three outputs: the one owned block replaced, a footer appended after ambiguous markers, and no
 * second copy when the submitted text already ends with that footer. The whole result must match,
 * including any text after the block. Plain descriptions compare exactly.
 */
export function matchesTracedDescription(stored: string, submitted: string): boolean {
  if (stored === submitted) return true;
  const block = ownedFooterBlock(stored, TRACE_MARKERS) ?? trailingFooterBlock(stored);
  if (block === undefined) return false;
  const footer = stored.slice(block[0], block[1]);
  return descriptionWithFooter(submitted, { ...TRACE_MARKERS, footer }) === stored;
}

/** The text without the one trace block Keiko owns; unchanged when no single block is owned. */
export function descriptionWithoutFooter(text: string): string {
  return ownedFooterBlock(text, TRACE_MARKERS) === undefined
    ? text
    : descriptionWithFooter(text, { ...TRACE_MARKERS, footer: "" });
}

/** The source requirements a text or a label set names. */
export interface JiraTraceSource {
  /** Scoped references with their criterion, read from the trace footer. */
  readonly references: ReadonlySet<string>;
  /** The same references by content digest instead of document: equal ones read word for word alike. */
  readonly contents: ReadonlySet<string>;
  readonly documents: ReadonlySet<string>;
  readonly requirements: ReadonlySet<string>;
  readonly criteria: ReadonlySet<string>;
  readonly revisions: ReadonlySet<string>;
}

interface FooterReference {
  readonly document: string;
  readonly requirement: string;
  readonly criterion: string | undefined;
  readonly digest: string | undefined;
}

function lineValue(lines: readonly string[], prefix: string): string | undefined {
  return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
}

/** One requirement of the footer: its lines from one reference line to the next. */
function footerReference(lines: readonly string[]): FooterReference {
  const reference = lineValue(lines, JIRA_REQUIREMENT_TRACE_REFERENCE_LINE) ?? "";
  const scopeEnd = reference.indexOf(":");
  return {
    document: reference.slice(0, Math.max(scopeEnd, 0)),
    requirement: reference.slice(scopeEnd + 1),
    criterion: lineValue(lines, JIRA_REQUIREMENT_TRACE_CRITERION_LINE),
    digest: lineValue(lines, JIRA_REQUIREMENT_TRACE_DIGEST_LINE),
  };
}

function footerReferences(description: unknown): readonly FooterReference[] {
  if (typeof description !== "string") return [];
  const text = description.replaceAll("\r\n", "\n");
  const block = ownedFooterBlock(text, TRACE_MARKERS) ?? trailingFooterBlock(text);
  if (block === undefined) return [];
  const lines = text.slice(block[0], block[1]).split("\n");
  const starts = lines.flatMap((line, index) =>
    line.startsWith(JIRA_REQUIREMENT_TRACE_REFERENCE_LINE) ? [index] : [],
  );
  return starts.map((start, index) => footerReference(lines.slice(start, starts[index + 1])));
}

function criterionSuffix({ criterion }: FooterReference): string {
  return criterion === undefined ? "" : `#${criterion}`;
}

function criterionLabel(criterion: string): string {
  return `${JIRA_REQUIREMENT_CRITERION_LABEL_PREFIX}${criterion.replace("/", "-")}`;
}

/** The labels of one kind, or what the footer says where the issue carries none of that kind. */
function labelsWith(
  labels: readonly unknown[],
  prefix: string,
  footer: readonly (string | undefined)[],
): ReadonlySet<string> {
  const given = labels.filter(
    (label): label is string => typeof label === "string" && label.startsWith(prefix),
  );
  return new Set(given.length > 0 ? given : footer.filter((label) => label !== undefined));
}

/** What the fields of an issue or of a draft item prove about their source requirements. */
export function jiraTraceSource(description: unknown, labels: unknown): JiraTraceSource {
  const given = asArray(labels) ?? [];
  const named = footerReferences(description);
  return {
    references: new Set(
      named.map((one) => `${one.document}:${one.requirement}${criterionSuffix(one)}`),
    ),
    contents: new Set(
      named.flatMap((one) =>
        one.digest === undefined ? [] : [`${one.digest}:${one.requirement}${criterionSuffix(one)}`],
      ),
    ),
    documents: labelsWith(
      given,
      JIRA_REQUIREMENT_DOCUMENT_LABEL_PREFIX,
      named.map(({ document }) =>
        document === "" ? undefined : `${JIRA_REQUIREMENT_DOCUMENT_LABEL_PREFIX}${document}`,
      ),
    ),
    requirements: labelsWith(
      given,
      JIRA_REQUIREMENT_LABEL_PREFIX,
      named.map(({ requirement }) => `${JIRA_REQUIREMENT_LABEL_PREFIX}${requirement}`),
    ),
    criteria: labelsWith(
      given,
      JIRA_REQUIREMENT_CRITERION_LABEL_PREFIX,
      named.map(({ criterion }) =>
        criterion === undefined ? undefined : criterionLabel(criterion),
      ),
    ),
    revisions: labelsWith(
      given,
      JIRA_REQUIREMENT_REVISION_LABEL_PREFIX,
      named.map(({ digest }) =>
        digest === undefined ? undefined : `${JIRA_REQUIREMENT_REVISION_LABEL_PREFIX}${digest}`,
      ),
    ),
  };
}

const DOCUMENT_SCOPE = new RegExp(REQUIREMENT_DOCUMENT_SCOPE_PATTERN, "u");
const DECLARED_REFERENCE = /^(.+?)(\/AC\d{1,3})?$/u;

export function jiraDocumentScope(id: string): string | undefined {
  const separator = id.indexOf(":");
  if (separator <= 0 || separator === id.length - 1) return undefined;
  const prefix = id.slice(0, separator);
  return DOCUMENT_SCOPE.test(prefix) ? prefix : undefined;
}

/**
 * What an item's own requirement ids say before the server resolved them against the inventory. An
 * id without its document leaves the document unknown.
 */
export function declaredJiraTraceSource(requirementIds: readonly string[]): JiraTraceSource {
  const documents: string[] = [];
  const requirements: string[] = [];
  const criteria: string[] = [];
  for (const id of requirementIds) {
    const written = id.trim();
    const document = jiraDocumentScope(written);
    const bare = document === undefined ? written : written.slice(document.length + 1);
    const [, requirement, criterion] = DECLARED_REFERENCE.exec(bare) ?? [];
    if (requirement === undefined) continue;
    requirements.push(`${JIRA_REQUIREMENT_LABEL_PREFIX}${requirement}`);
    if (document !== undefined)
      documents.push(`${JIRA_REQUIREMENT_DOCUMENT_LABEL_PREFIX}${document}`);
    if (criterion !== undefined) criteria.push(criterionLabel(`${requirement}${criterion}`));
  }
  return {
    references: new Set(),
    contents: new Set(),
    documents: new Set(documents.length === requirements.length ? documents : []),
    requirements: new Set(requirements),
    criteria: new Set(criteria),
    revisions: new Set(),
  };
}

/**
 * `overlapping`: some but not all requirements are shared, one side names a requirement and the
 * other one criterion of it, or both name a requirement that reads word for word alike in two
 * documents (a Knowledge Pod that was added again). Neither reuse nor a create is proven.
 */
export type JiraTraceSourceComparison = "same" | "different" | "overlapping" | "unknown";
type ProvenComparison = Exclude<JiraTraceSourceComparison, "unknown">;

function compareSets(left: ReadonlySet<string>, right: ReadonlySet<string>): ProvenComparison {
  const shared = [...left].filter((value) => right.has(value)).length;
  if (shared === left.size && shared === right.size) return "same";
  return shared === 0 ? "different" : "overlapping";
}

/** A whole requirement and one of its criteria: `doc:R1` and `doc:R1#AC1`. */
function refines(left: string, right: string): boolean {
  return left.startsWith(`${right}#`) || right.startsWith(`${left}#`);
}

function shareReference(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return [...left].some((one) => [...right].some((other) => one === other || refines(one, other)));
}

function compareRefined(left: ReadonlySet<string>, right: ReadonlySet<string>): ProvenComparison {
  const compared = compareSets(left, right);
  return compared === "different" && shareReference(left, right) ? "overlapping" : compared;
}

function compareReferences(left: JiraTraceSource, right: JiraTraceSource): ProvenComparison {
  const compared = compareRefined(left.references, right.references);
  return compared === "different" && shareReference(left.contents, right.contents)
    ? "overlapping"
    : compared;
}

const CRITERION_SUFFIX = /AC\d{1,3}$/u;

/**
 * The labels read as references, `R1` or `R1#AC1`, so they compare by the same rule as a footer: a
 * requirement of which no criterion is named is meant as a whole. Labels cannot say that one is
 * meant as a whole beside its own criteria; only a footer can. A criterion of no named requirement
 * proves nothing and equals only itself.
 */
function labelReferences({ requirements, criteria }: JiraTraceSource): ReadonlySet<string> {
  const names = [...requirements].map((label) => label.slice(JIRA_REQUIREMENT_LABEL_PREFIX.length));
  const refined = new Set<string>();
  const parts = [...criteria].map((label) => {
    const criterion = CRITERION_SUFFIX.exec(label)?.[0] ?? "";
    const owner = names.find((name) => criterionLabel(`${name}/${criterion}`) === label);
    if (owner === undefined) return `#${label}`;
    refined.add(owner);
    return `${owner}#${criterion}`;
  });
  return new Set([...names.filter((name) => !refined.has(name)), ...parts]);
}

/** Another document is other work, unless it holds the very same requirement text. */
function compareDocuments(left: JiraTraceSource, right: JiraTraceSource): ProvenComparison {
  if (left.documents.size === 0 || right.documents.size === 0) return "same";
  const compared = compareSets(left.documents, right.documents);
  return compared === "different" && shareReference(left.revisions, right.revisions)
    ? "overlapping"
    : compared;
}

function compareLabels(left: JiraTraceSource, right: JiraTraceSource): ProvenComparison {
  const compared = new Set([
    compareRefined(labelReferences(left), labelReferences(right)),
    compareDocuments(left, right),
  ]);
  if (compared.has("different")) return "different";
  return compared.has("overlapping") ? "overlapping" : "same";
}

// A generated id incorporates the document key. Moving the same text to a new pod
// can change both identifiers, so disjoint ids alone cannot authorize a second create.
const DERIVED_ID = /^DRV-[A-P]{8}$/u;

/** Whether a requirement id was generated by Keiko and therefore changes with its document. */
export function isGeneratedRequirementId(id: string): boolean {
  return DERIVED_ID.test(id);
}

// A generated reference as a model may quote it: document scope, id and criterion.
const QUOTED_REFERENCE = /(?:[0-9a-f]{1,64}:)?DRV-[A-P]{8}(?:[#/]AC\d{1,3})?/gu;
const PLACE = "\uE000";
const BRACKETED_PLACES = /[([][\s,;\uE000]{0,200}[)\]]/gu;
const SEPARATORS = new Set([" ", ":", ";", ",", "-", "–", "—", "·", "|"]);

function trimSeparators(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && SEPARATORS.has(text.charAt(start))) start += 1;
  while (end > start && SEPARATORS.has(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/**
 * A summary without generated requirement references. The summary is part of a draft item's
 * identity, so a reference that is renamed with its Pod would let the same work be created twice.
 * A summary that is nothing but references stays as written.
 */
export function withoutGeneratedRequirementIds(summary: string): string {
  const marked = summary.replace(QUOTED_REFERENCE, PLACE);
  if (marked === summary) return summary;
  const open = marked.replace(BRACKETED_PLACES, (group) => (group.includes(PLACE) ? "" : group));
  const words = open.replaceAll(PLACE, " ").replace(/\s+/gu, " ");
  const cleaned = trimSeparators(words);
  return cleaned === "" ? summary : cleaned;
}

function derivedDocuments(source: JiraTraceSource): ReadonlySet<string> | undefined {
  if (source.references.size === 0) {
    const derived = [...source.requirements].some(
      (label) =>
        label.startsWith(JIRA_REQUIREMENT_LABEL_PREFIX) &&
        DERIVED_ID.test(label.slice(JIRA_REQUIREMENT_LABEL_PREFIX.length)),
    );
    return derived ? source.documents : undefined;
  }
  const scopes = new Set<string>();
  for (const reference of source.references) {
    const [scope, id] = reference.split(":");
    if (!DERIVED_ID.test(id?.split("#")[0] ?? "")) continue;
    if (scope === undefined || scope === "") return new Set();
    scopes.add(`${JIRA_REQUIREMENT_DOCUMENT_LABEL_PREFIX}${scope}`);
  }
  return scopes.size === 0 ? undefined : scopes;
}

/**
 * Whether two items derive from the same requirements. The canonical references decide, so an alias
 * of one requirement is the same source and a new content revision stays the same source. Labels
 * decide when a footer is missing on either side; without evidence on both sides nothing is known.
 */
export function compareJiraTraceSources(
  left: JiraTraceSource,
  right: JiraTraceSource,
): JiraTraceSourceComparison {
  const compared =
    left.references.size > 0 && right.references.size > 0
      ? compareReferences(left, right)
      : compareAvailableLabels(left, right);
  if (compared !== "different") return compared;
  const before = derivedDocuments(left);
  const after = derivedDocuments(right);
  if (before === undefined || after === undefined) return compared;
  return before.size === 1 && after.size === 1 && compareSets(before, after) === "same"
    ? "different"
    : "overlapping";
}

function compareAvailableLabels(
  left: JiraTraceSource,
  right: JiraTraceSource,
): JiraTraceSourceComparison {
  if (left.requirements.size === 0 || right.requirements.size === 0) return "unknown";
  return compareLabels(left, right);
}

function appendFooter(text: string, footer: string): string {
  const kept = text.trimEnd();
  if (kept === footer || kept.endsWith(`\n${footer}`)) return kept;
  return joinParagraphs([kept, footer]);
}

/**
 * The description with the footer block in place of an earlier one, or appended when there is none.
 * Only the earlier block itself, from its start line to its end line, is replaced: text before and
 * after it is kept. Missing, repeated or nested markers are ambiguous: retain that text and append
 * the requested footer, without appending another copy on a repeat.
 */
export function descriptionWithFooter(
  description: string | undefined,
  trace: Pick<JiraTraceRequest, "footer" | "footerStart" | "footerEnd">,
): string {
  const text = (description ?? "").replaceAll("\r\n", "\n");
  const block = ownedFooterBlock(text, trace);
  if (block === undefined) return appendFooter(text, trace.footer);
  const [start, end] = block;
  return joinParagraphs([
    text.slice(0, start).trimEnd(),
    trace.footer,
    text.slice(end).replace(/^\n+/u, "").trimEnd(),
  ]);
}

type Fields = Readonly<Record<string, unknown>>;

/** Create: the labels and the footer the create screen offers; reports what was applied. */
export function traceCreateFields(
  fields: Fields,
  metadata: readonly JiraFieldMetadata[],
  trace: JiraTraceRequest,
): Fields {
  const present = Array.isArray(fields.labels) ? (fields.labels as readonly unknown[]) : [];
  const labelsApplied = settable(metadata, "labels", "set");
  const description = fields.description;
  const footerApplied =
    (typeof description === "string" || description === undefined) &&
    settable(metadata, "description", "set");
  let next: Fields = fields;
  if (labelsApplied)
    next = {
      ...next,
      labels: [...present, ...trace.labels.filter((label) => !present.includes(label))],
    };
  if (footerApplied)
    next = {
      ...next,
      description: descriptionWithFooter(
        typeof description === "string" ? description : undefined,
        trace,
      ),
    };
  trace.report?.({
    labelsApplied,
    footerApplied,
    droppedLabels: labelsApplied ? [] : trace.labels,
  });
  return next;
}

type Updates = readonly unknown[];

function isStale(label: string, trace: JiraTraceRequest): boolean {
  return (
    !trace.labels.includes(label) &&
    trace.replaceLabelPrefixes.some((prefix) => label.startsWith(prefix))
  );
}

function stringLabels(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((label) => typeof label === "string")
    ? value
    : undefined;
}

interface LabelChange {
  readonly operation: "add" | "remove";
  readonly value: string;
}

function labelChange(update: unknown): LabelChange | undefined {
  const raw = asRecord(update);
  if (raw?.fieldId !== "labels" || typeof raw.value !== "string") return undefined;
  return raw.operation === "add" || raw.operation === "remove"
    ? { operation: raw.operation, value: raw.value }
    : undefined;
}

/** The caller's own label update is dropped when the trace owns that label's final state. */
function ownsLabel(update: unknown, trace: JiraTraceRequest): boolean {
  const change = labelChange(update);
  if (change === undefined) return false;
  return change.operation === "remove"
    ? trace.labels.includes(change.value)
    : isStale(change.value, trace);
}

function labelsAfter(current: readonly string[], updates: Updates): readonly string[] {
  const labels = new Set(current);
  for (const update of updates) {
    const change = labelChange(update);
    if (change === undefined) continue;
    if (change.operation === "add") labels.add(change.value);
    else labels.delete(change.value);
  }
  return [...labels];
}

interface LabelPlan {
  readonly fields: Fields;
  readonly updates: Updates;
  readonly applied: boolean;
}

/** A replacement set from the caller keeps its human labels and gains the trace. */
function mergeIntoSet(
  fields: Fields,
  metadata: readonly JiraFieldMetadata[],
  trace: JiraTraceRequest,
): Pick<LabelPlan, "fields" | "applied"> {
  const given = stringLabels(fields.labels);
  if (given === undefined || !settable(metadata, "labels", "set"))
    return { fields, applied: false };
  const kept = given.filter((label) => !isStale(label, trace));
  const labels = [...kept, ...trace.labels.filter((label) => !kept.includes(label))];
  return { fields: { ...fields, labels }, applied: true };
}

/** The trace as add/remove updates relative to the labels the caller's own updates leave. */
function mergeIntoUpdates(
  current: readonly string[],
  own: Updates,
  metadata: readonly JiraFieldMetadata[],
  trace: JiraTraceRequest,
): Pick<LabelPlan, "updates" | "applied"> {
  const canAdd = settable(metadata, "labels", "add");
  const canRemove = settable(metadata, "labels", "remove");
  const kept = own.filter((update) => !ownsLabel(update, trace));
  const after = labelsAfter(current, kept);
  const stale = after.filter((label) => isStale(label, trace));
  const add = trace.labels.filter((label) => !after.includes(label));
  const updates = [
    ...kept,
    ...(canRemove ? stale.map((value) => ({ fieldId: "labels", operation: "remove", value })) : []),
    ...(canAdd ? add.map((value) => ({ fieldId: "labels", operation: "add", value })) : []),
  ];
  const fits = updates.length <= JIRA_METADATA_MAX_UPDATES;
  return {
    updates: fits ? updates : own,
    applied: fits && (add.length === 0 || canAdd) && (stale.length === 0 || canRemove),
  };
}

export type TracedEdit =
  | { readonly ok: true; readonly args: CatalogJsonObject }
  | { readonly ok: false; readonly attempt: JiraMutationAttempt };

/**
 * The trace labels merged into the caller's own label intent, so the edit stays one legal
 * mutation: a replacement set carries the trace, add/remove updates are completed by it. Labels
 * the read did not return are unavailable evidence: nothing is guessed from them.
 */
function planLabels(
  args: CatalogJsonObject,
  prior: Record<string, unknown>,
  metadata: readonly JiraFieldMetadata[],
  trace: JiraTraceRequest,
): LabelPlan {
  const fields = asRecord(args.fields ?? {}) ?? {};
  const own = asArray(args.updates ?? []) ?? [];
  if (Object.hasOwn(fields, "labels"))
    return { ...mergeIntoSet(fields, metadata, trace), updates: own };
  const current = stringLabels(prior.labels);
  if (current === undefined) return { fields, updates: own, applied: false };
  return { fields, ...mergeIntoUpdates(current, own, metadata, trace) };
}

interface FooterPlan {
  readonly applied: boolean;
  readonly base: string | undefined;
}

/**
 * The footer is written only into a plain-text description the instance lets the edit set, and
 * only over a description whose current value is known: a read that omits the field is unavailable
 * evidence, whereas an explicit `null` establishes an empty description.
 */
function planFooter(
  args: CatalogJsonObject,
  prior: Record<string, unknown>,
  metadata: readonly JiraFieldMetadata[],
): FooterPlan {
  const given = asRecord(args.fields ?? {})?.description;
  const known = Object.hasOwn(prior, "description") ? prior.description : undefined;
  const base = typeof given === "string" ? given : known;
  const plain =
    typeof given === "string" ||
    (given === undefined && (base === null || typeof base === "string"));
  const applied = settable(metadata, "description", "set") && plain;
  return { applied, base: typeof base === "string" ? base : undefined };
}

/**
 * Edit: the trace merged into the model's own arguments after one direct read of the issue's labels
 * and description, so an outdated revision label is replaced and the footer rewritten in place.
 */
export async function traceEditArguments(
  request: JiraMutationRequest,
  issueKey: string,
  args: CatalogJsonObject,
  metadata: readonly JiraFieldMetadata[],
  trace: JiraTraceRequest,
): Promise<TracedEdit> {
  const prior = await readJiraMutationIssue(request, issueKey, ["labels", "description"]);
  if (!prior.ok) return { ok: false, attempt: prior };
  const labels = planLabels(args, prior.fields, metadata, trace);
  const footer = planFooter(args, prior.fields, metadata);
  trace.report?.({
    labelsApplied: labels.applied,
    footerApplied: footer.applied,
    droppedLabels: labels.applied ? [] : trace.labels,
  });
  const fields = footer.applied
    ? { ...labels.fields, description: descriptionWithFooter(footer.base, trace) }
    : labels.fields;
  return {
    ok: true,
    args: {
      ...args,
      ...(Object.keys(fields).length === 0 ? {} : { fields }),
      ...(labels.updates.length === 0 ? {} : { updates: labels.updates }),
    } as CatalogJsonObject,
  };
}
