import type { ReactNode } from "react";

import { Icons } from "@/app/components/desktop/Icons";
import { PodGlyphs } from "./pod-glyphs";

export type MessageLevel = "danger" | "warn" | "hint" | "info" | "ok";

// design-system/messages.html: the shape of the mark carries the level. A hint shows what needs
// setting up, which for a Knowledge Pod is the model, never a status shape.
const GLYPHS = {
  danger: Icons.error,
  warn: PodGlyphs.alert,
  hint: Icons.llm,
  info: Icons.info,
  ok: Icons.success,
} as const;

export function LevelGlyph({ level }: { readonly level: MessageLevel }): ReactNode {
  const Glyph = GLYPHS[level];
  return <Glyph size={16} />;
}
