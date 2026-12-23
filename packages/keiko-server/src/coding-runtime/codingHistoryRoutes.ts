import type { JiraHumanInputView } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";
import { currentAuditRedactString, type UiHandlerDeps } from "../deps.js";
import {
  errorBody,
  type RouteContext,
  type HumanRouteTableEntry,
  type RouteResult,
} from "../routes.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import {
  CODING_TASK_IMPORT_MAX_BYTES,
  type ChatMessage,
  type ChatToolExchange,
  type CodingHistoryDetail,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { jiraChatActorDigest } from "../atlassian/jiraPodAccess.js";
import type { JiraHumanInputBinding } from "@oscharko-dev/keiko-connectors";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import {
  readBoundedRequestBody,
  readJsonRequestBodyOutcome,
  RequestBodyTooLargeError,
} from "../bounded-request-body.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { isIdentityProofFailure } from "../task-workspace/errors.js";
import type { ActiveWorkspaceView } from "../task-workspace/types.js";
import type { CodingTaskExportRefusal, CodingTaskExportResult } from "./codingTaskExport.js";
import type {
  CodingTaskImportBody,
  CodingTaskImportRefusal,
  CodingTaskImportResult,
} from "./codingTaskImport.js";
import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import type { CodingRuntimeHistory } from "./codingRuntimeHistory.js";

function unavailable(
  ctx: RouteContext,
  history?: CodingRuntimeHistory,
  conversationId?: string,
): RouteResult {
  history?.refuse(ctx.correlationId ?? UNKNOWN_CORRELATION_ID, "unavailable", conversationId);
  return {
    status: 404,
    body: errorBody("CODING_HISTORY_UNAVAILABLE", "Coding task not available.", ctx.correlationId),
  };
}

export function listCodingHistory(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const history = deps.codingHistory;
  // Before pairing a 404 is routine (#4068 W9) and writes no history line.
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined) return unavailable(ctx);
  if (history === undefined) return unavailable(ctx);
  return {
    status: 200,
    body: { tasks: history.list(ctx.correlationId ?? UNKNOWN_CORRELATION_ID) },
  };
}

export function readCodingHistory(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const history = deps.codingHistory;
  // Before pairing a 404 is routine (#4068 W9) and writes no history line.
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined) return unavailable(ctx);
  const before = ctx.url.searchParams.get("before") ?? undefined;
  const detail = history?.detail(
    ctx.params.id ?? "",
    ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    before,
  );
  return detail === undefined
    ? unavailable(ctx, history, ctx.params.id)
    : {
        status: 200,
        body: {
          ...detail,
          messages: detail.messages.map((message) => currentInputMessage(deps, detail, message)),
        },
      };
}

function currentInputMessage(
  deps: UiHandlerDeps,
  detail: CodingHistoryDetail,
  message: ChatMessage,
): ChatMessage {
  if (message.role !== "user" || message.runId === undefined) return message;
  if (!message.toolTranscript?.exchanges.some((exchange) => waitingInput(exchange) !== undefined))
    return message;
  const turn = deps.store.codingHistory?.nativeTurn(message.runId);
  if (turn?.chatId !== detail.task.id || turn.userMessageId !== message.id) return message;
  const held = message.toolTranscript.exchanges.some((exchange) =>
    currentInputExchange(deps, detail.task.taskId, message.runId, exchange),
  );
  // Historical transcript rows alone never activate a form after a restart or a later turn.
  return held ? { ...message, turnState: "pending" } : message;
}

function currentInputExchange(
  deps: UiHandlerDeps,
  taskId: string,
  runId: string | undefined,
  exchange: ChatToolExchange,
): boolean {
  const view = waitingInput(exchange);
  if (view === undefined) return false;
  const principal = jiraChatActorDigest(deps);
  const custody = deps.atlassianConnectorCredentials?.custody.humanInputs;
  const binding =
    principal === undefined ? undefined : custody?.bindingFor(view.requestId, principal);
  if (binding === undefined || !sameInputCall(binding, taskId, runId, exchange)) return false;
  const current = custody?.inspect(view.requestId, binding);
  return (
    sameInputView(current, view) &&
    deps.codingJiraInputContext?.(binding, view.requestId) !== undefined
  );
}
function sameInputView(
  current: JiraHumanInputView | undefined,
  view: NonNullable<ReturnType<typeof waitingInput>>,
): boolean {
  return current?.revision === view.revision && current.state === view.state;
}

