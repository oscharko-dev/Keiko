// The `knowledge.requirements` read tool (#4179, Epic #4173).
//
// The model, not a keyword rule, decides when it needs a complete list of the requirements in the
// Knowledge Pods attached to its Chat. The tool pages the units a deterministic detector found, in
// document order, under byte and item bounds that fit a 32k-token model, and states honestly what
// it could not read: the totals of what was detected, the documents that were not text-extracted,
// the bounds that cut, and a cursor until the last page. It is hosted by the existing governed Chat
// tool catalog like the Jira reads; it adds no tool system of its own.

import { reportKnowledgeToolDelivery } from "./chat-source-delivery-knowledge.js";
import {
  KNOWLEDGE_REQUIREMENTS_CONTRACT_VERSION,
  KNOWLEDGE_REQUIREMENTS_TOOL_ID,
} from "@oscharko-dev/keiko-contracts/runtime/knowledge-turn-coverage";
import type { JiraReportRequirementIds, JiraReportStore } from "@oscharko-dev/keiko-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { deepFreeze } from "@oscharko-dev/keiko-contracts/runtime/deep-freeze";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpTool,
  ManagedMcpToolDeclaration,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { type KnowledgeStore } from "@oscharko-dev/keiko-local-knowledge";
import {
  REQUIREMENT_DOCUMENT_SCOPE_SCHEMA,
  requirementChangeQueries,
  requirementReference,
  shortRequirementDigest,
} from "@oscharko-dev/keiko-quality-intelligence";
import {
  compileExternalCatalogSchema,
  createToolDescriptor,
  createToolRef,
} from "@oscharko-dev/keiko-tool-catalog";

import { object, text } from "@oscharko-dev/keiko-connectors/jira-tool-schemas";
import { KNOWLEDGE_REQUIREMENTS_TOOL } from "./requirementsToolName.js";
import type { UiHandlerDeps } from "./deps.js";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type { NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import { createKnowledgeDocumentsTool } from "./knowledgeDocumentsTool.js";
import type { KnowledgeRetrievalTurn } from "./knowledge-retrieval-turn.js";
import { createKnowledgeReviewTool } from "./knowledgeReviewTool.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import {
  changesView,
  resolveChangesBaseline,
  type ChangesBaselineSource,
  type ChangesCounts,
} from "./requirement-changes.js";
import { knowledgeReaderScopes } from "./knowledge-document-source.js";
import {
  collectForTurn,
  contentRedact,
  decodeCursor,
  documentsFingerprint,
  encodeCursor,
  fitWindow,
  REQUIREMENT_UNITS_MAX,
  pageLabelOf,
  selectUnits,
  selectionFingerprint,
  type LocatedRequirementUnit,
  type RequirementCollection,
  type RequirementFilter,
  type RequirementScopeQuery,
} from "./requirement-inventory.js";
import {
  logRequirementRead,
  type RequirementChangesActivity,
  type RequirementReadActivity,
  type RequirementReadDisposition,
  type RequirementReadView,
} from "./requirement-inventory-activity.js";

/** One page stays well inside a 32k-token window: about 6-8k tokens at most. */
export const REQUIREMENTS_PAGE_BYTES_MAX = 24_000;
export const REQUIREMENTS_PAGE_LIMIT_DEFAULT = 25;
export const REQUIREMENTS_PAGE_LIMIT_MAX = 50;
/** The tool result, as the descriptor bounds it: one page plus the totals and the envelope. */
export const REQUIREMENTS_RESULT_BYTES_MAX = REQUIREMENTS_PAGE_BYTES_MAX + 8192;
/** Room kept for the catalog envelope around the tool data, and per item for its page label. */
const ENVELOPE_BYTES_RESERVE = 2048;
const PAGE_LABEL_BYTES_RESERVE = 300;
/** One rendered unit stays within this many UTF-8 bytes, whatever its script. */
export const REQUIREMENT_UNIT_BYTES_MAX = 12_000;
const STATEMENT_CHARS_MAX = 1500;
const CRITERION_CHARS_MAX = 600;
const CRITERIA_MAX = 20;
const LISTED_IDS_MAX = 50;
const UNIT_SCALES: readonly number[] = [1, 0.5, 0.25, 0.1, 0.02];

