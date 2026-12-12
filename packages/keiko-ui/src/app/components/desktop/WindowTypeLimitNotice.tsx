"use client";

// Owner decision 2026-12-12: at most five Chat windows and five Coding Workbenches are open at
// once. When a sixth is requested this notice says what happened, lists the open windows of that
// type and offers the direct way out: show one, or (for Chat, whose conversations stay in Chat
// history) close one and open the requested window in its place. The refusal and how the person
// resolved it are recorded body-free as a client stage (`chat window limit` /
// `workbench window limit`): no title, id or content leaves the page.

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { CLIENT_STAGE_DURATION_MS_MAX } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { ClientNavigationOutcome } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import styles from "./WindowTypeLimitNotice.module.css";
import {
  localizedWindowInstanceTitle,
  localizedWindowTitle,
  type WindowType,
} from "./windows/WindowsRegistry";
import { subText } from "./windows/connectionUtils";
import type { AppWindow } from "./windows/types";

/** The window types that carry their own open-window limit and therefore this notice. */
export type LimitedWindowType = Extract<WindowType, "chat" | "coding">;

export function isLimitedWindowType(type: WindowType): type is LimitedWindowType {
  return type === "chat" || type === "coding";
}

/** Only Chat offers "close and open new": a closed chat stays in Chat history, a run may not. */
function replaceable(type: LimitedWindowType): boolean {
  return type === "chat";
}

const STAGE = {
  chat: "chat window limit",
  coding: "workbench window limit",
} as const satisfies Record<LimitedWindowType, string>;

interface RefusedRequest {
  readonly type: LimitedWindowType;
  readonly limit: number;
  readonly cfg: AppWindow["cfg"] | undefined;
  readonly correlationId: string;
  readonly ordinal: number;
  readonly startedAt: number;
}

export interface WindowTypeLimitNoticeApi {
  readonly add: (type: WindowType, cfg?: AppWindow["cfg"]) => string | null;
  readonly close: (id: string) => void;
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
      setPendingReplace({ request: current, closedId: id });
      api.close(id);
    },
    [api, refusedRef],
  );
  useEffect(() => {
    if (pendingReplace === null || api === null || wins === null) return;
    if (wins.some((win) => win.id === pendingReplace.closedId)) return;
    setPendingReplace(null);
    const { request } = pendingReplace;
    const createdId = api.add(request.type, request.cfg);
    if (refusedRef.current === request) settle(createdId === null ? "failed" : "applied");
  }, [api, pendingReplace, refusedRef, settle, wins]);
  const dismiss = useCallback((): void => {
    settle("cancelled");
  }, [settle]);
  return { refused, report, show, replace, dismiss };
}

interface LimitedWindowRow {
  readonly id: string;
  readonly title: string;
}

// A Workbench is named by its number (its repository, when it shows one, follows in the row's
// own title); a chat by its title, or by its place in the list while it has none.
function limitedWindowTitle(
  t: I18nTranslate,
  win: AppWindow,
  typeTitle: string,
  index: number,
): string {
  const sub = subText(win.type, win.cfg);
  if (win.type === "coding") {
    const title = localizedWindowInstanceTitle(t, win);
    return sub === null ? title : `${title}: ${sub}`;
  }
  return sub ?? t("workspace.typeLimit.untitled", { type: typeTitle, index: index + 1 });
}

function limitedWindowRows(
  t: I18nTranslate,
  wins: readonly AppWindow[],
  type: LimitedWindowType,
): readonly LimitedWindowRow[] {
  const typeTitle = localizedWindowTitle(t, type);
  return wins
    .filter((win) => win.type === type)
    .map((win, index) => ({
      id: win.id,
      title: limitedWindowTitle(t, win, typeTitle, index),
    }));
}

function noticeCopy(
  t: I18nTranslate,
  type: LimitedWindowType,
  limit: number,
): { readonly title: string; readonly body: string } {
  return type === "chat"
    ? {
        title: t("workspace.typeLimit.chat.title", { limit }),
        body: t("workspace.typeLimit.chat.body", { limit }),
      }
    : {
        title: t("workspace.typeLimit.coding.title", { limit }),
        body: t("workspace.typeLimit.coding.body", { limit }),
      };
}