function sameInputCall(
  binding: JiraHumanInputBinding,
  taskId: string,
  runId: string | undefined,
  exchange: ChatToolExchange,
): boolean {
  return (
    binding.context.kind === "coding" &&
    binding.context.runId === runId &&
    binding.context.taskId === taskId &&
    binding.context.callId === exchange.call.id &&
    binding.operation.replace(/[.-]/gu, "_") === exchange.call.name &&
    binding.argumentsDigest === sha256Hex(canonicalise(exchange.call.arguments))
  );
}

function waitingInput(exchange: ChatToolExchange): ChatToolExchange["humanInput"] {
  if (exchange.result !== undefined) return undefined;
  const view = exchange.humanInput;
  return view?.state === "awaiting-input" || view?.state === "ready" ? view : undefined;
}

interface ExportRefusalResponse {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

// An unpaired caller and another operator's task read exactly like an unknown task: `unavailable`.
const EXPORT_REFUSALS: Readonly<
  Record<Exclude<CodingTaskExportRefusal, "unauthenticated" | "unavailable">, ExportRefusalResponse>
> = {
  "invalid-format": {
    status: 400,
    code: "INVALID_REQUEST",
    message: "Invalid coding task export format.",
  },
  "too-large": {
    status: 413,
    code: "CODING_HISTORY_EXPORT_TOO_LARGE",
    message: "The coding task export is too large.",
  },
  failed: { status: 500, code: "INTERNAL", message: "The coding task could not be exported." },
};

function exportRefusal(reason: CodingTaskExportRefusal, ctx: RouteContext): RouteResult {
  if (reason === "unauthenticated" || reason === "unavailable") return unavailable(ctx);
  const { status, code, message } = EXPORT_REFUSALS[reason];
  return { status, body: errorBody(code, message, ctx.correlationId) };
}

function exportOutcome(result: CodingTaskExportResult, ctx: RouteContext): RouteResult {
  if (result.kind === "refused") return exportRefusal(result.reason, ctx);
  return { status: 200, body: result.response, headers: { "Cache-Control": "no-store" } };
}

/**
 * The user-controlled local export of one task (#3904): admitted like every other Coding History
 * read, redacted again at this boundary and handed to the browser, which saves it. The server
 * keeps no copy and sends nothing anywhere.
 */
export function exportCodingHistory(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const history = deps.codingHistory;
  if (history === undefined) return unavailable(ctx);
  const result = history.exportTask(
    {
      correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
      taskId: ctx.params.id ?? "",
      requestedFormat: ctx.url.searchParams.get("format"),
      authenticated: resolveAppSessionReadAuthority(deps, ctx.req) !== undefined,
    },
    {
      keikoVersion: SDK_VERSION,
      opencodeRuntimePinnedVersion: OPENCODE_PINNED_VERSION,
      redactText: currentAuditRedactString(deps),
      now: Date.now,
    },
  );
  return exportOutcome(result, ctx);
}

// An unpaired caller reads like an unavailable history, as for every other Coding History route.
const IMPORT_REFUSALS: Readonly<
  Record<Exclude<CodingTaskImportRefusal, "unauthenticated" | "unavailable">, ExportRefusalResponse>
> = {
  "no-workspace": {
    status: 409,
    code: "CODING_HISTORY_IMPORT_NO_WORKSPACE",
    message: "Open a workspace to import the coding task into.",
  },
  "invalid-document": {
    status: 400,
    code: "CODING_HISTORY_IMPORT_INVALID",
    message: "The file is not a coding task export or an OpenCode session transcript.",
  },
  "unsupported-version": {
    status: 400,
    code: "CODING_HISTORY_IMPORT_UNSUPPORTED_VERSION",
    message: "The file was exported by a newer version.",
  },
  "too-large": {
    status: 413,
    code: "CODING_HISTORY_IMPORT_TOO_LARGE",
    message: "The file is too large to import.",
  },
  empty: {
    status: 400,
    code: "CODING_HISTORY_IMPORT_EMPTY",
    message: "The file holds no conversation to import.",
  },
  failed: { status: 500, code: "INTERNAL", message: "The coding task could not be imported." },
};

function importOutcome(result: CodingTaskImportResult, ctx: RouteContext): RouteResult {
  if (result.kind === "imported")
    return { status: 201, body: result.response, headers: { "Cache-Control": "no-store" } };
  if (result.reason === "unauthenticated" || result.reason === "unavailable")
    return unavailable(ctx);
  const { status, code, message } = IMPORT_REFUSALS[result.reason];
  return { status, body: errorBody(code, message, ctx.correlationId) };
}

// A workspace whose identity cannot be proven right now is no workspace to import into.
function activeWorkspace(deps: UiHandlerDeps): ActiveWorkspaceView | undefined {
  try {
    return deps.workspaceLifecycle?.getActive();
  } catch (error) {
    if (isIdentityProofFailure(error)) return undefined;
    throw error;
  }
}

async function importBody(ctx: RouteContext): Promise<CodingTaskImportBody> {
  try {
    const text = await readBoundedRequestBody(
      ctx.req,
      CODING_TASK_IMPORT_MAX_BYTES,
      undefined,
      ctx.correlationId,
    );
    return { kind: "read", text };
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return { kind: "too-large" };
    throw error;
  }
}

/**
 * The user-controlled local import of one saved task (#3904 AC4): the browser sends the file the
 * person picked, and the server stores its cleaned conversation as a new task of this operator in
 * the active workspace. Nothing is fetched or sent anywhere.
 */
export async function importCodingHistory(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const history = deps.codingHistory;
  if (history === undefined) return unavailable(ctx);
  const result = await history.importTask(
    {
      correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
      authenticated: resolveAppSessionReadAuthority(deps, ctx.req) !== undefined,
    },
    activeWorkspace(deps),
    { readBody: () => importBody(ctx), redactText: currentAuditRedactString(deps), now: Date.now },
  );
  return importOutcome(result, ctx);
}

export async function updateCodingHistory(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const history = deps.codingHistory;
  // Before pairing a 404 is routine (#4068 W9) and writes no history line.
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined) return unavailable(ctx);
  const id = ctx.params.id ?? "";
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  if (history?.exists(id) !== true) return unavailable(ctx, history, id);
  const outcome = await readJsonRequestBodyOutcome(ctx.req, 4096, ctx.correlationId);
  if (outcome.kind === "rejected") return outcome.response;
  const raw = outcome.value;
  const refusal = updateRefusal(raw, id, ctx, deps);
  if (refusal !== undefined) {
    history.refuse(correlationId, refusal.kind, id);
    return refusal.result;
  }
  const task = history.update(id, raw, correlationId);
  return task === undefined ? unavailable(ctx, history, id) : { status: 200, body: { task } };
}

