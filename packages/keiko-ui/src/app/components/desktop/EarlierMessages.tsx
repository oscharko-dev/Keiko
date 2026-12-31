"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import { useOptionalAnnouncer } from "./context/AnnouncerContext";
import { conversationTurnSpacerStyle } from "./conversationTurnWindow";
import styles from "./EarlierMessages.module.css";
import { Button } from "./widgets/shared/Button";

/** Reads the page before the first loaded message; `beforeInsert` runs right before it is shown. */
export type LoadEarlierMessages = (beforeInsert?: () => void) => Promise<void>;

function handFocusToTranscript(button: HTMLButtonElement | null): void {
  if (button !== null && button === document.activeElement)
    button.closest<HTMLElement>('[role="log"]')?.focus({ preventScroll: true });
}

/**
 * The top of a conversation that goes back further than its loaded rows. The button stays usable by
 * keyboard while it works. The rows being read stay in view, so the button leaves it with the rows
 * inserted under it: it hands the focus to the transcript. The arrival is spoken, since it is only
 * seen otherwise.
 */
export function EarlierMessages({
  load,
  beforeInsert,
}: {
  readonly load: LoadEarlierMessages;
  readonly beforeInsert: () => void;
}): ReactNode {
  const t = useTranslate();
  const { announce } = useOptionalAnnouncer();
  const [loading, setLoading] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  // A layout effect: its cleanup still sees the button in the document and holding the focus.
  useLayoutEffect(() => {
    mounted.current = true;
    const element = button.current;
    return (): void => {
      mounted.current = false;
      handFocusToTranscript(element);
    };
  }, []);
  const onClick = async (): Promise<void> => {
    if (loading) return;
    setLoading(true);
    await load(() => {
      beforeInsert();
      handFocusToTranscript(button.current);
      announce(t("chat.earlier.loaded"));
    });
    if (mounted.current) setLoading(false);
  };
  return (
    <div className={styles.cmpEarlierMessages}>
      <Button
        ref={button}
        size="sm"
        aria-disabled={loading}
        onClick={() => {
          void onClick();
        }}
      >
        {t(loading ? "chat.earlier.loading" : "chat.earlier.show")}
      </Button>
    </div>
  );
}

/**
 * Stands for turns that are loaded but not rendered. It renders them as soon as the reader scrolls
 * near it, so a long transcript never ends in a blank area.
 */
export function HiddenTurns({
  position,
  count,
  onReach,
}: {
  readonly position: "before" | "after";
  readonly count: number;
  readonly onReach: (position: "before" | "after") => void;
}): ReactNode {
  const spacer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = spacer.current;
    if (element === null || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onReach(position);
      },
      { root: element.closest('[role="log"]'), rootMargin: "400px 0px" },
    );
    observer.observe(element);
    return (): void => {
      observer.disconnect();
    };
  }, [onReach, position]);
  return (
    <div
      ref={spacer}
      className="chat-turn-spacer"
      aria-hidden="true"
      data-position={position}
      data-hidden-turns={count}
      style={conversationTurnSpacerStyle(count)}
    />
  );
}
