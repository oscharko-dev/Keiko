// Discovery + extraction types for the Local Knowledge Connector (Epic #189, Issue #194).
// The discovery layer is the bridge between a `KnowledgeSource` and a `KnowledgeStore`:
// it walks files in scope via the workspace `WorkspaceFs` port, hands each file to the
// parser registry, and persists the document/page/section/parsed-unit/diagnostic rows.
// Chunks and vectors are NOT written here — those are #195 (chunking) and #196 (indexing).
//
// `DiscoveryError.code` is a closed string union so downstream UI surfaces and the eventual
// audit ledger entries can branch on stable identifiers rather than free-form messages.

import type {
  DocumentId,
  DocumentRecord,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  ParserDiagnostic,
} from "@oscharko-dev/keiko-contracts";

// ─── Discovered file (before parsing/persistence) ────────────────────────────
export interface DiscoveredFile {
  // POSIX-style path relative to the scope's rootPath. Never starts with `/`.
  readonly relativePath: string;
  // Stat-reported byte size — used to skip oversized files before we read them.
  readonly sizeBytes: number;
}

// ─── Discovery options ───────────────────────────────────────────────────────
export interface DiscoveryOptions {
  // Hard limit on recursion depth — defends against pathologically deep trees that pass
  // the realpath gate but still take O(depth) per node to walk.
  readonly maxDepth: number;
  // Cap on the total number of files yielded — keeps the walker bounded even when a
  // scope is mis-configured to point at a huge directory.
  readonly maxFiles: number;
  // Repository pods opt in explicitly. The root .gitignore is evaluated by the shared workspace
  // ignore engine after the always-on deny list, so ignore negation can never re-admit a secret.
  readonly respectGitIgnore?: boolean;
  // Optional cancellation. The walker checks at each directory boundary so an abort lands
  // within one directory of work.
  readonly signal?: AbortSignal;
  // Optional body-free observer of benign walk churn (#4435): an entry that vanished between
  // listing and inspection, or a directory re-read once after its membership moved.
  readonly onWalkChurn?: (kind: WalkChurnKind) => void;
}

export type WalkChurnKind = "vanished-entry" | "directory-retried";

export const DEFAULT_DISCOVERY_OPTIONS: DiscoveryOptions = {
  maxDepth: 12,
  // Owner decision 2026-11-24: 50,000 (was 5,000); the 100,000 ceiling below is unchanged.
  maxFiles: 50_000,
} as const;

// Absolute runaway backstops for caller-supplied discovery bounds (2026-08 field review). The
// DEFAULTS above used to double as hard ceilings, so a 7,400-file corpus silently indexed only
// the first 5,000 walk-ordered files with no way to raise the limit. Callers (the server
// threads the operator's KEIKO_LOCAL_KNOWLEDGE_MAX_DISCOVERY_FILES / _MAX_DISCOVERY_DEPTH
// through) may now RAISE the bounds up to these ceilings; the ceilings themselves exist only
// so a malformed caller value cannot demand an unbounded walk.
export const MAX_DISCOVERY_FILES_CEILING = 100_000;
export const MAX_DISCOVERY_DEPTH_CEILING = 64;

// ─── Error code surface ──────────────────────────────────────────────────────
// Closed union. PATH_ESCAPE is the realpath-containment gate; UNSUPPORTED_FORMAT mirrors
// the parser-registry sentinel; OVERSIZED_FILE mirrors the parser limit; CANCELLED is the
// AbortSignal path; MALFORMED_INPUT / PARSER_TIMEOUT / PARSER_FAILED mirror parser-level
// failures; READ_FAILED captures any other IO surface error from WorkspaceFs. LIMIT_REACHED
// distinguishes a deliberately bounded but incomplete enumeration from a complete walk.
export type DiscoveryErrorCode =
  | "PATH_ESCAPE"
  | "READ_FAILED"
  | "OVERSIZED_FILE"
  | "UNSUPPORTED_FORMAT"
  | "CANCELLED"
  | "MALFORMED_INPUT"
  | "PARSER_TIMEOUT"
  | "PARSER_FAILED"
  | "PERSISTENCE_FAILED"
  // The file is protected: a password, a certificate, a method no reader knows. Apart from
  // PARSER_FAILED because its owner closed it on purpose. An Office file from before OOXML that was
  // saved under a new extension looks the same from outside and is reported here, too.
  | "ENCRYPTED_DOCUMENT"
  // The path resolves to a location the workspace policy withholds.
  | "POLICY_DENIED"
  | "STAT_FAILED"
  | "LIMIT_REACHED"
  | "INVALID_SCOPE"
  // An unexpected throw while one file was extracted or persisted; the file fails, the walk goes on.
  | "INTERNAL_ERROR";

