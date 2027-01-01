"use client";

import { useId, useLayoutEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLocalKnowledgeTranslate as useTranslate } from "@/app/local-knowledge/local-knowledge-i18n";
import { Icons } from "./Icons";
import { useContextDisclosure } from "./useContextDisclosure";
import menu from "./ConnectorsMenu.module.css";
import styles from "./ChatScopeNotice.module.css";

const ChevronIcon = Icons.chevron;

export interface SourceListProps {
  readonly count: number;
  readonly names: readonly {
    readonly name: string;
    readonly key: string;
    readonly title?: string | undefined;
  }[];
  readonly checking: boolean;
  readonly failed: boolean;
  readonly unavailable: number;
  readonly children: ReactNode;
}

function useSourceFocus(disclosure: ReturnType<typeof useContextDisclosure>): void {
  useLayoutEffect(() => {
    const trigger = disclosure.trigger.current;
    const panel = disclosure.panel.current;
    return (): void => {
      if (panel?.contains(document.activeElement))
        trigger
          ?.closest(".chat-scope-header")
          ?.querySelector<HTMLElement>('[role="combobox"]')
          ?.focus();
    };
  }, [disclosure.open, disclosure.trigger, disclosure.panel]);
}

export function ChatSourceList({
  count,
  names,
  checking,
  failed,
  unavailable,
  children,
}: SourceListProps): ReactNode {
  const t = useTranslate();
  const id = useId();
  const disclosure = useContextDisclosure();
  useSourceFocus(disclosure);
  if (count === 0 || typeof document === "undefined") return children;
  const label =
    count === 1
      ? t("localKnowledge.sources.count.one")
      : t("localKnowledge.sources.count", { count });
  let state = t(checking ? "localKnowledge.sources.checking" : "localKnowledge.sources.connected");
  if (unavailable > 0) state = t("localKnowledge.sources.unavailable", { count: unavailable });
  if (failed) state = t("localKnowledge.sources.failed");
  return (
    <>
      <SourceTrigger
        countLabel={label}
        names={names}
        state={state}
        disclosure={disclosure}
        id={id}
      />
      {createPortal(
        <section
          hidden={!disclosure.open}
          data-source-list={id}
          className={`${menu.cmpPanel} ${styles.cmpList} chat-scope-header`}
          ref={disclosure.panel}
          id={id}
          style={disclosure.position}
          aria-label={label}
        >
          <span>
            {label} · {state}
          </span>
          {children}
        </section>,
        document.body,
      )}
    </>
  );
}

function SourceTrigger({
  countLabel: label,
  names,
  state,
  disclosure,
  id,
}: {
  readonly countLabel: string;
  readonly names: SourceListProps["names"];
  readonly state: string;
  readonly disclosure: ReturnType<typeof useContextDisclosure>;
  readonly id: string;
}): ReactNode {
  return (
    <>
      <span
        data-testid="connected-sources-summary"
        className="sr-only"
        role="status"
        aria-live="polite"
      >
        {[label, ...names.map((entry) => entry.name), state].join(" · ")}
      </span>
      <button
        type="button"
        ref={disclosure.trigger}
        className={`${menu.cmpTrigger} ${styles.cmpSources}`}
        aria-label={[label, ...names.map((entry) => entry.name), state].join(" · ")}
        aria-expanded={disclosure.open}
        data-source-trigger={id}
        aria-controls={disclosure.open ? id : undefined}
        onClick={disclosure.toggle}
      >
        <span>{label}</span>
        {names.map(({ name, key, title }) => (
          <span key={key} title={title ?? name} className={styles.cmpSourceName}>
            {name}
          </span>
        ))}
        <span className={styles.cmpSourceState}>{state}</span>
        <ChevronIcon size={12} />
      </button>
    </>
  );
}
