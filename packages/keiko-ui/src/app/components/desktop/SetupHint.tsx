"use client";

import type { ReactNode } from "react";

import { Icons } from "./Icons";
import styles from "./SetupHint.module.css";

// Issue #4848: the one calm hint for a first-run setup step, shared by Chat and the Coding Workbench.
// It names what to do next and offers the direct action. The title and sentence are a polite status,
// never an alert; a real failure keeps the surface's own alert (`lib/setup-condition.ts`).

export interface SetupHintAction {
  readonly label: string;
  readonly onSelect: () => void;
  readonly primary?: boolean;
  readonly testId?: string;
}

const MARKS = {
  model: Icons.cube,
  repository: Icons.folder,
} as const;

export function SetupHint({
  id,
  mark,
  title,
  body,
  actions,
  testId,
  flush = false,
}: {
  readonly id?: string;
  readonly mark: keyof typeof MARKS;
  readonly title: string;
  readonly body: string;
  readonly actions: readonly SetupHintAction[];
  readonly testId?: string;
  /** True where the surrounding layout already insets its content (Chat's notice row). */
  readonly flush?: boolean;
}): ReactNode {
  const Mark = MARKS[mark];
  return (
    <div
      className={`${styles.cmpSetupHint ?? ""} ${flush ? (styles.cmpSetupHintFlush ?? "") : ""}`}
      data-testid={testId ?? "setup-hint"}
    >
      <span className={styles.cmpSetupHintMark} aria-hidden="true">
        <Mark size={16} />
      </span>
      <div id={id} className={styles.cmpSetupHintText} role="status" aria-live="polite">
        <p className={styles.cmpSetupHintTitle}>{title}</p>
        <p className={styles.cmpSetupHintBody}>{body}</p>
      </div>
      {actions.length > 0 ? (
        <div className={styles.cmpSetupHintActions}>
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className={`${styles.cmpSetupHintButton ?? ""} ${
                action.primary === true ? (styles.cmpSetupHintButtonPrimary ?? "") : ""
              }`}
              data-testid={action.testId}
              onClick={action.onSelect}
            >
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
