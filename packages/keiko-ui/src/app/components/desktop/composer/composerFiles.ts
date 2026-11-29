// The files a person hands a composer by pasting, and the shrinking an image needs before it fits
// a bound: shared by the desktop chat and the Coding Workbench, so both take a pasted screenshot
// the same way (AGENTS.md §5). Nothing here reads or keeps a file's path.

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

/**
 * The most pixels a picture may have before anything decodes it: a decode holds width × height × 4
 * bytes, which the compressed size does not bound (a small PNG can name a huge canvas). 8192 × 8192
 * covers every phone and screen capture.
 */
const IMAGE_SOURCE_MAX_PIXELS = 8192 * 8192;

// The header bytes read for the size; a JPEG's frame header follows its metadata segments.
const IMAGE_HEADER_READ_BYTES = 256 * 1024;

interface PixelSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The picture's size as its own header states it, read before any decode; undefined when the
 * header names none (not a PNG, JPEG, GIF or WebP, or cut short).
 */
export async function imageHeaderSize(file: Blob): Promise<PixelSize | undefined> {
  const head = new Uint8Array(await file.slice(0, IMAGE_HEADER_READ_BYTES).arrayBuffer());
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  return pngSize(view) ?? gifSize(view) ?? webpSize(view) ?? jpegSize(view);
}

/**
 * Whether the picture may be decoded: its header names a size within `IMAGE_SOURCE_MAX_PIXELS`, a
 * larger one, or none at all (no picture this composer can read).
 */
export async function imagePixelVerdict(file: Blob): Promise<"within" | "too-many" | "unreadable"> {
  const size = await imageHeaderSize(file);
  if (size === undefined || size.width === 0 || size.height === 0) return "unreadable";
  return size.width * size.height <= IMAGE_SOURCE_MAX_PIXELS ? "within" : "too-many";
}

function startsWith(view: DataView, offset: number, ascii: string): boolean {
  if (view.byteLength < offset + ascii.length) return false;
  for (let index = 0; index < ascii.length; index += 1) {
    if (view.getUint8(offset + index) !== ascii.codePointAt(index)) return false;
  }
  return true;
}

function pngSize(view: DataView): PixelSize | undefined {
  if (view.byteLength < 24 || view.getUint32(0) !== 0x89504e47 || !startsWith(view, 12, "IHDR"))
    return undefined;
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function gifSize(view: DataView): PixelSize | undefined {
  if (view.byteLength < 10 || !startsWith(view, 0, "GIF8")) return undefined;
  return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
}

function webpSize(view: DataView): PixelSize | undefined {
  if (view.byteLength < 31 || !startsWith(view, 0, "RIFF") || !startsWith(view, 8, "WEBP"))
    return undefined;
  if (startsWith(view, 12, "VP8X")) {
    const width = 1 + (view.getUint32(24, true) & 0xffffff);
    const height = 1 + (view.getUint32(27, true) & 0xffffff);
    return { width, height };
  }
  if (startsWith(view, 12, "VP8L")) {
    const bits = view.getUint32(21, true);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  if (startsWith(view, 12, "VP8 ")) {
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  }
  return undefined;
}

// Start-of-frame markers name the frame's size; DHT (C4), JPG (C8) and DAC (CC) share the range.
function isFrameMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpegSize(view: DataView): PixelSize | undefined {
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return undefined;
  let offset = 2;
  while (offset + 9 <= view.byteLength) {
    if (view.getUint8(offset) !== 0xff) return undefined;
    const marker = view.getUint8(offset + 1);
    // A marker may be preceded by fill bytes.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (isFrameMarker(marker)) {
      return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
    }
    offset += 2 + view.getUint16(offset + 2);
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
