// Voice session recap server handler (Epic #491, Issue #504, ADR-0109). Artifact B.
//
// Status: DORMANT. Per ADR-0109's amended Status section, the recap route has no current UI
// caller (no recap hook, no VoiceRecap composer control, no ChatWindow integration). It is
// deliberately retained rather than deleted so the audited server-side, contract-tested capture
// path stays intact and can be re-activated without regressing governance. Do not remove the
// route or its tests without a new ADR flipping that Status.
//
// A recap is the capture-side sibling of the live realtime memory recall: it turns the COMMITTED
// spoken transcript of a full-realtime (or dictation) voice session into governed, reviewable memory
// candidates. Even though chat-handlers.ts's captureMemoryActions now runs
// extractCandidatesFromUserText against every request.content, WebRTC audio still does not flow
// through request.content in every profile path, so this route remains the intended long-running
// coverage for spoken transcripts once the UI wires it back in.
//
// It reuses the EXISTING governed capture entry point (`extractCandidatesFromUserText`) unchanged —
// same secret scanner, scope inference, sensitivity classification, and `buildProposal` as typed
// chat — and the EXISTING persistence + review surface: candidates land as `status: "proposed"` and
// are reviewed through the existing MemoriaViva review-queue endpoints. No new extractor, no new
// mutation surface, no new governance (ADR-0109 D3/D4).
//
// Invariants preserved:
//  - Capability is checked against the DEPLOYMENT profile, never a client-claimed one (the #503
//    lesson). Dormant (503) when `voiceRecapAllowed(profile)` is false.
//  - Empty committed spans → dormant, no side effect (AC1).
//  - Only the user's committed spoken text is an extraction input; assistant response text is never
//    submitted (ADR-0109 D5). The response and audit are content-free: counts + ids, never text.

import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import {
  resolveVoiceCapability,
  type VoiceCapabilityResolution,
} from "@oscharko-dev/keiko-model-gateway";
import type {
  CodingWorkbenchMode,
  MemoryAuditEvent,
  MemoryId,
  MemoryProposalId,
  MemoryScope,
  MemorySourceKind,
  VoiceProfile,
  VoiceSessionRecapAuditRecord,
} from "@oscharko-dev/keiko-contracts";
import {
  VOICE_SESSION_RECAP_SCHEMA_VERSION,
  validateVoiceSessionRecapAuditRecord,
  voiceRecapAllowed,
} from "@oscharko-dev/keiko-contracts/runtime/voice-session-recap";
import {
  extractCandidatesFromUserText,
  type CaptureContext,
  type CaptureOutcome,
  type RejectionReason,
} from "@oscharko-dev/keiko-memory-capture";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { validateProjectPath } from "./store/validation.js";
import { currentAuditRedactString, currentGatewayConfig, type UiHandlerDeps } from "./deps.js";
import { memoryOffRefusal } from "./memory-enablement.js";
import { errorBody, type RouteContext, type RouteResult } from "./routes.js";
import { isVoiceDisabledByPolicy } from "./read-handlers.js";
import { desktopChatErrorResult } from "./chat-handlers.js";
import {
  conversationMemoryScopes,
  resolveConversationMemoryContext,
} from "./memory-conversation-context.js";
import type { ConversationMemoryRuntimeContext } from "./memory-conversation-context.js";
import {
  isPersistableMemoryCandidate,
  memoryCaptureAutoAcceptEligible,
  memoryCapturePolicyForDeps,
  promoteEligibleMemoryRecord,
  resolvePersistedMemoryAutonomyMode,
  SENSITIVE_MEMORY_REJECTION_REASON,
} from "./memory-capture-policy.js";
import { createMemoryTargetResolver } from "./memory-target-resolver.js";
import { buildMemoryRecordFromProposal } from "./memory-record-builders.js";
import { exactCaptureSuppressionReason } from "./memory-suppression.js";
import { embedAndStoreMemory } from "./memory-embedding.js";
import { recordMemoryAudits } from "./memory-audit-handler.js";
import {
  recordAutoAcceptedMemoryCaptureDecision,
  recordRefusedCaptureDecision,
} from "./memory-capture-audit.js";
import { persistCapturedMemory } from "./memory-capture-persistence.js";
import type { VoiceRecapContentAttestationStore } from "./voice-recap-provenance.js";

const MAX_BODY_BYTES = 16_000;
const MAX_SPANS = 200;
const MAX_SPAN_CHARS = 8_000;
const MAX_ID_CHARS = 200;

