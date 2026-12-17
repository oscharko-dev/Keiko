// All Evidence* interfaces, the retention/redaction config, the injectable deps, the frozen
// EVIDENCE_SCHEMA_VERSION / DEFAULT_RETENTION tables, and the EvidenceStore port interface
// (ADR-0010 D2/D4/D6/D10). No runtime logic beyond the two frozen tables. Everything here is
// plain-JSON, deeply readonly, and JSON-serializable: timestamps are epoch-ms numbers sourced
// from events/RunResult, never Date objects.

import type { ContextAssemblyDiagnostics, ContextCompactionRecord } from "./context-engineering.js";
import type { GroundedInsufficiencyDeclaration } from "./bff-wire.js";
import type { ContextOmissionCounts } from "./connected-context.js";
import { deepFreeze } from "./deep-freeze.js";
import type { CostClass } from "./gateway.js";
import type {
  HarnessCode,
  HarnessStateName,
  RunManifest,
  RunOutcome,
  RunResult,
  TaskType,
} from "./harness.js";
import type { AuditSummary } from "./workspace.js";
import type { VerificationAuditSummary } from "./verification-summary.js";
import type { SpokenActionAuditRecord } from "./voice-action-intent.js";
import type { CodingWorkbenchMode } from "./coding-workbench.js";

// The schema discriminant — distinct from the harness event `schemaVersion`. A breaking change
// produces "2" as a NEW union member rather than mutating "1" (ADR-0010 D2).
export const EVIDENCE_SCHEMA_VERSION = "1" as const;

// Run identity + configuration fingerprint + outcome.
export interface EvidenceRunIdentity {
  readonly runId: string;
  readonly fingerprint: string;
  readonly harnessVersion: string;
  readonly taskType: EvidenceTaskType;
  readonly outcome: RunOutcome;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly durationMs: number;
}

// Model metadata + cost class recovered from the gateway capability registry (D7).
export interface EvidenceModel {
  readonly modelId: string;
  readonly costClass: CostClass | "unknown";
}

// Per-run usage totals (pure fold over model:call:completed events — D7).
export interface EvidenceUsageTotals {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly requestCount: number;
  readonly totalLatencyMs: number;
}

// One harness state transition (from state:transition events). Counts/labels only.
export interface EvidenceStateTransition {
  readonly seq: number;
  readonly ts: number;
  readonly from: HarnessStateName;
  readonly to: HarnessStateName;
  readonly reason: string;
}

// One tool-call record (from tool:call:started/completed/failed). Metadata only — no output.
export interface EvidenceToolCall {
  readonly seq: number;
  readonly ts: number;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly outcome: "completed" | "failed";
  readonly durationMs?: number | undefined;
  readonly errorCode?: string | undefined;
}

// One command-execution record (from command:executed). Counts/flags only — no args, no stdout.
export interface EvidenceCommandExecution {
  readonly seq: number;
  readonly ts: number;
  readonly executable: string;
  readonly argCount: number;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
}

// One sandbox configuration snapshot (from sandbox:configured). Names/limits only — no env values,
// command args, output, or paths.
export interface EvidenceSandboxConfiguration {
  readonly seq: number;
  readonly ts: number;
  readonly envAllowlist: readonly string[];
  readonly network: "inherit" | "none";
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
  readonly terminationGraceMs: number;
  readonly cwdRequested: boolean;
}

// One harness verification result (from verification:result). The full #7 verification audit summary
// remains in `verification`; this compact event projection keeps the #4 harness structural
// verification visible even when no #7 report was supplied.
export interface EvidenceVerificationResult {
  readonly seq: number;
  readonly ts: number;
  readonly passed: boolean;
  readonly detail: string;
}

// Generated-patch metadata (from patch:proposed / patch:applied). Byte/file counts always; the
// diff itself ONLY under the includeDiff opt-in, and ALWAYS redacted (D2/D3).
export interface EvidencePatch {
  readonly proposed: boolean;
  readonly applied: boolean;
  readonly targetFileCount: number;
  readonly patchBytes: number;
  readonly changedFiles: number;
  readonly created: number;
  readonly deleted: number;
  readonly redactedDiff?: string | undefined;
}

