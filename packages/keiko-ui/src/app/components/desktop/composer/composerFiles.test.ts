import { describe, expect, it, vi } from "vitest";
import {
  IMAGE_SOURCE_MAX_BYTES,
  blobBase64,
  clipboardFiles,
  fitImageWithin,
  type ImageReencoder,
} from "./composerFiles";

function blobOf(size: number): Blob {
  return new Blob([new Uint8Array(size)], { type: "image/png" });
}

describe("fitting a pasted image within a bound", () => {
  it("keeps an image that already fits untouched", async () => {
    const reencode = vi.fn<ImageReencoder>();
    const small = blobOf(100);
    await expect(fitImageWithin(small, 100, reencode)).resolves.toBe(small);
    expect(reencode).not.toHaveBeenCalled();
  });

  it("returns the first smaller encoding that fits", async () => {
    const sizes = [900, 400, 150];
    const reencode = vi.fn<ImageReencoder>(() => Promise.resolve(blobOf(sizes.shift() ?? 0)));
    const fitted = await fitImageWithin(blobOf(1_000), 200, reencode);
    expect(fitted?.size).toBe(150);
    expect(reencode).toHaveBeenCalledTimes(3);
  });

  // Review 2026-11-29: a huge source is refused before it is decoded at its full dimensions.
  it("never decodes a picture over the source bound, and draws one at the bound", async () => {
    const reencode = vi.fn<ImageReencoder>(() => Promise.resolve(blobOf(10)));
    const oversized = { size: IMAGE_SOURCE_MAX_BYTES + 1, type: "image/png" } as Blob;
    await expect(fitImageWithin(oversized, 100, reencode)).resolves.toBeUndefined();
    expect(reencode).not.toHaveBeenCalled();
    const atBound = { size: IMAGE_SOURCE_MAX_BYTES, type: "image/png" } as Blob;
    await expect(fitImageWithin(atBound, 100, reencode)).resolves.toMatchObject({ size: 10 });
    expect(reencode).toHaveBeenCalledOnce();
  });

  it("gives up after a bounded number of attempts, or when the image cannot be drawn", async () => {
    const huge = vi.fn<ImageReencoder>(() => Promise.resolve(blobOf(10_000)));
    await expect(fitImageWithin(blobOf(20_000), 10, huge)).resolves.toBeUndefined();
    expect(huge.mock.calls.length).toBeLessThanOrEqual(5);
    const undrawable = vi.fn<ImageReencoder>(() => Promise.resolve(undefined));
    await expect(fitImageWithin(blobOf(20_000), 10, undrawable)).resolves.toBeUndefined();
    const broken = vi.fn<ImageReencoder>(() => Promise.reject(new Error("decode")));
    await expect(fitImageWithin(blobOf(20_000), 10, broken)).resolves.toBeUndefined();
  });

  it("cannot draw without a browser image decoder", async () => {
    await expect(fitImageWithin(blobOf(20_000), 10)).resolves.toBeUndefined();
  });
});

describe("the bytes of an attached file", () => {
  it("are base64, across the encoding slices", async () => {
    const bytes = new Uint8Array(0x8000 * 2 + 3).map((_, index) => index % 251);
    const encoded = await blobBase64(new Blob([bytes]));
    expect(Buffer.from(encoded, "base64").equals(Buffer.from(bytes))).toBe(true);
  });
});

describe("the files of a paste", () => {
  const image = new File(["x"], "image.png", { type: "image/png" });
  function clipboard(text: string, files: readonly File[]): DataTransfer {
    return { files, items: [], getData: () => text } as unknown as DataTransfer;
  }

  it("has none without clipboard data", () => {
    expect(clipboardFiles(null)).toEqual([]);
  });

  it("takes the files of a paste that carries only files", () => {
    expect(clipboardFiles(clipboard("", [image]))).toEqual([image]);
    // Office and screenshot tools may put a bare line break beside the picture.
    expect(clipboardFiles(clipboard("\n", [image]))).toEqual([image]);
    expect(clipboardFiles(clipboard(" ", [image]))).toEqual([image]);
  });

  // Audit 2026-11-29: a spreadsheet's copied cells carry their text and a picture of them.
  it("leaves a paste that carries text to the text, even beside a picture of it", () => {
    expect(clipboardFiles(clipboard("A1\tB1", [image]))).toEqual([]);
    expect(clipboardFiles(clipboard("\t\n", [image]))).toEqual([]);
  });

  it("leaves a Markdown paste to the text, though it carries no plain text", () => {
    const markdown = {
      files: [image],
      items: [],
      getData: (type: string): string => (type === "text/markdown" ? "- item" : ""),
    } as unknown as DataTransfer;
    expect(clipboardFiles(markdown)).toEqual([]);
  });
});
