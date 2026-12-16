// Which PDF, Word and Excel files of a connected folder join the automatic retrieval (#4757).
//
// The code-first search reads text files only. A folder that holds only documents therefore found
// nothing at all, and the answer claimed the folder was empty. This module searches the text of the
// folder's documents through the shared reader and names the ones the request should read; the
// document lane (`grounded-document-evidence.ts`) then bounds, cites and discloses them.
//
// Documents lead when the folder is mostly documents, the search found no text file, or the
// question asks for documents: then the best matches come first and the rest follow, so "summarize
// the PDF" works without a matching word. Otherwise text and code stay first, and only a document
// that clearly matches the question joins them.

import type {
  OmittedContextEntry,
  RetrievalQuery,
  SelectedScope,
} from "@oscharko-dev/keiko-contracts/connected-context";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  searchScopeDocuments,
  type ScopeDocumentSearch,
  type SearchScope,
  type WorkspaceFs,
} from "@oscharko-dev/keiko-workspace";
import { connectedFolderDocuments } from "./connected-folder-documents.js";
import {
  throwIfDocumentCancelled,
  type ConnectedDocumentCache,
} from "./connected-document-reader.js";
import { correlationIdOrUnknown } from "./correlation.js";
import type { DocumentEvidenceResult } from "./grounded-document-evidence.js";
import { getServerLogger } from "./observability/index.js";

const LEADING_DOCUMENTS_MAX = 8;
const JOINING_DOCUMENTS_MAX = 2;
const JOINING_SHARE_MIN = 0.5;
const FOLDER_SEARCH_MS = 20_000;
/** Finding the documents walks the folder once more, about a second per this many files. */
const JOINING_FOLDER_FILES_MAX = 4_000;

export type FolderDocumentBasis =
  /** The scope names its files, or the question already selected the documents. */
  | "selected-files"
  | "no-documents"
  /** Text answered from a large folder; looking for documents would have walked it again. */
  | "large-text-folder"
  /** Documents lead: they are what this folder or this question is about. */
  | "documents-lead"
  /** Text leads; only clearly matching documents joined. */
  | "documents-join";

export interface FolderDocumentSelection {
  readonly paths: readonly string[];
  readonly basis: FolderDocumentBasis;
  readonly candidateCount: number;
  readonly searchedCount: number;
  readonly incomplete: boolean;
}

export interface FolderDocumentInputs {
  readonly scope: SelectedScope;
  readonly query: RetrievalQuery;
  readonly searchScope: SearchScope;
  readonly fs: WorkspaceFs;
  readonly nowMs: () => number;
  readonly deadlineAtMs: number;
  readonly signal?: AbortSignal | undefined;
  /** Shared with the lane that reads the selected documents of the same request. */
  readonly cache: ConnectedDocumentCache;
  /** The code-first search kept at least one text file. */
  readonly hasTextEvidence: boolean;
  /** Files the code-first search discovered; undefined when no search of this request counted them. */
  readonly filesDiscovered?: number | undefined;
}

const UNTOUCHED: FolderDocumentSelection = {
  paths: [],
  basis: "selected-files",
  candidateCount: 0,
  searchedCount: 0,
  incomplete: false,
};

function asksForDocuments(question: string): boolean {
  return /(?:^|[^\p{L}\p{N}])(?:pdfs?|docx|xlsx|dokumente?n?|documents?)(?![\p{L}\p{N}])/iu.test(
    question,
  );
}

function skipsLargeFolder(inputs: FolderDocumentInputs): boolean {
  return (
    inputs.hasTextEvidence &&
    (inputs.filesDiscovered ?? 0) > JOINING_FOLDER_FILES_MAX &&
    !asksForDocuments(inputs.query.text)
  );
}

function documentsLead(inputs: FolderDocumentInputs, search: ScopeDocumentSearch): boolean {
  const documentCount = search.searched.length + search.unreadable.length;
  return (
    !inputs.hasTextEvidence ||
    documentCount * 2 >= search.fileCount ||
    asksForDocuments(inputs.query.text)
  );
}

function leadingDocuments(search: ScopeDocumentSearch): readonly string[] {
  return [
    ...new Set([
      ...search.ranked.map((entry) => entry.path),
      ...search.searched,
      // Selected too: the document lane then says which file could not be used and why.
      ...search.unreadable.map((entry) => entry.path),
    ]),
  ].slice(0, LEADING_DOCUMENTS_MAX);
}

function joiningDocuments(search: ScopeDocumentSearch): readonly string[] {
  const clear = search.ranked.filter((entry) => entry.share >= JOINING_SHARE_MIN);
  return [...new Set(clear.map((entry) => entry.path))].slice(0, JOINING_DOCUMENTS_MAX);
}

