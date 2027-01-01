import type { ReactNode } from "react";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import styles from "./connectors.module.css";

const GLYPH = { info: Icons.info, hint: Icons.plug, warn: Icons.alert, danger: Icons.error };
const AlertIcon = Icons.alert;

/** A card or form outcome. Repeated verification guidance has its own live region. */
export function ConnectorMessage({
  tone,
  children,
  details,
  announce = false,
  urgent = false,
  hiddenFromReader,
  testId,
  subject,
}: {
  readonly tone: keyof typeof GLYPH;
  readonly children: string;
  readonly details?: ReactNode;
  readonly announce?: boolean;
  readonly urgent?: boolean;
  readonly hiddenFromReader?: boolean;
  readonly testId?: string;
  /** What the message is about, where the same words can stand on several cards. */
  readonly subject?: string;
}): ReactNode {
  const Mark = GLYPH[tone];
  const spoken = tone === "danger" || urgent ? "now" : announce;
  return (
    <InlineMessage
      compact
      tone={tone}
      title={children}
      icon={<Mark />}
      announce={hiddenFromReader ? false : spoken}
      spokenSubject={subject}
      aria-hidden={hiddenFromReader}
      aria-label={subject === undefined ? undefined : `${subject}: ${children}`}
      data-testid={testId}
    >
      {details}
    </InlineMessage>
  );
}

/** One slot directly under the input. A correction replaces its resting hint. */
export function FieldMessage({
  id,
  error,
  hint,
}: {
  readonly id: string;
  readonly error?: string | undefined;
  readonly hint?: string | undefined;
}): ReactNode {
  if (error === undefined && hint === undefined) return null;
  return (
    <span
      id={id}
      className={styles.cmpFieldMessage}
      role={error === undefined ? undefined : "alert"}
      data-tone={error === undefined ? "hint" : "warn"}
    >
      {error === undefined ? null : <AlertIcon size={15} />}
      {error ?? hint}
    </span>
  );
}
