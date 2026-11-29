// The files a person hands a composer by pasting: shared by the desktop chat and the Coding
// Workbench, so both take a pasted screenshot the same way (AGENTS.md §5). A leaf on its own, so the
// first-load chat composer carries no image or reader code with it.

/**
 * The files of a paste: the clipboard's own file list, or the file items of a paste that carries
 * them only as items (a screenshot copied from the system). A paste that carries text has none.
 * `pastesMarkdown` says whether the input pastes Markdown: the rich editor does, a plain text field
 * does not.
 */
export function clipboardFiles(data: DataTransfer | null, pastesMarkdown = true): readonly File[] {
  if (data === null) return [];
  // A paste that carries text is a text paste, even where the source also put a picture of it on
  // the clipboard (a spreadsheet's cells, a document's selection): the text is pasted, no file taken.
  // Empty cells still carry their tabs; a lone line break beside a picture is no text of its own.
  // Markdown counts as text where the input pastes it, even where no plain text comes along; in a
  // plain text field it would insert nothing, so the picture is taken instead.
  if (
    carriesText(data.getData("text/plain")) ||
    (pastesMarkdown && carriesText(data.getData("text/markdown")))
  ) {
    return [];
  }
  const listed = Array.from(data.files);
  if (listed.length > 0) return listed;
  return Array.from(data.items).flatMap((item) => {
    if (item.kind !== "file") return [];
    const file = item.getAsFile();
    return file === null ? [] : [file];
  });
}

function carriesText(text: string): boolean {
  return text.trim().length > 0 || text.includes("\t");
}