class BodyTooLargeError extends Error {
  public constructor() {
    super("body too large");
    this.name = "BodyTooLargeError";
  }
}

interface RecapRequest {
  readonly chatId: string;
  readonly projectPath: string;
  readonly committedSpans: readonly string[];
  readonly voiceSessionId: string | undefined;
  readonly contentAttestation: string | undefined;
}

interface RecapOutcome {
  readonly candidatesExtracted: number;
  readonly candidatesRejected: number;
  readonly candidatesProposed: number;
  readonly candidatesAccepted: number;
  readonly proposalIds: readonly string[];
  readonly acceptedIds: readonly string[];
}

export interface RecapResponseBody extends RecapOutcome {
  readonly status: "ok";
  readonly provenance: "attested" | "unattested";
  readonly autoAcceptEligible: boolean;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        if (!capped) {
          capped = true;
          chunks.length = 0;
          reject(new BodyTooLargeError());
          req.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!capped) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRouteResult(value: unknown): value is RouteResult {
  return isRecord(value) && typeof value.status === "number" && "body" in value;
}

async function readJsonObject(
  req: IncomingMessage,
): Promise<Record<string, unknown> | RouteResult> {
  let raw: string;
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return {
        status: 413,
        body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
      };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? {} : JSON.parse(raw);
  } catch {
    return { status: 400, body: errorBody("BAD_REQUEST", "Request body is not valid JSON.") };
  }
  if (!isRecord(parsed)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "Request body must be a JSON object.") };
  }
  return parsed;
}

function readRequiredString(
  body: Record<string, unknown>,
  key: string,
  maxChars: number,
): string | RouteResult {
  const value = typeof body[key] === "string" ? body[key].trim() : "";
  if (value.length === 0 || value.length > maxChars) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", `${key} must be a non-empty bounded string.`),
    };
  }
  return value;
}

function readOptionalString(
  body: Record<string, unknown>,
  key: string,
  maxChars: number,
): string | undefined | RouteResult {
  if (body[key] === undefined) return undefined;
  return readRequiredString(body, key, maxChars);
}

// Committed spans are the per-utterance committed transcript text. Empty entries are dropped (they
// carry nothing to extract); an oversize span is rejected outright rather than silently truncated.
function readCommittedSpans(body: Record<string, unknown>): readonly string[] | RouteResult {
  const raw = body.committedSpans;
  if (!Array.isArray(raw)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "committedSpans must be an array.") };
  }
  if (raw.length > MAX_SPANS) {
    return { status: 400, body: errorBody("BAD_REQUEST", "committedSpans exceeds the limit.") };
  }
  const spans: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return {
        status: 400,
        body: errorBody("BAD_REQUEST", "committedSpans entries must be strings."),
      };
    }
    if (entry.length > MAX_SPAN_CHARS) {
      return {
        status: 400,
        body: errorBody("BAD_REQUEST", "a committed span exceeds the character limit."),
      };
    }
    const trimmed = entry.trim();
    if (trimmed.length > 0) spans.push(trimmed);
  }
  return spans;
}

function parseRequest(body: Record<string, unknown>): RecapRequest | RouteResult {
  const chatId = readRequiredString(body, "chatId", MAX_ID_CHARS);
  if (isRouteResult(chatId)) return chatId;
  const projectPath = readRequiredString(body, "projectPath", MAX_SPAN_CHARS);
  if (isRouteResult(projectPath)) return projectPath;
  const committedSpans = readCommittedSpans(body);
  if (isRouteResult(committedSpans)) return committedSpans;
  const voiceSessionId = readOptionalString(body, "voiceSessionId", MAX_ID_CHARS);
  if (isRouteResult(voiceSessionId)) return voiceSessionId;
  const contentAttestation = readOptionalString(body, "contentAttestation", MAX_ID_CHARS);
  if (isRouteResult(contentAttestation)) return contentAttestation;
  if (contentAttestation !== undefined && voiceSessionId === undefined) {
    return {
      status: 400,
      body: errorBody(
        "BAD_REQUEST",
        "contentAttestation requires a server-observed voiceSessionId.",
      ),
    };
  }
  return { chatId, projectPath, committedSpans, voiceSessionId, contentAttestation };
}

// Effective deployment voice profile, resolved from the gateway config — never a client claim.
function serverVoiceProfile(deps: UiHandlerDeps): VoiceProfile {
  const resolution: VoiceCapabilityResolution = resolveVoiceCapability(
    currentGatewayConfig(deps) ?? { providers: [] },
    { policyDisabled: isVoiceDisabledByPolicy(deps.env) },
  );
  return resolution.available ? resolution.profile : "none";
}

