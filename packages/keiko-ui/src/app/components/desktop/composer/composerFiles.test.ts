import { describe, expect, it, vi } from "vitest";
import {
  IMAGE_SOURCE_MAX_BYTES,
  blobBase64,
  fitImageWithin,
  imageHeaderSize,
  imagePixelVerdict,
  type ImageReencoder,
} from "./composerFiles";
import { clipboardFiles } from "./clipboardFiles";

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

function bytes(...parts: readonly (string | readonly number[])[]): Blob {
  const out: number[] = [];
  for (const part of parts) {
    if (typeof part === "string") for (const char of part) out.push(char.codePointAt(0) ?? 0);
    else out.push(...part);
  }
  return new Blob([new Uint8Array(out)]);
}

const be32 = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];
const le16 = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff];
const le24 = (value: number): number[] => [...le16(value), (value >>> 16) & 0xff];

function pngHeader(width: number, height: number): Blob {
  return bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    be32(13),
    "IHDR",
    be32(width),
    be32(height),
    [8, 6, 0, 0, 0],
  );
}

describe("the size a picture's header names", () => {
  it("reads PNG and GIF headers", async () => {
    await expect(imageHeaderSize(pngHeader(4, 3))).resolves.toEqual({ width: 4, height: 3 });
    await expect(imageHeaderSize(bytes("GIF89a", le16(640), le16(480)))).resolves.toEqual({
      width: 640,
      height: 480,
    });
  });

  it("finds a JPEG frame after its metadata segments and fill bytes", async () => {
    const app1 = [0xff, 0xe1, 0x00, 0x06, 1, 2, 3, 4];
    const dht = [0xff, 0xc4, 0x00, 0x04, 0, 0];
    const sof2 = [0xff, 0xff, 0xff, 0xc2, 0x00, 0x11, 8, 0x01, 0xe0, 0x02, 0x80, 3];
    const jpeg = bytes([0xff, 0xd8], app1, dht, sof2, new Array<number>(12).fill(0));
    await expect(imageHeaderSize(jpeg)).resolves.toEqual({ width: 640, height: 480 });
  });

  it("reads the three WebP forms", async () => {
    const riff = (chunk: string, body: readonly number[]): Blob =>
      bytes("RIFF", [0, 0, 0, 0], "WEBP", chunk, [0, 0, 0, 0], body, new Array<number>(8).fill(0));
    const vp8x = riff("VP8X", [0, 0, 0, 0, ...le24(1919), ...le24(1079)]);
    const vp8l = riff("VP8L", [
      0x2f,
      ...[
        99 & 0xff,
        ((99 >>> 8) & 0x3f) | ((49 & 0x03) << 6),
        (49 >>> 2) & 0xff,
        (49 >>> 10) & 0x0f,
      ],
    ]);
    const vp8 = riff("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(320), ...le16(200)]);
    await expect(imageHeaderSize(vp8x)).resolves.toEqual({ width: 1920, height: 1080 });
    await expect(imageHeaderSize(vp8l)).resolves.toEqual({ width: 100, height: 50 });
    await expect(imageHeaderSize(vp8)).resolves.toEqual({ width: 320, height: 200 });
  });

  it.each([
    ["no bytes", bytes()],
    ["a text file", bytes("hello, this is not a picture at all")],
    [
      "a PNG cut inside its header",
      bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], be32(13), "IHDR"),
    ],
    ["a JPEG whose segments run out", bytes([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x40, 1, 2, 3])],
    [
      "a JPEG with a broken segment chain",
      bytes([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x00, 0, 0, 0, 0, 0, 0]),
    ],
    ["a RIFF that is no WebP", bytes("RIFF", [0, 0, 0, 0], "WAVE", new Array<number>(24).fill(0))],
  ])("names no size for %s", async (_name, blob) => {
    await expect(imageHeaderSize(blob)).resolves.toBeUndefined();
  });
});

describe("whether a picture may be decoded", () => {
  it("allows up to the pixel bound and refuses a picture past it", async () => {
    await expect(imagePixelVerdict(pngHeader(8192, 8192))).resolves.toBe("within");
    await expect(imagePixelVerdict(pngHeader(8193, 8192))).resolves.toBe("too-many");
    await expect(imagePixelVerdict(pngHeader(0xffffffff, 0xffffffff))).resolves.toBe("too-many");
  });

  it("calls a picture without a readable or a zero size unreadable", async () => {
    await expect(imagePixelVerdict(bytes("not a picture"))).resolves.toBe("unreadable");
    await expect(imagePixelVerdict(pngHeader(0, 10))).resolves.toBe("unreadable");
  });
});
