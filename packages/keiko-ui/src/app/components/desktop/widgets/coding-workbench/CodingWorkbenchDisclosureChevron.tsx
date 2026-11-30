import type { ReactNode } from "react";

import { Icons } from "../../Icons";
import styles from "./CodingWorkbenchWindow.module.css";

const Chevron = Icons.chevron;

/**
 * The one disclosure mark of the Coding Workbench (#4586): the design system's chevron, turned when
 * its `<details>` opens or its toggle is expanded. It replaces the browser's triangle and drawn marks,
 * so every row that opens reads the same.
 */
export function DisclosureChevron(): ReactNode {
  return (
    <span className={styles.cmpDisclosureChevron} aria-hidden="true">
      <Chevron size={14} />
    </span>
  );
}
