// Public type contracts for the connected repository context surface (Epic #177, Issue #178).
// All string content carried by these types is already redacted upstream (keiko-security policy);
// nothing here performs redaction, IO, hashing, clock reads, or randomness. Pure data + pure
// validators only. The schemaVersion discriminant follows the same evolution rule as
// EVIDENCE_SCHEMA_VERSION (ADR-0010 D2): a breaking change introduces a NEW literal member
// rather than mutating "1". Leaf-package rule (ADR-0019 direction 1) means no
// `@oscharko-dev/keiko-*` imports may appear in this module.

import type { ContextBudget } from "./context-engineering.js";
import type { GroundedRerankerDiagnostics } from "./bff-wire.js";
import { validateContextBudget } from "./context-engineering-validation.js";
import { isPortableWorkspaceRelativePath } from "./workspace-contract-primitives.js";

// ─── Schema version ───────────────────────────────────────────────────────────
export const CONNECTED_CONTEXT_SCHEMA_VERSION = "1" as const;

// ─── Selected scope ───────────────────────────────────────────────────────────
export type SelectedScopeKind = "workspace-root" | "directory" | "files";

// KEIKO-0880: Object.freeze — `as const` alone is compile-time only and left this table's backing
// array writable at runtime.
export const SELECTED_SCOPE_KINDS: readonly SelectedScopeKind[] = Object.freeze([
  "workspace-root",
  "directory",
  "files",
] as const);

export interface SelectedScope {
  readonly schemaVersion: typeof CONNECTED_CONTEXT_SCHEMA_VERSION;
  readonly scopeId: string;
  readonly workspaceRoot: string;
  readonly kind: SelectedScopeKind;
  // Empty for `workspace-root`; exactly one entry for `directory`; one or more for `files`.
  readonly relativePaths: readonly string[];
  readonly conversationId: string | undefined;
  readonly connectedAtMs: number;
  // True when the user EXPLICITLY connected this folder/files to the chat (a Files↔Chat edge or a
  // scope pill), as opposed to an implicit whole-workspace default. The planner relaxes its
  // "too-generic" / "scope-empty" clarification gate for explicit connections: the user has already
  // narrowed the search to a folder they chose, so a plain natural-language question ("explain the
  // architecture") should search that folder rather than be refused for lacking a file/symbol anchor.
  readonly explicitConnection?: boolean;
}

// ─── Evidence ledger reference ────────────────────────────────────────────────
export interface EvidenceLedgerRef {
  // Pinned to the keiko-evidence manifest schema discriminant ("1"); kept as a string literal
  // rather than a re-export to preserve the leaf-package invariant.
  readonly evidenceSchemaVersion: "1";
  readonly runId: string;
  readonly atomId: string | undefined;
}

// ─── Evidence atom ────────────────────────────────────────────────────────────
export type EvidenceAtomProvenanceKind =
  | "lexical-search"
  | "semantic-search"
  | "file-listing"
  | "excerpt-read"
  | "structural"
  | "git-history"
  | "model-rerank"
  // Bounded request-local text extracted from a connected small document (DOCX/XLSX/
  // text-layer PDF) by the Repository Search document-extraction path (Issue #1285). Kept
  // distinct from "excerpt-read" so downstream prompt framing and browser citation surfaces
  // can label document-derived evidence separately from raw code/text excerpts.
  | "document-extract";

// KEIKO-0880: Object.freeze — `as const` alone is compile-time only and left this table's backing
// array writable at runtime.
export const EVIDENCE_ATOM_PROVENANCE_KINDS: readonly EvidenceAtomProvenanceKind[] = Object.freeze([
  "lexical-search",
  "semantic-search",
  "file-listing",
  "excerpt-read",
  "structural",
  "git-history",
  "model-rerank",
  "document-extract",
] as const);

export interface EvidenceAtomProvenance {
  readonly kind: EvidenceAtomProvenanceKind;
  readonly tool: string;
  readonly queryFingerprint: string;
  /** A shared excerpt also covers a semantic hit, even when another lookup owns the body. */
  readonly includesSemanticContext?: true;
}

export function hasSemanticContext(provenance: EvidenceAtomProvenance): boolean {
  return (
    provenance.includesSemanticContext === true ||
    provenance.kind === "semantic-search" ||
    provenance.tool.startsWith("repo.semanticSearch:")
  );
}

export type EvidenceEdgeKind =
  | "import"
  | "export"
  | "call"
  | "definition"
  | "reference"
  | "test-source"
  | "api-contract"
  | "dto-contract"
  | "package-dependency";

export const EVIDENCE_EDGE_KINDS: readonly EvidenceEdgeKind[] = [
  "import",
  "export",
  "call",
  "definition",
  "reference",
  "test-source",
  "api-contract",
  "dto-contract",
  "package-dependency",
] as const;

export interface EvidenceEdgeEndpoint {
  readonly scopePath: string;
  readonly lineRange?: LineRange | undefined;
  readonly symbol?: string | undefined;
}

export interface EvidenceEdge {
  readonly kind: EvidenceEdgeKind;
  readonly source: EvidenceEdgeEndpoint;
  readonly target: EvidenceEdgeEndpoint;
  readonly label?: string | undefined;
  readonly confidence: "resolved" | "heuristic";
}

// `raw-internal` may never reach a browser or persisted artifact; downstream trust boundaries
// must refuse it. The contract only names the state so refusal can be typed.
export type EvidenceAtomRedactionState = "redacted" | "raw-internal";

export const EVIDENCE_ATOM_REDACTION_STATES: readonly EvidenceAtomRedactionState[] = [
  "redacted",
  "raw-internal",
] as const;

export interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface EvidenceAtom {
  readonly schemaVersion: typeof CONNECTED_CONTEXT_SCHEMA_VERSION;
  readonly stableId: string;
  // Path relative to the connected scope root. Never absolute; never carries Windows drive
  // letters or UNC prefixes. Enforced at validation time by isValidScopePath.
  readonly scopePath: string;
  readonly lineRange: LineRange | undefined;
  readonly score: number;
  readonly provenance: EvidenceAtomProvenance;
  readonly edge?: EvidenceEdge | undefined;
  readonly metrics?: EvidenceAtomMetrics | undefined;
  readonly redactionState: EvidenceAtomRedactionState;
  readonly emittedAtMs: number;
  readonly ledgerRef: EvidenceLedgerRef | undefined;
}

export interface EvidenceAtomMetrics {
  readonly gitRecency?: number | undefined;
  readonly gitChurn?: number | undefined;
  /** Same-query lexical group identity, never a source-content or authority certificate. */
  readonly lexicalQueryGroupKey?: string | undefined;
  /** Fresh lexical relevance for a complete user-requested source description, never authority. */
  readonly sourceDescriptorMatch?: true | undefined;
}

/** Canonical, body-free bitset of at least two query groups; at most 128 groups. */
export function isLexicalQueryGroupKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9a-f][a-f0-9]{0,31}$/u.test(value)) return false;
  const mask = BigInt(`0x${value}`);
  return (mask & (mask - 1n)) !== 0n;
}

// ─── Exploration budget + usage ───────────────────────────────────────────────
// Seven independently-exhausted dimensions; conflating any pair lets one dimension hide
// overshoot in another.
export interface ExplorationBudget {
  /** A turn-local server-owned follow-up; omission preserves the accepted default. */
  readonly followUpPassesMax?: 0 | 1 | undefined;
  readonly searchCallsMax: number;
  // Null selects evidence under byte/model bounds without an artificial file-count cutoff.
  readonly filesReadMax: number | null;
  readonly excerptBytesMax: number;
  readonly modelInputTokensMax: number;
  readonly modelOutputTokensMax: number;
  // Null keeps selected-source exploration cancellable without an artificial time cutoff.
  readonly elapsedMsMax: number | null;
  readonly rerankCallsMax: number;
}

// KEIKO-0880: Object.freeze — flat record of scalar values, so a shallow freeze is sufficient.
export const DEFAULT_EXPLORATION_BUDGET: ExplorationBudget = Object.freeze({
  searchCallsMax: 16,
  filesReadMax: null,
  excerptBytesMax: 131_072,
  modelInputTokensMax: 116_000,
  modelOutputTokensMax: 4_096,
  elapsedMsMax: null,
  rerankCallsMax: 1,
  followUpPassesMax: 1,
});

export interface ExplorationUsage {
  readonly searchCalls: number;
  readonly filesRead: number;
  readonly excerptBytes: number;
  readonly modelInputTokens: number;
  readonly modelOutputTokens: number;
  readonly elapsedMs: number;
  readonly rerankCalls: number;
}