function searchFolder(inputs: FolderDocumentInputs): Promise<ScopeDocumentSearch> {
  const { searchScope, fs, nowMs, signal } = inputs;
  const startedAtMs = nowMs();
  // Half of what is left: reading the selected documents and the answer need the rest.
  const share = (inputs.deadlineAtMs - startedAtMs) / 2;
  return searchScopeDocuments({
    scope: searchScope,
    documents: connectedFolderDocuments(searchScope, fs, inputs.cache),
    request: { mode: "keywords", query: inputs.query.text },
    fs,
    control: {
      nowMs,
      deadlineAtMs: startedAtMs + Math.min(FOLDER_SEARCH_MS, share),
      ...(signal === undefined ? {} : { signal }),
    },
  });
}

/** The documents of an explicitly connected folder that the request should read. */
export async function selectFolderDocuments(
  inputs: FolderDocumentInputs,
): Promise<FolderDocumentSelection> {
  const { scope, signal } = inputs;
  if (scope.kind === "files" || scope.explicitConnection !== true) return UNTOUCHED;
  if (skipsLargeFolder(inputs)) return { ...UNTOUCHED, basis: "large-text-folder" };
  throwIfDocumentCancelled(signal);
  if (inputs.nowMs() >= inputs.deadlineAtMs) {
    return { ...UNTOUCHED, basis: "no-documents", incomplete: true };
  }
  const search = await searchFolder(inputs);
  throwIfDocumentCancelled(signal);
  const counts = {
    candidateCount: search.searched.length + search.unreadable.length,
    searchedCount: search.searched.length,
    incomplete: search.incomplete,
  };
  if (counts.candidateCount === 0) return { paths: [], basis: "no-documents", ...counts };
  return documentsLead(inputs, search)
    ? { paths: leadingDocuments(search), basis: "documents-lead", ...counts }
    : { paths: joiningDocuments(search), basis: "documents-join", ...counts };
}

// ─── Activity ────────────────────────────────────────────────────────────────

const COUNT = { type: "integer", dataClass: "count", required: true } as const;
const FLAG = { type: "boolean", dataClass: "closed-enum", required: true } as const;

export const SEARCH_CONNECTED_CONTEXT_DOCUMENT_DETAILS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.connected-context.document-details",
  category: "search",
  owner: "keiko-server",
  emitter: "grounded-folder-documents.logConnectedDocuments",
  fields: {
    scopeKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["workspace-root", "directory", "files"] satisfies readonly SelectedScope["kind"][],
    },
    basis: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "selected-files",
        "no-documents",
        "large-text-folder",
        "documents-lead",
        "documents-join",
      ] satisfies readonly FolderDocumentBasis[],
    },
    candidateCount: COUNT,
    searchedCount: COUNT,
    selectedCount: COUNT,
    usedCount: COUNT,
    noTextLayerCount: COUNT,
    encryptedCount: COUNT,
    damagedCount: COUNT,
    tooLargeCount: COUNT,
    unsupportedCount: COUNT,
    deniedCount: COUNT,
    budgetExhaustedCount: COUNT,
    unavailableCount: COUNT,
    searchIncomplete: FLAG,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.connected-context.document-details.line"],
  releaseImpact: "minor",
});

function omittedCount(
  omitted: readonly OmittedContextEntry[],
  ...reasons: readonly OmittedContextEntry["reason"][]
): number {
  return omitted.filter((entry) => reasons.includes(entry.reason)).length;
}

/** One body-free line per request that met a connected document: how many were used, or why not. */
export function logConnectedDocuments(
  correlationId: string | undefined,
  scopeKind: SelectedScope["kind"],
  selection: FolderDocumentSelection,
  evidence: DocumentEvidenceResult,
): void {
  const { omitted } = evidence;
  const usedCount = evidence.candidates.length;
  if (selection.candidateCount + usedCount + omitted.length === 0) return;
  getServerLogger().info(
    activityLogEvent(
      SEARCH_CONNECTED_CONTEXT_DOCUMENT_DETAILS_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        scopeKind,
        basis: selection.basis,
        candidateCount: Math.max(selection.candidateCount, usedCount + omitted.length),
        searchedCount: selection.searchedCount,
        selectedCount: usedCount + omitted.length,
        usedCount,
        noTextLayerCount: omittedCount(omitted, "no-text-layer", "redacted-only"),
        encryptedCount: omittedCount(omitted, "encrypted-document"),
        damagedCount: omittedCount(omitted, "malformed-document"),
        tooLargeCount: omittedCount(omitted, "size-exceeded"),
        unsupportedCount: omittedCount(omitted, "unsupported-format"),
        deniedCount: omittedCount(omitted, "outside-scope"),
        budgetExhaustedCount: omittedCount(omitted, "budget-exhausted"),
        unavailableCount: omittedCount(omitted, "tool-unavailable"),
        searchIncomplete: selection.incomplete,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}