function buildCaptureContext(runtime: ConversationMemoryRuntimeContext): CaptureContext {
  return {
    userId: runtime.userId,
    nowMs: Date.now(),
    newMemoryId: () => randomUUID() as MemoryId,
    newProposalId: () => randomUUID() as MemoryProposalId,
    workspaceId: runtime.workspaceId,
    projectId: runtime.projectId,
    conversationId: runtime.conversationId,
  };
}

function recapMemoryAuditEvent(
  status: "proposed" | "accepted",
  memoryId: MemoryId,
  scope: MemoryScope,
): MemoryAuditEvent {
  return {
    schemaVersion: "1",
    kind: status === "accepted" ? "memory:accepted" : "memory:proposed",
    eventId: randomUUID(),
    occurredAt: Date.now(),
    // User-triggered capture from a live conversation → the conversation-center surface (the recap
    // reuses the same provenance surface as per-turn capture; ADR-0109 D3 adds no new surface tag).
    initiatorSurface: "conversation-center",
    summary:
      status === "accepted"
        ? "Accepted a memory from a reviewed voice session recap."
        : "Proposed a memory from a reviewed voice session recap.",
    memoryId,
    scope,
  };
}

interface RecapPersistResult {
  readonly proposed: readonly { readonly id: MemoryId; readonly scope: MemoryScope }[];
  readonly accepted: readonly { readonly id: MemoryId; readonly scope: MemoryScope }[];
  readonly extracted: number;
  readonly rejected: number;
}

// The mode a recap decides in and the correlation of the request that asked for it.
interface RecapDecision {
  readonly mode: CodingWorkbenchMode;
  readonly correlationId: string;
}

interface RecapPersistedMemory {
  readonly id: MemoryId;
  readonly scope: MemoryScope;
  readonly accepted: boolean;
}

async function persistRecapOutcome(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  outcome: CaptureOutcome,
  decision: RecapDecision,
  autoAcceptEligible: boolean,
): Promise<RecapPersistedMemory | null> {
  const { mode, correlationId } = decision;
  if (!isPersistableMemoryCandidate(outcome)) return null;
  const proposalId = outcome.proposal.proposalId as unknown as MemoryId;
  const record = buildMemoryRecordFromProposal(proposalId, outcome);
  if (exactCaptureSuppressionReason(vault, record) !== null) return null;
  const candidate =
    autoAcceptEligible && memoryCaptureAutoAcceptEligible(deps, mode, outcome)
      ? promoteEligibleMemoryRecord(record)
      : record;
  const result = persistCapturedMemory(vault, candidate, true);
  if (!result.inserted && !result.promoted) return null;
  const inserted = result.memory;
  if (result.inserted) await embedAndStoreMemory(deps, vault, inserted.id, inserted.body);
  if (inserted.status === "accepted")
    recordAutoAcceptedMemoryCaptureDecision(deps, mode, "voice", inserted, correlationId);
  return { id: inserted.id, scope: inserted.scope, accepted: inserted.status === "accepted" };
}

// Persist only the persistable candidate outcomes as `proposed`, mirroring the chat capture path:
// forget-tombstone suppression, `buildMemoryRecordFromProposal`, best-effort embed-on-capture.
// Everything else (rejected, sensitive/approval-gated candidates, governance-action kinds) is
// COUNTED but never written — surfaced as `candidatesRejected` in the content-free response.
// Why a recap outcome was not kept, when that reason is one the person reads in the Journal (#4206).
function recapRefusal(
  outcome: CaptureOutcome,
): { readonly reason: RejectionReason; readonly sourceKind: MemorySourceKind } | null {
  if (outcome.kind === "rejected") {
    const sourceKind =
      outcome.statement === "remember" ? "explicit-user-instruction" : "system-default";
    return { reason: outcome.reason, sourceKind };
  }
  if (outcome.kind !== "candidate") return null;
  // Read before the guard: a refused candidate narrows to nothing it could still be.
  const { sourceKind } = outcome.proposal.provenance;
  if (isPersistableMemoryCandidate(outcome)) return null;
  return { reason: SENSITIVE_MEMORY_REJECTION_REASON, sourceKind };
}

