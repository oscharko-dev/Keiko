// Document corpus lab (#4836): the download step with an injected fetch, no network.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cachePathFor,
  downloadCorpus,
  downloadEntry,
  fetchFollowing,
  isCachedAndVerified,
  MAX_REDIRECTS,
} from "../testing/document-corpus-lab/download.mjs";

const BYTES = Buffer.from("%PDF-1.4 a small public document\n");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");
const roots = [];

function cacheDir() {
  const root = mkdtempSync(join(tmpdir(), "document-corpus-lab-download-"));
  roots.push(root);
  return root;
}

function entry(overrides = {}) {
  return {
    id: "doc-one",
    url: "https://example.test/doc.pdf",
    sha256: DIGEST,
    sizeBytes: BYTES.length,
    ...overrides,
  };
}

function streamOf(chunks) {
  return new globalThis.ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
}

function answer(status, { body = [BYTES], headers = {} } = {}) {
  return new globalThis.Response(status === 200 ? streamOf(body) : null, { status, headers });
}

function scripted(...responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), redirect: init.redirect });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
});

describe("document corpus lab: download", () => {
  it("stores a matching download under its digest and leaves no partial file", async () => {
    const dir = cacheDir();
    const { fetchImpl, calls } = scripted(
      answer(200, { headers: { "content-length": String(BYTES.length) } }),
    );
    expect(await downloadEntry(entry(), { cacheDir: dir, fetchImpl })).toEqual({
      id: "doc-one",
      status: "downloaded",
    });
    expect(readFileSync(cachePathFor(dir, entry()))).toEqual(BYTES);
    expect(readdirSync(dir)).toEqual([DIGEST]);
    expect(calls).toEqual([{ url: "https://example.test/doc.pdf", redirect: "manual" }]);
  });

  it("reports a digest mismatch and keeps nothing", async () => {
    const dir = cacheDir();
    const other = Buffer.alloc(BYTES.length, 0x41);
    const { fetchImpl } = scripted(answer(200, { body: [other] }));
    const outcome = await downloadEntry(entry(), { cacheDir: dir, fetchImpl });
    expect(outcome.status).toBe("checksum-mismatch");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("ends with a lab error, not a gone address, when the local cache cannot be written", async () => {
    const missing = join(cacheDir(), "absent");
    const { fetchImpl } = scripted(answer(200));
    await expect(downloadEntry(entry(), { cacheDir: missing, fetchImpl })).rejects.toThrow();
  });

  it("stores every byte although the system writes fewer than asked at once", async () => {
    const dir = cacheDir();
    const probe = await open(join(dir, "probe"), "w");
    const handle = Object.getPrototypeOf(probe);
    await probe.close();
    const write = handle.write;
    const short = vi.spyOn(handle, "write").mockImplementation(function (bytes) {
      return write.call(this, bytes.subarray(0, Math.max(1, bytes.length - 5)));
    });
    try {
      const outcome = await downloadEntry(entry(), {
        cacheDir: dir,
        fetchImpl: scripted(answer(200)).fetchImpl,
      });
      expect(outcome.status).toBe("downloaded");
      expect(readFileSync(join(dir, DIGEST)).equals(BYTES)).toBe(true);
    } finally {
      short.mockRestore();
    }
  });

  it("stops a transfer that passes the declared size mid-stream", async () => {
    const dir = cacheDir();
    const { fetchImpl } = scripted(answer(200, { body: [BYTES, BYTES] }));
    expect((await downloadEntry(entry(), { cacheDir: dir, fetchImpl })).status).toBe(
      "size-exceeded",
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it("asks for the stored bytes and leaves an encoded length to the streamed size check", async () => {
    let asked;
    const fetchImpl = async (_url, init) => {
      asked = init.headers["accept-encoding"];
      // A server that encodes anyway announces the encoded length, over the declared size.
      return answer(200, {
        headers: { "content-length": "999999", "content-encoding": "gzip" },
      });
    };
    expect((await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl })).status).toBe(
      "downloaded",
    );
    expect(asked).toBe("identity");
  });

  it("refuses an announced size over the declared one before reading", async () => {
    const { fetchImpl } = scripted(answer(200, { headers: { "content-length": "999999" } }));
    expect((await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl })).status).toBe(
      "size-exceeded",
    );
  });

  it("reports a short transfer as a size mismatch", async () => {
    const { fetchImpl } = scripted(answer(200, { body: [BYTES.subarray(0, 4)] }));
    expect((await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl })).status).toBe(
      "size-mismatch",
    );
  });

  it("follows an https redirect and refuses a redirect to http", async () => {
    const ok = scripted(answer(302, { headers: { location: "/moved.pdf" } }), answer(200));
    expect(
      (await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: ok.fetchImpl })).status,
    ).toBe("downloaded");
    expect(ok.calls.map((call) => call.url)).toEqual([
      "https://example.test/doc.pdf",
      "https://example.test/moved.pdf",
    ]);
    const http = scripted(answer(301, { headers: { location: "http://example.test/doc.pdf" } }));
    expect(
      (await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: http.fetchImpl })).status,
    ).toBe("redirect-refused");
    const credentials = scripted(
      answer(302, { headers: { location: "https://user:secret@example.test/doc.pdf" } }),
    );
    expect(
      (await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: credentials.fetchImpl }))
        .status,
    ).toBe("redirect-refused");
    expect(credentials.calls).toHaveLength(1);
  });

  it("names a remote body broken after the headers as the address's failure, not the lab's", async () => {
    const broken = () =>
      new globalThis.ReadableStream({
        start(controller) {
          controller.error(new Error("connection reset"));
        },
      });
    const gone = scripted(new globalThis.Response(broken(), { status: 404 }));
    expect(
      (await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: gone.fetchImpl })).status,
    ).toBe("not-available");
    const moved = scripted(
      new globalThis.Response(broken(), { status: 302, headers: { location: "ftp://x.test/a" } }),
    );
    expect(
      (await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: moved.fetchImpl })).status,
    ).toBe("redirect-refused");
  });

  it("refuses a malformed redirect address for that entry alone", async () => {
    const bad = scripted(answer(302, { headers: { location: "https://[bad" } }));
    expect(
      await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: bad.fetchImpl }),
    ).toMatchObject({ status: "redirect-refused", detail: "redirect to a malformed address" });
  });

  it("refuses more than the allowed number of redirects and a redirect without a target", async () => {
    const hops = Array.from({ length: MAX_REDIRECTS + 1 }, (_v, index) =>
      answer(307, { headers: { location: `https://example.test/hop-${String(index)}.pdf` } }),
    );
    const many = scripted(...hops);
    expect(
      (await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: many.fetchImpl })).status,
    ).toBe("redirect-refused");
    expect(many.calls).toHaveLength(MAX_REDIRECTS + 1);
    await expect(
      fetchFollowing("https://example.test/a.pdf", scripted(answer(302)).fetchImpl),
    ).rejects.toMatchObject({
      status: "not-available",
    });
  });

  it("reports a gone address and a dead connection as not available", async () => {
    expect(
      (
        await downloadEntry(entry(), {
          cacheDir: cacheDir(),
          fetchImpl: scripted(answer(404)).fetchImpl,
        })
      ).status,
    ).toBe("not-available");
    const dead = scripted(new TypeError("fetch failed"));
    expect(
      (await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: dead.fetchImpl })).status,
    ).toBe("not-available");
  });

  it("gives up a transfer that stalls", async () => {
    const stalled = async (_url, init) =>
      new globalThis.Response(
        new globalThis.ReadableStream({
          start(controller) {
            init.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
          },
        }),
        { status: 200 },
      );
    expect(
      (await downloadEntry(entry(), { cacheDir: cacheDir(), fetchImpl: stalled, stallMs: 20 }))
        .status,
    ).toBe("not-available");
  });

  it("keeps a slow transfer that never stalls", async () => {
    // A hand-driven clock: every byte comes after 60 of the 100 ms limit, so the whole transfer takes
    // far longer than the limit while no single wait does.
    let clock = 0;
    let pending;
    const timers = {
      clearTimeout: () => {
        pending = undefined;
      },
      setTimeout: (expire, ms) => {
        pending = { expire, at: clock + ms };
        return pending;
      },
    };
    let sent = 0;
    const steady = async (_url, init) =>
      new globalThis.Response(
        new globalThis.ReadableStream(
          {
            pull(controller) {
              if (sent === BYTES.length) return controller.close();
              clock += 60;
              if (pending !== undefined && pending.at <= clock) pending.expire();
              if (init.signal.aborted) return controller.error(new Error("aborted"));
              controller.enqueue(new Uint8Array(BYTES.subarray(sent, sent + 1)));
              sent += 1;
              return undefined;
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200 },
      );
    const options = { cacheDir: cacheDir(), fetchImpl: steady, stallMs: 100, timers };
    expect((await downloadEntry(entry(), options)).status).toBe("downloaded");
    expect(clock).toBeGreaterThan(1000);
  });

  it("skips an already verified file and replaces a damaged cached copy", async () => {
    const dir = cacheDir();
    writeFileSync(cachePathFor(dir, entry()), BYTES);
    const none = scripted();
    expect(await downloadEntry(entry(), { cacheDir: dir, fetchImpl: none.fetchImpl })).toEqual({
      id: "doc-one",
      status: "cached",
    });
    expect(none.calls).toEqual([]);
    writeFileSync(cachePathFor(dir, entry()), "damaged");
    expect(await isCachedAndVerified(dir, entry())).toBe(false);
    const again = scripted(answer(200));
    expect(
      (await downloadEntry(entry(), { cacheDir: dir, fetchImpl: again.fetchImpl })).status,
    ).toBe("downloaded");
    expect(await isCachedAndVerified(dir, entry())).toBe(true);
  });

  it("downloads a whole list and prints one PASS or FAIL line per entry", async () => {
    const dir = join(cacheDir(), "nested", "cache");
    const lines = [];
    const { fetchImpl } = scripted(answer(200), answer(404));
    const report = await downloadCorpus(
      {
        documents: [
          entry(),
          entry({ id: "doc-two", url: "https://example.test/two.pdf", sha256: "f".repeat(64) }),
        ],
      },
      { cacheDir: dir, fetchImpl, log: (line) => lines.push(line) },
    );
    expect(report.map((item) => item.status)).toEqual(["downloaded", "not-available"]);
    expect(lines[0]).toBe("PASS doc-one: downloaded");
    expect(lines[1]).toMatch(/^FAIL doc-two: not-available/);
    expect(existsSync(dir)).toBe(true);
  });
});
