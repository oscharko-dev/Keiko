// The visible line of a <details>: the design system's chevron before the text
// (design-system/workspace.html, class c-disclosure), never the browser's own triangle.
import type { ReactNode } from "react";
import { Icons } from "../../Icons";
import styles from "./DisclosureSummary.module.css";

const ChevronIcon = Icons.chevronR;

export function DisclosureSummary({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <summary className={styles.cmpSummary}>
      <span className={styles.cmpChevron} aria-hidden="true">
        <ChevronIcon size={14} />
      </span>
      {children}
    </summary>
  );
}
