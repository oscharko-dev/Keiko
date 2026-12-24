"use client";

import type { ComponentPropsWithoutRef, ReactNode } from "react";
import styles from "./Banner.module.css";

interface BannerProps extends Omit<ComponentPropsWithoutRef<"aside">, "className"> {
  /** The level, from the state (design-system/messages.html#mapping). */
  readonly tone: "info" | "warn" | "danger";
  readonly icon: ReactNode;
  readonly action?: ReactNode;
  /** In the application header's free middle instead of a window's top edge. */
  readonly inHeader?: boolean;
  readonly children: ReactNode;
}

/** The banner in design-system/messages.html#banners: one line, one action. */
export function Banner({
  tone,
  icon,
  action,
  inHeader = false,
  children,
  ...attributes
}: Readonly<BannerProps>): ReactNode {
  return (
    <aside
      {...attributes}
      className={styles.cmpBanner}
      data-tone={tone}
      data-in-header={inHeader ? "" : undefined}
    >
      <span className={styles.cmpIcon} aria-hidden="true">
        {icon}
      </span>
      <span className={styles.cmpText}>{children}</span>
      {action}
    </aside>
  );
}