function updateRefusal(
  raw: Record<string, unknown>,
  taskId: string,
  ctx: RouteContext,
  deps: UiHandlerDeps,
): { readonly kind: "conflict" | "invalid-request"; readonly result: RouteResult } | undefined {
  const blocked = updateBlocked(raw, taskId, ctx, deps);
  if (blocked !== undefined) return { kind: "conflict", result: blocked };
  if (validPatch(raw)) return undefined;
  return {
    kind: "invalid-request",
    result: {
      status: 400,
      body: errorBody("INVALID_REQUEST", "Invalid coding task update.", ctx.correlationId),
    },
  };
}

function updateBlocked(
  raw: Record<string, unknown>,
  taskId: string,
  ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult | undefined {
  if (raw.status !== "completed") return undefined;
  const blocked = deps.codingHistoryCompletionBlocked?.(taskId);
  if (blocked === true)
    return {
      status: 409,
      body: errorBody(
        "ACTIVE_RUN_CONFLICT",
        "Stop the active run before completing a task.",
        ctx.correlationId,
      ),
    };
  return undefined;
}

interface HistoryPatch {
  readonly title?: string;
  readonly status?: "active" | "completed";
  readonly closedRunNote?: string;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function validPatch(value: unknown): value is HistoryPatch {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const patch = value as Record<string, unknown>;
  const keys = Object.keys(patch);
  // Closing a run's note is an answer of its own, never a side effect of another change.
  if (keys.includes("closedRunNote")) return keys.length === 1 && validRunId(patch.closedRunNote);
  if (keys.length === 0 || keys.some((key) => key !== "title" && key !== "status")) return false;
  return validTitle(patch.title) && validStatus(patch.status);
}

function validStatus(value: unknown): boolean {
  return value === undefined || value === "active" || value === "completed";
}

function validRunId(value: unknown): boolean {
  return typeof value === "string" && RUN_ID.test(value);
}

function validTitle(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" && value.trim().length > 0 && value.length <= 100)
  );
}

export const CODING_HISTORY_ROUTES: readonly HumanRouteTableEntry[] = [
  { method: "GET", pattern: "/api/coding-workbench/history", handler: listCodingHistory },
  { method: "POST", pattern: "/api/coding-workbench/history/import", handler: importCodingHistory },
  { method: "GET", pattern: "/api/coding-workbench/history/:id", handler: readCodingHistory },
  { method: "PATCH", pattern: "/api/coding-workbench/history/:id", handler: updateCodingHistory },
  {
    method: "GET",
    pattern: "/api/coding-workbench/history/:id/export",
    handler: exportCodingHistory,
  },
];