// Optional reasoning trace (opt-in, default excluded — D8). Each entry redacted at build time.
export interface EvidenceReasoningEntry {
  readonly seq: number;
  readonly ts: number;
  readonly phase: HarnessStateName;
  readonly rationale: string;
  readonly modelResponse?: string | undefined;
}

export interface EvidenceFailure {
  readonly category: HarnessCode;
  readonly message: string;
}

export type EvidenceTaskType =
  | TaskType
  | "browser-capture"
  | "terminal-execution"
  | "command-run"
  | "container-run"
  | "connected-context"
  // Issue #2211 fix-up (Epic #2092): the editor verification runner's own audit-evidence trail.
  | "editor-verification-run";

export interface EvidenceBrowserViewportPx {
  readonly width: number;
  readonly height: number;
}

export type EvidenceBrowserEventType =
  | "browser:session-opened"
  | "browser:navigated"
  | "browser:screenshot-captured"
  | "browser:page-content-captured"
  | "browser:session-closed"
  | "browser:trust-warning"
  | "browser:error";

export interface EvidenceBrowserEvent {
  readonly schemaVersion: "1";
  readonly type: EvidenceBrowserEventType;
  readonly sessionId: string;
  readonly seq: number;
  readonly ts: number;
  readonly originOnly?: string | undefined;
  readonly httpStatus?: number | null | undefined;
  readonly captureSeq?: number | undefined;
  readonly persisted?: boolean | undefined;
  readonly viewportPx?: EvidenceBrowserViewportPx | undefined;
  readonly path?: string | undefined;
  readonly sha256?: string | undefined;
  readonly bytes?: number | undefined;
  readonly byteLength?: number | undefined;
  readonly reason?: string | undefined;
  readonly warning?: string | undefined;
  readonly code?: string | undefined;
  readonly message?: string | undefined;
  readonly profileEphemeral?: boolean | undefined;
}

export interface EvidenceBrowserScreenshot {
  readonly seq: number;
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly capturedAt: number;
  readonly viewportPx: EvidenceBrowserViewportPx;
}

export interface EvidenceBrowserContentCapture {
  readonly seq: number;
  readonly byteLength: number;
  readonly capturedAt: number;
  readonly redactedHtml: string;
}

export interface EvidenceBrowserCapture {
  readonly sessionId: string;
  readonly cdpPort: number;
  readonly targetId: string;
  readonly status: "open" | "closed";
  readonly startedAt: number;
  readonly closedAt?: number | undefined;
  readonly closeReason?: string | undefined;
  readonly lastOriginOnly?: string | undefined;
  readonly events: readonly EvidenceBrowserEvent[];
  readonly screenshots?: readonly EvidenceBrowserScreenshot[] | undefined;
  readonly contentCaptures?: readonly EvidenceBrowserContentCapture[] | undefined;
}

export interface EvidenceConnectedContextScope {
  /** Canonical source identity supplied by the producer; absent on legacy manifests. */
  readonly sourceScopeFingerprint?: string | undefined;
  readonly schemaVersion: "1";
  readonly scopeIdHash: string;
  readonly scopeKind: string;
  readonly selectedPathCount: number;
  readonly selectedPaths: readonly string[];
}

export interface EvidenceConnectedContextQuery {
  readonly kind: string;
  readonly queryTextHash: string;
  readonly queryTextBytes: number;
  readonly maxResults: number;
  readonly caseSensitive: boolean;
}

export interface EvidenceConnectedContextExcerpt {
  readonly atomStableId: string;
  readonly scopePath: string;
  readonly lineRange?: { readonly startLine: number; readonly endLine: number } | undefined;
  readonly score: number;
  readonly provenanceKind: string;
  readonly tool: string;
  readonly queryFingerprint: string;
  readonly redactionState: string;
  readonly contentBytes: number;
  readonly contentSha256: string;
}

