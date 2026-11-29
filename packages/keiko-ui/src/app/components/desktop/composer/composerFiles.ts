// The files a person hands a composer by pasting, and the shrinking an image needs before it fits
// a bound: shared by the desktop chat and the Coding Workbench, so both take a pasted screenshot
// the same way (AGENTS.md §5). Nothing here reads or keeps a file's path.

/**
 * The files of a paste: the clipboard's own file list, or the file items of a paste that carries
 * them only as items (a screenshot copied from the system). A paste that carries text has none.
 */
export function clipboardFiles(data: DataTransfer | null): readonly File[] {
  if (data === null) return [];
  // A paste that carries text is a text paste, even where the source also put a picture of it on
  // the clipboard (a spreadsheet's cells, a document's selection): the text is pasted, no file taken.
  // Empty cells still carry their tabs; a lone line break beside a picture is no text of its own.
  // Markdown counts as text too: the rich editor pastes it even where no plain text comes along.
  if (carriesText(data.getData("text/plain")) || carriesText(data.getData("text/markdown"))) {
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

/** Draws an image smaller and encodes it; injectable so the bound search is testable anywhere. */
export type ImageReencoder = (
  file: Blob,
  scale: number,
  quality: number,
) => Promise<Blob | undefined>;

// The longest edge a model needs to read a screenshot; larger pictures are drawn down to it first.
const MAX_EDGE_PX = 2048;
// Each attempt shrinks further, so a picture that cannot fit ends after a bounded number of tries.
const ATTEMPTS: readonly (readonly [scale: number, quality: number])[] = [
  [1, 0.88],
  [1, 0.75],
  [0.75, 0.75],
  [0.5, 0.75],
  [0.35, 0.7],
];

/** The browser's own reencoder: the image drawn onto a canvas and encoded as JPEG. */
const canvasImageReencoder: ImageReencoder = async (file, scale, quality) => {
  if (typeof createImageBitmap !== "function") return undefined;
  const bitmap = await createImageBitmap(file);
  try {
    const fit = Math.min(1, MAX_EDGE_PX / Math.max(bitmap.width, bitmap.height)) * scale;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * fit));
    canvas.height = Math.max(1, Math.round(bitmap.height * fit));
    const context = canvas.getContext("2d");
    if (context === null) return undefined;
    // JPEG has no transparency: a transparent screenshot is laid on white, as it is shown.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | undefined>((resolve) => {
      canvas.toBlob((blob) => resolve(blob ?? undefined), "image/jpeg", quality);
    });
  } finally {
    bitmap.close();
  }
};

/** The largest picture that is drawn smaller at all; a larger one is refused before it is decoded. */
export const IMAGE_SOURCE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * The image as it fits `maxBytes`: unchanged when it already does, else the first smaller JPEG that
 * fits, or undefined when none of the bounded attempts does, the image cannot be drawn or it is too
 * large to decode.
 */
export async function fitImageWithin(
  file: Blob,
  maxBytes: number,
  reencode: ImageReencoder = canvasImageReencoder,
): Promise<Blob | undefined> {
  if (file.size <= maxBytes) return file;
  if (file.size > IMAGE_SOURCE_MAX_BYTES) return undefined;
  for (const [scale, quality] of ATTEMPTS) {
    // Each attempt depends on the last one's size, so they run one after another.
    const smaller =
      await /* NOSONAR typescript:S9382 -- each attempt follows the last by design. */ reencode(
        file,
        scale,
        quality,
      ).catch(() => undefined);
    if (smaller === undefined) return undefined;
    if (smaller.size <= maxBytes) return smaller;
  }
  return undefined;
}

/** A blob's bytes as base64, encoded in slices so a large picture never builds one huge string. */
export async function blobBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const slice = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += slice) {
    binary += String.fromCodePoint(...bytes.subarray(offset, offset + slice));
  }
  return btoa(binary);
}
