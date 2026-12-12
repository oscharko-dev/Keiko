"use client";

// Owner decision 2026-12-12: at most five Chat windows and five Coding Workbenches are open at
// once. When a sixth is requested this notice says what happened, lists the open windows of that
// type and offers the direct way out: show one, or (for Chat, whose conversations stay in Chat
// history) close one and open the requested window in its place. The refusal and how the person
// resolved it are recorded body-free as a client stage (`chat window limit` /
// `workbench window limit`): no title, id or content leaves the page.

import { useCallback, useEffect, useRef, useState } from "react";
import { CLIENT_STAGE_DURATION_MS_MAX } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { ClientNavigationOutcome } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { WindowType } from "./windows/WindowsRegistry";
import type { AppWindow } from "./windows/types";

/** The window types that carry their own open-window limit and therefore this notice. */
export type LimitedWindowType = Extract<WindowType, "chat" | "coding">;

function isLimitedWindowType(type: WindowType): type is LimitedWindowType {
  return type === "chat" || type === "coding";
}

/** Only Chat offers "close and open new": a closed chat stays in Chat history, a run may not. */
export function replaceable(type: LimitedWindowType): boolean {
  return type === "chat";
}

const STAGE = {
  chat: "chat window limit",
  coding: "workbench window limit",
} as const satisfies Record<LimitedWindowType, string>;

export interface RefusedRequest {
  readonly type: LimitedWindowType;
  readonly limit: number;
  readonly cfg: AppWindow["cfg"] | undefined;
  readonly correlationId: string;
  readonly ordinal: number;
  readonly startedAt: number;
}

export interface WindowTypeLimitNoticeApi {
  readonly add: (type: WindowType, cfg?: AppWindow["cfg"]) => string | null;
  readonly closeSettled: (id: string) => Promise<boolean>;
  readonly restore: (id: string) => void;
}

export interface WindowTypeLimitNoticeState {
  readonly refused: RefusedRequest | null;
  /** Wire this to `useWorkspace`'s `onWindowTypeLimitReached`. */
  readonly report: (type: WindowType, limit: number, cfg?: AppWindow["cfg"]) => void;
  readonly show: (id: string) => void;
  readonly replace: (id: string) => void;
  readonly dismiss: () => void;
}

function reportStage(
  request: RefusedRequest,
  phase: "started" | "settled",
  outcome?: ClientNavigationOutcome,
): void {
  const stage = STAGE[request.type];
  if (phase === "started") {
    reportClientDiagnostic(`${stage} reached.`, {
      correlationId: request.correlationId,
      stageReport: { stage, phase, ordinal: request.ordinal },
    });
    return;
  }
  reportClientDiagnostic(`${stage} settled.`, {
    correlationId: request.correlationId,
    stageReport: {
      stage,
      phase,
      ordinal: request.ordinal,
      durationMs: Math.min(
        CLIENT_STAGE_DURATION_MS_MAX,
        Math.max(0, Math.round(performance.now() - request.startedAt)),
      ),
      ...(outcome === undefined ? {} : { navigationOutcome: outcome }),
    },
  });
}

interface PendingReplace {
  readonly request: RefusedRequest;
  readonly closedId: string;
}

/** The refused request and its body-free settlement; one settlement per refusal. */
function useRefusedRequest(): {
  readonly refused: RefusedRequest | null;
  readonly refusedRef: { readonly current: RefusedRequest | null };
  readonly report: WindowTypeLimitNoticeState["report"];
  readonly settle: (outcome: ClientNavigationOutcome) => void;
} {
  const [refused, setRefused] = useState<RefusedRequest | null>(null);
  const ordinal = useRef(0);
  const refusedRef = useRef<RefusedRequest | null>(null);
  const settle = useCallback((outcome: ClientNavigationOutcome): void => {
    const current = refusedRef.current;
    if (current === null) return;
    reportStage(current, "settled", outcome);
    refusedRef.current = null;
    setRefused(null);
  }, []);
  const report = useCallback(
    (type: WindowType, limit: number, cfg?: AppWindow["cfg"]): void => {
      if (!isLimitedWindowType(type)) return;
      // A second refusal while the notice is open replaces the first: it was never resolved.
      if (refusedRef.current !== null) settle("dropped");
      ordinal.current += 1;
      const request: RefusedRequest = {
        type,
        limit,
        cfg,
        correlationId: newClientCorrelationId(),
        ordinal: ordinal.current,
        startedAt: performance.now(),
      };
      reportStage(request, "started");
      refusedRef.current = request;
      setRefused(request);
    },
    [settle],
  );
  return { refused, refusedRef, report, settle };
}

/**
 * The notice's state machine. `wins` is the live window list: once a chat the person chose to
 * replace has gone, the refused request is opened again exactly as it was asked for.
 */
export function useWindowTypeLimitNotice(
  api: WindowTypeLimitNoticeApi | null,
  wins: readonly AppWindow[] | null,
): WindowTypeLimitNoticeState {
  const { refused, refusedRef, report, settle } = useRefusedRequest();
  const [pendingReplace, setPendingReplace] = useState<PendingReplace | null>(null);
  const show = useCallback(
    (id: string): void => {
      api?.restore(id);
      settle("deferred");
    },
    [api, settle],
  );
  const replace = useCallback(
    (id: string): void => {
      const current = refusedRef.current;
      if (current === null || api === null || !replaceable(current.type)) return;
      const pending: PendingReplace = { request: current, closedId: id };
      setPendingReplace(pending);
      // A refused close (the person kept a draft, a teardown was refused) answers this choice: the
      // notice stays open for another one, and a later ordinary close of that chat opens nothing.
      const forget = (): void => {
        setPendingReplace((latest) => (latest === pending ? null : latest));
      };
      api.closeSettled(id).then((closed) => {
        if (!closed) forget();
      }, forget);
    },
    [api, refusedRef],
  );
  useEffect(() => {
    if (pendingReplace === null || api === null || wins === null) return;
    // A replacement belongs to the refusal it answered: once that was dismissed or a later refusal
    // replaced it, a close that lands afterwards (a draft or teardown may hold it) opens nothing.
    if (refusedRef.current !== pendingReplace.request) {
      setPendingReplace(null);
      return;
    }
    if (wins.some((win) => win.id === pendingReplace.closedId)) return;
    setPendingReplace(null);
    const { request } = pendingReplace;
    const createdId = api.add(request.type, request.cfg);
    settle(createdId === null ? "failed" : "applied");
  }, [api, pendingReplace, refusedRef, settle, wins]);
  const dismiss = useCallback((): void => {
    settle("cancelled");
  }, [settle]);
  return { refused, report, show, replace, dismiss };
}