export interface WindowTypeLimitNoticeProps {
  readonly state: WindowTypeLimitNoticeState;
  readonly wins: readonly AppWindow[] | null;
}

function LimitedWindowItem({
  row,
  canReplace,
  actionRef,
  state,
  onKeyDown,
}: {
  readonly row: LimitedWindowRow;
  readonly canReplace: boolean;
  readonly actionRef: RefObject<HTMLButtonElement | null> | undefined;
  readonly state: WindowTypeLimitNoticeState;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <li className={styles["cmp-type-limit-row"]}>
      <span className={styles["cmp-type-limit-name"]} title={row.title}>
        {row.title}
      </span>
      <button
        ref={actionRef}
        type="button"
        className="dlg-btn"
        aria-label={t("workspace.typeLimit.showNamed", { title: row.title })}
        onClick={() => state.show(row.id)}
        onKeyDown={onKeyDown}
      >
        {t("workspace.typeLimit.show")}
      </button>
      {canReplace ? (
        <button
          type="button"
          className="dlg-btn dlg-primary"
          aria-label={t("workspace.typeLimit.replaceNamed", { title: row.title })}
          onClick={() => state.replace(row.id)}
          onKeyDown={onKeyDown}
        >
          {t("workspace.typeLimit.replace")}
        </button>
      ) : null}
    </li>
  );
}

/**
 * Shown above the workspace when a limited window type is full. Focus moves to its first action
 * when it opens, so a keyboard or screen-reader user lands on the way out; Escape on any of its
 * actions dismisses it, and focus returns to where the person was.
 */
export function WindowTypeLimitNotice({ state, wins }: WindowTypeLimitNoticeProps): ReactNode {
  const t = useTranslate();
  const firstActionRef = useRef<HTMLButtonElement | null>(null);
  const { refused, dismiss } = state;
  const rows = useMemo(
    () => (refused === null || wins === null ? [] : limitedWindowRows(t, wins, refused.type)),
    [refused, t, wins],
  );
  useEffect(() => {
    if (refused === null) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    firstActionRef.current?.focus();
    // Focus goes back where the person was, unless an action already moved it to a window.
    return (): void => {
      const lost = document.activeElement === null || document.activeElement === document.body;
      if (lost && opener?.isConnected === true) opener.focus();
    };
  }, [refused]);
  const dismissOnEscape = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      dismiss();
    },
    [dismiss],
  );
  if (refused === null) return null;
  return (
    <LimitNoticeFrame refused={refused}>
      <ul className={styles["cmp-type-limit-list"]} aria-label={t("workspace.typeLimit.list")}>
        {rows.map((row, index) => (
          <LimitedWindowItem
            key={row.id}
            row={row}
            canReplace={replaceable(refused.type)}
            actionRef={index === 0 ? firstActionRef : undefined}
            state={state}
            onKeyDown={dismissOnEscape}
          />
        ))}
      </ul>
      <div className={styles["cmp-type-limit-actions"]}>
        <button type="button" className="dlg-btn" onClick={dismiss} onKeyDown={dismissOnEscape}>
          {t("workspace.typeLimit.dismiss")}
        </button>
      </div>
    </LimitNoticeFrame>
  );
}

function LimitNoticeFrame({
  refused,
  children,
}: {
  readonly refused: RefusedRequest;
  readonly children: ReactNode;
}): ReactNode {
  const t = useTranslate();
  const titleId = useId();
  const bodyId = useId();
  const copy = noticeCopy(t, refused.type, refused.limit);
  return (
    <section
      className={styles["cmp-type-limit"]}
      role="alert"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      data-testid="window-type-limit-notice"
      data-window-type={refused.type}
    >
      <h2 id={titleId} className={styles["cmp-type-limit-title"]}>
        {copy.title}
      </h2>
      <p id={bodyId} className={styles["cmp-type-limit-body"]}>
        {copy.body}
      </p>
      {children}
    </section>
  );
}
