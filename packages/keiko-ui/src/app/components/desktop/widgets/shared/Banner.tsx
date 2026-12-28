"use client";

import type { ComponentPropsWithoutRef, ReactNode } from "react";
import styles from "./Banner.module.css";

interface BannerBaseProps extends Omit<ComponentPropsWithoutRef<"aside">, "className"> {
  /** The level, from the state (design-system/messages.html#mapping). */
  readonly tone: "info" | "warn" | "danger";
  readonly icon: ReactNode;
  readonly action?: ReactNode;
  /** In the app notice row, where the action may wrap below the message. */
  readonly inNoticeRow?: boolean;
  readonly children: ReactNode;
}

type BannerProps = BannerBaseProps &
  (
    | { readonly inHeader?: false; readonly shortLine?: undefined }
    | {
        /** In the application header's free middle instead of a window's top edge. */
        readonly inHeader: true;
        /** The state in a few words, seen in place of the line where the header is narrow. */
        readonly shortLine: ReactNode;
      }
  );

/** The banner in design-system/messages.html#banners: one line, one action. */
export function Banner({
  tone,
  icon,
  action,
  inHeader = false,
  shortLine,
  inNoticeRow = false,
  children,
  ...attributes
}: Readonly<BannerProps>): ReactNode {
  const message = (
    <>
      {inNoticeRow && icon == null ? null : (
        <span className={styles.cmpIcon} aria-hidden="true">
          {icon}
        </span>
      )}
      <span className={styles.cmpText}>{children}</span>
      {inHeader ? (
        <span className={styles.cmpShortLine} aria-hidden="true">
          {shortLine}
        </span>
      ) : null}
    </>
  );
  return (
    <aside
      {...attributes}
      className={styles.cmpBanner}
      data-tone={tone}
      data-in-header={inHeader ? "" : undefined}
      data-in-notice-row={inNoticeRow ? "" : undefined}
    >
      {inNoticeRow ? <span className={styles.cmpContent}>{message}</span> : message}
      {action}
    </aside>
  );
}
