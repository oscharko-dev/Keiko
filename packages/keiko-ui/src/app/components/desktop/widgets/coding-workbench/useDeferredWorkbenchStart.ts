import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import type { ClientCodingWorkbenchStartCancelReason } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import type { DraftJoinHold } from "./useSentDraftHold";

export type StartAdmission = "waiting" | "ready" | "blocked";

/**
 * The values Keiko itself supplies while it reads: folder, branch, workspace, model, effort, mode.
 * One that was not there at the press has only arrived; it is no change.
 */
export type StartArrivals = readonly (string | undefined)[];

/** What the person has in view: the picks for the run and the task text. */
export interface StartChoice {
  readonly selection: string;
  readonly text: string;
}

interface DeferredStart {
  readonly pending: boolean;
  /** Why the waiting Start was given up; undefined while none was. */
  readonly cancelled: ClientCodingWorkbenchStartCancelReason | undefined;
  readonly defer: (choice: StartChoice, draft: DraftJoinHold | undefined) => void;
  readonly cancel: () => void;
  /** The person began to edit the task text. */
  readonly compose: () => void;
  readonly resetNotice: () => void;
}

interface DeferredRequest {
  readonly selection: string;
  /** The task text the person pressed Start on. */
  readonly text: string;
  readonly arrivals: StartArrivals;
  readonly correlationId: string;
  readonly draft: DraftJoinHold | undefined;
}

function cancelRequest(
  held: DeferredRequest,
  startCancelReason: ClientCodingWorkbenchStartCancelReason,
): void {
  held.draft?.release(held.correlationId);
  reportCodingWorkbenchInteraction(
    { interaction: "start-cancelled", startCancelReason },
    held.correlationId,
  );
}

function holdRequest(
  { selection, text }: StartChoice,
  arrivals: StartArrivals,
  draft: DraftJoinHold | undefined,
): DeferredRequest {
  const correlationId = newClientCorrelationId();
  draft?.hold(correlationId);
  return { selection, text, arrivals, correlationId, draft };
}

function dispatchRequest(held: DeferredRequest, dispatch: () => void): void {
  reportCodingWorkbenchInteraction({ interaction: "start-deferred-ready" }, held.correlationId);
  try {
    dispatch();
  } finally {
    // The submission takes its own hold synchronously before looking up an issue or sending.
    held.draft?.release(held.correlationId);
  }
}

function useCancelRequestOnUnmount(request: RefObject<DeferredRequest | null>): void {
  useEffect(
    () => (): void => {
      const held = request.current;
      request.current = null;
      if (held !== null) cancelRequest(held, "window-closed");
    },
    [request],
  );
}

type Notice = "idle" | "pending" | ClientCodingWorkbenchStartCancelReason;

function deferredStartControls(
  request: RefObject<DeferredRequest | null>,
  arrivals: StartArrivals,
  setNotice: (notice: Notice) => void,
): Pick<DeferredStart, "defer"> & {
  readonly giveUp: (reason: ClientCodingWorkbenchStartCancelReason) => void;
} {
  return {
    giveUp: (reason): void => {
      const held = request.current;
      if (held === null) return;
      request.current = null;
      setNotice(reason);
      cancelRequest(held, reason);
    },
    defer: (atPress, draft): void => {
      if (request.current !== null) return;
      const held = holdRequest(atPress, arrivals, draft);
      request.current = held;
      setNotice("pending");
      reportCodingWorkbenchInteraction({ interaction: "start-deferred" }, held.correlationId);
    },
  };
}

// While Keiko still reads, a value that is missing just now is being read again, not changed.
function arrivalsChanged(held: StartArrivals, now: StartArrivals, reading: boolean): boolean {
  return held.some(
    (value, index) => value !== undefined && value !== now[index] && !(reading && !now[index]),
  );
}

function arrivedSoFar(held: StartArrivals, now: StartArrivals): StartArrivals {
  return now.map((value, index) => held[index] ?? value);
}

function givenUpBecause(
  held: DeferredRequest,
  choice: StartChoice,
  arrivals: StartArrivals,
  admission: StartAdmission,
  draftMatches: boolean,
): ClientCodingWorkbenchStartCancelReason | undefined {
  if (!draftMatches || held.text !== choice.text) return "draft-changed";
  if (held.selection !== choice.selection) return "selection-changed";
  if (arrivalsChanged(held.arrivals, arrivals, admission === "waiting")) return "workspace-changed";
  return undefined;
}

/** One press waiting for reads in this composer. A change by the person gives it up. */
export function useDeferredWorkbenchStart(
  choice: StartChoice,
  arrivals: StartArrivals,
  admission: StartAdmission,
  matchesDraft: () => boolean,
  dispatch: () => void,
  onBlocked: () => void,
): DeferredStart {
  const request = useRef<DeferredRequest | null>(null);
  const [notice, setNotice] = useState<Notice>("idle");
  const { giveUp, defer } = deferredStartControls(request, arrivals, setNotice);
  const settle = useEffectEvent((): void => {
    const held = request.current;
    if (held === null) return;
    const reason = givenUpBecause(held, choice, arrivals, admission, matchesDraft());
    if (reason !== undefined) {
      giveUp(reason);
      return;
    }
    if (admission === "waiting") {
      request.current = { ...held, arrivals: arrivedSoFar(held.arrivals, arrivals) };
      return;
    }
    if (admission === "blocked") {
      giveUp("blocked");
      onBlocked();
      return;
    }
    request.current = null;
    setNotice("idle");
    dispatchRequest(held, dispatch);
  });
  const arrivalKey = JSON.stringify(arrivals);
  useEffect(() => settle(), [choice.selection, choice.text, arrivalKey, admission, notice]);
  useCancelRequestOnUnmount(request);
  return {
    pending: notice === "pending",
    cancelled: notice === "idle" || notice === "pending" ? undefined : notice,
    defer,
    cancel: (): void => giveUp("by-person"),
    compose: (): void => giveUp("draft-changed"),
    resetNotice: (): void => setNotice("idle"),
  };
}
