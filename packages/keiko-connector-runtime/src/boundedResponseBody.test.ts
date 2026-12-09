import { describe, expect, it } from "vitest";
import { readBodyTail } from "./boundedResponseBody.js";

function chunked(chunks: readonly string[]): { response: Response; cancelled: () => boolean } {
  let cancelled = false;
  let index = 0;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(controller): void {
      const next = chunks[index];
      index += 1;
      if (next === undefined) controller.close();
      else controller.enqueue(encoder.encode(next));
    },
    cancel(): void {
      cancelled = true;
    },
  });
  return { response: new Response(body), cancelled: () => cancelled };
}

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("readBodyTail", () => {
  it("returns a short body whole", async () => {
    const { response } = chunked(["abc", "def"]);
    const read = await readBodyTail(response, 100, 10);
    expect(text(read.tail)).toBe("abcdef");
    expect(read).toMatchObject({ bodyBytes: 6, headDropped: false, overLimit: false });
  });

  it("keeps the last bytes across chunk borders, from a chunk larger than the tail too", async () => {
    const { response } = chunked(["0123456789", "ab", "c", "defghijklmnop", "qr"]);
    const read = await readBodyTail(response, 100, 5);
    expect(text(read.tail)).toBe("nopqr");
    expect(read).toMatchObject({ bodyBytes: 28, headDropped: true, overLimit: false });
  });

  it("keeps a body exactly at its limit and stops one byte past it", async () => {
    const atLimit = await readBodyTail(chunked(["12345", "67890"]).response, 10, 4);
    expect(atLimit).toMatchObject({ bodyBytes: 10, overLimit: false });
    expect(text(atLimit.tail)).toBe("7890");
    const past = chunked(["12345", "67890", "x", "never read"]);
    const read = await readBodyTail(past.response, 10, 4);
    expect(read).toMatchObject({ bodyBytes: 11, headDropped: true, overLimit: true });
    expect(past.cancelled()).toBe(true);
  });

  it("answers an empty and a missing body with nothing", async () => {
    await expect(readBodyTail(chunked([]).response, 10, 4)).resolves.toMatchObject({
      bodyBytes: 0,
      headDropped: false,
      overLimit: false,
    });
    const read = await readBodyTail(new Response(null), 10, 4);
    expect(read.tail.byteLength).toBe(0);
  });

  it("propagates a body that fails while it is read", async () => {
    const failing = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller): void {
          controller.error(new Error("connection reset"));
        },
      }),
    );
    await expect(readBodyTail(failing, 10, 4)).rejects.toThrow("connection reset");
  });
});