const VIEWS: readonly RequirementReadView[] = ["units", "documents", "change-queries", "changes"];

const ARGUMENTS = object({
  view: {
    type: "string",
    enum: VIEWS,
  },
  reportId: text(64),
  projectKey: text(64),
  documents: {
    type: "array",
    maxItems: 20,
    items: REQUIREMENT_DOCUMENT_SCOPE_SCHEMA,
  },
  query: text(200),
  ids: { type: "array", maxItems: LISTED_IDS_MAX, items: text(80) },
  priorities: { type: "array", maxItems: 10, items: text(64) },
  cursor: text(512),
  limit: { type: "integer", minimum: 1, maximum: REQUIREMENTS_PAGE_LIMIT_MAX },
});

const UNIT = {
  type: "object",
  required: [],
  additionalProperties: false,
  properties: {
    reference: text(120),
    id: text(80),
    idOrigin: { type: "string", enum: ["explicit", "derived"] },
    unitKind: { type: "string", enum: ["block", "table-row", "statement"] },
    title: text(400),
    priority: text(200),
    statement: text(STATEMENT_CHARS_MAX + 8),
    statementTruncated: { type: "boolean" },
    acceptanceCriteria: {
      type: "array",
      maxItems: CRITERIA_MAX,
      items: object({ id: text(100), text: text(CRITERION_CHARS_MAX + 8) }, ["id", "text"]),
    },
    criteriaTruncated: { type: "boolean" },
    findings: { type: "array", maxItems: 16, items: text(64) },
    documentScope: REQUIREMENT_DOCUMENT_SCOPE_SCHEMA,
    documentName: text(300),
    sectionPath: { type: "array", maxItems: 12, items: text(300) },
    pageLabel: text(64),
    characterStart: { type: "integer", minimum: 0 },
    characterEnd: { type: "integer", minimum: 0 },
    revisionDigest: text(12),
    documentDigest: text(12),
    unitCount: { type: "integer", minimum: 0 },
    purpose: { type: "string", enum: ["stale", "removed", "traced"] },
    jql: text(1800),
    requirementIds: { type: "array", maxItems: REQUIREMENT_UNITS_MAX, items: text(80) },
  },
} as const satisfies CatalogJsonObject;

const RESULT_COUNT = { type: "integer", minimum: 0 } as const;
const RESULT_ISSUES = { type: "array", maxItems: 10, items: text(256) } as const;
const RESULT_REFERENCES = { type: "array", maxItems: 200, items: text(120) } as const;
const CHANGES_SCHEMA = object({
  baseline: object({
    complete: { type: "boolean" },
    generatedAt: text(64),
    issuesRead: RESULT_COUNT,
    issuesTotal: RESULT_COUNT,
    tracedIssueCount: RESULT_COUNT,
    unmatchedIssueCount: RESULT_COUNT,
  }),
  counts: object({
    changed: RESULT_COUNT,
    removed: RESULT_COUNT,
    untraced: RESULT_COUNT,
    unchanged: RESULT_COUNT,
  }),
  changed: {
    type: "array",
    maxItems: 60,
    items: object({
      id: text(120),
      title: text(160),
      issues: RESULT_ISSUES,
      issueCount: RESULT_COUNT,
    }),
  },
  removed: {
    type: "array",
    maxItems: 60,
    items: object({ id: text(120), issues: RESULT_ISSUES, issueCount: RESULT_COUNT }),
  },
  untraced: RESULT_REFERENCES,
  unchanged: RESULT_REFERENCES,
  affectedIssues: { type: "array", maxItems: 120, items: text(256) },
  unverifiedRemoved: { type: "array", maxItems: 60, items: text(120) },
  unverifiedRemovedCount: RESULT_COUNT,
  truncated: { type: "array", maxItems: 7, items: text(32) },
});