function journalRecapRefusal(
  deps: UiHandlerDeps,
  decision: RecapDecision,
  scopes: readonly MemoryScope[],
  outcome: CaptureOutcome,
): void {
  const refusal = recapRefusal(outcome);
  if (refusal === null) return;
  recordRefusedCaptureDecision(
    deps,
    { mode: decision.mode, surface: "voice", scopes, ...refusal },
    decision.correlationId,
  );
}

interface RecapPersistRun {
  readonly deps: UiHandlerDeps;
  readonly vault: MemoryVaultStore;
  readonly outcomes: readonly CaptureOutcome[];
  readonly decision: RecapDecision;
  readonly autoAcceptEligible: boolean;
  readonly scopes: readonly MemoryScope[];
  readonly proposed: { id: MemoryId; scope: MemoryScope }[];
  readonly accepted: { id: MemoryId; scope: MemoryScope }[];
  rejected: number;
}

// Persists one outcome after another, in order: each write may supersede the one before.
async function persistRecapOutcomeAt(run: RecapPersistRun, index: number): Promise<void> {
  const outcome = run.outcomes[index];
  if (outcome === undefined) return;
  const persisted = await persistRecapOutcome(
    run.deps,
    run.vault,
    outcome,
    run.decision,
    run.autoAcceptEligible,
  );
  if (persisted === null) {
    run.rejected += 1;
    journalRecapRefusal(run.deps, run.decision, run.scopes, outcome);
  } else {
    const memory = { id: persisted.id, scope: persisted.scope };
    (persisted.accepted ? run.accepted : run.proposed).push(memory);
  }
  await persistRecapOutcomeAt(run, index + 1);
}

async function persistRecapOutcomes(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  outcomes: readonly CaptureOutcome[],
  autoAcceptEligible: boolean,
  scopes: readonly MemoryScope[],
  correlationId: string,
): Promise<RecapPersistResult> {
  const decision: RecapDecision = { mode: resolvePersistedMemoryAutonomyMode(deps), correlationId };
  const run: RecapPersistRun = {
    deps,
    vault,
    outcomes,
    decision,
    autoAcceptEligible,
    scopes,
    proposed: [],
    accepted: [],
    rejected: 0,
  };
  await persistRecapOutcomeAt(run, 0);
  const { proposed, accepted, rejected } = run;
  return { proposed, accepted, extracted: outcomes.length, rejected };
}

function recordRecapAudits(
  deps: UiHandlerDeps,
  profile: VoiceProfile,
  request: RecapRequest,
  persisted: RecapPersistResult,
  startedAtMs: number,
): void {
  const events = [
    ...persisted.proposed.map(({ id, scope }) => recapMemoryAuditEvent("proposed", id, scope)),
    ...persisted.accepted.map(({ id, scope }) => recapMemoryAuditEvent("accepted", id, scope)),
  ];
  if (events.length > 0) {
    recordMemoryAudits(
      {
        evidenceStore: deps.evidenceStore,
        redactString: currentAuditRedactString(deps),
        ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics }),
      },
      events,
    );
  }
  // Content-free recap roll-up (ADR-0109 D1). Validated so a malformed record (e.g. an accidental
  // non-user-triggered flag) fails loud instead of persisting a spec-violating audit artifact.
  const committedChars = request.committedSpans.reduce((sum, span) => sum + span.length, 0);
  const auditRecord: VoiceSessionRecapAuditRecord = {
    schemaVersion: VOICE_SESSION_RECAP_SCHEMA_VERSION,
    profile,
    committedSegmentCount: request.committedSpans.length,
    committedChars,
    candidatesExtracted: persisted.extracted,
    candidatesRejected: persisted.rejected,
    candidatesProposed: persisted.proposed.length,
    candidatesAccepted: persisted.accepted.length,
    triggeredByUser: true,
    durationMs: Math.max(0, Date.now() - startedAtMs),
  };
  const validation = validateVoiceSessionRecapAuditRecord(auditRecord);
  if (validation.ok) {
    deps.evidenceStore.put(`voice-recap-${randomUUID()}`, JSON.stringify(auditRecord));
  }
}

