"use client";

import { useEffect, type ReactNode } from "react";

import { useOptionalAnnouncer } from "./context/AnnouncerContext";
import { Icons } from "./Icons";
import { Button } from "./widgets/shared/Button";
import styles from "./SetupHint.module.css";

// Issue #4848: the one calm hint for a first-run setup step, shared by Chat and the Coding Workbench.
// It names what to do next and offers the direct action. The title and sentence are announced
// politely, never as an alert, through the shell's always-mounted live region: a region that mounts
// together with its text is not announced by every screen reader. A real failure keeps the surface's own alert (`lib/setup-condition.ts`).

export interface SetupHintAction {
  /** Stable step name for hints offering several actions, independent of the current language. */
  readonly step?: string;
  readonly label: string;
  readonly onSelect: () => void;
  readonly primary?: boolean;
  readonly testId?: string;
}

const MARKS = {
  model: Icons.cube,
  repository: Icons.folder,
} as const;

function useAnnouncedStep(title: string, body: string): void {
  const { announce } = useOptionalAnnouncer();
  useEffect(() => {
    announce(`${title}. ${body}`);
  }, [announce, title, body]);
}

interface SetupHintProps {
  readonly id?: string;
  readonly mark: keyof typeof MARKS;
  readonly title: string;
  readonly body: string;
  readonly actions: readonly SetupHintAction[];
  readonly testId?: string;
  /** True where the surrounding layout already insets its content (Chat's notice row). */
  readonly flush?: boolean;
}

export function SetupHint({
  id,
  mark,
  title,
  body,
  actions,
  testId,
  flush = false,
}: SetupHintProps): ReactNode {
  useAnnouncedStep(title, body);
  const Mark = MARKS[mark];
  return (
    <div
      className={`${styles.cmpSetupHint ?? ""} ${flush ? (styles.cmpSetupHintFlush ?? "") : ""}`}
      data-testid={testId ?? "setup-hint"}
    >
      <span className={styles.cmpSetupHintMark} aria-hidden="true">
        <Mark size={16} />
      </span>
      <div id={id} className={styles.cmpSetupHintText}>
        <p className={styles.cmpSetupHintTitle}>{title}</p>
        <p className={styles.cmpSetupHintBody}>{body}</p>
      </div>
      {actions.length > 0 ? (
        <div className={styles.cmpSetupHintActions}>
          {actions.map((action) => (
            <Button
              key={
                action.step ?? action.testId ?? (action.primary === true ? "primary" : "secondary")
              }
              variant={action.primary === true ? "primary" : "default"}
              className={styles.cmpSetupHintButton}
              data-testid={action.testId}
              onClick={action.onSelect}
            >
              {action.label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
