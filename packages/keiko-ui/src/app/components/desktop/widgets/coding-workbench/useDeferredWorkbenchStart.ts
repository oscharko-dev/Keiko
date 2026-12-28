import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import type { DraftJoinHold } from "./useSentDraftHold";

export type StartAdmission = "waiting" | "ready" | "blocked";

interface DeferredStart {
  readonly pending: boolean;
  readonly cancelled: boolean;
  readonly defer: (selection: string, draft: DraftJoinHold | undefined) => void;
  readonly cancel: () => void;
  readonly resetNotice: () => void;
}

interface DeferredRequest {
  readonly selection: string;
  readonly binding: string | undefined;
  readonly correlationId: string;
  readonly draft: DraftJoinHold | undefined;
}

function cancelRequest(held: DeferredRequest): void {
  held.draft?.release(held.correlationId);
  reportCodingWorkbenchInteraction({ interaction: "start-cancelled" }, held.correlationId);
}

function holdRequest(
  selection: string,
  binding: string | undefined,
  draft: DraftJoinHold | undefined,
): DeferredRequest {
  const correlationId = newClientCorrelationId();
  draft?.hold(correlationId);
  return { selection, binding, correlationId, draft };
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
      if (held !== null) cancelRequest(held);
    },
    [request],
  );
}

function deferredStartControls(
  request: RefObject<DeferredRequest | null>,
  binding: string | undefined,
  setNotice: (notice: "pending" | "cancelled") => void,
): Pick<DeferredStart, "cancel" | "defer"> {
  return {
    cancel: (): void => {
      const held = request.current;
      if (held === null) return;
      request.current = null;
      setNotice("cancelled");
      cancelRequest(held);
    },
    defer: (atPress, draft): void => {
      if (request.current !== null) return;
      const held = holdRequest(atPress, binding, draft);
      request.current = held;
      setNotice("pending");
      reportCodingWorkbenchInteraction({ interaction: "start-deferred" }, held.correlationId);
    },
  };
}

/** One press waiting for reads in this composer. A changed draft or selection invalidates it. */
export function useDeferredWorkbenchStart(
  selection: string,
  binding: string | undefined,
  admission: StartAdmission,
  matchesDraft: () => boolean,
  dispatch: () => void,
  onBlocked: () => void,
): DeferredStart {
  const request = useRef<DeferredRequest | null>(null);
  const [notice, setNotice] = useState<"idle" | "pending" | "cancelled">("idle");
  const { cancel, defer } = deferredStartControls(request, binding, setNotice);
  const settle = useEffectEvent((): void => {
    const held = request.current;
    if (held === null) return;
    if (
      held.selection !== selection ||
      (held.binding !== undefined && held.binding !== binding) ||
      !matchesDraft()
    ) {
      cancel();
      return;
    }
    if (admission === "waiting") {
      if (held.binding === undefined && binding !== undefined)
        request.current = { ...held, binding };
      return;
    }
    if (admission === "blocked") {
      cancel();
      onBlocked();
      return;
    }
    request.current = null;
    setNotice("idle");
    dispatchRequest(held, dispatch);
  });
  useEffect(() => settle(), [selection, binding, admission, notice]);
  useCancelRequestOnUnmount(request);
  return {
    pending: notice === "pending",
    cancelled: notice === "cancelled",
    defer,
    cancel,
    resetNotice: (): void => setNotice("idle"),
  };
}