export interface EvidenceConnectedContextFile {
  readonly scopePath: string;
  readonly role: string;
  readonly selectionReason: string;
  readonly excerptCount: number;
  readonly excerptBytes: number;
  readonly excerpts: readonly EvidenceConnectedContextExcerpt[];
}

export interface EvidenceConnectedContextOmitted {
  readonly scopePath: string;
  readonly reason: string;
}

// Per-file candidate-ranking rationale for the regulated audit (enterprise retrieval M2). scopePath
// is redacted by the same redactor as files/omitted; bucket/ecosystem/signals are opaque metadata
// (no excerpt content). Present only when the pack carried ranking diagnostics.
export interface EvidenceConnectedContextRankedCandidate {
  readonly scopePath: string;
  readonly bucket: string;
  readonly score: number;
  readonly ecosystem: string | undefined;
  readonly signals: readonly { readonly name: string; readonly value: number }[];
}

export interface EvidenceConnectedContextUncertainty {
  readonly kind: string;
  readonly impactedAtomCount: number;
}

export interface EvidenceConnectedContextPlan {
  readonly planIdHash: string;
  readonly state: string;
  readonly createdAtMs: number | undefined;
  readonly anchorCount: number;
  readonly anchorKinds: Record<string, number>;
  readonly anchorTermHashes: readonly string[];
  readonly ringKinds: readonly string[];
  // KEIKO-1032: the clarification reason is captured as a SHA-256 hash of the redacted string
  // (matching planIdHash / anchorTermHashes treatment). Raw reason text is never persisted — this
  // module's "never persist query text" invariant applies to this field too.
  readonly clarificationReasonHash: string | undefined;
}

export interface EvidenceConnectedContextFollowUp {
  readonly passCount: 0 | 1;
  readonly admittedPathCount: number;
  readonly trigger: "none" | "insufficiency-declared";
  readonly outcome:
    | "not-needed"
    | "answered"
    | "still-insufficient"
    | "budget-refused"
    | "elapsed-refused"
    | "disabled";
  readonly firstDeclarations: readonly GroundedInsufficiencyDeclaration[];
}

export interface EvidenceConnectedContextAudit {
  readonly followUp?: EvidenceConnectedContextFollowUp | undefined;
  readonly packSchemaVersion: "1";
  readonly packStableIdHash: string;
  readonly chatIdHash: string | undefined;
  readonly modelRequest: {
    readonly sentToModel: true;
    readonly excerptContentPersisted: false;
  };
  readonly scope: EvidenceConnectedContextScope;
  readonly query: EvidenceConnectedContextQuery;
  readonly plan: EvidenceConnectedContextPlan | undefined;
  readonly budget: {
    readonly usage: Record<string, number>;
    readonly limits: Record<string, number>;
    readonly filesReadBounded?: boolean | undefined;
    readonly elapsedMsBounded?: boolean | undefined;
  };
  readonly files: readonly EvidenceConnectedContextFile[];
  readonly omitted: readonly EvidenceConnectedContextOmitted[];
  // Exact closed totals when the retained per-path detail list was bounded.
  readonly omittedCounts?: ContextOmissionCounts | undefined;
  readonly uncertainty: readonly EvidenceConnectedContextUncertainty[];
  // Additive (M2): the candidate-ranking rationale. Absent on legacy runs / packs without
  // diagnostics — additive-optional, no evidence schema-version bump (mirrors `plan`).
  readonly rankedCandidates?: readonly EvidenceConnectedContextRankedCandidate[] | undefined;
  readonly toolsUsed: readonly string[];
  readonly summary: {
    readonly fileCount: number;
    readonly citationCount: number;
    readonly omittedCount: number;
    readonly uncertaintyCount: number;
    readonly elapsedMs: number;
  };
}

