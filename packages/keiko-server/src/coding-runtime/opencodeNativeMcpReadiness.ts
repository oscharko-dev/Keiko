import { causeChain, keikoStackFrames, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { OPENCODE_MCP_TIMEOUT } from "./opencodeLaunchProfile.js";
import { OpenCodeV2HttpStatusError, type OpenCodeV2McpServer } from "./opencodeV2HttpClient.js";

/**
 * A native run's first prompt waits for the MCP servers the person selected (Codex review #6,
 * 2026-12-12). The pinned runtime assembles a prompt's tool list after a short startup grace of its
 * own, so a server still connecting then (a cold stdio spawn, a slow Confluence at peak hours) would
 * be missing from the first model call. Keiko reads the runtime's public MCP status
 * (`GET /api/mcp`) until no admitted server is pending. The runtime itself ends a server's start
 * at its own startup and listing bounds (`OPENCODE_MCP_TIMEOUT`), so the wait is bounded by those
 * alone: Keiko adds no shorter limit of its own, and Stop ends the wait at once. With the native
 * profile a failed server is not offered to the turn. Explicit mapped Windows selection instead
 * requires every selected server to connect before Start succeeds. A status read that fails
 * for a moment (no connection, a 5xx, 408 or 429 answer) is read again within the same bound and
 * leaves the last known pending count standing (Codex review of #4681); only a runtime that answers
 * that it has no such status, or answers it malformed, ends the wait at once.
 */
export const OPENCODE_MCP_READINESS_MAX_MS =
  OPENCODE_MCP_TIMEOUT.startup + OPENCODE_MCP_TIMEOUT.catalog;
/** How often the status is read again while a server is still connecting. */
export const OPENCODE_MCP_READINESS_POLL_MS = 500;

export type OpenCodeMcpReadinessOutcome = "ready" | "timed-out" | "cancelled" | "unavailable";

export interface OpenCodeMcpReadinessInput {
  readonly runId: string;
  /** The server names the run's binding admitted; the wait reads only these. */
  readonly servers: Iterable<string>;
  readonly listServers: (signal: AbortSignal) => Promise<readonly OpenCodeV2McpServer[]>;
  /** A selected mapped server must connect before Start is acknowledged. */
  readonly requireConnected?: boolean | undefined;
  readonly signal: AbortSignal;
  readonly activityLog: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
  /** Told each read whose count of pending servers differs from the last one told. */
  readonly onPendingChanged?: ((pendingCount: number) => void) | undefined;
  readonly maxMs?: number | undefined;
  readonly pollMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

interface ServerReadiness {
  readonly pending: number;
  readonly unavailable: boolean;
}

function serverReadiness(
  admitted: readonly string[],
  listed: readonly OpenCodeV2McpServer[],
  requireConnected: boolean,
): ServerReadiness {
  const statuses = new Map(listed.map((server) => [server.name, server.status]));
  let pending = 0;
  let unavailable = false;
  for (const name of admitted) {
    const status = statuses.get(name);
    if (status === undefined || status === "pending") pending += 1;
    else if (requireConnected && status !== "connected") unavailable = true;
  }
  return { pending, unavailable };
}

function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const settle = (result: boolean): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = (): void => {
      settle(false);
    };
    const timer = setTimeout(() => {
      settle(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface ReadinessState {
  outcome: OpenCodeMcpReadinessOutcome;
  pendingCount: number;
  error?: unknown;
}

/** Status answers that say the runtime cannot answer right now, not that it never will. */
const TRANSIENT_STATUS_CODES: ReadonlySet<number> = new Set([408, 429]);

/**
 * True for a status read that may succeed when read again: the loopback connection failed or the
 * runtime answered 5xx, 408 or 429. A 4xx answer or a malformed one (`opencode-v2-…`) is definite.
 */
function isTransientStatusReadFailure(error: unknown): boolean {
  if (error instanceof OpenCodeV2HttpStatusError) {
    return error.status >= 500 || TRANSIENT_STATUS_CODES.has(error.status);
  }
  return !(error instanceof Error && error.message.startsWith("opencode-v2-"));
}

/** What the wait learned so far: a failed status read is classified from it. */
interface ReadinessProgress {
  pendingCount: number;
  readTimedOut: boolean;
  /** The pending count last told to `onPendingChanged`; undefined before the first read. */
  told?: number | undefined;
  /** Status reads that failed for a moment and were read again. */
  failedReads: number;
}

/**
 * One status read, held to what is left of the bound: a slow status answer never stretches it.
 * Answers how many admitted servers are still pending; a failed read throws to the wait's owner.
 */
async function readPending(
  input: OpenCodeMcpReadinessInput,
  admitted: readonly string[],
  leftMs: number,
  progress: ReadinessProgress,
): Promise<ServerReadiness> {
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort();
  }, leftMs);
  const signal = AbortSignal.any([input.signal, deadline.signal]);
  try {
    // Raced against the signal too: a status reader that ignored it still ends at the bound.
    const listed = await untilAborted(input.listServers(signal), signal);
    return serverReadiness(admitted, listed, input.requireConnected === true);
  } finally {
    clearTimeout(timer);
    progress.readTimedOut = deadline.signal.aborted;
  }
}

/** `work`'s answer, or the signal's reason as soon as it aborts first. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      const { reason } = signal as { readonly reason: unknown };
      reject(
        reason instanceof Error ? reason : new DOMException("status read aborted", "AbortError"),
      );
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/** Records a read's pending count and tells it when it changed. */
function notePending(
  input: OpenCodeMcpReadinessInput,
  progress: ReadinessProgress,
  pending: number,
): void {
  if (pending !== progress.told) input.onPendingChanged?.(pending);
  progress.told = pending;
  progress.pendingCount = pending;
}

function settledServerReadiness(
  input: OpenCodeMcpReadinessInput,
  progress: ReadinessProgress,
  status: ServerReadiness | undefined,
): ReadinessState | undefined {
  if (status === undefined) return undefined;
  if (status.unavailable) return { outcome: "unavailable", pendingCount: status.pending };
  notePending(input, progress, status.pending);
  return status.pending === 0 ? { outcome: "ready", pendingCount: 0 } : undefined;
}

async function pollUntilSettled(
  input: OpenCodeMcpReadinessInput,
  admitted: readonly string[],
  progress: ReadinessProgress,
  elapsed: () => number,
): Promise<ReadinessState> {
  const maxMs = input.maxMs ?? OPENCODE_MCP_READINESS_MAX_MS;
  const pollMs = input.pollMs ?? OPENCODE_MCP_READINESS_POLL_MS;
  for (;;) {
    const { pendingCount } = progress;
    // Read through the signal each round: the abort can land during any await.
    if (input.signal.aborted) return { outcome: "cancelled", pendingCount };
    const leftMs = maxMs - elapsed();
    if (leftMs <= 0) return { outcome: "timed-out", pendingCount };
    const status = await readAgainIfTransient(input, admitted, leftMs, progress);
    const settled = settledServerReadiness(input, progress, status);
    if (settled !== undefined) return settled;
    const pauseMs = Math.min(pollMs, maxMs - elapsed());
    if (pauseMs > 0 && !(await pause(pauseMs, input.signal)))
      return { outcome: "cancelled", pendingCount: progress.pendingCount };
  }
}

/**
 * One status read; a read that failed for a moment answers `undefined` so the wait reads again after
 * its usual pause. Stop, the bound and a definite failure still throw to the wait's owner.
 */
async function readAgainIfTransient(
  input: OpenCodeMcpReadinessInput,
  admitted: readonly string[],
  leftMs: number,
  progress: ReadinessProgress,
): Promise<ServerReadiness | undefined> {
  try {
    return await readPending(input, admitted, leftMs, progress);
  } catch (error) {
    if (input.signal.aborted || progress.readTimedOut || !isTransientStatusReadFailure(error)) {
      throw error;
    }
    progress.failedReads += 1;
    return undefined;
  }
}

/** How a failed status read ended the wait: Stop, the bound, or a runtime that cannot answer. */
function failedRead(
  input: OpenCodeMcpReadinessInput,
  progress: ReadinessProgress,
  error: unknown,
): ReadinessState {
  const { pendingCount } = progress;
  if (input.signal.aborted) return { outcome: "cancelled", pendingCount };
  if (progress.readTimedOut) return { outcome: "timed-out", pendingCount };
  return { outcome: "unavailable", pendingCount, error };
}

/**
 * Waits until the runtime finishes the admitted connections, the bound passes, or Stop. Strict
 * readiness refuses a failed connection. One body-free line records how the wait ended.
 */
export async function awaitOpenCodeMcpReadiness(
  input: OpenCodeMcpReadinessInput,
): Promise<OpenCodeMcpReadinessOutcome> {
  const admitted = [...input.servers];
  if (admitted.length === 0) return "ready";
  const now = input.now ?? Date.now;
  const startedAt = now();
  const elapsed = (): number => Math.max(0, now() - startedAt);
  const progress: ReadinessProgress = {
    pendingCount: admitted.length,
    readTimedOut: false,
    failedReads: 0,
  };
  try {
    const state = await pollUntilSettled(input, admitted, progress, elapsed);
    recordMcpReadiness(input.activityLog, input.runId, input.correlationId, {
      ...state,
      serverCount: admitted.length,
      failedReadCount: progress.failedReads,
      waitedMs: elapsed(),
    });
    return state.outcome;
  } catch (error) {
    const state = failedRead(input, progress, error);
    recordMcpReadiness(input.activityLog, input.runId, input.correlationId, {
      ...state,
      serverCount: admitted.length,
      failedReadCount: progress.failedReads,
      waitedMs: elapsed(),
    });
    return state.outcome;
  }
}

const OUTCOMES = ["ready", "timed-out", "cancelled", "unavailable"] as const;
const COUNT = { type: "integer", dataClass: "count", required: true } as const;

const MCP_READINESS_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.mcp-readiness",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeNativeMcpReadiness.recordMcpReadiness",
  fields: {
    runId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    outcome: { type: "string", dataClass: "closed-enum", required: true, values: [...OUTCOMES] },
    serverCount: COUNT,
    pendingCount: COUNT,
    failedReadCount: { type: "integer", dataClass: "count", required: false },
    waitedMs: { type: "integer", dataClass: "duration", required: true },
    frames: {
      type: "string-array",
      dataClass: "opaque-id",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  diagnosticWhen: [{ field: "outcome", values: ["unavailable"] }],
  failureClasses: ["coding-runtime-mcp-readiness"],
  proofIds: ["coding-runtime.mcp-readiness.emitted-line"],
  releaseImpact: "patch",
});

interface ReadinessLine extends ReadinessState {
  readonly serverCount: number;
  /** Status reads that failed for a moment and were read again; omitted from the line when 0. */
  readonly failedReadCount: number;
  readonly waitedMs: number;
}

/** Closed values, counts and the wait's duration; never a server name, a URL or a status text. */
function recordMcpReadiness(
  activityLog: ServerLogSink | undefined,
  runId: string,
  correlationId: string | undefined,
  line: ReadinessLine,
): void {
  const { outcome, serverCount, pendingCount, failedReadCount, waitedMs, error } = line;
  activityLog?.write(
    activityLogEvent(
      MCP_READINESS_OPERATION,
      {
        correlationId: correlationId ?? runId,
        ...(outcome === "unavailable" ? { level: "warn" as const } : {}),
        ...(error === undefined ? {} : { errorKind: "internal" as const }),
      },
      {
        runId,
        outcome,
        serverCount,
        pendingCount,
        ...(failedReadCount === 0 ? {} : { failedReadCount }),
        waitedMs,
        ...(error === undefined
          ? {}
          : { frames: keikoStackFrames(error), causeChain: causeChain(error) }),
      },
    ),
  );
}
