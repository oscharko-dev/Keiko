"use client";

// The notice itself (owner decision 2026-12-12), loaded only once a limit is reached: the first-load
// shell carries just the state machine in WindowTypeLimitNotice.ts (Issue #1207 initial-page budget).

import { useCallback, useEffect, useId, useMemo, useRef } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";
import styles from "./WindowTypeLimitNotice.module.css";
import {
  replaceable,
  type LimitedWindowType,
  type RefusedRequest,
  type WindowTypeLimitNoticeState,
} from "./WindowTypeLimitNotice";
import { localizedWindowInstanceTitle, localizedWindowTitle } from "./windows/WindowsRegistry";
import { subText } from "./windows/connectionUtils";
import type { AppWindow } from "./windows/types";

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

/**
 * The title counts the windows that are open now, not the limit: a layout restored after the limit
 * was lowered keeps every window it had, so more than `limit` may be open. Then the body says how
 * many must close before a new one fits.
 */
function noticeCopy(
  t: I18nTranslate,
  type: LimitedWindowType,
  limit: number,
  count: number,
): { readonly title: string; readonly body: string } {
  const close = count - limit + 1;
  if (type === "chat") {
    return {
      title: t(
        count === 1 ? "workspace.typeLimit.chat.titleOne" : "workspace.typeLimit.chat.title",
        {
          count,
        },
      ),
      body:
        close > 1
          ? t("workspace.typeLimit.chat.overBody", { limit, close })
          : t("workspace.typeLimit.chat.body", { limit }),
    };
  }
  return {
    title: t(
      count === 1 ? "workspace.typeLimit.coding.titleOne" : "workspace.typeLimit.coding.title",
      { count },
    ),
    body:
      close > 1
        ? t("workspace.typeLimit.coding.overBody", { limit, close })
        : t("workspace.typeLimit.coding.body", { limit }),
  };
}

/** One close frees a slot only while no more than `limit` windows of the type are open. */
function oneCloseFreesSlot(refused: RefusedRequest, count: number): boolean {
  return replaceable(refused.type) && count <= refused.limit;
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
          // aria-disabled keeps focus on the pressed button while its close is in flight.
          aria-disabled={state.replacing}
          onClick={() => {
            if (!state.replacing) state.replace(row.id);
          }}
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
    <LimitNoticeFrame refused={refused} count={wins === null ? refused.limit : rows.length}>
      <ul className={styles["cmp-type-limit-list"]} aria-label={t("workspace.typeLimit.list")}>
        {rows.map((row, index) => (
          <LimitedWindowItem
            key={row.id}
            row={row}
            canReplace={oneCloseFreesSlot(refused, rows.length)}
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
  count,
  children,
}: {
  readonly refused: RefusedRequest;
  readonly count: number;
  readonly children: ReactNode;
}): ReactNode {
  const t = useTranslate();
  const titleId = useId();
  const bodyId = useId();
  const copy = noticeCopy(t, refused.type, refused.limit, count);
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