// ─── Retrieval query ──────────────────────────────────────────────────────────
export type RetrievalQueryKind = "natural-language" | "exact-symbol" | "file-pattern" | "regex";

export const RETRIEVAL_QUERY_KINDS: readonly RetrievalQueryKind[] = [
  "natural-language",
  "exact-symbol",
  "file-pattern",
  "regex",
] as const;

export interface RetrievalQuery {
  readonly kind: RetrievalQueryKind;
  readonly text: string;
  readonly caseSensitive: boolean;
  readonly maxResults: number;
  readonly emittedAtMs: number;
}

// ─── Candidate file ───────────────────────────────────────────────────────────
export type CandidateOmissionReason =
  | "outside-scope"
  | "binary"
  | "generated"
  | "ignored"
  | "size-exceeded"
  | "near-duplicate"
  | "low-relevance"
  | "redacted-only"
  | "budget-exhausted"
  | "tool-unavailable"
  // ─── Repository Search small-document extraction diagnostics (Issue #1285) ───
  // A connected document whose container format is not supported by bounded extraction
  // (e.g. legacy .doc, .ppt, image-only binaries). Distinct from "tool-unavailable", which
  // signals a transient infrastructure gap rather than a permanent format decision.
  | "unsupported-format"
  // A supported container (typically a scanned PDF) that carries no extractable text layer.
  // Repository Search performs no OCR, so the document is skipped with a stable diagnostic.
  | "no-text-layer"
  // A supported container that could not be parsed because it is corrupt or truncated.
  | "malformed-document"
  // A password-protected / encrypted document that cannot be opened for text extraction.
  | "encrypted-document";

// KEIKO-0880: Object.freeze — `as const` alone is compile-time only and left this table's backing
// array writable at runtime.
export const CANDIDATE_OMISSION_REASONS: readonly CandidateOmissionReason[] = Object.freeze([
  "outside-scope",
  "binary",
  "generated",
  "ignored",
  "size-exceeded",
  "near-duplicate",
  "low-relevance",
  "redacted-only",
  "budget-exhausted",
  "tool-unavailable",
  "unsupported-format",
  "no-text-layer",
  "malformed-document",
  "encrypted-document",
] as const);

export interface CandidateSignal {
  readonly name: string;
  readonly value: number;
}

export interface CandidateFile {
  readonly scopePath: string;
  readonly score: number;
  readonly signals: readonly CandidateSignal[];
  readonly omitted: CandidateOmissionReason | undefined;
}

// ─── Context excerpt ──────────────────────────────────────────────────────────
export interface ContextExcerpt {
  readonly atom: EvidenceAtom;
  readonly content: string;
  readonly contentBytes: number;
}

// ─── Connected file entry ─────────────────────────────────────────────────────
export type ConnectedFileRole = "read-only" | "editable";

export const CONNECTED_FILE_ROLES: readonly ConnectedFileRole[] = [
  "read-only",
  "editable",
] as const;

export interface ConnectedFileEntry {
  readonly scopePath: string;
  readonly role: ConnectedFileRole;
  readonly selectionReason: string;
  readonly excerpts: readonly ContextExcerpt[];
}

// ─── Uncertainty marker ───────────────────────────────────────────────────────
export type UncertaintyMarkerKind =
  | "no-evidence"
  | "stale-evidence"
  | "scope-incomplete"
  | "budget-clipped"
  | "tool-unavailable"
  | "low-confidence"
  // The best ordinary candidate was retained only by the keep-one floor fallback.
  | "low-confidence-selection"
  // GEN-AI-GROUNDING-001/-008 (RB-4): the grounded answer's inline `[path:line]` reference names a
  // file/line that was NOT in the retrieved evidence pack sent to the model. Post-generation
  // citation reconciliation appends this marker so an ungrounded (fabricated) reference is surfaced
  // rather than displayed as a supported grounded claim.
  | "unsupported-citation"
  // The grounded answer makes source-backed claims but carries no supported inline marker at all
  // Distinct from `unsupported-citation`:
  // nothing was fabricated or out of range, the answer simply does not say where it got its
  // claims from. A no-evidence refusal carries no claims and therefore never carries this marker.
  | "uncited-answer"
  // Governed memory was supplied outside repository evidence; its claims remain uncited even
  // when the answer has valid repository references.
  | "uncited-memory-context"
  // GEN-AI-GATEWAY-001 (RB-4): the model completion was truncated (finishReason "length"); the
  // partial answer is surfaced with this marker instead of being consumed as a complete answer.
  | "incomplete-answer"
  // GEN-AI-GROUNDING-001 (RB-4, Knowledge M1.2 / Issue #2563): a grounded answer's inline
  // `[path:line]` citation passed MEMBERSHIP reconciliation (the excerpt really was in the pack)
  // but the entailment stage judged that the cited excerpt does NOT support the claim it is cited
  // for. Surfaced so a real-but-unsupported citation is not read as a grounded claim. Distinct from
  // `unsupported-citation` (which is a fabricated/out-of-pack citation), so the two failure classes
  // stay separately measurable.
  | "unsupported-claim"
  // Knowledge M1.2 / Issue #2563 (WARN): the entailment verification step could not run (the judge
  // was unavailable, timed out, produced unparseable output, or the per-answer budget was
  // exhausted). Surfaced so the reader knows citation SUPPORT was not verified for part of the
  // answer — fail-closed to a caveat, never silently reported as supported.
  | "entailment-unavailable";

// KEIKO-0880: Object.freeze — `as const` alone is compile-time only and left this table's backing
// array writable at runtime.
export const UNCERTAINTY_MARKER_KINDS: readonly UncertaintyMarkerKind[] = Object.freeze([
  "no-evidence",
  "stale-evidence",
  "scope-incomplete",
  "budget-clipped",
  "tool-unavailable",
  "low-confidence",
  "low-confidence-selection",
  "unsupported-citation",
  "uncited-answer",
  "uncited-memory-context",
  "incomplete-answer",
  "unsupported-claim",
  "entailment-unavailable",
] as const);

export interface UncertaintyMarker {
  readonly kind: UncertaintyMarkerKind;
  readonly claim: string;
  readonly impactedAtomIds: readonly string[];
  readonly emittedAtMs: number;
}

// ─── Omitted-context entry ────────────────────────────────────────────────────
// Bound retained path details, not inspected files or total omissions. The validator checks
// path overlap among these details; producers retain exact closed per-reason totals when the
// detailed list is clipped. This keeps large eligible corpora valid without unbounded metadata.
export const MAX_OMITTED_CONTEXT_ENTRIES = 4_096;

export type ContextOmissionCounts = Readonly<Record<CandidateOmissionReason, number>>;

export interface OmittedContextEntry {
  readonly scopePath: string;
  readonly reason: CandidateOmissionReason;
  readonly omittedAtMs: number;
}

// A robust ordinary reference supplies the relative cut; protected/selected paths never define it.
export const CONNECTED_CONTEXT_RELATIVE_SELECTION_FLOOR_PERMILLE = 550;

// ─── Connected context pack ───────────────────────────────────────────────────
export interface ConnectedContextPack {
  readonly schemaVersion: typeof CONNECTED_CONTEXT_SCHEMA_VERSION;
  readonly stableId: string;
  readonly scope: SelectedScope;
  readonly query: RetrievalQuery;
  readonly budget: ExplorationBudget;
  readonly usage: ExplorationUsage;
  readonly files: readonly ConnectedFileEntry[];
  readonly omitted: readonly OmittedContextEntry[];
  // Exact totals before detail retention. Absent when the complete detailed list fits;
  // counts never grant source authority or represent evidence from unread file bodies.
  readonly omittedCounts?: ContextOmissionCounts | undefined;
  readonly uncertainty: readonly UncertaintyMarker[];
  readonly emittedAtMs: number;
  readonly ledgerRef: EvidenceLedgerRef | undefined;
  // Optional, additive explainable-ranking diagnostics (enterprise retrieval M2). Carries the
  // per-file candidate-ranking rationale (bucket / ecosystem / signal breakdown) so reviewers can
  // see WHY each file was selected. Absent on legacy packs; never affects the pack stableId (the
  // fingerprint hashes only scope/query/atomStableIds). `bucket`/`ecosystem` are opaque strings
  // here — contracts does not depend on the workspace registry that produces them.
  readonly diagnostics?: ContextPackDiagnostics | undefined;
}