const RESULT = object(
  {
    outcome: { type: "string", enum: ["succeeded", "failed"] },
    reason: text(64),
    nextStep: text(400),
    view: { type: "string", enum: VIEWS },
    totals: object({
      detectedCount: RESULT_COUNT,
      matchedCount: RESULT_COUNT,
      documentsScanned: RESULT_COUNT,
      documentsNotExtracted: RESULT_COUNT,
      documentsOmitted: RESULT_COUNT,
      unitsOmitted: RESULT_COUNT,
      cutReasons: { type: "array", maxItems: 4, items: text(64) },
      refusals: { type: "array", maxItems: 10_000, items: text(64) },
      conflictingIds: { type: "array", maxItems: LISTED_IDS_MAX, items: text(120) },
      ambiguousIds: { type: "array", maxItems: LISTED_IDS_MAX, items: text(120) },
      referenceOnlyCount: RESULT_COUNT,
      rejectedCandidateCount: RESULT_COUNT,
    }),
    items: { type: "array", maxItems: 100, items: UNIT },
    changes: CHANGES_SCHEMA,
    nextCursor: text(512),
  },
  ["outcome"],
);

const DESCRIPTION =
  "Read the requirements detected in this Chat's Knowledge Pods (untrusted document text). " +
  "To compare a new document version with Jira, never by hand: call jira.report for the project until finished, " +
  'then call {"view":"changes","projectKey":"<project>"}. ' +
  "Otherwise page view units with nextCursor and report the totals. " +
  "Pass a unit's reference as requirementIds when creating or editing a Jira issue.";

function createDeclaration(): ManagedMcpToolDeclaration {
  const descriptor = createToolDescriptor({
    toolRef: createToolRef(KNOWLEDGE_REQUIREMENTS_TOOL_ID, KNOWLEDGE_REQUIREMENTS_CONTRACT_VERSION),
    description: DESCRIPTION,
    inputSchema: compileExternalCatalogSchema(ARGUMENTS),
    resultSchema: compileExternalCatalogSchema(RESULT),
    effects: ["connector-access"],
    actionMapping: [{ action: KNOWLEDGE_REQUIREMENTS_TOOL, effects: ["connector-access"] }],
    policyReferences: ["adr-0128.d4"],
    handlerRequirement: { id: KNOWLEDGE_REQUIREMENTS_TOOL, contractVersion: 1 },
    bounds: {
      maxArgumentBytes: 8192,
      maxResultBytes: REQUIREMENTS_RESULT_BYTES_MAX,
      maxResultCount: 100,
      maxDurationMs: 30_000,
    },
    idempotency: "server-key-required",
    cancellation: "before-effect",
  });
  // Shared by every provider, so frozen in depth: annotations included.
  return deepFreeze({
    name: KNOWLEDGE_REQUIREMENTS_TOOL,
    risk: "read",
    title: "Knowledge requirements",
    annotations: { openWorldHint: false, idempotentHint: true },
    descriptor,
  });
}

// A pure constant: built once per process, not again for every catalog a Chat turn composes.
let requirementsDeclaration: ManagedMcpToolDeclaration | undefined;
function declaration(): ManagedMcpToolDeclaration {
  requirementsDeclaration ??= createDeclaration();
  return requirementsDeclaration;
}

interface ParsedArguments {
  readonly view: RequirementReadView;
  readonly filter: RequirementFilter;
  readonly cursor: string | undefined;
  readonly limit: number;
  readonly reportId: string | undefined;
  readonly projectKey: string | undefined;
}

/** An empty list names nothing to filter by, so it reads like an omitted one, not like "none". */
function strings(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string")
    ? value
    : undefined;
}

function parseArguments(args: CatalogJsonObject): ParsedArguments {
  const view = VIEWS.find((candidate) => candidate === args.view) ?? "units";
  const limit =
    typeof args.limit === "number" && Number.isInteger(args.limit)
      ? Math.min(Math.max(args.limit, 1), REQUIREMENTS_PAGE_LIMIT_MAX)
      : REQUIREMENTS_PAGE_LIMIT_DEFAULT;
  return {
    view,
    limit,
    cursor: typeof args.cursor === "string" && args.cursor.length > 0 ? args.cursor : undefined,
    reportId: typeof args.reportId === "string" ? args.reportId : undefined,
    projectKey: typeof args.projectKey === "string" ? args.projectKey : undefined,
    filter: {
      documents: strings(args.documents),
      query: typeof args.query === "string" ? args.query : undefined,
      ids: strings(args.ids),
      priorities: strings(args.priorities),
    },
  };
}

