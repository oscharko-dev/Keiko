"use client";

import type { ReactNode } from "react";
import { Icons } from "../../Icons";
import styles from "./StatusLabel.module.css";

/** The level, from the state (design-system/messages.html#mapping); "neutral" is an idle state. */
export type StatusTone = "ok" | "neutral" | "info" | "busy" | "warn" | "danger";

const STATUS_GLYPH: Readonly<Record<StatusTone, (typeof Icons)[keyof typeof Icons]>> = {
  ok: Icons.success,
  neutral: Icons.info,
  info: Icons.info,
  busy: Icons.regenerate,
  warn: Icons.alert,
  danger: Icons.error,
};

interface StatusLabelProps {
  readonly tone: StatusTone;
  readonly children: ReactNode;
  /** The machine-readable state behind the words, for a check that must not read a translation. */
  readonly state?: string | undefined;
  /** `"output"` announces a change politely; a label that only sits in a row stays a span. */
  readonly as?: "span" | "output";
  /** Places the label in its row; never its look. */
  readonly className?: string | undefined;
  readonly testId?: string | undefined;
  readonly innerTestId?: string | undefined;
}

/**
 * The state of one row in Settings: one glyph and one word, only the glyph carries the tone
 * (design-system/settings-models.html). Every settings list uses it, so a state never picks its own
 * colour or draws its sign from a typed character.
 */
export function StatusLabel({
  tone,
  children,
  as: Element = "span",
  className,
  state,
  testId,
  innerTestId,
}: StatusLabelProps): ReactNode {
  const Glyph = STATUS_GLYPH[tone];
  return (
    <Element
      className={[styles.cmpStatusLabel, className].filter(Boolean).join(" ")}
      data-tone={tone}
      data-state={state}
      data-testid={testId}
    >
      <Glyph size={15} />
      <span data-testid={innerTestId}>{children}</span>
    </Element>
  );
}