// Legacy packs derive totals from their complete detailed list.
export function connectedContextOmittedCounts(
  pack: Pick<ConnectedContextPack, "omitted" | "omittedCounts">,
): ContextOmissionCounts {
  if (pack.omittedCounts !== undefined) return pack.omittedCounts;
  const counts = Object.fromEntries(
    CANDIDATE_OMISSION_REASONS.map((reason) => [reason, 0]),
  ) as Record<CandidateOmissionReason, number>;
  for (const entry of pack.omitted) counts[entry.reason] += 1;
  return counts;
}

export function connectedContextOmittedCount(
  pack: Pick<ConnectedContextPack, "omitted" | "omittedCounts">,
): number {
  return Object.values(connectedContextOmittedCounts(pack)).reduce((sum, count) => sum + count, 0);
}

// ─── Explainable ranking diagnostics (enterprise retrieval M2) ──────────────────
// Upper bound on how many ranked candidates carry an explainability breakdown (mirrors the
// workspace-layer cap in repoSearchPolicy.MAX_RANKED_CANDIDATE_DIAGNOSTICS).
export const MAX_RANKED_CANDIDATE_DIAGNOSTICS = 25;

export interface RankedCandidateExplanation {
  readonly scopePath: string;
  // Candidate bucket name (e.g. "canonical-metadata"); opaque string at the contract layer.
  readonly bucket: string;
  // Composite ranking score; may be negative (bucket weight + path-term bonus − depth penalty).
  readonly score: number;
  // Ecosystem id that classified a manifest (e.g. "maven"), or undefined for non-manifests.
  readonly ecosystem?: string | undefined;
  readonly signals: readonly CandidateSignal[];
}

export type ContextCoverageTruncationReason =
  | "aborted"
  | "file-cap"
  | "match-cap"
  | "timeout"
  | "depth-pruned"
  | "io-error"
  | "unrepresentable-path";

export const CONTEXT_COVERAGE_TRUNCATION_REASONS: readonly ContextCoverageTruncationReason[] = [
  "aborted",
  "file-cap",
  "match-cap",
  "timeout",
  "depth-pruned",
  "io-error",
  "unrepresentable-path",
] as const;

export interface ContextCoverageLimits {
  readonly maxFilesScanned: number | null;
  readonly maxMatchesReturned: number;
  readonly elapsedMsMax: number | null;
}

// Path-free coverage summary for repository search. Counts and closed reason enums are safe for
// prompts, BFF summaries, and evidence manifests; raw paths, query text, and excerpts stay elsewhere.
export interface ContextCoverageDiagnostics {
  // Rejected directory entries, not the unknown number of files in their subtrees.
  readonly unrepresentablePathsByDiscovery?: number | undefined;
  // Locked or protected entries the walk skipped; disclosed and reported as io-error (#4434).
  readonly unavailableEntriesByDiscovery?: number | undefined;
  // Listed entries that no longer existed when inspected; coverage stays complete (#4435).
  readonly vanishedEntriesByDiscovery?: number | undefined;
  // Directories re-read once after benign membership churn (#4435).
  readonly membershipRetriesByDiscovery?: number | undefined;
  // Symbolic links and reparse points the walk skipped without following them (#4431).
  readonly skippedSymbolicLinksByDiscovery?: number | undefined;
  // Directories whose listing could not be completed; their subtree stays unseen (#4431).
  readonly unavailableDirectoriesByDiscovery?: number | undefined;
  // Directories too large to re-read after membership churn; also an io-error (#4431).
  readonly oversizedDirectoriesByDiscovery?: number | undefined;
  // Windows system entries ($Recycle.Bin, desktop.ini, ...) pruned while descending; never evidence,
  // so coverage stays complete, but the count is disclosed (#4437).
  readonly systemNoisePrunedByDiscovery?: number | undefined;
  readonly incomplete: boolean;
  readonly reasons: readonly ContextCoverageTruncationReason[];
  readonly filesDiscovered: number;
  readonly filesAfterPolicy: number;
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly oversizedFilesScanned?: number | undefined;
  readonly lowValueRescueFilesDiscovered?: number | undefined;
  readonly lowValueRescueFilesScanned?: number | undefined;
  readonly truncated: boolean;
  readonly ignoredByDiscovery: number;
  readonly deniedByDiscovery: number;
  readonly depthPrunedByDiscovery: number;
  readonly maxFilesPrunedByDiscovery: number;
  readonly matchesReturned: number;
  readonly elapsedMs: number;
  readonly limits: ContextCoverageLimits;
}

export type ContextSelectionConfidence = "high" | "low";
export type ContextSemanticProviderDisposition =
  "not-evaluated" | "unavailable" | "suppressed" | "not-used" | "used" | "rejected";
export type ContextScopeState = "applied" | "overflow" | "gate-refused" | "incomplete-traversal";
export type ContextRerankerDisposition =
  "unconfigured" | "applied" | "failed" | "skipped-budget" | "skipped-literal";

/** Body-free origin of the request-local conversation retrieval hints. */
export type ContinuityReferentSource =
  | "none"
  | "previous-user-question"
  | "assistant-paths"
  | "assistant-declaration"
  | "assistant-paths-and-declaration";

export interface ContextSelectionDiagnostics {
  readonly selectionConfidence: ContextSelectionConfidence;
  readonly keepOneFallbackApplied: boolean;
  readonly fallbackRankingSource?: "candidate-score" | "lexical-producer";
  readonly floorReferenceKind: "ordinary-p75" | "no-ordinary" | "files-scope";
  readonly relativeFloorPermille: number;
  readonly strongestOrdinaryScorePermille: number;
  readonly absoluteFloorPermille: number;
  readonly rerankerDisposition: ContextRerankerDisposition;
  readonly reranked: boolean;
  readonly rerankFailedCalls: number;
  readonly reranker?: GroundedRerankerDiagnostics | undefined;
}

export interface ContextPackDiagnostics {
  readonly rankedCandidates: readonly RankedCandidateExplanation[];
  // Optional, additive deterministic context-budget plan (ADR-0052). Absent on legacy packs;
  // when present it is validated by validateContextBudget. Never affects the pack stableId.
  readonly contextBudget?: ContextBudget | undefined;
  // Optional, additive path-free coverage diagnostics. Absent on legacy/non-search packs; when
  // present it explains whether repository coverage was incomplete and why.
  readonly coverage?: ContextCoverageDiagnostics | undefined;
  readonly selection?: ContextSelectionDiagnostics | undefined;
  readonly semanticProviderDisposition?: ContextSemanticProviderDisposition | undefined;
  readonly scopeContextState?: ContextScopeState | undefined;
}

// ─── Pack summary ─────────────────────────────────────────────────────────────
// In-process summary that excludes raw excerpt content. Browser-visible grounded-answer surfaces
// use the stricter `GroundedAnswerContextPackSummary` projection from bff-wire.ts.
export interface ConnectedContextPackSummary {
  readonly schemaVersion: typeof CONNECTED_CONTEXT_SCHEMA_VERSION;
  readonly stableId: string;
  readonly scopeId: string;
  readonly scopeKind: SelectedScopeKind;
  readonly conversationId: string | undefined;
  readonly queryKind: RetrievalQueryKind;
  readonly fileCount: number;
  readonly readOnlyFileCount: number;
  readonly editableFileCount: number;
  readonly omittedCount: number;
  readonly uncertaintyCount: number;
  readonly usage: ExplorationUsage;
  readonly budget: ExplorationBudget;
  readonly emittedAtMs: number;
}

// ─── Conversation attachment linkage ──────────────────────────────────────────
export interface ConversationAttachmentContextLink {
  readonly attachmentId: string;
  readonly contextPackStableId: string;
  readonly scopeId: string;
  readonly linkedAtMs: number;
}

// ─── Stable-ID input shapes (no computation here) ─────────────────────────────
// Input DTOs that downstream packages will hash deterministically. The contracts package
// names the shapes so the hash producer in #179+ has a single source of truth.
export interface EvidenceAtomStableIdInput {
  readonly scopeId: string;
  readonly scopePath: string;
  readonly lineRange: LineRange | undefined;
  readonly edge?: EvidenceEdge | undefined;
  readonly evidenceFingerprint?: string | undefined;
  readonly provenanceKind: EvidenceAtomProvenanceKind;
  readonly provenanceTool: string;
  readonly queryFingerprint: string;
}

export interface ConnectedContextPackStableIdInput {
  readonly scopeId: string;
  readonly queryKind: RetrievalQueryKind;
  readonly queryText: string;
  readonly atomStableIds: readonly string[];
}

