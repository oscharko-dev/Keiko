/* The Lift state glyphs only the Knowledge Pods surfaces draw (design-system/lift-glyphs.js):
   kept beside them, out of the shell's first-load icon set (scripts/editor-bundle-size.mjs). */
import type { ReactNode } from "react";
import { Ico, type IcoProps } from "../components/desktop/Icons";

export const PodGlyphs = {
  alert: (p: IcoProps): ReactNode => (
    <Ico {...p}>
      <path d="M12.85 6.2 L20 18.6 H4 L11.15 6.2" />
      <path d="M12 9 V14" />
      <path d="M12 16.8 h.01" />
    </Ico>
  ),
  key: (p: IcoProps): ReactNode => (
    <Ico {...p}>
      <path d="M5.03 10.65 A3.4 3.4 0 1 1 6.35 11.97" />
      <path d="M10.4 11.4 L18.6 19.6" />
      <path d="M17 18 L18.8 16.2 M14.5 15.5 L16.3 13.7" />
    </Ico>
  ),
};