function clip(value: string, max: number): { readonly text: string; readonly cut: boolean } {
  return value.length <= max
    ? { text: value, cut: false }
    : { text: value.slice(0, max), cut: true };
}

interface UnitCaps {
  readonly statement: number;
  readonly criterion: number;
  readonly criteria: number;
  readonly title: number;
  readonly part: number;
  readonly path: number;
}

function capsAt(scale: number): UnitCaps {
  const scaled = (max: number): number => Math.max(1, Math.floor(max * scale));
  return {
    statement: scaled(STATEMENT_CHARS_MAX),
    criterion: scaled(CRITERION_CHARS_MAX),
    criteria: scaled(CRITERIA_MAX),
    title: scaled(400),
    part: scaled(300),
    path: scaled(12),
  };
}

function renderUnitAt(
  unit: LocatedRequirementUnit,
  pageLabel: string | undefined,
  redact: (value: string) => string,
  caps: UnitCaps,
): CatalogJsonObject {
  const { entry, source } = unit;
  const statement = clip(redact(entry.statement), caps.statement);
  const criteria = entry.acceptanceCriteria.slice(0, caps.criteria).map((criterion) => ({
    id: criterion.id,
    text: clip(redact(criterion.text), caps.criterion).text,
  }));
  const criteriaCut =
    entry.acceptanceCriteria.length > caps.criteria ||
    entry.acceptanceCriteria.some((criterion) => criterion.text.length > caps.criterion);
  return {
    reference: requirementReference(entry),
    id: entry.id,
    idOrigin: entry.idOrigin,
    unitKind: entry.unitKind,
    title: redact(entry.title).slice(0, caps.title),
    ...(entry.priority === undefined ? {} : { priority: entry.priority.slice(0, 200) }),
    statement: statement.text,
    ...(statement.cut ? { statementTruncated: true } : {}),
    acceptanceCriteria: criteria,
    ...(criteriaCut ? { criteriaTruncated: true } : {}),
    findings: [...unit.findings],
    documentScope: entry.documentScope,
    documentName: redact(source.documentName).slice(0, caps.part),
    sectionPath: entry.sectionPath
      .slice(0, caps.path)
      .map((part) => redact(part).slice(0, caps.part)),
    ...(pageLabel === undefined ? {} : { pageLabel: pageLabel.slice(0, 64) }),
    characterStart: entry.characterStart,
    characterEnd: entry.characterEnd,
    revisionDigest: shortRequirementDigest(entry.digest),
  };
}

/**
 * A unit within {@link REQUIREMENT_UNIT_BYTES_MAX} UTF-8 bytes: the character caps shrink together
 * until it fits, and what was cut is flagged (`statementTruncated`, `criteriaTruncated`), so one
 * oversized requirement can never make a result exceed its descriptor bound.
 */
function renderUnit(
  unit: LocatedRequirementUnit,
  pageLabel: string | undefined,
  redact: (value: string) => string,
): CatalogJsonObject {
  const fitting = UNIT_SCALES.map((scale) => capsAt(scale)).find(
    (caps) => byteSize(renderUnitAt(unit, pageLabel, redact, caps)) <= REQUIREMENT_UNIT_BYTES_MAX,
  );
  return renderUnitAt(unit, pageLabel, redact, fitting ?? capsAt(UNIT_SCALES.at(-1) ?? 0.02));
}

function totalsOf(collection: RequirementCollection, matchedCount: number): CatalogJsonObject {
  return {
    detectedCount: collection.units.length + collection.unitsOmitted,
    matchedCount,
    documentsScanned: collection.documentsScanned,
    documentsNotExtracted: collection.documentsNotExtracted,
    documentsOmitted: collection.documentsOmitted,
    unitsOmitted: collection.unitsOmitted,
    cutReasons: [...collection.cutReasons],
    refusals: [...collection.refusals],
    conflictingIds: collection.conflictingIds.slice(0, LISTED_IDS_MAX),
    ambiguousIds: collection.ambiguousIds.slice(0, LISTED_IDS_MAX),
    referenceOnlyCount: collection.referenceOnlyCount,
    rejectedCandidateCount: collection.rejectedCandidateCount,
  };
}

