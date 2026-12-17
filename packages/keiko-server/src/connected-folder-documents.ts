import type { CandidateOmissionReason } from "@oscharko-dev/keiko-contracts/connected-context";
import type { ConnectedFolderToolFailureReason } from "@oscharko-dev/keiko-contracts/runtime/connected-folder-tool";
import type {
  ConnectedDocumentRead,
  ConnectedFolderDocuments,
  SearchScope,
  WorkspaceFs,
} from "@oscharko-dev/keiko-workspace";
import {
  ConnectedDocumentCache,
  EXTRACTABLE_DOCUMENT_EXTENSIONS,
  readConnectedDocument,
} from "./connected-document-reader.js";

// Hands the shared document reader to the connected-folder tool (#4757): the workspace package owns
// the tool but may not depend on the parsers, so this server injects them.

/** One document of a model's own look-up; a turn has its own deadline on top. */
const TOOL_DOCUMENT_TIMEOUT_MS = 30_000;

// Every omission reason is listed, so a new one cannot silently become a generic failure. Reasons
// the reader never returns for a document map to what they would mean to the model.
const TOOL_REASONS: Readonly<Record<CandidateOmissionReason, ConnectedFolderToolFailureReason>> = {
  "outside-scope": "scope-denied",
  ignored: "scope-denied",
  binary: "not-text",
  generated: "not-text",
  "near-duplicate": "not-text",
  "low-relevance": "not-text",
  "unsupported-format": "not-text",
  "size-exceeded": "too-large",
  "no-text-layer": "no-text-layer",
  "redacted-only": "no-text-layer",
  "malformed-document": "damaged",
  "encrypted-document": "encrypted",
  "budget-exhausted": "unreadable",
  "tool-unavailable": "unreadable",
};

/**
 * The document reader of one turn on the folder `scope` was admitted for. The turn's repeated
 * searches and reads share `cache`, which ends with the turn.
 */
export function connectedFolderDocuments(
  scope: SearchScope,
  fs: WorkspaceFs,
  cache: ConnectedDocumentCache = new ConnectedDocumentCache(),
): ConnectedFolderDocuments {
  return {
    extensions: EXTRACTABLE_DOCUMENT_EXTENSIONS,
    read: async (path, control): Promise<ConnectedDocumentRead> => {
      const document = await readConnectedDocument(
        {
          searchScope: scope,
          fs,
          nowMs: control.nowMs,
          signal: control.signal,
          deadlineAtMs: control.deadlineAtMs,
          parseTimeoutMs: TOOL_DOCUMENT_TIMEOUT_MS,
          cache,
        },
        path,
      );
      return document.ok ? document : { ok: false, reason: TOOL_REASONS[document.reason] };
    },
  };
}
