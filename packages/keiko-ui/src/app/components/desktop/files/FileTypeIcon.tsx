import type { ReactNode } from "react";
import colours from "./fileTypeColours.module.css";
import styles from "./fileTypeIcon.module.css";
import { fileTypeOf } from "./file-types";

const SPRITE = "/assets/file-types.svg";

export interface FileTypeIconProps {
  /** The file's name or path. */
  readonly name: string;
  readonly size?: number;
  /** An ignored file: the same drawing without its colour. */
  readonly quiet?: boolean;
  /** In a line of text: the icon sits on the line, a space before the name. */
  readonly inline?: boolean;
}

/**
 * The one icon of a file, on every surface (design-system/files.html). It is decorative: the file's
 * name stands beside it.
 */
export function FileTypeIcon({
  name,
  size = 16,
  quiet = false,
  inline = false,
}: FileTypeIconProps): ReactNode {
  const type = fileTypeOf(name);
  return (
    <svg
      className={inline ? `fi-img ${styles.cmpInline ?? ""}` : "fi-img"}
      data-file-type={type.key}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {/* The colour sits here, not on the drawing's frame, which surfaces tint with their own. */}
      <use
        href={`${SPRITE}#${type.key}`}
        className={colours[`cmp-${quiet ? "slate" : type.tone}`]}
        stroke="currentColor"
      />
    </svg>
  );
}