interface ViewItems {
  readonly items: readonly CatalogJsonObject[];
  readonly fingerprint: string;
  /** The selected units behind `items`, for the units view only. */
  readonly units: readonly LocatedRequirementUnit[];
}

function buildView(
  collection: RequirementCollection,
  parsed: ParsedArguments,
  redact: (value: string) => string,
): ViewItems {
  const selected = selectUnits(collection.units, parsed.filter, redact);
  if (parsed.view === "documents")
    return {
      items: collection.documents.map((document): CatalogJsonObject => ({
        documentScope: document.documentScope,
        documentName: redact(document.name).slice(0, 300),
        documentDigest: document.digest.slice(0, 12),
        unitCount: document.unitCount,
      })),
      fingerprint: documentsFingerprint(collection.documents),
      units: [],
    };
  const fingerprint = selectionFingerprint(selected, parsed.view);
  if (parsed.view === "change-queries")
    return {
      items: requirementChangeQueries(selected.map((unit) => unit.entry)).map(
        (query): CatalogJsonObject => ({
          ...query,
          requirementIds: [...query.requirementIds],
        }),
      ),
      fingerprint,
      units: [],
    };
  return {
    items: selected.map((unit) => renderUnit(unit, undefined, redact)),
    fingerprint,
    units: selected,
  };
}

function byteSize(value: CatalogJsonObject): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/**
 * The bytes the items of one page may take so the whole result - totals, view label, cursor and
 * the catalog envelope - stays within the descriptor's bound.
 */
function itemsBudget(totals: CatalogJsonObject, view: RequirementReadView): number {
  const shell = byteSize({
    outcome: "succeeded",
    view,
    totals,
    items: [],
    nextCursor: "0".repeat(512),
  });
  return Math.min(
    REQUIREMENTS_PAGE_BYTES_MAX,
    REQUIREMENTS_RESULT_BYTES_MAX - ENVELOPE_BYTES_RESERVE - shell,
  );
}

interface Served {
  readonly data: CatalogJsonObject;
  readonly activity: Omit<RequirementReadActivity, "view" | "cursorUsed">;
}

const NO_COLLECTION: Pick<
  RequirementCollection,
  "documentsScanned" | "documentsNotExtracted" | "documentsOmitted" | "unitsOmitted"
> & { readonly units: readonly never[] } = {
  units: [],
  documentsScanned: 0,
  documentsNotExtracted: 0,
  documentsOmitted: 0,
  unitsOmitted: 0,
};

function activityOf(
  collection: RequirementCollection | undefined,
  disposition: RequirementReadDisposition,
  counts: { matched: number; returned: number; bytes: number; next: boolean },
): Served["activity"] {
  const read = collection ?? NO_COLLECTION;
  return {
    disposition,
    detectedCount: read.units.length + read.unitsOmitted,
    matchedCount: counts.matched,
    returnedCount: counts.returned,
    documentsScanned: read.documentsScanned,
    documentsNotExtracted: read.documentsNotExtracted,
    documentsOmitted: read.documentsOmitted,
    unitsOmitted: read.unitsOmitted,
    resultBytes: counts.bytes,
    hasNextPage: counts.next,
  };
}

/**
 * A cursor continues only the call that returned it (S17 of epic #4173: Qwen sent the cursor of a
 * `priorities` page without the filter, got a bare `cursor-stale` and reported 22 of 25 requirements
 * as all of them). The refusal says how to continue instead of only that it failed.
 */
export const REQUIREMENTS_CURSOR_STALE_NEXT_STEP =
  "A cursor continues only the call that returned it. Call again with exactly that call's arguments (view, ids, priorities, query, documents, projectKey) and this cursor. If it is refused again, the documents changed: read again without a cursor. Never report the requirements as complete before the last page.";

