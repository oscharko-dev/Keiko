/** Text read from a file or a folder can carry a newline or an ANSI escape that would forge report
 * lines or repaint the verdict in the operator's terminal (review finding on #3159). Control
 * characters are escaped, never passed through. */
export function safeForTerminal(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    // C0, DEL and C1.
    const isControl = code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    out += isControl ? String.raw`\x` + code.toString(16).padStart(2, "0") : ch;
  }
  return out;
}