// ─── Validation helpers ───────────────────────────────────────────────────────
export type ValidationResult =
  { readonly ok: true } | { readonly ok: false; readonly reasons: readonly string[] };

export interface IsValidScopePathOptions {
  // Only `true` is supported today; `false` returns `false` (defensive contract boundary).
  readonly mustBeRelative: boolean;
}

// Module-scope regex (avoid per-call allocation; safe — no backtracking risk).
const WINDOWS_DRIVE_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_DEVICE_PREFIX_RE = /^[\\/]{2}[?.][\\/]/;
const WINDOWS_UNC_PREFIX_RE = /^[\\/]{2}[^\\/?.]/;
const REMOTE_URL_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//;
const TRAVERSAL_SEGMENT_RE = /(^|[\\/])(?:\.{1,2})(?:[\\/]|$)/;

// The schema discriminant comparisons below are statically true at the type level (the
// constant equals the literal field type), so we widen to `string` before comparing. This
// keeps the validator honest against runtime inputs that bypass the type system — e.g.,
// objects materialized from JSON.parse or cross-version manifests.
function schemaMismatch(actual: unknown, expected: string): boolean {
  return actual !== expected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isFinitePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonEmptyTrimmed(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Is `path` a safe workspace-relative path?
 *
 * Delegates to `isPortableWorkspaceRelativePath`, which is the package's ONE definition of that
 * rule. This module used to carry a second implementation, and the two disagreed: this one accepted
 * a leading `~` and enforced no length bound, so which predicate a validator happened to import
 * silently changed what it accepted. That surfaced during audit finding KEIKO-0338, where a
 * regression test asserting `~/secrets` is rejected had to be dropped because this predicate allowed
 * it. The rule set is pinned for both entry points in workspace-contract-primitives.test.ts.
 *
 * `mustBeRelative` is retained: it is the only supported mode, and passing `false` is refused rather
 * than silently treated as `true`.
 */
export function isValidScopePath(path: unknown, options: IsValidScopePathOptions): boolean {
  if (!options.mustBeRelative) {
    return false;
  }
  return isPortableWorkspaceRelativePath(path);
}

function isValidWorkspaceRootPath(path: string): boolean {
  if (typeof path !== "string") {
    return false;
  }
  if (!isNonEmptyTrimmed(path)) {
    return false;
  }
  if (path.includes("\0")) {
    return false;
  }
  if (WINDOWS_DEVICE_PREFIX_RE.test(path) || WINDOWS_UNC_PREFIX_RE.test(path)) {
    return false;
  }
  if (!WINDOWS_DRIVE_ABSOLUTE_RE.test(path) && REMOTE_URL_PREFIX_RE.test(path)) {
    return false;
  }
  if (!path.startsWith("/") && !WINDOWS_DRIVE_ABSOLUTE_RE.test(path)) {
    return false;
  }
  return !TRAVERSAL_SEGMENT_RE.test(path);
}

export function isValidLineRange(range: unknown): boolean {
  if (!isRecord(range)) {
    return false;
  }
  const { startLine, endLine } = range;
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
    return false;
  }
  if (typeof startLine !== "number" || typeof endLine !== "number" || startLine < 1) {
    return false;
  }
  return endLine >= startLine;
}

const EXPLORATION_USAGE_DIMENSIONS = [
  "searchCalls",
  "filesRead",
  "excerptBytes",
  "modelInputTokens",
  "modelOutputTokens",
  "elapsedMs",
  "rerankCalls",
] as const satisfies readonly (keyof ExplorationUsage)[];

// These are the only nullable caps on the connected-context wire, including search coverage.
const NULLABLE_CONTEXT_CAPS: ReadonlySet<string> = new Set([
  "filesReadMax",
  "elapsedMsMax",
  "maxFilesScanned",
]);

function isValidContextCap(value: unknown, field: string): value is number | null {
  return (value === null && NULLABLE_CONTEXT_CAPS.has(field)) || isFiniteNonNegativeInteger(value);
}

function isValidBudgetUsage(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidFollowUpPassCap(value: unknown): boolean {
  return value === undefined || value === 0 || value === 1;
}

export function isWithinBudget(usage: ExplorationUsage, budget: ExplorationBudget): boolean {
  if (!isRecord(usage) || !isRecord(budget)) return false;
  if (!isValidFollowUpPassCap(budget.followUpPassesMax)) return false;
  for (const dimension of EXPLORATION_USAGE_DIMENSIONS) {
    const field = `${dimension}Max` as const;
    const cap = budget[field];
    const used = usage[dimension];
    // Validate the cap before comparison: missing/NaN caps must never fail open.
    if (!isValidContextCap(cap, field) || !isValidBudgetUsage(used)) return false;
    if (cap !== null && used > cap) return false;
  }
  return true;
}

function pushIf(reasons: string[], condition: boolean, reason: string): void {
  if (condition) {
    reasons.push(reason);
  }
}

function buildResult(reasons: readonly string[]): ValidationResult {
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

function hasStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function appendPrefixedReasons(result: ValidationResult, prefix: string, reasons: string[]): void {
  if (result.ok) {
    return;
  }
  for (const reason of result.reasons) {
    reasons.push(`${prefix}${reason}`);
  }
}

function isRuntimeSelectedScope(value: unknown): value is SelectedScope {
  if (!isRecord(value)) {
    return false;
  }
  if (!SELECTED_SCOPE_KINDS.includes(value.kind as SelectedScopeKind)) {
    return false;
  }
  return hasStringArray(value.relativePaths);
}

function isCandidateOmissionReason(value: unknown): value is CandidateOmissionReason {
  return (
    typeof value === "string" &&
    CANDIDATE_OMISSION_REASONS.includes(value as CandidateOmissionReason)
  );
}

function isConnectedFileRole(value: unknown): value is ConnectedFileRole {
  return typeof value === "string" && CONNECTED_FILE_ROLES.includes(value as ConnectedFileRole);
}

function isUncertaintyMarkerKind(value: unknown): value is UncertaintyMarkerKind {
  return (
    typeof value === "string" && UNCERTAINTY_MARKER_KINDS.includes(value as UncertaintyMarkerKind)
  );
}

function validateScopeKindPaths(scope: SelectedScope, reasons: string[]): void {
  const paths = scope.relativePaths;
  if (scope.kind === "workspace-root" && paths.length !== 0) {
    reasons.push("scope.relativePaths must be empty for workspace-root");
  }
  if (scope.kind === "directory" && paths.length !== 1) {
    reasons.push("scope.relativePaths must have exactly one entry for directory");
  }
  if (scope.kind === "files" && paths.length < 1) {
    reasons.push("scope.relativePaths must be non-empty for files");
  }
  for (const candidate of paths) {
    if (!isValidScopePath(candidate, { mustBeRelative: true })) {
      reasons.push("scope.relativePaths contains an invalid path");
      return;
    }
  }
}

export function isPathWithinSelectedScope(
  scope: SelectedScope,
  scopePaths: ReadonlySet<string>,
  candidatePath: unknown,
): boolean {
  if (typeof candidatePath !== "string") return false;
  if (scope.kind === "workspace-root") return true;
  return (
    scopePaths.has(candidatePath) ||
    pathAncestors(candidatePath).some((path) => scopePaths.has(path))
  );
}

export function validateSelectedScope(scope: SelectedScope): ValidationResult {
  const reasons: string[] = [];
  if (!isRecord(scope)) {
    return buildResult(["scope invalid"]);
  }
  pushIf(
    reasons,
    schemaMismatch(scope.schemaVersion, CONNECTED_CONTEXT_SCHEMA_VERSION),
    "scope.schemaVersion mismatch",
  );
  pushIf(reasons, !isNonEmptyTrimmed(scope.scopeId), "scope.scopeId empty");
  pushIf(reasons, !isNonEmptyTrimmed(scope.workspaceRoot), "scope.workspaceRoot empty");
  if (isNonEmptyTrimmed(scope.workspaceRoot)) {
    pushIf(reasons, !isValidWorkspaceRootPath(scope.workspaceRoot), "scope.workspaceRoot invalid");
  }
  pushIf(reasons, !SELECTED_SCOPE_KINDS.includes(scope.kind), "scope.kind invalid");
  if (!Array.isArray(scope.relativePaths)) {
    reasons.push("scope.relativePaths invalid");
  } else if (!hasStringArray(scope.relativePaths)) {
    reasons.push("scope.relativePaths contains an invalid path");
  } else if (SELECTED_SCOPE_KINDS.includes(scope.kind)) {
    validateScopeKindPaths(scope, reasons);
  }
  pushIf(reasons, !isFiniteNonNegativeInteger(scope.connectedAtMs), "scope.connectedAtMs invalid");
  if (scope.conversationId !== undefined) {
    pushIf(reasons, !isNonEmptyTrimmed(scope.conversationId), "scope.conversationId empty");
  }
  return buildResult(reasons);
}

function validateLedgerRef(ref: EvidenceLedgerRef, reasons: string[], prefix: string): void {
  if (!isRecord(ref)) {
    reasons.push(`${prefix}.ledgerRef invalid`);
    return;
  }
  if (schemaMismatch(ref.evidenceSchemaVersion, "1")) {
    reasons.push(`${prefix}.ledgerRef.evidenceSchemaVersion mismatch`);
  }
  if (!isNonEmptyTrimmed(ref.runId)) {
    reasons.push(`${prefix}.ledgerRef.runId empty`);
  }
  if (ref.atomId !== undefined && !isNonEmptyTrimmed(ref.atomId)) {
    reasons.push(`${prefix}.ledgerRef.atomId empty`);
  }
}

function validateEvidenceEdgeEndpoint(endpoint: unknown, reasons: string[], prefix: string): void {
  if (!isRecord(endpoint)) {
    reasons.push(`${prefix} invalid`);
    return;
  }
  pushIf(
    reasons,
    !isValidScopePath(endpoint.scopePath, { mustBeRelative: true }),
    `${prefix}.scopePath invalid`,
  );
  if (endpoint.lineRange !== undefined) {
    pushIf(reasons, !isValidLineRange(endpoint.lineRange), `${prefix}.lineRange invalid`);
  }
  pushIf(
    reasons,
    endpoint.symbol !== undefined && !isNonEmptyTrimmed(endpoint.symbol),
    `${prefix}.symbol empty`,
  );
}

function validateEvidenceEdge(edge: unknown, reasons: string[]): void {
  if (!isRecord(edge)) {
    reasons.push("atom.edge invalid");
    return;
  }
  pushIf(
    reasons,
    !EVIDENCE_EDGE_KINDS.includes(edge.kind as EvidenceEdgeKind),
    "atom.edge.kind invalid",
  );
  pushIf(
    reasons,
    edge.confidence !== "resolved" && edge.confidence !== "heuristic",
    "atom.edge.confidence invalid",
  );
  validateEvidenceEdgeEndpoint(edge.source, reasons, "atom.edge.source");
  validateEvidenceEdgeEndpoint(edge.target, reasons, "atom.edge.target");
  pushIf(
    reasons,
    edge.label !== undefined && !isNonEmptyTrimmed(edge.label),
    "atom.edge.label empty",
  );
}

function isScoreInUnitInterval(score: unknown): score is number {
  return typeof score === "number" && Number.isFinite(score) && score >= 0 && score <= 1;
}

function validateEvidenceProvenance(provenance: unknown, reasons: string[]): void {
  if (!isRecord(provenance)) {
    reasons.push("atom.provenance missing");
    return;
  }
  pushIf(
    reasons,
    provenance.includesSemanticContext !== undefined && provenance.includesSemanticContext !== true,
    "atom.provenance.includesSemanticContext invalid",
  );
  pushIf(
    reasons,
    !EVIDENCE_ATOM_PROVENANCE_KINDS.includes(provenance.kind as EvidenceAtomProvenanceKind),
    "atom.provenance.kind invalid",
  );
  pushIf(reasons, !isNonEmptyTrimmed(provenance.tool), "atom.provenance.tool empty");
  pushIf(
    reasons,
    !isNonEmptyTrimmed(provenance.queryFingerprint),
    "atom.provenance.queryFingerprint empty",
  );
}

function validateEvidenceAtomMetrics(
  metrics: EvidenceAtomMetrics | undefined,
  reasons: string[],
): void {
  if (metrics === undefined) {
    return;
  }
  if (!isRecord(metrics)) {
    reasons.push("atom.metrics invalid");
    return;
  }
  pushIf(
    reasons,
    metrics.gitRecency !== undefined && !isScoreInUnitInterval(metrics.gitRecency),
    "atom.metrics.gitRecency out of range",
  );
  pushIf(
    reasons,
    metrics.gitChurn !== undefined && !isScoreInUnitInterval(metrics.gitChurn),
    "atom.metrics.gitChurn out of range",
  );
  pushIf(
    reasons,
    metrics.lexicalQueryGroupKey !== undefined &&
      !isLexicalQueryGroupKey(metrics.lexicalQueryGroupKey),
    "atom.metrics.lexicalQueryGroupKey invalid",
  );
  pushIf(
    reasons,
    metrics.sourceDescriptorMatch !== undefined && metrics.sourceDescriptorMatch !== true,
    "atom.metrics.sourceDescriptorMatch invalid",
  );
}

export function validateEvidenceAtom(atom: EvidenceAtom): ValidationResult {
  const reasons: string[] = [];
  if (!isRecord(atom)) {
    return buildResult(["atom invalid"]);
  }
  pushIf(
    reasons,
    schemaMismatch(atom.schemaVersion, CONNECTED_CONTEXT_SCHEMA_VERSION),
    "atom.schemaVersion mismatch",
  );
  pushIf(reasons, !isNonEmptyTrimmed(atom.stableId), "atom.stableId empty");
  pushIf(
    reasons,
    !isValidScopePath(atom.scopePath, { mustBeRelative: true }),
    "atom.scopePath invalid",
  );
  if (atom.lineRange !== undefined) {
    pushIf(reasons, !isValidLineRange(atom.lineRange), "atom.lineRange invalid");
  }
  pushIf(reasons, !isScoreInUnitInterval(atom.score), "atom.score out of range");
  validateEvidenceProvenance(atom.provenance, reasons);
  if (atom.edge !== undefined) {
    validateEvidenceEdge(atom.edge, reasons);
  }
  validateEvidenceAtomMetrics(atom.metrics, reasons);
  pushIf(
    reasons,
    !EVIDENCE_ATOM_REDACTION_STATES.includes(atom.redactionState),
    "atom.redactionState invalid",
  );
  pushIf(reasons, !isFiniteNonNegativeInteger(atom.emittedAtMs), "atom.emittedAtMs invalid");
  if (atom.ledgerRef !== undefined) {
    validateLedgerRef(atom.ledgerRef, reasons, "atom");
  }
  return buildResult(reasons);
}

export function validateRetrievalQuery(query: RetrievalQuery): ValidationResult {
  const reasons: string[] = [];
  if (!isRecord(query)) {
    return buildResult(["query invalid"]);
  }
  pushIf(reasons, !RETRIEVAL_QUERY_KINDS.includes(query.kind), "query.kind invalid");
  pushIf(reasons, !isNonEmptyTrimmed(query.text), "query.text empty");
  pushIf(reasons, !isFinitePositiveInteger(query.maxResults), "query.maxResults invalid");
  pushIf(reasons, !isFiniteNonNegativeInteger(query.emittedAtMs), "query.emittedAtMs invalid");
  return buildResult(reasons);
}

// UTF-8 byte length via WHATWG TextEncoder (Web standard; available on globalThis in Node 22).
// Using this instead of Buffer keeps the contracts package free of Node-only APIs.
const TEXT_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).length;
}

interface PackFileValidationSummary {
  readonly actualExcerptBytes: number;
  readonly selectedPaths: ReadonlySet<string>;
}

function validatePackFileEntry(
  entry: unknown,
  scope: SelectedScope,
  selectedPaths: OmittedPathIndex,
  scopePaths: ReadonlySet<string>,
  reasons: string[],
): void {
  if (!isRecord(entry)) {
    reasons.push("pack.files entry invalid");
    return;
  }
  const scopePath = entry.scopePath;
  if (typeof scopePath === "string" && isValidScopePath(scopePath, { mustBeRelative: true })) {
    if (selectedPaths.paths.has(scopePath)) {
      reasons.push("pack.files contains duplicate scopePath");
    } else if (indexedPathsOverlap(selectedPaths, scopePath)) {
      reasons.push("pack.files contains overlapping scopePath");
    }
    addIndexedPath(selectedPaths, scopePath);
  }
  if (!isConnectedFileRole(entry.role)) {
    reasons.push("pack.files entry has invalid role");
  }
  if (!isValidScopePath(scopePath, { mustBeRelative: true })) {
    reasons.push("pack.files entry has invalid scopePath");
  }
  if (!isPathWithinSelectedScope(scope, scopePaths, scopePath)) {
    reasons.push("pack.files entry falls outside selected scope");
  }
  if (!isNonEmptyTrimmed(entry.selectionReason)) {
    reasons.push("pack.files entry has empty selectionReason");
  }
}

function validatePackExcerptAtom(
  atom: unknown,
  entryScopePath: string,
  scope: SelectedScope,
  scopePaths: ReadonlySet<string>,
  reasons: string[],
): void {
  const atomScopePath = isRecord(atom) ? atom.scopePath : undefined;
  if (atomScopePath !== entryScopePath) {
    reasons.push("pack.files excerpt atom.scopePath does not match parent scopePath");
  }
  appendPrefixedReasons(validateEvidenceAtom(atom as EvidenceAtom), "pack.files excerpt ", reasons);
  if (
    typeof atomScopePath === "string" &&
    !isPathWithinSelectedScope(scope, scopePaths, atomScopePath)
  ) {
    reasons.push("pack.files excerpt atom.scopePath falls outside selected scope");
  }
  if (isRecord(atom) && atom.redactionState === "raw-internal") {
    reasons.push("pack.files excerpt atom.redactionState raw-internal");
  }
}

function validatePackExcerptContent(excerpt: Record<string, unknown>, reasons: string[]): number {
  if (typeof excerpt.content !== "string") {
    reasons.push("pack.files excerpt content invalid");
  }
  if (!isFiniteNonNegativeInteger(excerpt.contentBytes)) {
    reasons.push("pack.files excerpt contentBytes invalid");
    return 0;
  }
  if (
    typeof excerpt.content === "string" &&
    excerpt.contentBytes !== utf8ByteLength(excerpt.content)
  ) {
    reasons.push("pack.files excerpt contentBytes mismatch");
  }
  return excerpt.contentBytes;
}

function validatePackExcerpt(
  excerpt: unknown,
  entryScopePath: string,
  scope: SelectedScope,
  scopePaths: ReadonlySet<string>,
  reasons: string[],
): number {
  if (!isRecord(excerpt)) {
    reasons.push("pack.files excerpt invalid");
    return 0;
  }
  validatePackExcerptAtom(excerpt.atom, entryScopePath, scope, scopePaths, reasons);
  return validatePackExcerptContent(excerpt, reasons);
}

function collectPackAtomIds(files: unknown): ReadonlySet<string> {
  const atomIds = new Set<string>();
  if (!Array.isArray(files)) {
    return atomIds;
  }
  for (const entry of files as readonly unknown[]) {
    if (!isRecord(entry) || !Array.isArray(entry.excerpts)) {
      continue;
    }
    for (const excerpt of entry.excerpts) {
      if (!isRecord(excerpt) || !isRecord(excerpt.atom)) {
        continue;
      }
      const stableId = excerpt.atom.stableId;
      if (typeof stableId === "string") {
        atomIds.add(stableId);
      }
    }
  }
  return atomIds;
}

function validatePackFiles(
  files: unknown,
  scope: SelectedScope,
  reasons: string[],
): PackFileValidationSummary {
  const selectedPaths = omittedPathIndex(new Set());
  const scopePaths = new Set(scope.relativePaths);
  let actualExcerptBytes = 0;
  if (!Array.isArray(files)) {
    reasons.push("pack.files invalid");
    return { actualExcerptBytes, selectedPaths: selectedPaths.paths };
  }
  for (const entry of files as readonly unknown[]) {
    validatePackFileEntry(entry, scope, selectedPaths, scopePaths, reasons);
    if (!isRecord(entry)) {
      continue;
    }
    if (!Array.isArray(entry.excerpts)) {
      reasons.push("pack.files entry excerpts invalid");
      continue;
    }
    const parentScopePath = typeof entry.scopePath === "string" ? entry.scopePath : "";
    for (const excerpt of entry.excerpts) {
      actualExcerptBytes += validatePackExcerpt(
        excerpt,
        parentScopePath,
        scope,
        scopePaths,
        reasons,
      );
    }
  }
  return { actualExcerptBytes, selectedPaths: selectedPaths.paths };
}

interface OmittedPathIndex {
  readonly paths: Set<string>;
  readonly ancestors: Set<string>;
}

function pathAncestors(path: string): readonly string[] {
  const ancestors: string[] = [];
  let separator = path.indexOf("/");
  while (separator >= 0) {
    ancestors.push(path.slice(0, separator));
    separator = path.indexOf("/", separator + 1);
  }
  return ancestors;
}

function addIndexedPath(index: OmittedPathIndex, path: string): void {
  index.paths.add(path);
  for (const ancestor of pathAncestors(path)) index.ancestors.add(ancestor);
}

function omittedPathIndex(paths: ReadonlySet<string>): OmittedPathIndex {
  const index: OmittedPathIndex = { paths: new Set(), ancestors: new Set() };
  for (const path of paths) addIndexedPath(index, path);
  return index;
}

function indexedPathsOverlap(index: OmittedPathIndex, path: string): boolean {
  return (
    index.paths.has(path) ||
    index.ancestors.has(path) ||
    pathAncestors(path).some((ancestor) => index.paths.has(ancestor))
  );
}

function validateOmittedPathState(
  entry: Record<string, unknown>,
  entryIndex: number,
  reasons: string[],
  selectedPaths: OmittedPathIndex,
  omittedPaths: OmittedPathIndex,
): void {
  const scopePath = entry.scopePath;
  const validScopePath = isValidScopePath(scopePath, { mustBeRelative: true });
  if (typeof scopePath === "string" && indexedPathsOverlap(selectedPaths, scopePath)) {
    reasons.push("pack.omitted overlaps selected scopePath");
  }
  if (typeof scopePath === "string" && validScopePath) {
    if (omittedPaths.paths.has(scopePath)) {
      reasons.push("pack.omitted contains duplicate scopePath");
    } else if (indexedPathsOverlap(omittedPaths, scopePath)) {
      reasons.push("pack.omitted contains overlapping scopePath");
    }
    addIndexedPath(omittedPaths, scopePath);
  }
  if (!validScopePath) reasons.push(`omitted[${entryIndex.toString()}].scopePath invalid`);
}

function validateOmittedEntries(
  entries: readonly unknown[],
  scope: SelectedScope,
  reasons: string[],
  selectedPaths: ReadonlySet<string>,
): void {
  const selectedIndex = omittedPathIndex(selectedPaths);
  const omittedIndex = omittedPathIndex(new Set());
  const scopePaths = new Set(scope.relativePaths);
  for (const [i, entry] of entries.entries()) {
    if (!isRecord(entry)) {
      reasons.push("pack.omitted entry invalid");
      continue;
    }
    validateOmittedPathState(entry, i, reasons, selectedIndex, omittedIndex);
    if (!isCandidateOmissionReason(entry.reason)) reasons.push("pack.omitted has invalid reason");
    if (!isPathWithinSelectedScope(scope, scopePaths, entry.scopePath)) {
      reasons.push("pack.omitted entry falls outside selected scope");
    }
    if (!isFiniteNonNegativeInteger(entry.omittedAtMs)) {
      reasons.push("pack.omitted has invalid omittedAtMs");
    }
  }
}

function validatePackOmitted(
  entries: unknown,
  scope: SelectedScope,
  reasons: string[],
  selectedPaths: ReadonlySet<string>,
): void {
  if (!Array.isArray(entries)) {
    reasons.push("pack.omitted invalid");
    return;
  }
  if (entries.length > MAX_OMITTED_CONTEXT_ENTRIES) {
    reasons.push(`pack.omitted exceeds ${String(MAX_OMITTED_CONTEXT_ENTRIES)}`);
    return;
  }
  validateOmittedEntries(entries, scope, reasons, selectedPaths);
}

// Producers validate every known omission before retaining bounded wire details. Prefix sets
// check overlap in path-depth time; no previously seen path collection is scanned per entry.
export function validateOmittedContextEntries(
  entries: readonly OmittedContextEntry[],
  scope: SelectedScope,
  selectedScopePaths: readonly string[],
): ValidationResult {
  const reasons: string[] = [];
  appendPrefixedReasons(validateSelectedScope(scope), "omitted ", reasons);
  if (!Array.isArray(entries)) return buildResult([...reasons, "pack.omitted invalid"]);
  if (isRuntimeSelectedScope(scope)) {
    validateOmittedEntries(entries, scope, reasons, new Set(selectedScopePaths));
  }
  return buildResult(reasons);
}

function validOmissionCountRecord(
  value: unknown,
): value is Record<CandidateOmissionReason, number> {
  return (
    isRecord(value) &&
    Object.keys(value).length === CANDIDATE_OMISSION_REASONS.length &&
    Object.keys(value).every(isCandidateOmissionReason) &&
    CANDIDATE_OMISSION_REASONS.every(
      (reason) =>
        Object.hasOwn(value, reason) &&
        Number.isSafeInteger(value[reason]) &&
        Number(value[reason]) >= 0,
    )
  );
}

function validatePackOmittedCounts(pack: ConnectedContextPack, reasons: string[]): void {
  if (pack.omittedCounts === undefined) return;
  if (!validOmissionCountRecord(pack.omittedCounts)) {
    reasons.push("pack.omittedCounts invalid");
    return;
  }
  const total = connectedContextOmittedCount(pack);
  if (!Number.isSafeInteger(total)) reasons.push("pack.omittedCounts total invalid");
  if (!Array.isArray(pack.omitted)) return;
  if (pack.omitted.length !== Math.min(total, MAX_OMITTED_CONTEXT_ENTRIES)) {
    reasons.push("pack.omitted details do not account for omittedCounts");
  }
  const retained = pack.omitted.filter(
    (entry) => isRecord(entry) && isCandidateOmissionReason(entry.reason),
  );
  const retainedCounts = connectedContextOmittedCounts({ omitted: retained });
  for (const reason of CANDIDATE_OMISSION_REASONS) {
    if (pack.omittedCounts[reason] < retainedCounts[reason]) {
      reasons.push(`pack.omittedCounts.${reason} below retained details`);
    }
  }
}

function validateImpactedAtomIds(
  impactedAtomIds: unknown,
  entryIndex: number,
  validAtomIds: ReadonlySet<string>,
  reasons: string[],
): void {
  if (!Array.isArray(impactedAtomIds)) {
    reasons.push(`uncertainty[${entryIndex.toString()}].impactedAtomIds invalid`);
    return;
  }
  const impactedIds = new Set<string>();
  for (const atomId of impactedAtomIds) {
    if (!isNonEmptyTrimmed(atomId)) {
      reasons.push(`uncertainty[${entryIndex.toString()}].impactedAtomIds invalid`);
      continue;
    }
    if (impactedIds.has(atomId)) {
      reasons.push(`uncertainty[${entryIndex.toString()}].impactedAtomIds duplicate`);
      continue;
    }
    if (!validAtomIds.has(atomId)) {
      reasons.push(`uncertainty[${entryIndex.toString()}].impactedAtomIds unknown`);
      continue;
    }
    impactedIds.add(atomId);
  }
}

function validateUncertaintyEntry(
  entry: Record<string, unknown>,
  entryIndex: number,
  validAtomIds: ReadonlySet<string>,
  reasons: string[],
): void {
  if (!isUncertaintyMarkerKind(entry.kind)) {
    reasons.push("pack.uncertainty has invalid kind");
  }
  if (!isNonEmptyTrimmed(entry.claim)) {
    reasons.push(`uncertainty[${entryIndex.toString()}].claim empty`);
  }
  if (!isFiniteNonNegativeInteger(entry.emittedAtMs)) {
    reasons.push("pack.uncertainty has invalid emittedAtMs");
  }
  validateImpactedAtomIds(entry.impactedAtomIds, entryIndex, validAtomIds, reasons);
}

function validatePackUncertainty(
  entries: unknown,
  validAtomIds: ReadonlySet<string>,
  reasons: string[],
): void {
  if (!Array.isArray(entries)) {
    reasons.push("pack.uncertainty invalid");
    return;
  }
  for (const [i, entry] of entries.entries()) {
    if (!isRecord(entry)) {
      reasons.push("pack.uncertainty entry invalid");
      continue;
    }
    validateUncertaintyEntry(entry, i, validAtomIds, reasons);
  }
}

function checkBudgetDimension(
  used: number,
  cap: number | null,
  dimension: keyof ExplorationUsage,
  reasons: string[],
): void {
  if (!isValidContextCap(cap, `${dimension}Max`)) {
    reasons.push(`budget.${dimension}Max not a finite non-negative integer`);
    return;
  }
  if (!isValidBudgetUsage(used)) {
    reasons.push(`pack.usage.${dimension} invalid`);
    return;
  }
  if (cap !== null && used > cap) {
    reasons.push(`pack.usage.${dimension} exceeds budget`);
  }
}

function validatePackBudget(
  pack: ConnectedContextPack,
  actualExcerptBytes: number,
  reasons: string[],
): void {
  if (!isRecord(pack.usage)) {
    reasons.push("pack.usage invalid");
    return;
  }
  if (!isRecord(pack.budget)) {
    reasons.push("pack.budget invalid");
    return;
  }
  pushIf(
    reasons,
    !isValidFollowUpPassCap(pack.budget.followUpPassesMax),
    "budget.followUpPassesMax invalid",
  );
  for (const dimension of EXPLORATION_USAGE_DIMENSIONS) {
    checkBudgetDimension(pack.usage[dimension], pack.budget[`${dimension}Max`], dimension, reasons);
  }
  if (actualExcerptBytes > pack.usage.excerptBytes) {
    reasons.push("pack.files excerpts exceed pack.usage.excerptBytes");
  }
  if (actualExcerptBytes > pack.budget.excerptBytesMax) {
    reasons.push("pack.files excerpts exceed budget.excerptBytesMax");
  }
}

function validatePackScopeAndQuery(pack: ConnectedContextPack, reasons: string[]): void {
  appendPrefixedReasons(validateSelectedScope(pack.scope), "pack.", reasons);
  appendPrefixedReasons(validateRetrievalQuery(pack.query), "pack.", reasons);
}

function validatePackFileCollection(
  pack: ConnectedContextPack,
  reasons: string[],
): PackFileValidationSummary {
  if (isRuntimeSelectedScope(pack.scope)) {
    return validatePackFiles(pack.files, pack.scope, reasons);
  }
  if (!Array.isArray(pack.files)) {
    reasons.push("pack.files invalid");
  }
  return { actualExcerptBytes: 0, selectedPaths: new Set<string>() };
}

function validatePackOmittedCollection(
  pack: ConnectedContextPack,
  fileSummary: PackFileValidationSummary,
  reasons: string[],
): void {
  if (isRuntimeSelectedScope(pack.scope)) {
    validatePackOmitted(pack.omitted, pack.scope, reasons, fileSummary.selectedPaths);
    return;
  }
  if (!Array.isArray(pack.omitted)) {
    reasons.push("pack.omitted invalid");
  }
}

export function validateConnectedContextPack(pack: ConnectedContextPack): ValidationResult {
  const reasons: string[] = [];
  if (!isRecord(pack)) {
    return buildResult(["pack invalid"]);
  }
  pushIf(
    reasons,
    schemaMismatch(pack.schemaVersion, CONNECTED_CONTEXT_SCHEMA_VERSION),
    "pack.schemaVersion mismatch",
  );
  pushIf(reasons, !isNonEmptyTrimmed(pack.stableId), "pack.stableId empty");
  validatePackScopeAndQuery(pack, reasons);
  const fileSummary = validatePackFileCollection(pack, reasons);
  validatePackBudget(pack, fileSummary.actualExcerptBytes, reasons);
  validatePackOmittedCollection(pack, fileSummary, reasons);
  validatePackOmittedCounts(pack, reasons);
  validatePackUncertainty(pack.uncertainty, collectPackAtomIds(pack.files), reasons);
  pushIf(reasons, !isFiniteNonNegativeInteger(pack.emittedAtMs), "pack.emittedAtMs invalid");
  if (pack.ledgerRef !== undefined) {
    validateLedgerRef(pack.ledgerRef, reasons, "pack");
  }
  // Additive, guarded: legacy packs without diagnostics validate exactly as before.
  if (pack.diagnostics !== undefined) {
    validatePackDiagnostics(pack.diagnostics, reasons);
  }
  return buildResult(reasons);
}

function isCandidateSignal(value: unknown): value is CandidateSignal {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    typeof value.value === "number" &&
    Number.isFinite(value.value)
  );
}