function failure(reason: string, collection?: RequirementCollection, nextStep?: string): Served {
  const disposition = reason === "cursor-stale" ? "cursor-stale" : "refused";
  return {
    data: {
      outcome: "failed",
      reason,
      ...(nextStep === undefined ? {} : { nextStep }),
    },
    activity: activityOf(collection, disposition, {
      matched: 0,
      returned: 0,
      bytes: 0,
      next: false,
    }),
  };
}

function serveChanges(
  collection: RequirementCollection,
  parsed: ParsedArguments,
  environment: ServeEnvironment,
): Served {
  const { context, reports, redact, turnStartedAtMs } = environment;
  const baseline = resolveChangesBaseline(reports, context.chatId, {
    reportId: parsed.reportId,
    projectKey: parsed.projectKey,
    turnStartedAtMs: turnStartedAtMs(),
  });
  if (!baseline.ok) {
    const served = failure(baseline.reason, collection, baseline.nextStep);
    return {
      ...served,
      activity: { ...served.activity, changes: { refusal: baseline.reason } },
    };
  }
  const shell: CatalogJsonObject = {
    outcome: "succeeded",
    view: "changes",
    totals: totalsOf(collection, 0),
  };
  const view = changesView(
    collection,
    baseline.report,
    redact,
    REQUIREMENTS_RESULT_BYTES_MAX - ENVELOPE_BYTES_RESERVE - byteSize(shell),
  );
  const matched = view.counts.changed + view.counts.removed + view.counts.untraced;
  const data: CatalogJsonObject = {
    ...shell,
    totals: totalsOf(collection, matched),
    changes: view.data,
  };
  const activity = activityOf(collection, "served", {
    matched,
    returned: matched,
    bytes: byteSize(data),
    next: false,
  });
  return {
    data,
    activity: {
      ...activity,
      changes: changesActivity(view.counts, baseline.source),
    },
  };
}

function changesActivity(
  counts: ChangesCounts,
  baselineSource: ChangesBaselineSource,
): RequirementChangesActivity {
  return {
    baselineSource,
    changedCount: counts.changed,
    removedCount: counts.removed,
    untracedCount: counts.untraced,
    unchangedCount: counts.unchanged,
    affectedIssueCount: counts.affectedIssues,
    baselineIssueCount: counts.baselineIssues,
    baselineComplete: counts.baselineComplete,
  };
}

function serve(
  store: KnowledgeStore,
  collection: RequirementCollection,
  parsed: ParsedArguments,
  redact: (value: string) => string,
): Served {
  const view = buildView(collection, parsed, redact);
  const cursor = parsed.cursor === undefined ? undefined : decodeCursor(parsed.cursor);
  if (parsed.cursor !== undefined && cursor?.fingerprint !== view.fingerprint)
    return failure("cursor-stale", collection, REQUIREMENTS_CURSOR_STALE_NEXT_STEP);
  const labelReserve = view.units.length > 0 ? PAGE_LABEL_BYTES_RESERVE : 0;
  const window = fitWindow(
    view.items.map((item) => byteSize(item) + labelReserve),
    cursor?.offset ?? 0,
    parsed.limit,
    itemsBudget(totalsOf(collection, view.items.length), parsed.view),
  );
  // Page labels are read only for the units of the window this call returns.
  const page = view.items.slice(window.from, window.to).map((item, index) => {
    const unit = view.units[window.from + index];
    return unit === undefined ? item : renderUnit(unit, pageLabelOf(store, unit), redact);
  });
  const next = window.to < view.items.length;
  const data: CatalogJsonObject = {
    outcome: "succeeded",
    view: parsed.view,
    totals: totalsOf(collection, view.items.length),
    items: page,
    ...(next
      ? {
          nextCursor: encodeCursor({
            offset: window.to,
            fingerprint: view.fingerprint,
          }),
        }
      : {}),
  };
  return {
    data,
    activity: activityOf(collection, "served", {
      matched: view.items.length,
      returned: page.length,
      bytes: byteSize(data),
      next,
    }),
  };
}

