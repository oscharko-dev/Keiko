import { fileTypeOf } from "../../files/file-types";

/**
 * The name a document's text is sent under, and the name the person knows. The runtime keeps only
 * the sent name, so the two are each other's inverse: `report.pdf` goes as `report.pdf.txt`, and a
 * person's own plain `report.pdf.txt` goes as `report.pdf.txt.txt`.
 */

const TEXT_ENDING = ".txt";

// The formats whose text Keiko's attachment reader takes out.
const READ_AS_TEXT: ReadonlySet<string> = new Set([
  "pdf",
  "word",
  "sheet",
  "csv",
  "slides",
  "mail",
  "html",
]);

export function textNameOf(name: string, plain: boolean): string {
  return plain && attachedName(name) === name ? name : name + TEXT_ENDING;
}

/** The name the person knows: a document sent as its text is still the document they attached. */
export function attachedName(sentName: string): string {
  if (!sentName.endsWith(TEXT_ENDING)) return sentName;
  const attached = sentName.slice(0, -TEXT_ENDING.length);
  const readAsText = READ_AS_TEXT.has(fileTypeOf(attached).key);
  return readAsText || attachedName(attached) !== attached ? attached : sentName;
}
