"use client";

import { useId, type ComponentPropsWithoutRef, type ReactNode } from "react";
import styles from "./InlineMessage.module.css";

interface InlineMessageProps extends Omit<
  ComponentPropsWithoutRef<"section">,
  "title" | "className"
> {
  readonly title: string;
  readonly body?: ReactNode;
  readonly icon: ReactNode;
  readonly tone?: "hint" | "warn" | "danger";
  readonly actions?: ReactNode;
}

/** The inline message in design-system/messages.html. Its tone is on the mark; the card stays neutral. */
export function InlineMessage({
  title,
  body,
  icon,
  tone = "hint",
  actions,
  children,
  ...attributes
}: Readonly<InlineMessageProps>): ReactNode {
  const titleId = useId();
  return (
    <section
      {...attributes}
      className={styles.cmpMessage}
      data-tone={tone}
      aria-labelledby={titleId}
    >
      <span className={styles.cmpIcon} aria-hidden="true">
        {icon}
      </span>
      <div className={styles.cmpBody}>
        <p id={titleId} className={styles.cmpTitle}>
          {title}
        </p>
        {body != null ? <p className={styles.cmpText}>{body}</p> : null}
        {actions != null ? <div className={styles.cmpActions}>{actions}</div> : null}
        {children}
      </div>
    </section>
  );
}