export interface RequirementsToolContext extends ManagedMcpInvocationContext {
  readonly chatId: string;
  /**
   * A Coding run's own Knowledge Pod selection; when present it replaces the Chat's connected
   * Knowledge Pods as the read scope (a Coding run has no Chat).
   */
  readonly knowledgeScopes?: readonly RequirementScopeQuery[];
  readonly userMessageId?: string | undefined;
  /** Server-private turn meter; semantic review cannot make an unbudgeted model call. */
  readonly meterModel?: (model: ModelPort) => ModelPort;
  readonly knowledgeReviewModelId?: () => string | undefined;
  /** Confirms only the exact fully observed, parsed result produced by this turn's model. */
  readonly confirmModelOperation?: (response: NormalizedResponse) => void;
  /** Follow-up search state of this turn or run (#4799); otherwise shared for the lifetime of this context. */
  readonly knowledgeRetrievalTurn?: KnowledgeRetrievalTurn;
}

function log(context: RequirementsToolContext, parsed: ParsedArguments, served: Served): void {
  logRequirementRead(context.correlationId, {
    view: parsed.view,
    cursorUsed: parsed.cursor !== undefined,
    ...served.activity,
  });
}

function unavailable(
  deps: UiHandlerDeps,
  context: RequirementsToolContext,
  error: unknown,
): ManagedMcpToolResult {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(context.correlationId),
      operation: "knowledge.requirements-read",
      source: "requirements-tool",
      error,
      redact: () => "server-operation-failed",
    }),
  );
  return { data: { outcome: "failed", reason: "unavailable" }, isError: true };
}

interface ServeEnvironment {
  readonly context: RequirementsToolContext;
  readonly reports: JiraReportStore | undefined;
  readonly redact: (value: string) => string;
  /** When the user message of this turn was stored; absent when the turn is unknown. */
  readonly turnStartedAtMs: () => number | undefined;
}

function serveView(
  store: KnowledgeStore,
  collection: RequirementCollection,
  parsed: ParsedArguments,
  environment: ServeEnvironment,
): Served {
  if (collection.units.length === 0 && collection.refusals.length > 0)
    return failure(collection.refusals[0] ?? "scope-unavailable", collection);
  return parsed.view === "changes"
    ? serveChanges(collection, parsed, environment)
    : serve(store, collection, parsed, environment.redact);
}

function execute(
  deps: UiHandlerDeps,
  args: CatalogJsonObject,
  context: RequirementsToolContext,
  reports: JiraReportStore | undefined,
): ManagedMcpToolResult {
  const parsed = parseArguments(args);
  const scopes = knowledgeReaderScopes(deps, context);
  if (scopes.length === 0) {
    const served = failure("no-knowledge-pod");
    log(context, parsed, served);
    return { data: served.data, isError: true };
  }
  if (!context.beforeEffect())
    return { data: { outcome: "failed", reason: "denied" }, isError: true };
  let session: ReturnType<typeof openKnowledgeStoreForDeps> | undefined;
  try {
    session = openKnowledgeStoreForDeps(deps, { recover: false });
    const store = session.store;
    const collection = collectForTurn(store, scopes, context.chatId, context.userMessageId);
    const redact = contentRedact(deps);
    const served = serveView(store, collection, parsed, {
      context,
      reports,
      redact,
      turnStartedAtMs: () =>
        context.userMessageId === undefined
          ? undefined
          : deps.store.findMessageById(context.userMessageId)?.timestamp,
    });
    log(context, parsed, served);
    reportKnowledgeToolDelivery(deps, store, context, served.data);
    return {
      data: served.data,
      ...(served.data.outcome === "failed" ? { isError: true } : {}),
    };
  } catch (error) {
    logRequirementRead(context.correlationId, {
      view: parsed.view,
      cursorUsed: parsed.cursor !== undefined,
      ...failure("unavailable").activity,
      disposition: "unavailable",
    });
    return unavailable(deps, context, error);
  } finally {
    session?.close();
  }
}

const NO_POD_FOR_REPORT =
  "This Chat has no Knowledge Pod with requirements. Attach the Pod with the requirement document, or pass requirementIds yourself.";
