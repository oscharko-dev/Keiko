/**
 * An address on the server, and the question, asked when it did not show, whether the server still
 * holds the picture behind it. The answer reports a picture that is held and cannot be drawn.
 */
interface StoredPicture {
  readonly address: string;
  readonly held: (address: string) => Promise<boolean>;
}

/** A read that finds the picture's address; it reports its own failure. */
export interface ReadPicture {
  readonly read: () => Promise<string | undefined>;
  /** Reports that the browser could not draw what was read. */
  readonly notDrawn: () => void;
}

/**
 * Where a picture's bytes are: an address of this page, one on the server, or a read that finds one.
 * The first that shows is used; when no place holds the picture any more, it is gone.
 */
export type PictureSource = readonly (string | StoredPicture | ReadPicture)[];

/** One file a person attached or sent, as every surface shows it (design-system/files.html). */
export interface ShownFile {
  readonly id: string;
  /** The file's own name; absent when only the picture itself is known. */
  readonly name?: string | undefined;
  readonly kind: "image" | "document";
  readonly sizeBytes?: number | undefined;
  /** The file is still being read; it cannot be sent yet. */
  readonly reading?: boolean | undefined;
  /** Only the file's beginning reaches the model. */
  readonly shortened?: boolean | undefined;
  /** The model gets the file's text in its place; the card still shows the person's file. */
  readonly asText?: boolean | undefined;
  readonly picture?: PictureSource | undefined;
}

/** A shown file that is a picture with somewhere to read it from. */
export function isPicture(file: ShownFile): boolean {
  return file.kind === "image" && file.reading !== true;
}
