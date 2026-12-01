import type { CodingSafeActivityToolDetail } from "@oscharko-dev/keiko-contracts";
import { isActivityLogCorrelationId } from "@oscharko-dev/keiko-contracts/runtime/observability";

import { getCodingAppSessionToolDetail } from "./coding-app-session-channel-api";
import { clientErrorEvidence } from "./client-error-evidence";
import { reportClientDiagnostic } from "./client-diagnostics";

/**
 * The texts of one call whose row the live feed shed (#4586): read once per call, then held.
 * `gone` means the server no longer holds them; `failed` that the read itself broke (retryable).
 */
export type CodingWorkbenchToolDetailState =
  | { readonly status: "reading" }
  | { readonly status: "read"; readonly detail: CodingSafeActivityToolDetail }
  | { readonly status: "gone" }
  | { readonly status: "failed" };

export type CodingWorkbenchToolDetails = ReadonlyMap<string, CodingWorkbenchToolDetailState>;

/** Reads at most this many calls at once, so a long shed run never floods the server. */
export const TOOL_DETAIL_READ_CONCURRENCY = 4;
/** Calls held per run; the oldest read goes first beyond it, and is read again when shown. */
export const TOOL_DETAIL_HELD_CALLS = 2_048;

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
 * Holds one run's shed tool texts. A row asks for its call when it is shown; each call is read once
 * per version of its row (its state: a call shed while running holds other texts once it settled),
 * at most `TOOL_DETAIL_READ_CONCURRENCY` at a time. A failed read waits for an explicit retry or
 * for its row's next version; a read that answers for a version the row has left is read again.
 */
export class CodingWorkbenchToolDetailReader {
  private readonly states = new Map<string, CodingWorkbenchToolDetailState>();
  private readonly versions = new Map<string, string>();
  private readonly queue: string[] = [];
  private readonly controller = new AbortController();
  private active = 0;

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
  public want(callId: string, version = ""): void {
    if (this.controller.signal.aborted) return;
    const held = this.states.get(callId);
    const current = this.versions.get(callId) === version;
    this.versions.set(callId, version);
    if (held?.status === "reading" || (held !== undefined && current)) return;
    this.set(callId, { status: "reading" });
    this.queue.push(callId);
    this.pump();
  }

  /** Reads a call whose read failed again. */
  public retry(callId: string): void {
    if (this.states.get(callId)?.status !== "failed") return;
    this.states.delete(callId);
    this.want(callId, this.versions.get(callId));
  }

  private pump(): void {
    while (this.active < TOOL_DETAIL_READ_CONCURRENCY && this.queue.length > 0) {
      const callId = this.queue.shift();
      if (callId === undefined) return;
      this.active += 1;
      void this.read(callId).finally(() => {
        this.active -= 1;
        this.pump();
      });
    }
  }

  private async read(callId: string): Promise<void> {
    const version = this.versions.get(callId);
    try {
      const { detail } = await getCodingAppSessionToolDetail(
        { runId: this.runId, callId },
        this.controller.signal,
      );
      if (this.controller.signal.aborted || this.readAgainWhenMoved(callId, version)) return;
      this.set(callId, detail === null ? { status: "gone" } : { status: "read", detail });
    } catch (error) {
      if (this.controller.signal.aborted) return;
      reportToolDetailFailure(this.runId, error);
      if (this.readAgainWhenMoved(callId, version)) return;
      this.set(callId, { status: "failed" });
    }
  }

  // A read answers for the version of the row it started for; a row that moved since is read again.
  private readAgainWhenMoved(callId: string, version: string | undefined): boolean {
    if (this.versions.get(callId) === version) return false;
    this.queue.push(callId);
    return true;
  }

  private set(callId: string, state: CodingWorkbenchToolDetailState): void {
    this.states.delete(callId);
    this.states.set(callId, state);
    for (const [oldest, held] of this.states) {
      if (this.states.size <= TOOL_DETAIL_HELD_CALLS) break;
      if (held.status === "reading") continue;
      this.states.delete(oldest);
      this.versions.delete(oldest);
    }
    if (!this.controller.signal.aborted) this.onChange(new Map(this.states));
  }
}
