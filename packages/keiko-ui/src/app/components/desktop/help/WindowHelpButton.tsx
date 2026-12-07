"use client";

import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslate } from "@/lib/i18n";
import { Icons } from "../Icons";
import { HELP_CONTENT, type HelpTopic } from "./helpTopics";
import styles from "./WindowHelp.module.css";

const HelpIcon = Icons.help;
const CheckIcon = Icons.check;

interface WindowHelpButtonProps {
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
  const t = useTranslate();
  const tooltipId = useId();
  const [dismissed, setDismissed] = useState(false);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== "Escape" || dismissed) return;
    event.stopPropagation();
    setDismissed(true);
  };
  return (
    <div className={styles.cmpAnchor} data-dismissed={dismissed ? "true" : undefined}>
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

interface HelpTooltipProps {
  readonly id: string;
  readonly topic: HelpTopic;
  readonly windowTitle: string;
}

function HelpTooltip({ id, topic, windowTitle }: HelpTooltipProps): ReactNode {
  const t = useTranslate();
  const content = HELP_CONTENT[topic];
  return (
    <div id={id} role="tooltip" className={styles.cmpTooltip}>
      <div className={styles.cmpEyebrow}>{t("help.tooltip.eyebrow", { label: windowTitle })}</div>
      <div className={styles.cmpHeading}>{t("help.tooltip.heading")}</div>
      <p className={styles.cmpSummary}>{t(content.summaryKey)}</p>
      <ul className={styles.cmpPoints}>
        {content.pointKeys.map((key) => (
          <li key={key}>
            <CheckIcon size={14} />
            <span>{t(key)}</span>
          </li>
        ))}
      </ul>
      <div className={styles.cmpFooter}>
        <span>{t("help.tooltip.open")}</span>
        <kbd className={styles.cmpKbd}>F1</kbd>
      </div>
    </div>
  );
}
