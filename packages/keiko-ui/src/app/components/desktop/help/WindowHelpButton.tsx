"use client";

import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import { HelpTooltip } from "./HelpTooltip";
import type { HelpTopic } from "./helpTopics";
import styles from "./WindowHelp.module.css";

const HelpIcon = Icons.help;

export interface WindowHelpButtonProps {
  readonly topic: HelpTopic;
  readonly windowTitle: string;
  readonly onOpen: (topic: HelpTopic) => void;
}

/**
 * The help button (a question mark) that sits inside a window, directly under its close button. Hover or keyboard
 * focus shows a short explanation of the window; a click opens the full guide in the Help window.
 * Escape hides the explanation until the pointer or focus leaves (WCAG 1.4.13 dismissible).
 */
export function WindowHelpButton({ topic, windowTitle, onOpen }: WindowHelpButtonProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const tooltipId = useId();
  const [dismissed, setDismissed] = useState(false);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== "Escape" || dismissed) return;
    event.stopPropagation();
    setDismissed(true);
  };
  return (
    <div
      className={styles.cmpAnchor}
      data-window-help
      data-dismissed={dismissed ? "true" : undefined}
    >
      <button
        type="button"
        className={styles.cmpButton}
        aria-label={t("help.button.aria", { label: windowTitle })}
        aria-describedby={tooltipId}
        onPointerDown={(event) => {
          event.stopPropagation();
        }}
        onPointerLeave={() => {
          setDismissed(false);
        }}
        onBlur={() => {
          setDismissed(false);
        }}
        onKeyDown={onKeyDown}
        onClick={() => {
          onOpen(topic);
        }}
      >
        <HelpIcon size={17} />
      </button>
      <HelpTooltip id={tooltipId} topic={topic} windowTitle={windowTitle} />
    </div>
  );
}
