"use client";

import type { ReactNode } from "react";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import { HELP_CONTENT } from "./helpContent";
import type { HelpTopic } from "./helpTopics";
import styles from "./WindowHelp.module.css";

const CheckIcon = Icons.check;

export interface HelpTooltipProps {
  readonly id: string;
  readonly topic: HelpTopic;
  readonly windowTitle: string;
}

/** The short explanation under a window's help button, loaded after the first paint. */
export function HelpTooltip({ id, topic, windowTitle }: HelpTooltipProps): ReactNode {
  const t = useOptionalWidgetTranslate();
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