export interface DiscoveryError {
  readonly code: DiscoveryErrorCode;
  readonly message: string;
  readonly relativePath?: string;
}

const EXTRACTION_WITHDRAWALS = [
  "PATH_ESCAPE",
  "POLICY_DENIED",
  "ENCRYPTED_DOCUMENT",
  "UNSUPPORTED_FORMAT",
  "NO_TEXT",
] as const;

export type ExtractionWithdrawal = (typeof EXTRACTION_WITHDRAWALS)[number];

export function isExtractionWithdrawal(value: unknown): value is ExtractionWithdrawal {
  return (EXTRACTION_WITHDRAWALS as readonly unknown[]).includes(value);
}

export class ExtractionWithdrawalWriteError extends Error {
  public constructor(cause: unknown) {
    super("A document withdrawal could not be stored", { cause });
  }
}

// ─── Extraction result (per file) ────────────────────────────────────────────
export type ExtractionOutcome =
  // Document parsed and persisted; pages/sections/parsed_units rows were written. The
  // returned `document.status` is either "extracted" or "unsupported" depending on the
  // parser result. `skipped` is reserved for the incremental fast-path.
  | { readonly kind: "persisted"; readonly document: DocumentRecord }
  // The stored reading is still current, or re-reading identical bytes yielded less coverage.
  | {
      readonly kind: "skipped";
      readonly document: DocumentRecord;
      readonly reason: "unchanged" | "recognition-retained";
    }
  // A refused replacement can report failure while the previous reading remains in place.
  | {
      readonly kind: "failed";
      readonly document: DocumentRecord;
      readonly error: DiscoveryError;
      readonly retainedPrevious?: true;
    };

export interface ExtractionResult {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly relativePath: string;
  readonly outcome: ExtractionOutcome;
  readonly diagnostics: readonly ParserDiagnostic[];
}

// ─── Progress events from the runner ─────────────────────────────────────────
export type ExtractionEvent =
  | {
      readonly kind: "file-discovered";
      readonly relativePath: string;
      readonly sizeBytes: number;
    }
  | {
      readonly kind: "file-extracted";
      readonly result: ExtractionResult;
    }
  | {
      readonly kind: "scope-error";
      readonly error: DiscoveryError;
    }
  // Extracting or persisting this one file threw. The file is recorded as failed and the walk goes
  // on; the consumer decides how the document is reported.
  | {
      readonly kind: "file-error";
      readonly relativePath: string;
      readonly documentId: DocumentId;
      readonly cause: unknown;
    }
  | {
      readonly kind: "cancelled";
      readonly reason: string;
    }
  | {
      readonly kind: "completed";
      readonly totalDiscovered: number;
      readonly totalExtracted: number;
      readonly totalSkipped: number;
      readonly totalFailed: number;
      // Benign walk churn (#4435): listed entries that vanished, and directories re-read once.
      readonly totalVanished?: number;
      readonly totalDirectoryRetries?: number;
      /** Internal source-relative paths available only to the owner's pruning decision. */
      readonly vanishedPaths?: readonly string[];
    };

// Internal type kept here (not exported from the barrel) so walk.ts and extract.ts share
// the same DocumentId minting convention without diverging.
export interface DocumentIdSource {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly relativePath: string;
}

// Branded helper so callers (extract.ts) don't need to repeat the cast. The returned id is
// deterministic in `(capsuleId, sourceId, relativePath)` so a re-walk of the same scope
// targets the SAME `documents` row — that's the lineage anchor for incremental updates.
//
// Delimiter characters are percent-escaped before embedding so that the three tuple members
// stay injective even when source ids or paths contain `:`, `%`, or `#`. Ordinary paths keep
// their historical ids; only collision-capable characters are escaped.
function encodeDocumentIdComponent(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("#", "%23").replaceAll(":", "%3A");
}

export function documentIdFor(input: DocumentIdSource): DocumentId {
  const encodedCapsuleId = encodeDocumentIdComponent(String(input.capsuleId));
  const encodedSourceId = encodeDocumentIdComponent(String(input.sourceId));
  const encodedPath = encodeDocumentIdComponent(input.relativePath);
  return `doc:${encodedCapsuleId}:${encodedSourceId}:${encodedPath}` as DocumentId;
}