export interface EvidenceGovernedWorkflowHandoff {
  readonly sourceGroundedRunId: string;
  readonly contextPackStableIdHash: string;
  readonly workflowKind: string;
  readonly editablePathCount: number;
  readonly readOnlyPathCount: number;
  readonly evidenceAtomCount: number;
  readonly expectedChecks: readonly string[];
  readonly approvalTokenHash: string;
  // Additive (Issue #503): the content-free audit record of the spoken action that governed this handoff,
  // present only when the handoff was voice-originated. Absent on the text path (additive-optional, no
  // evidence schema-version bump). Carries enums/counts/digest only — never raw transcript text or audio.
  readonly voiceAction?: SpokenActionAuditRecord | undefined;
}

export interface EvidenceAutonomyProjection {
  readonly requestedMode: CodingWorkbenchMode;
  readonly effectiveMode: CodingWorkbenchMode;
  readonly deploymentCeiling: CodingWorkbenchMode;
}

export interface EvidenceManifest {
  readonly evidenceSchemaVersion: "1";
  readonly run: EvidenceRunIdentity;
  readonly model: EvidenceModel;
  readonly usageTotals: EvidenceUsageTotals;
  readonly context?: AuditSummary | undefined;
  readonly stateTransitions: readonly EvidenceStateTransition[];
  readonly toolCalls: readonly EvidenceToolCall[];
  readonly commandExecutions: readonly EvidenceCommandExecution[];
  readonly sandboxConfigurations?: readonly EvidenceSandboxConfiguration[] | undefined;
  readonly verificationResults?: readonly EvidenceVerificationResult[] | undefined;
  readonly patch?: EvidencePatch | undefined;
  readonly verification?: VerificationAuditSummary | undefined;
  readonly failure?: EvidenceFailure | undefined;
  readonly reasoning?: readonly EvidenceReasoningEntry[] | undefined;
  readonly browser?: EvidenceBrowserCapture | undefined;
  readonly connectedContext?: EvidenceConnectedContextAudit | undefined;
  readonly governedHandoff?: EvidenceGovernedWorkflowHandoff | undefined;
  // Additive (#2857): content-free authority posture for manifest-producing agent workflows.
  // Session ids, Authority references, prompts, and paths never enter this projection.
  readonly autonomy?: EvidenceAutonomyProjection | undefined;
  // Context-assembly diagnostics produced by the grounded or harness context observer (PR4/PR5).
  // Absent on legacy manifests and on manifests where no ContextProfile was threaded.
  readonly contextAssembly?: ContextAssemblyDiagnostics | undefined;
  // Compaction records for sessions that exceeded MAX_CONTEXT_MESSAGES (chat/harness path only).
  // Absent on grounded-path manifests and on short sessions. Redacted at persist time.
  readonly compaction?: readonly ContextCompactionRecord[] | undefined;
}

// ─── Redaction config (D3) ──────────────────────────────────────────────────────

export interface AuditRedactionConfig {
  // Caller-supplied literal secrets, forwarded to gateway redact()'s additionalSecrets.
  readonly additionalSecrets?: readonly string[] | undefined;
  // Environment-VALUE redaction: the values (not names) of these env vars are scrubbed as literals.
  readonly redactEnvValues?: readonly string[] | undefined;
  // Configurable sensitive-output strings, scrubbed as LITERALS (escaped), never as raw regex.
  readonly sensitiveLiterals?: readonly string[] | undefined;
}

// ─── Retention policy (D6) ────────────────────────────────────────────────────────

export type EvidenceRetentionPartition = "chat-rag" | "regulated";

export interface RetentionPolicy {
  // Legacy/global cap for callers that deliberately govern every recognised evidence class.
  // DEFAULT_RETENTION does not use it: one partition must not evict another partition's runs.
  readonly maxRuns?: number | undefined;
  readonly maxRunsByPartition?:
    Readonly<Partial<Record<EvidenceRetentionPartition, number>>> | undefined;
  readonly maxAgeMs?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly disabled?: boolean | undefined;
}

export const DEFAULT_RETENTION: RetentionPolicy = deepFreeze({
  maxRunsByPartition: { "chat-rag": 50, regulated: 50 },
});

// ─── Build input + injectable deps (D10) ──────────────────────────────────────────

