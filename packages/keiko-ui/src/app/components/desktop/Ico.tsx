import type { CSSProperties, ReactNode } from "react";
import styles from "./Ico.module.css";

export interface IcoProps {
  readonly size?: number;
  readonly sw?: number;
  readonly vb?: number;
  readonly fill?: string;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly children?: ReactNode;
  readonly d?: string;
  readonly "aria-hidden"?: boolean | "true" | "false";
}

export function Ico({
  size = 18,
  sw = 1.6,
  vb = 24,
  fill,
  className,
  style,
  children,
  d,
  "aria-hidden": ariaHidden = "true",
}: IcoProps): ReactNode {
  const useFill = fill !== undefined;
  return (
    <svg
      className={[styles.cmpGlyph, className].filter(Boolean).join(" ")}
      width={size}
      height={size}
      viewBox={`0 0 ${String(vb)} ${String(vb)}`}
      fill={useFill ? fill : "none"}
      stroke={useFill ? "none" : "currentColor"}
      strokeWidth={sw}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={style}
      aria-hidden={ariaHidden}
    >
      {d !== undefined ? <path d={d} /> : children}
    </svg>
  );
}