function isContextCoverageReason(value: unknown): value is ContextCoverageTruncationReason {
  return CONTEXT_COVERAGE_TRUNCATION_REASONS.includes(value as ContextCoverageTruncationReason);
}

function validatePackDiagnostics(diagnostics: ContextPackDiagnostics, reasons: string[]): void {
  if (!isRecord(diagnostics) || !Array.isArray(diagnostics.rankedCandidates)) {
    reasons.push("pack.diagnostics.rankedCandidates invalid");
    return;
  }
  const ranked = diagnostics.rankedCandidates;
  pushIf(
    reasons,
    ranked.length > MAX_RANKED_CANDIDATE_DIAGNOSTICS,
    `pack.diagnostics.rankedCandidates exceeds ${String(MAX_RANKED_CANDIDATE_DIAGNOSTICS)}`,
  );
  for (const entry of ranked) {
    if (!isRecord(entry)) {
      reasons.push("pack.diagnostics.rankedCandidates entry invalid");
      continue;
    }
    pushIf(reasons, !isNonEmptyTrimmed(entry.scopePath), "rankedCandidate.scopePath empty");
    pushIf(reasons, !isNonEmptyTrimmed(entry.bucket), "rankedCandidate.bucket empty");
    pushIf(
      reasons,
      typeof entry.score !== "number" || !Number.isFinite(entry.score),
      "rankedCandidate.score invalid",
    );
    pushIf(
      reasons,
      entry.ecosystem !== undefined && !isNonEmptyTrimmed(entry.ecosystem),
      "rankedCandidate.ecosystem invalid",
    );
    pushIf(
      reasons,
      !Array.isArray(entry.signals) || !entry.signals.every(isCandidateSignal),
      "rankedCandidate.signals invalid",
    );
  }
  // Additive, guarded: legacy diagnostics without contextBudget validate exactly as before.
  validateDiagnosticsContextBudget(diagnostics.contextBudget, reasons);
  validateDiagnosticsCoverage(diagnostics.coverage, reasons);
  validateDiagnosticsSelection(diagnostics.selection, reasons);
  validateDiagnosticSourceStates(diagnostics, reasons);
}

