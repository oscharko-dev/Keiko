"use client";

import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

import styles from "./Button.module.css";

// The one product button (design-system/components.html#buttons). Every surface that adopts it gets
// the same heights, paddings and states: one primary per surface, a bordered default, a soft accent
// for the one step that moves something forward, a ghost, a danger outline and a quiet delete that
// is neutral until the pointer or the keyboard focus is on it. Sizes come from the control-height
// tokens, so a list of rows can never mix two button heights (Settings → Models,
// design-system/settings-models.html#buttons).

type ButtonVariant = "default" | "primary" | "accent" | "ghost" | "danger" | "quiet-destructive";
type ButtonSize = "sm" | "md";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  /** Square, label-free button: pass an aria-label. */
  readonly iconOnly?: boolean;
  /** Keeps the button at the list's shared minimum width so row actions line up. */
  readonly aligned?: boolean;
  readonly type?: "button" | "submit";
  readonly children?: ReactNode;
}

function buttonClassName(
  variant: ButtonVariant,
  size: ButtonSize,
  iconOnly: boolean,
  aligned: boolean,
  extra: string | undefined,
): string {
  return [
    styles.cmpButton,
    styles[`cmpButton_${variant}`],
    size === "sm" ? styles.cmpButtonSm : undefined,
    iconOnly ? styles.cmpButtonIcon : undefined,
    aligned ? styles.cmpButtonAligned : undefined,
    extra,
  ]
    .filter((name): name is string => name !== undefined && name.length > 0)
    .join(" ");
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "default",
    size = "md",
    iconOnly = false,
    aligned = false,
    type = "button",
    className,
    children,
    ...rest
  },
  ref,
): ReactNode {
  return (
    <button
      ref={ref}
      type={type}
      className={buttonClassName(variant, size, iconOnly, aligned, className)}
      data-variant={variant}
      data-size={size}
      {...rest}
    >
      {children}
    </button>
  );
});