async function buildRecapResponse(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  profile: VoiceProfile,
  request: RecapRequest,
  runtime: ConversationMemoryRuntimeContext,
  provenance: RecapResponseBody["provenance"],
  correlationId: string,
): Promise<RecapResponseBody> {
  const startedAtMs = Date.now();
  const captureContext = buildCaptureContext(runtime);
  const policy = memoryCapturePolicyForDeps(deps, {
    resolver: createMemoryTargetResolver(vault),
  });
  const outcomes: CaptureOutcome[] = [];
  for (const span of request.committedSpans) {
    outcomes.push(...extractCandidatesFromUserText(span, captureContext, policy));
  }
  const autoAcceptEligible = provenance === "attested";
  const persisted = await persistRecapOutcomes(
    deps,
    vault,
    outcomes,
    autoAcceptEligible,
    conversationMemoryScopes(runtime),
    correlationId,
  );
  recordRecapAudits(deps, profile, request, persisted, startedAtMs);
  return {
    status: "ok",
    provenance,
    autoAcceptEligible,
    candidatesExtracted: persisted.extracted,
    candidatesRejected: persisted.rejected,
    candidatesProposed: persisted.proposed.length,
    candidatesAccepted: persisted.accepted.length,
    proposalIds: persisted.proposed.map(({ id }) => String(id)),
    acceptedIds: persisted.accepted.map(({ id }) => String(id)),
  };
}

function verifyContentAttestation(
  attestations: VoiceRecapContentAttestationStore | undefined,
  profile: VoiceProfile,
  request: RecapRequest,
): RecapResponseBody["provenance"] | RouteResult {
  if (request.contentAttestation === undefined || request.voiceSessionId === undefined) {
    return "unattested";
  }
  if (profile !== "speech-to-text" || attestations === undefined) {
    return {
      status: 403,
      body: errorBody("VOICE_RECAP_UNATTESTED", "Voice recap content proof is not available."),
    };
  }
  const outcome = attestations.consume({
    profile,
    sessionId: request.voiceSessionId,
    committedSpans: request.committedSpans,
    proof: request.contentAttestation,
  });
  if (outcome === "attested") return "attested";
  return {
    status: 403,
    body: errorBody("VOICE_RECAP_UNATTESTED", "Voice recap content proof was not accepted."),
  };
}

function dormantResponse(): RouteResult {
  // Empty committed spans → no extraction, no side effect (AC1). Returned as a well-formed
  // zero-result body so the client renders "nothing to review" without a special error path.
  return {
    status: 200,
    body: {
      status: "ok",
      provenance: "unattested",
      autoAcceptEligible: false,
      candidatesExtracted: 0,
      candidatesRejected: 0,
      candidatesProposed: 0,
      candidatesAccepted: 0,
      proposalIds: [],
      acceptedIds: [],
    } satisfies RecapResponseBody,
  };
}

function unavailableVoiceRecapResponse(): RouteResult {
  return {
    status: 503,
    body: errorBody(
      "VOICE_UNAVAILABLE",
      "Voice session recap is not available for this deployment.",
    ),
  };
}

// The request's correlation, or the sanctioned unknown id when the route carried none.
function recapCorrelationId(ctx: RouteContext): string {
  return ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
}

// A recap writes memories: it needs the vault, and it stops with the memory switches (#4214).
function recapVault(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): MemoryVaultStore | RouteResult {
  if (deps.memoryVault === undefined) {
    return {
      status: 409,
      body: errorBody("MEMORY_UNAVAILABLE", "MemoriaViva is not available for this deployment."),
    };
  }
  return memoryOffRefusal(deps, correlationId) ?? deps.memoryVault;
}

export async function handleBuildVoiceRecap(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const body = await readJsonObject(ctx.req);
  if (isRouteResult(body)) return body;
  const request = parseRequest(body);
  if (isRouteResult(request)) return request;

  const profile = serverVoiceProfile(deps);
  if (!voiceRecapAllowed(profile)) {
    return unavailableVoiceRecapResponse();
  }
  const vault = recapVault(deps, ctx.correlationId);
  if (isRouteResult(vault)) return vault;
  if (request.committedSpans.length === 0) {
    return dormantResponse();
  }

  let projectPath: string;
  try {
    projectPath = validateProjectPath(request.projectPath, { mustExist: false });
  } catch (error) {
    return desktopChatErrorResult(error, deps);
  }
  const runtime = resolveConversationMemoryContext(deps, projectPath, request.chatId);
  if (isRouteResult(runtime)) return runtime;
  const provenance = verifyContentAttestation(deps.voiceRecapContentAttestations, profile, request);
  if (isRouteResult(provenance)) return provenance;

  try {
    const response = await buildRecapResponse(
      deps,
      vault,
      profile,
      { ...request, projectPath },
      runtime,
      provenance,
      recapCorrelationId(ctx),
    );
    return { status: 200, body: response };
  } catch (error) {
    return desktopChatErrorResult(error, deps);
  }
}