function validateDiagnosticSourceStates(
  diagnostics: ContextPackDiagnostics,
  reasons: string[],
): void {
  pushIf(
    reasons,
    diagnostics.semanticProviderDisposition !== undefined &&
      !new Set(["not-evaluated", "unavailable", "suppressed", "not-used", "used", "rejected"]).has(
        diagnostics.semanticProviderDisposition,
      ),
    "pack.diagnostics.semanticProviderDisposition invalid",
  );
  pushIf(
    reasons,
    diagnostics.scopeContextState !== undefined &&
      !new Set(["applied", "overflow", "gate-refused", "incomplete-traversal"]).has(
        diagnostics.scopeContextState,
      ),
    "pack.diagnostics.scopeContextState invalid",
  );
}

function validateDiagnosticsSelection(value: unknown, reasons: string[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    reasons.push("pack.diagnostics.selection invalid");
    return;
  }
  for (const [field, allowed] of [
    ["selectionConfidence", ["high", "low"]],
    ["floorReferenceKind", ["ordinary-p75", "no-ordinary", "files-scope"]],
    [
      "rerankerDisposition",
      ["unconfigured", "applied", "failed", "skipped-budget", "skipped-literal"],
    ],
  ] as const)
    pushIf(reasons, !new Set<unknown>(allowed).has(value[field]), `selection.${field} invalid`);
  for (const field of ["relativeFloorPermille", "absoluteFloorPermille"])
    pushIf(
      reasons,
      !isFiniteNonNegativeInteger(value[field]) || value[field] > 1000,
      `selection.${field} invalid`,
    );
  pushIf(
    reasons,
    !isFiniteNonNegativeInteger(value.rerankFailedCalls),
    "selection.rerankFailedCalls invalid",
  );
  pushIf(
    reasons,
    !isFiniteNonNegativeInteger(value.strongestOrdinaryScorePermille),
    "selection.strongestOrdinaryScorePermille invalid",
  );
  pushIf(
    reasons,
    typeof value.keepOneFallbackApplied !== "boolean",
    "selection.keepOneFallbackApplied invalid",
  );
  pushIf(
    reasons,
    value.reranked !== (value.rerankerDisposition === "applied"),
    "selection.reranked invalid",
  );
  validateSelectionReranker(value.reranker, reasons);
  validateSelectionFallback(value.fallbackRankingSource, reasons);
}

