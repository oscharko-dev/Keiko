/** What the shared copy button says (design-system/files.html#copy). */
export const COPY_TEXT_EN = {
  answer: "Copy answer",
  code: "Copy code",
  command: "Copy command and output",
  input: "Copy input",
  output: "Copy output",
  report: "Copy report",
  error: "Copy error text",
  diff: "Copy changes as a patch",
  shownDiff: "Copy the part shown",
  task: "Copy prompt",
  source: "Copy source",
  message: "Copy message",
  table: "Copy table",
  location: "Copy location",
  copied: "Copied",
  failed: "Not copied. Select the text and copy it.",
} as const;

export type CopyTextKey = keyof typeof COPY_TEXT_EN;
