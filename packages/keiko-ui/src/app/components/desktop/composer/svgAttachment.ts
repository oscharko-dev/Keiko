// How an attached SVG travels. A leaf on its own, so the first-load chat session decides an SVG's
// route without loading the attachment reader.

/**
 * An SVG file is XML text, and it is attached as that text under any type the browser names for it,
 * never as a picture: drawn it could run script, and image models do not take SVG (owner decision
 * 2026-11-29). Keiko never draws an attached SVG and never sends it as an image part.
 */
export function isSvgFile(file: Pick<File, "name" | "type">): boolean {
  const type = file.type.trim().toLowerCase();
  return type.startsWith("image/svg") || /\.svgz?$/iu.test(file.name);
}

/** The type an attached SVG file is sent under: its XML text, read in the browser like any text. */
export const SVG_TEXT_MIME = "text/xml";