export interface BuildOptions {
  readonly includeReasoning?: boolean | undefined;
  readonly includeDiff?: boolean | undefined;
}

// The build input: a harness RunResult/RunManifest plus optional summaries from #5/#7. The result
// carries the raw event array (MemoryEventSink.retainsRawContent); the manifest contributes the
// run-identity fields RunResult lacks (harnessVersion, modelId). modelId also appears in run:started.
export interface EvidenceBuildInput {
  readonly result: RunResult;
  readonly manifest: RunManifest;
  readonly context?: AuditSummary | undefined;
  readonly verification?: VerificationAuditSummary | undefined;
  readonly redaction?: AuditRedactionConfig | undefined;
  readonly options?: BuildOptions | undefined;
}

// Injectable dependencies — the determinism seam (D10). No Date.now()/new Date() in src/audit/**.
export interface EvidenceDeps {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly store?: EvidenceStore | undefined;
  // Random suffix source for the atomic temp file (store), injectable for deterministic tests.
  readonly randomSuffix?: (() => string) | undefined;
  // Wall-clock seam, kept for parity with sibling workflow layers; unused unless a future report
  // field needs it. Bare function (matches #8/#9), not the harness Clock.
  readonly now?: (() => number) | undefined;
  // Cost-class lookup port. The evidence package consumes the cost class through
  // this port instead of importing the model-gateway capability registry directly.
  // Caller wires the default from @oscharko-dev/keiko-model-gateway's
  // resolveCostClass. Absent → "unknown".
  readonly costClassResolver?: ((modelId: string) => CostClass | "unknown") | undefined;
}

// ─── EvidenceStore port (D4) ───────────────────────────────────────────────────────

export interface EvidenceStore {
  // Persist one manifest atomically under the base dir, named <runId>.json. Returns the path.
  readonly put: (runId: string, json: string) => string;
  // Atomically update one manifest when the adapter can serialize read-modify-write. Consumers
  // may fall back to get+put when absent, but audit ledgers should prefer this to avoid lost
  // append evidence.
  readonly update?:
    ((runId: string, update: (existingJson: string | undefined) => string) => string) | undefined;
  // List runIds present in the base dir (deterministic, sorted), reading ONLY the base dir.
  readonly list: () => readonly string[];
  // Load one manifest's raw JSON by runId, or undefined if absent.
  readonly get: (runId: string) => string | undefined;
  // Return the location used for reports for this runId. Optional so custom SDK stores from earlier
  // callers remain source-compatible; consumers fall back to <runId>.json when absent.
  readonly location?: ((runId: string) => string) | undefined;
  // Delete one ledger-created manifest by runId (retention, D6). No-op if absent.
  readonly delete: (runId: string) => void;
}

// ─── Side-file writer result (ADR-0017 D5; binary evidence not in the JSON manifest) ──

// Returned by the per-run side-file writer that the BFF wires into the tools layer's browser
// adapter. Tools and audit both reference this shape; lives in contracts so the tools package
// can call an injected writer without depending on src/audit/**.
export interface SideFileWriteResult {
  // Path RELATIVE to the per-run subdir (the value to embed in the manifest).
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytes: number;
  // The realpath-contained absolute path the file was written at.
  readonly absolutePath: string;
}

export const MEMORY_AUDIT_NAMESPACE = "memory-audit";

export const MEMORY_AUDIT_RUN_ID = /^(memory-audit-\d{4}-\d{2}-\d{2})(?:\.s(\d{6})|(\.tail))?$/u;

export function isMemoryAuditDayId(value: string): boolean {
  return MEMORY_AUDIT_RUN_ID.exec(value)?.[1] === value;
}

/** The local-state owner may inspect only the exact manifest and lock names for this day. */
export function isMemoryAuditScopeFile(name: string, day: string): boolean {
  const match = /^(.*)\.(?:json|lock)$/u.exec(name);
  if (match?.[1] === undefined) return false;
  const [, runDay, segment] = MEMORY_AUDIT_RUN_ID.exec(match[1]) ?? [];
  return runDay === day && segment !== "000000";
}
