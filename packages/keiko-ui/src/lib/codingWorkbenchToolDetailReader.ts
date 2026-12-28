import type { CodingSafeActivityToolDetail } from "@oscharko-dev/keiko-contracts";
import {
  CODING_SAFE_ACTIVITY_MAX_RETAINED_TOOL_DETAIL_CHARS,
  codingSafeActivityToolDetailChars,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { isActivityLogCorrelationId } from "@oscharko-dev/keiko-contracts/runtime/observability";

import { getCodingAppSessionToolDetail } from "./coding-app-session-channel-api";
import { clientErrorEvidence } from "./client-error-evidence";
import { reportClientDiagnostic } from "./client-diagnostics";

/**
 * The texts of one call whose row the live feed shed (#4586): read once per call, then held.
 * `gone` means the server no longer holds them. A failed or evicted read can be requested again.
 */
export type CodingWorkbenchToolDetailState =
  | { readonly status: "reading" }
  | {
      readonly status: "read";
      readonly detail: CodingSafeActivityToolDetail;
      readonly version: string;
    }
  | { readonly status: "gone" }
  | { readonly status: "evicted" }
  | { readonly status: "failed" };

/** Keyed by `toolDetailKey(runId, callId)`: a call id is unique within one run only. */
export type CodingWorkbenchToolDetails = ReadonlyMap<string, CodingWorkbenchToolDetailState>;

/** The identity of one call's texts: the run that made the call and the call's id in that run. */
export function toolDetailKey(runId: string, callId: string): string {
  return `${runId}\u0000${callId}`;
}

interface ToolCallRef {
  readonly runId: string;
  readonly callId: string;
}

/** Reads at most this many calls at once, so a long shed run never floods the server. */
export const TOOL_DETAIL_READ_CONCURRENCY = 4;
/** Calls held per run; the oldest read goes first beyond it, and is read again when shown. */
export const TOOL_DETAIL_HELD_CALLS = 2_048;
/**
 * One read may take this long before its place goes to the next call: a stalled read would hold
 * one of the few places for good, and the row the person opens would wait behind it. It then counts
 * as failed, with the row's retry.
 */
export const TOOL_DETAIL_READ_TIMEOUT_MS = 60_000;

// Body-free: the run joins it to the server's read lines; never a call id or any text.
function reportToolDetailFailure(runId: string, error: unknown): void {
  reportClientDiagnostic(
    "Keiko Coding Workbench could not read a tool call's command and output.",
    {
      correlationId: isActivityLogCorrelationId(runId) ? runId : undefined,
      errorKind: "unavailable",
      ...(error === undefined ? {} : { errorEvidence: clientErrorEvidence(error) }),
    },
  );
}

/**
 * Holds the shed tool texts a timeline shows, each under the run that made the call: a continued
 * task shows earlier runs' rows, and a call id is unique within its own run only (#4698 review).
 * The reader belongs to the timeline's feed run (`runId`). A row asks for its call when it is shown; each call is read once
 * per version of its row (its state: a call shed while running holds other texts once it settled),
 * at most `TOOL_DETAIL_READ_CONCURRENCY` at a time. A failed read waits for an explicit retry or
 * for its row's next version; a read that answers for a version the row has left is read again.
 */
export class CodingWorkbenchToolDetailReader {
  private readonly states = new Map<string, CodingWorkbenchToolDetailState>();
  private readonly versions = new Map<string, string>();
  private readonly calls = new Map<string, ToolCallRef>();
  private readonly queue: string[] = [];
  private readonly controller = new AbortController();
  private active = 0;
  private chars = 0;

  public constructor(
    public readonly runId: string,
    private readonly onChange: (details: CodingWorkbenchToolDetails) => void,
  ) {}

  public get disposed(): boolean {
    return this.controller.signal.aborted;
  }

  public dispose(): void {
    this.controller.abort();
    this.queue.length = 0;
  }

  /**
   * A row whose texts the feed shed is shown: read them unless they are held for this version of
   * the row or being read. A read in flight for an older version is read again once it answers.
   */
  public want(runId: string, callId: string, version = ""): void {
    if (this.controller.signal.aborted) return;
    const key = toolDetailKey(runId, callId);
    this.calls.set(key, { runId, callId });
    this.wantKey(key, version);
  }

  /** Retire the disclosure's demand. A running read can settle, but cannot schedule a refresh. */
  public cancelQueued(runId: string, callId: string): void {
    const key = toolDetailKey(runId, callId);
    const queued = this.queue.indexOf(key);
    if (queued === -1) {
      if (this.states.get(key)?.status === "reading") this.calls.delete(key);
      return;
    }
    this.queue.splice(queued, 1);
    this.discardRead(key);
  }

  private discardRead(key: string): void {
    this.forgetState(key);
    this.versions.delete(key);
    this.calls.delete(key);
    if (!this.disposed) this.onChange(new Map(this.states));
  }

  /** Reads a call again after a failure or after the window released its text. */
  public retry(runId: string, callId: string): void {
    const key = toolDetailKey(runId, callId);
    const status = this.states.get(key)?.status;
    if (status !== "failed" && status !== "evicted") return;
    this.states.delete(key);
    this.wantKey(key, this.versions.get(key) ?? "");
  }

  private wantKey(key: string, version: string): void {
    if (this.controller.signal.aborted) return;
    const held = this.states.get(key);
    const current = this.versions.get(key) === version;
    this.versions.set(key, version);
    if (held?.status === "reading" || (held !== undefined && held.status !== "evicted" && current))
      return;
    this.set(key, { status: "reading" });
    this.queue.push(key);
    this.pump();
  }

  private pump(): void {
    while (this.active < TOOL_DETAIL_READ_CONCURRENCY && this.queue.length > 0) {
      const key = this.queue.shift();
      if (key === undefined) return;
      this.active += 1;
      void this.read(key).finally(() => {
        this.active -= 1;
        this.pump();
      });
    }
  }

  private async read(key: string): Promise<void> {
    const call = this.calls.get(key);
    if (call === undefined) return;
    const version = this.versions.get(key) ?? "";
    const { signal, end } = this.boundedRead();
    try {
      const { detail } = await getCodingAppSessionToolDetail(call, signal);
      if (this.controller.signal.aborted || this.staleOrRetired(key, version)) return;
      this.set(key, detail === null ? { status: "gone" } : { status: "read", detail, version });
    } catch (error) {
      if (this.controller.signal.aborted) return;
      reportToolDetailFailure(call.runId, error);
      if (this.staleOrRetired(key, version)) return;
      this.set(key, { status: "failed" });
    } finally {
      end();
    }
  }

  // One read's signal: the reader's own, or this read's deadline, whichever ends first.
  private boundedRead(): { readonly signal: AbortSignal; readonly end: () => void } {
    const read = new AbortController();
    const stop = (): void => {
      read.abort();
    };
    const timer = setTimeout(stop, TOOL_DETAIL_READ_TIMEOUT_MS);
    this.controller.signal.addEventListener("abort", stop, { once: true });
    return {
      signal: read.signal,
      end: (): void => {
        clearTimeout(timer);
        this.controller.signal.removeEventListener("abort", stop);
      },
    };
  }

  // Only a row that still wants the detail can keep a result or refresh a changed version.
  private staleOrRetired(key: string, version: string | undefined): boolean {
    if (!this.calls.has(key)) {
      this.discardRead(key);
      return true;
    }
    if (this.versions.get(key) === version) return false;
    this.queue.push(key);
    return true;
  }

  private set(key: string, state: CodingWorkbenchToolDetailState): void {
    this.forgetState(key);
    this.states.set(key, state);
    if (state.status === "read") this.chars += codingSafeActivityToolDetailChars(state.detail);
    for (const [oldest, held] of this.states) {
      if (
        this.states.size <= TOOL_DETAIL_HELD_CALLS &&
        this.chars <= CODING_SAFE_ACTIVITY_MAX_RETAINED_TOOL_DETAIL_CHARS
      )
        break;
      if (held.status === "reading") continue;
      if (this.states.size > TOOL_DETAIL_HELD_CALLS) {
        this.forgetState(oldest);
        this.versions.delete(oldest);
        this.calls.delete(oldest);
      } else if (held.status === "read") {
        this.chars -= codingSafeActivityToolDetailChars(held.detail);
        this.states.set(oldest, { status: "evicted" });
      }
    }
    if (!this.controller.signal.aborted) this.onChange(new Map(this.states));
  }

  private forgetState(key: string): void {
    const state = this.states.get(key);
    if (state?.status === "read") this.chars -= codingSafeActivityToolDetailChars(state.detail);
    this.states.delete(key);
  }
}
