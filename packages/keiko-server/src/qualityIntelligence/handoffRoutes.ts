// Quality Intelligence Conversation Center → workflow handoff route (Epic #270, Issue #281).
//
// Single additive HTTP handler:
//   * POST /api/quality-intelligence/handoff
//
// Hard constraints:
//   * The Conversation Center is the existing chat surface — QI integration is via WORKFLOW
//     HANDOFF only, never a parallel chat/agent/memory channel.
//   * The request body IS a `QualityIntelligenceConversationCenterHandoff` envelope. The envelope
//     carries ONLY refs (chat-message id, run id, source-envelope ids) — never chat content,
//     never an excerpt, never a body. Unknown top-level keys are REJECTED so a misbehaving
//     client cannot smuggle content through the seam.
//   * The route resolves `requestedByChatMessageId` against the existing chat-store seam
//     (`UiStore`). If recognised, the handoff is persisted as a single system message on the
//     owning chat (taskType=`qi-handoff`); the message content is a fixed, non-echoing
//     descriptor — the envelope itself stays out of the message body.
//   * If the chat-message ref is unknown → `404 QI_HANDOFF_UNKNOWN_CHAT_MESSAGE`.
//   * No provider SDK imports. No new runtime dependency. A "design-tests" handoff additionally
//     starts a model-routed QI run in the BACKGROUND from the chat's connected folder (through the
//     Keiko Model Gateway + Harness, like any QI run) and links the run id back to the chat — this
//     is the governed workflow handoff (Issue #281), not a parallel chat/agent/model channel.
//   * Test Intelligence reference (TI) is acknowledged only by plain phrase; this file MUST
//     NOT contain any reference to the prior external TI-namespace packages — enforced by
//     `independenceGuard.test.ts` and the repo-wide `npm run check:qi-supply-chain` gate.
//
// Group export `QI_HANDOFF_ROUTE_GROUP` keeps the route registration mechanically merge-safe
// with sibling QI epic work (e.g. #280) — the dispatcher in `routes.ts` only needs to spread
// the group.