function validateSelectionFallback(value: unknown, reasons: string[]): void {
  pushIf(
    reasons,
    value !== undefined && value !== "candidate-score" && value !== "lexical-producer",
    "selection.fallbackRankingSource invalid",
  );
}

function validateSelectionReranker(value: unknown, reasons: string[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    reasons.push("selection.reranker invalid");
    return;
  }
  pushIf(
    reasons,
    !new Set<unknown>(["disabled", "denied", "unavailable", "invalid-response", "applied"]).has(
      value.status,
    ),
    "selection.reranker.status invalid",
  );
  for (const field of ["candidateCount", "documentCount", "keptCount"])
    pushIf(
      reasons,
      !isFiniteNonNegativeInteger(value[field]),
      `selection.reranker.${field} invalid`,
    );
  pushIf(
    reasons,
    value.latencyMs !== undefined && !isFiniteNonNegativeInteger(value.latencyMs),
    "selection.reranker.latencyMs invalid",
  );
}

function validateDiagnosticsContextBudget(contextBudget: unknown, reasons: string[]): void {
  if (contextBudget === undefined) {
    return;
  }
  const budgetResult = validateContextBudget(contextBudget);
  if (budgetResult.ok) {
    return;
  }
  for (const reason of budgetResult.reasons) {
    reasons.push(`pack.diagnostics.contextBudget: ${reason}`);
  }
}

