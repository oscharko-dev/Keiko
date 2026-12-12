import { causeChain, keikoStackFrames, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { OPENCODE_MCP_TIMEOUT } from "./opencodeLaunchProfile.js";
import type { OpenCodeV2McpServer } from "./opencodeV2HttpClient.js";

/**
 * A native run's first prompt waits for the MCP servers the person selected (Codex review #6,
 * 2026-12-12). The pinned runtime assembles a prompt's tool list after a short startup grace of its
 * own, so a server still connecting then (a cold stdio spawn, a slow Confluence at peak hours) would
 * be missing from the first model call. Keiko reads the runtime's public MCP status
 * (`GET /api/mcp`) until no admitted server is pending. The runtime itself ends a server's start
 * at its own startup and listing bounds (`OPENCODE_MCP_TIMEOUT`), so the wait is bounded by those
 * alone: Keiko adds no shorter limit of its own, and Stop ends the wait at once. The wait never
 * fails the turn: a server the runtime gave up on is simply not offered.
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
  readonly signal: AbortSignal;
  readonly activityLog: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
  /** Told each read whose count of pending servers differs from the last one told. */
  readonly onPendingChanged?: ((pendingCount: number) => void) | undefined;
  readonly maxMs?: number | undefined;
  readonly pollMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

/** The admitted servers the runtime has not finished connecting (one not listed yet is pending). */
function pendingServers(
  admitted: readonly string[],
  listed: readonly OpenCodeV2McpServer[],
): number {
  return admitted.filter((name) => {
    const entry = listed.find((server) => server.name === name);
    return entry === undefined || entry.status === "pending";
  }).length;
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

/** What the wait learned so far: a failed status read is classified from it. */
interface ReadinessProgress {
  pendingCount: number;
  readTimedOut: boolean;
  /** The pending count last told to `onPendingChanged`; undefined before the first read. */
  told?: number | undefined;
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
): Promise<number> {
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort();
  }, leftMs);
  const signal = AbortSignal.any([input.signal, deadline.signal]);
  try {
    // Raced against the signal too: a status reader that ignored it still ends at the bound.
    const listed = await untilAborted(input.listServers(signal), signal);
    return pendingServers(admitted, listed);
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
    notePending(input, progress, await readPending(input, admitted, leftMs, progress));
    if (progress.pendingCount === 0) return { outcome: "ready", pendingCount: 0 };
    const pauseMs = Math.min(pollMs, maxMs - elapsed());
    if (pauseMs > 0 && !(await pause(pauseMs, input.signal)))
      return { outcome: "cancelled", pendingCount: progress.pendingCount };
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
  // The status is advisory: a runtime that cannot answer it still gets the prompt.
  return { outcome: "unavailable", pendingCount, error };
}

/**
 * Waits until the runtime lists no admitted server as pending, the bound passes, or the signal ends
 * the wait; one line records how it ended. Never throws.
 */
export async function awaitOpenCodeMcpReadiness(
  input: OpenCodeMcpReadinessInput,
): Promise<OpenCodeMcpReadinessOutcome> {
  const admitted = [...input.servers];
  if (admitted.length === 0) return "ready";
  const now = input.now ?? Date.now;
  const startedAt = now();
  const elapsed = (): number => Math.max(0, now() - startedAt);
  const progress: ReadinessProgress = { pendingCount: admitted.length, readTimedOut: false };
  const line = { serverCount: admitted.length };
  try {
    const state = await pollUntilSettled(input, admitted, progress, elapsed);
    recordMcpReadiness(input.activityLog, input.runId, input.correlationId, {
      ...state,
      ...line,
      waitedMs: elapsed(),
    });
    return state.outcome;
  } catch (error) {
    const state = failedRead(input, progress, error);
    recordMcpReadiness(input.activityLog, input.runId, input.correlationId, {
      ...state,
      ...line,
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
  readonly waitedMs: number;
}

/** Closed values, counts and the wait's duration; never a server name, a URL or a status text. */
function recordMcpReadiness(
  activityLog: ServerLogSink | undefined,
  runId: string,
  correlationId: string | undefined,
  line: ReadinessLine,
): void {
  const { outcome, serverCount, pendingCount, waitedMs, error } = line;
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
        waitedMs,
        ...(error === undefined
          ? {}
          : { frames: keikoStackFrames(error), causeChain: causeChain(error) }),
      },
    ),
  );
}