import type { IncomingMessage } from "node:http";
import * as QualityIntelligence from "@oscharko-dev/keiko-contracts/runtime/qualityIntelligence/index";
import type { RouteContext, RouteDefinition, RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import { currentGatewayConfig } from "../deps.js";
import type { ChatMessage, NewChatMessage } from "../store/types.js";
import {
  qiHandoffErrorBody,
  type QiHandoffErrorCode,
  type QiHandoffErrorBody,
} from "./handoffErrors.js";
import { containsForbiddenSecretShape } from "./connectorErrors.js";
import { executeQiRun } from "./runExecution.js";
import { qiRunRegistry } from "./runRegistry.js";
import { buildQiModelRoutingForRun } from "./modelPolicyRoutes.js";
import { newReferenceId } from "../reference-id.js";

// ─── Body reading ──────────────────────────────────────────────────────────────

const MAX_BODY_BYTES = 64 * 1024;

class BodyTooLargeError extends Error {
  constructor() {
    super("Handoff body exceeds the route cap");
    this.name = "BodyTooLargeError";
  }
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise<string>((resolve, reject) => {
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

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ─── Envelope validation (envelope-only invariant) ─────────────────────────────

// The envelope's permitted top-level keys. Anything else MUST be rejected so a leaky
// client cannot smuggle chat content, bodies, excerpts, or unstructured payloads
// through this seam.
const ALLOWED_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "id",
  "requestedByChatMessageId",
  "runId",
  "promptedAction",
  "payloadRef",
]);

// `payloadRef` carries strictly envelope-id refs and nothing else. The branded
// `sourceEnvelopeIds` array is the only permitted member.
const ALLOWED_PAYLOAD_REF_KEYS: ReadonlySet<string> = new Set(["sourceEnvelopeIds"]);

const errResult = (status: number, code: QiHandoffErrorCode): RouteResult => ({
  status,
  body: qiHandoffErrorBody(code) satisfies QiHandoffErrorBody,
});

const scanForbiddenStrings = (value: unknown): boolean => {
  if (typeof value === "string") return containsForbiddenSecretShape(value);
  if (Array.isArray(value)) return value.some(scanForbiddenStrings);
  if (isPlainObject(value)) {
    for (const v of Object.values(value)) {
      if (scanForbiddenStrings(v)) return true;
    }
    return false;
  }
  return false;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const isAllowedAction = (
  value: unknown,
): value is QualityIntelligence.QualityIntelligenceHandoffPromptedAction => {
  if (typeof value !== "string") return false;
  for (const action of QualityIntelligence.QUALITY_INTELLIGENCE_HANDOFF_PROMPTED_ACTIONS) {
    if (action === value) return true;
  }
  return false;
};

interface ValidatedEnvelope {
  readonly kind: "ok";
  readonly envelope: QualityIntelligence.QualityIntelligenceConversationCenterHandoff;
}

interface ValidationError {
  readonly kind: "err";
  readonly result: RouteResult;
}

type Validation = ValidatedEnvelope | ValidationError;

const fail = (code: QiHandoffErrorCode = "QI_HANDOFF_BAD_REQUEST"): ValidationError => ({
  kind: "err",
  result: errResult(400, code),
});

const hasOnlyAllowedKeys = (
  obj: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): boolean => {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
};

const parseSourceEnvelopeIds = (
  raw: unknown,
): readonly QualityIntelligence.QualityIntelligenceSourceEnvelopeId[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const ids: QualityIntelligence.QualityIntelligenceSourceEnvelopeId[] = [];
  for (const candidate of raw) {
    if (typeof candidate !== "string") return undefined;
    try {
      ids.push(QualityIntelligence.asQualityIntelligenceSourceEnvelopeId(candidate));
    } catch {
      return undefined;
    }
  }
  return ids;
};

// KEIKO-0593: QualityIntelligenceConversationCenterHandoff.id is now branded
// QualityIntelligenceHandoffId. Mirrors parseOptionalRunId's try/catch-around-the-asX-constructor
// shape immediately below -- the constructor throws TypeError on a forbidden path fragment,
// control character, oversized, or non-NFKC-normalised value, which a bare isNonEmptyString check
// would accept.
const parseHandoffId = (
  raw: unknown,
):
  | { readonly ok: true; readonly value: QualityIntelligence.QualityIntelligenceHandoffId }
  | { readonly ok: false } => {
  if (typeof raw !== "string") return { ok: false };
  try {
    return { ok: true, value: QualityIntelligence.asQualityIntelligenceHandoffId(raw) };
  } catch {
    return { ok: false };
  }
};

const parseOptionalRunId = (
  raw: unknown,
):
  | { readonly ok: true; readonly value: QualityIntelligence.QualityIntelligenceRunId | undefined }
  | { readonly ok: false } => {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false };
  try {
    return { ok: true, value: QualityIntelligence.asQualityIntelligenceRunId(raw) };
  } catch {
    return { ok: false };
  }
};

const validatePayloadRef = (
  raw: unknown,
): readonly QualityIntelligence.QualityIntelligenceSourceEnvelopeId[] | undefined => {
  if (!isPlainObject(raw)) return undefined;
  if (!hasOnlyAllowedKeys(raw, ALLOWED_PAYLOAD_REF_KEYS)) return undefined;
  return parseSourceEnvelopeIds(raw.sourceEnvelopeIds);
};

interface ParsedEnvelopeFields {
  readonly id: QualityIntelligence.QualityIntelligenceHandoffId;
  readonly requestedByChatMessageId: string;
  readonly promptedAction: QualityIntelligence.QualityIntelligenceHandoffPromptedAction;
  readonly sourceEnvelopeIds: readonly QualityIntelligence.QualityIntelligenceSourceEnvelopeId[];
  readonly runId: QualityIntelligence.QualityIntelligenceRunId | undefined;
}

// Split out of validateEnvelope (KEIKO-0593) to keep both functions under the complexity ceiling
// once the handoff id gained its own branded-constructor validation step.
const parseEnvelopeFields = (
  parsed: Readonly<Record<string, unknown>>,
): ParsedEnvelopeFields | undefined => {
  const handoffIdResult = parseHandoffId(parsed.id);
  if (!handoffIdResult.ok) return undefined;
  if (!isNonEmptyString(parsed.requestedByChatMessageId)) return undefined;
  if (!isAllowedAction(parsed.promptedAction)) return undefined;
  const sourceEnvelopeIds = validatePayloadRef(parsed.payloadRef);
  if (sourceEnvelopeIds === undefined) return undefined;
  const runIdResult = parseOptionalRunId(parsed.runId);
  if (!runIdResult.ok) return undefined;
  return {
    id: handoffIdResult.value,
    requestedByChatMessageId: parsed.requestedByChatMessageId,
    promptedAction: parsed.promptedAction,
    sourceEnvelopeIds,
    runId: runIdResult.value,
  };
};

const validateEnvelope = (parsed: unknown): Validation => {
  if (!isPlainObject(parsed)) return fail();
  if (!hasOnlyAllowedKeys(parsed, ALLOWED_ENVELOPE_KEYS)) return fail();
  const fields = parseEnvelopeFields(parsed);
  if (fields === undefined) return fail();

  // Defence-in-depth: scrub every string value for credential-shaped substrings.
  if (scanForbiddenStrings(parsed)) return fail("QI_HANDOFF_FORBIDDEN_PAYLOAD");

  const envelope: QualityIntelligence.QualityIntelligenceConversationCenterHandoff = {
    id: fields.id,
    requestedByChatMessageId: fields.requestedByChatMessageId,
    promptedAction: fields.promptedAction,
    payloadRef: { sourceEnvelopeIds: fields.sourceEnvelopeIds },
    ...(fields.runId !== undefined ? { runId: fields.runId } : {}),
  };
  // KEIKO-0593: payloadRef.sourceEnvelopeIds now has an enforced maximum
  // (QUALITY_INTELLIGENCE_HANDOFF_MAX_SOURCE_ENVELOPE_IDS); this was previously unbounded here.
  try {
    QualityIntelligence.assertQualityIntelligenceConversationCenterHandoffInvariant(envelope);
  } catch {
    return fail();
  }
  return { kind: "ok", envelope };
};

// ─── Chat-message resolution via the existing UiStore seam ─────────────────────

interface ResolvedMessage {
  readonly chatId: string;
  readonly message: ChatMessage;
}

// Single indexed lookup — replaces O(P×C×M) triple scan on every handoff POST.
const findChatMessage = (deps: UiHandlerDeps, messageId: string): ResolvedMessage | undefined => {
  const message = deps.store.findMessageById(messageId);
  if (message === undefined) return undefined;
  return { chatId: message.chatId, message };
};

// ─── Persisted handoff record ──────────────────────────────────────────────────
//
// We persist the handoff as a single system message on the owning chat. The message
// content is a fixed, non-echoing descriptor — the envelope itself is NOT serialised
// into the message body. This preserves the envelope-only invariant on the persisted
// row and keeps the chat surface free of secret-shaped content.

const HANDOFF_TASK_TYPE = "qi-handoff";

const HANDOFF_CONTENT_BY_ACTION: Readonly<
  Record<QualityIntelligence.QualityIntelligenceHandoffPromptedAction, string>
> = {
  "design-tests": "Quality Intelligence: design-tests handoff requested.",
  "validate-tests": "Quality Intelligence: validate-tests handoff requested.",
  "review-coverage": "Quality Intelligence: review-coverage handoff requested.",
  "request-export": "Quality Intelligence: request-export handoff requested.",
};

const buildHandoffMessage = (
  resolved: ResolvedMessage,
  envelope: QualityIntelligence.QualityIntelligenceConversationCenterHandoff,
  now: () => number,
  linkedRunId: string | undefined,
): NewChatMessage => ({
  chatId: resolved.chatId,
  role: "system",
  content: HANDOFF_CONTENT_BY_ACTION[envelope.promptedAction],
  timestamp: now(),
  runId: linkedRunId,
  workflowId: undefined,
  workflowStatus: undefined,
  shortResult: undefined,
  taskType: HANDOFF_TASK_TYPE,
});

// For a "design-tests" handoff, start a model-routed QI run in the BACKGROUND from the chat's
// connected workspace context. Fire-and-forget: the run registers with the in-flight registry (so it
// surfaces in the run list) and persists to evidence on completion; the handoff returns the run id
// immediately so the Conversation Center can link + poll it. The run goes through the Keiko Model
// Gateway + Harness like any QI run — this is the governed workflow handoff (Issue #281), not a
// parallel chat/agent/model path.
//
// Multi-source (Epic #532/#729): a chat may connect more than one folder. The run ingests EVERY
// connected workspace root so the QI run covers the full context the user connected — not just the
// first folder. `executeQiRun` already applies the per-run source cap, deny-list guard, and byte
// budget over the source list.
//
// `envelope.payloadRef.sourceEnvelopeIds` are reserved for a future capability that narrows the run
// to a user-selected SUBSET of the connected context; until that resolver exists the run faithfully
// ingests the chat's whole connected workspace context, so an empty (or any) id list is honoured by
// using the connected scopes.
const startHandoffRun = (
  deps: UiHandlerDeps,
  roots: readonly string[],
  correlationId: string | undefined,
): string => {
  // A QI run window persists it as a reference (#3557 review).
  const runId = newReferenceId({ kind: "qi-run", prefix: "qi-run-", correlationId });
  const registeredAt = new Date().toISOString();
  const controller = qiRunRegistry.register(runId, registeredAt);
  const totals = { candidates: 0, findings: 0, exports: 0 };
  const request = {
    sources: roots.map((path) => ({
      kind: "workspace" as const,
      label: "Conversation Center",
      path,
    })),
  };
  const execute = (
    modelRouting?: Awaited<ReturnType<typeof buildQiModelRoutingForRun>>,
  ): ReturnType<typeof executeQiRun> =>
    executeQiRun({
      request,
      ...(modelRouting !== undefined ? { modelRouting } : {}),
      runId,
      deps,
      registeredAt,
      signal: controller.signal,
      onAccepted: () => undefined,
      onEvent: (event: QualityIntelligence.QualityIntelligenceRunEvent) => {
        if (event.payload.kind === "candidate:proposed") totals.candidates += 1;
        if (event.payload.kind === "finding:recorded") totals.findings += 1;
        qiRunRegistry.updateTotals(runId, totals);
      },
    });
  const runPromise =
    currentGatewayConfig(deps) === undefined
      ? execute()
      : buildQiModelRoutingForRun(deps, {}, runId, controller.signal).then((modelRouting) =>
          execute(modelRouting),
        );
  void runPromise
    .then((summary) => {
      qiRunRegistry.complete(runId, summary.status);
    })
    .catch(() => {
      qiRunRegistry.complete(runId, controller.signal.aborted ? "cancelled" : "failed");
    });
  return runId;
};

// Collect the distinct, non-empty absolute roots of a chat's connected workspace context. Prefers
// the canonical multi-source `connectedScopes` list (Epic #532); falls back to the legacy singular
// `connectedScope` for older chats. Non-folder scopes (no `root`) are skipped — the handoff run
// ingests workspace folders only. Order-preserving exact-string de-duplication.
const collectConnectedRoots = (
  chat: ReturnType<UiHandlerDeps["store"]["findChatById"]>,
): readonly string[] => {
  const scopes =
    chat?.connectedScopes ?? (chat?.connectedScope !== undefined ? [chat.connectedScope] : []);
  const roots: string[] = [];
  for (const scope of scopes) {
    const root = scope.root;
    if (typeof root === "string" && root.length > 0 && !roots.includes(root)) {
      roots.push(root);
    }
  }
  return roots;
};

// Resolve the run id linked to a handoff: a "design-tests" handoff over a chat with a connected
// workspace context starts a background run; otherwise it falls back to any run id the envelope
// already carried.
const resolveHandoffRunId = (
  deps: UiHandlerDeps,
  envelope: QualityIntelligence.QualityIntelligenceConversationCenterHandoff,
  chatId: string,
  correlationId: string | undefined,
): string | undefined => {
  if (envelope.promptedAction !== "design-tests") return envelope.runId;
  const chat = deps.store.findChatById(chatId);
  const roots = collectConnectedRoots(chat);
  if (roots.length > 0) return startHandoffRun(deps, roots, correlationId);
  return envelope.runId;
};

// ─── Handler ───────────────────────────────────────────────────────────────────

export interface QiHandoffSuccessBody {
  readonly handoffId: string;
  readonly chatId: string;
  readonly persistedMessageId: string;
  readonly runId?: string;
}

export interface QiHandoffRouteOptions {
  readonly now?: () => number;
}

export const createHandleQiHandoff = (
  options: QiHandoffRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const now = options.now ?? ((): number => Date.now());
  return async (ctx, deps): Promise<RouteResult> => {
    let raw: string;
    try {
      raw = await readBody(ctx.req);
    } catch (e) {
      if (e instanceof BodyTooLargeError) {
        return errResult(413, "QI_HANDOFF_PAYLOAD_TOO_LARGE");
      }
      return errResult(400, "QI_HANDOFF_BAD_REQUEST");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return errResult(400, "QI_HANDOFF_BAD_REQUEST");
    }
    const validation = validateEnvelope(parsed);
    if (validation.kind === "err") return validation.result;
    const { envelope } = validation;

    const resolved = findChatMessage(deps, envelope.requestedByChatMessageId);
    if (resolved === undefined) {
      return errResult(404, "QI_HANDOFF_UNKNOWN_CHAT_MESSAGE");
    }

    const linkedRunId = resolveHandoffRunId(deps, envelope, resolved.chatId, ctx.correlationId);
    const persisted = deps.store.createMessage(
      buildHandoffMessage(resolved, envelope, now, linkedRunId),
    );

    const body: QiHandoffSuccessBody = {
      handoffId: envelope.id,
      chatId: resolved.chatId,
      persistedMessageId: persisted.id,
      ...(linkedRunId !== undefined ? { runId: linkedRunId } : {}),
    };
    return { status: 200, body };
  };
};

export const handleQiHandoff = createHandleQiHandoff();

// Mechanically-mergeable route group. Sibling QI epic work (e.g. #280) registers its
// own group separately; the dispatcher in `routes.ts` spreads each group into the
// route table, so the merge surface here is a single array literal.
export const QI_HANDOFF_ROUTE_GROUP: readonly RouteDefinition[] = [
  {
    authority: "human",
    method: "POST",
    pattern: "/api/quality-intelligence/handoff",
    handler: handleQiHandoff,
  },
];
