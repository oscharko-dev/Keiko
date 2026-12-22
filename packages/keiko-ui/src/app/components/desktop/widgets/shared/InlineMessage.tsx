"use client";

import { useId, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Icons } from "../../Icons";
import styles from "./InlineMessage.module.css";

const CloseIcon = Icons.close;

interface InlineMessageClose {
  readonly label: string;
  readonly onClose: () => void;
}

interface InlineMessageProps extends Omit<
  ComponentPropsWithoutRef<"section">,
  "title" | "className"
> {
  readonly title: string;
  readonly body?: ReactNode;
  readonly icon: ReactNode;
  /**
   * The level, from the state (design-system/messages.html#mapping): "warn" waits on the person,
   * "danger" failed, "info" is worth knowing, "hint" is something not set up yet.
   */
  readonly tone?: "hint" | "info" | "warn" | "danger";
  readonly actions?: ReactNode;
  /** `.c-msg--compact`: inside a window, where width is scarce. */
  readonly compact?: boolean;
  /** Announces the title and the body politely, without the controls beside them. */
  readonly announce?: boolean;
  /** Only a notice the person may close has one (design-system/messages.html#notices). */
  readonly close?: InlineMessageClose | undefined;
}

function MessageWords({
  titleId,
  title,
  body,
  announce,
}: Pick<InlineMessageProps, "title" | "body" | "announce"> & {
  readonly titleId: string;
}): ReactNode {
  // An <output> holds phrasing content only, so its lines are spans there.
  const Line = announce === true ? "span" : "p";
  const words = (
    <>
      <Line id={titleId} className={styles.cmpTitle}>
        {title}
      </Line>
      {body != null ? <Line className={styles.cmpText}>{body}</Line> : null}
    </>
  );
  return announce === true ? <output className={styles.cmpWords}>{words}</output> : words;
}

/** The inline message in design-system/messages.html. Its tone is on the mark; the card stays neutral. */
export function InlineMessage({
  title,
  body,
  icon,
  tone = "hint",
  actions,
  compact = false,
  announce = false,
  close,
  children,
  ...attributes
}: Readonly<InlineMessageProps>): ReactNode {
  const titleId = useId();
  return (
    <section
      {...attributes}
      className={styles.cmpMessage}
      data-tone={tone}
      data-compact={compact || undefined}
      aria-labelledby={titleId}
    >
      <span className={styles.cmpIcon} aria-hidden="true">
        {icon}
      </span>
      <div className={styles.cmpBody}>
        <MessageWords titleId={titleId} title={title} body={body} announce={announce} />
        {actions != null ? <div className={styles.cmpActions}>{actions}</div> : null}
        {children}
      </div>
      {close === undefined ? null : (
        <button
          type="button"
          className={styles.cmpClose}
          aria-label={close.label}
          title={close.label}
          onClick={close.onClose}
        >
          <CloseIcon size={16} />
        </button>
      )}
    </section>
  );
}