const REQUIRED_COVERAGE_FIELDS = [
  "filesDiscovered",
  "filesAfterPolicy",
  "filesScanned",
  "filesSkipped",
  "ignoredByDiscovery",
  "deniedByDiscovery",
  "depthPrunedByDiscovery",
  "maxFilesPrunedByDiscovery",
  "matchesReturned",
  "elapsedMs",
] as const;

const OPTIONAL_COVERAGE_FIELDS = [
  "unrepresentablePathsByDiscovery",
  "unavailableEntriesByDiscovery",
  "vanishedEntriesByDiscovery",
  "membershipRetriesByDiscovery",
  "skippedSymbolicLinksByDiscovery",
  "unavailableDirectoriesByDiscovery",
  "oversizedDirectoriesByDiscovery",
  "systemNoisePrunedByDiscovery",
  "oversizedFilesScanned",
  "lowValueRescueFilesDiscovered",
  "lowValueRescueFilesScanned",
] as const;

const COVERAGE_LIMIT_FIELDS = ["maxFilesScanned", "maxMatchesReturned", "elapsedMsMax"] as const;

function validateDiagnosticsCoverage(coverage: unknown, reasons: string[]): void {
  if (coverage === undefined) {
    return;
  }
  if (!isValidCoverageShape(coverage)) {
    reasons.push("pack.diagnostics.coverage invalid");
    return;
  }
  pushIf(reasons, typeof coverage.incomplete !== "boolean", "coverage.incomplete invalid");
  pushIf(reasons, typeof coverage.truncated !== "boolean", "coverage.truncated invalid");
  validateCoverageReasons(coverage, reasons);
  validateCoverageCounters(coverage, reasons);
}

function isValidCoverageShape(
  coverage: unknown,
): coverage is Record<string, unknown> & { reasons: unknown[]; limits: Record<string, unknown> } {
  return isRecord(coverage) && Array.isArray(coverage.reasons) && isRecord(coverage.limits);
}

function validateCoverageReasons(
  coverage: Record<string, unknown> & { reasons: unknown[] },
  reasons: string[],
): void {
  pushIf(reasons, !coverage.reasons.every(isContextCoverageReason), "coverage.reasons invalid");
  pushIf(
    reasons,
    coverage.incomplete === true && coverage.reasons.length === 0,
    "coverage.reasons empty for incomplete coverage",
  );
  pushIf(
    reasons,
    coverage.incomplete === false && coverage.reasons.length > 0,
    "coverage.reasons present for complete coverage",
  );
}

function validateCoverageCounters(
  coverage: Record<string, unknown> & { limits: Record<string, unknown> },
  reasons: string[],
): void {
  for (const field of REQUIRED_COVERAGE_FIELDS) {
    pushIf(reasons, !isFiniteNonNegativeInteger(coverage[field]), `coverage.${field} invalid`);
  }
  for (const field of OPTIONAL_COVERAGE_FIELDS) {
    pushIf(
      reasons,
      coverage[field] !== undefined && !isFiniteNonNegativeInteger(coverage[field]),
      `coverage.${field} invalid`,
    );
  }
  for (const field of COVERAGE_LIMIT_FIELDS) {
    pushIf(reasons, !isValidContextCap(coverage.limits[field], field), `coverage.${field} invalid`);
  }
}