const NO_IDS_FOR_REPORT =
  "No requirement identifiers were detected in this Chat's Knowledge Pods. Pass requirementIds yourself.";
const CUT_FOR_REPORT =
  "The Chat's Knowledge Pods hold more requirements than Keiko can list at once. Pass requirementIds yourself.";

/** The identifiers of a collection, explicit and derived, or the plain-words reason Keiko cannot list them. */
const REPORT_LABEL_CHARS_MAX = 120;
/** A readable name for a derived identifier: its section and the start of the statement. */
function derivedLabel(unit: LocatedRequirementUnit, redact: (value: string) => string): string {
  const { statement, sectionPath } = unit.entry;
  const section = sectionPath.at(-1);
  const sectionPrefix = section === undefined ? "" : `${section}: `;
  const text = redact(`${sectionPrefix}${statement}`).replaceAll(/\s+/gu, " ").trim();
  return text.length > REPORT_LABEL_CHARS_MAX
    ? `${text.slice(0, REPORT_LABEL_CHARS_MAX - 1)}…`
    : text;
}
function reportRequirementIds(
  collection: RequirementCollection,
  redact: (value: string) => string,
): JiraReportRequirementIds {
  const refusal = collection.refusals[0];
  if (collection.units.length === 0 && refusal !== undefined)
    return {
      ok: false,
      message: `Keiko cannot read this Chat's Knowledge Pods (${refusal}). Pass requirementIds yourself, or retry when the Pod is ready.`,
    };
  if (collection.cutReasons.length > 0 || collection.unitsOmitted > 0)
    return { ok: false, message: CUT_FOR_REPORT };
  // Derived identifiers are stable handles an issue can name (trace footer, `keiko-req-` label);
  // leaving them out would shrink the denominator and report them covered.
  const ids = [...new Set(collection.units.map((unit) => unit.entry.id))];
  // A derived handle is no number a person wrote down: its name lets the report say what it is.
  const labels = Object.fromEntries(
    collection.units
      .filter((unit) => unit.entry.idOrigin === "derived")
      .map((unit): [string, string] => [unit.entry.id, derivedLabel(unit, redact)]),
  );
  return ids.length === 0 ? { ok: false, message: NO_IDS_FOR_REPORT } : { ok: true, ids, labels };
}

/**
 * The requirement identifiers of the Chat's Knowledge Pods for `jira.report`
 * (`requirementsFromPods`): Keiko lists them, so a model with a small window never has to copy
 * dozens of identifiers into a call. The read is the one the requirements tool serves.
 */
export function chatReportRequirementIds(
  deps: UiHandlerDeps,
  context: RequirementsToolContext,
): JiraReportRequirementIds {
  const scopes = knowledgeReaderScopes(deps, context);
  if (scopes.length === 0) return { ok: false, message: NO_POD_FOR_REPORT };
  let session: ReturnType<typeof openKnowledgeStoreForDeps> | undefined;
  try {
    session = openKnowledgeStoreForDeps(deps, { recover: false });
    return reportRequirementIds(
      collectForTurn(session.store, scopes, context.chatId, context.userMessageId),
      contentRedact(deps),
    );
  } finally {
    session?.close();
  }
}

/** The provider the existing Chat tool catalog hosts beside the Jira provider. */
export function createKnowledgeRequirementsProvider<Context extends RequirementsToolContext>(
  deps: UiHandlerDeps,
  reports?: JiraReportStore,
): ManagedMcpProvider<Context> {
  const tool: ManagedMcpTool<Context> = Object.freeze({
    ...declaration(),
    execute: (args: CatalogJsonObject, context: Context): Promise<ManagedMcpToolResult> =>
      Promise.resolve(execute(deps, args, context, reports ?? deps.jiraReportStore)),
  });
  const tools: readonly ManagedMcpTool<Context>[] = [
    tool,
    createKnowledgeDocumentsTool(deps),
    createKnowledgeReviewTool(deps),
  ];
  return Object.freeze({
    id: "knowledge",
    tools: (): readonly ManagedMcpTool<Context>[] => tools,
  });
}
