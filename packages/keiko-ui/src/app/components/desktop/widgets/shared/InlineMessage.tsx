"use client";

import { useId, type ComponentPropsWithoutRef, type ReactNode, type Ref } from "react";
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
  /** The whole message, for a caller that scrolls it into sight. */
  readonly ref?: Ref<HTMLElement> | undefined;
  readonly title: string;
  readonly body?: ReactNode;
  readonly icon: ReactNode;
  /**
   * The level, from the state (design-system/messages.html#mapping): "warn" waits on the person,
   * "danger" failed, "info" is worth knowing, "hint" is something not set up yet,
   * "ok" succeeded.
   */
  readonly tone?: "hint" | "info" | "ok" | "warn" | "danger";
  readonly actions?: ReactNode;
  /** `.c-msg--compact`: inside a window, where width is scarce. */
  readonly compact?: boolean;
  /**
   * Announces the title and the body, without the controls beside them: `true` politely, `"now"` at
   * once, for a failure the person just met.
   */
  readonly announce?: boolean | "now";
  /**
   * Whose message it is, said before the title when it is announced. An announcement reads the words
   * alone, so where the same ones can stand on several cards the name goes with them. A title that
   * heads a panel keeps its own name and takes none.
   */
  readonly spokenSubject?: string | undefined;
  /** Only a notice the person may close has one (design-system/messages.html#notices). */
  readonly close?: InlineMessageClose | undefined;
  /**
   * The title heads a panel: a level-2 heading that can take the focus back. Never with
   * `announce={true}`: its <output> takes no heading.
   */
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
}

function MessageWords({
  titleId,
  title,
  body,
  announce,
  headingRef,
  spokenSubject,
}: Pick<InlineMessageProps, "title" | "body" | "announce" | "headingRef" | "spokenSubject"> & {
  readonly titleId: string;
}): ReactNode {
  // An <output> holds phrasing content only, so its lines are spans there.
  const Line = announce === true ? "span" : "p";
  const words = (
    <>
      {headingRef === undefined ? (
        <Line id={titleId} className={styles.cmpTitle}>
          {spokenSubject === undefined || announce === false ? null : (
            <span className="sr-only">{spokenSubject}: </span>
          )}
          {title}
        </Line>
      ) : (
        <h2 id={titleId} ref={headingRef} tabIndex={-1} className={styles.cmpTitle}>
          {title}
        </h2>
      )}
      {body != null ? <Line className={styles.cmpText}>{body}</Line> : null}
    </>
  );
  if (announce === "now") return <div role="alert">{words}</div>;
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
  spokenSubject,
  close,
  headingRef,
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
      // A caller that names the landmark itself keeps its name.
      aria-labelledby={attributes["aria-label"] === undefined ? titleId : undefined}
    >
      <span className={styles.cmpIcon} aria-hidden="true">
        {icon}
      </span>
      <div className={styles.cmpBody}>
        <MessageWords {...{ titleId, title, body, announce, headingRef, spokenSubject }} />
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
