// Issue #148 — client-side document text extraction into bounded conversation context.
//
// The extractor mirrors the SERVER trust boundary exactly: per-entry 64 KiB UTF-8 cap,
// 256 KiB aggregate cap, max 16 entries, basename-only display names. These tests pin the
// byte-budget math and the truncation marker so a one-line mutation to either is caught.

import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

const readTextMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, readAttachmentText: readTextMock };
});

beforeEach(() => {
  readTextMock.mockReset();
  readTextMock.mockResolvedValue({ outcome: "unsupported-format" });
});
import {
  DOCUMENT_TRUNCATION_MARKER,
  MAX_AGGREGATE_DOCUMENT_BYTES,
  MAX_DOCUMENT_CONTEXT_ENTRIES,
  MAX_DOCUMENT_CONTEXT_TEXT_BYTES,
  extractDocumentContext,
  isTextExtractableMime,
  readPlainText,
  readsAsPlainText,
  strictUtf8,
  undeliverableAttachmentNotices,
  type PendingDocument,
} from "./documentContext";
import {
  DEFAULT_LOCALE,
  loadLocaleMessages,
  resetLoadedMessageCatalogs,
  translate,
  type I18nTranslate,
} from "@/lib/i18n";

// The notices are localized; "en" is the locale under test, and resolving through the shipped
// catalog keeps these assertions exact without restating the copy in the test.
const t: I18nTranslate = (key, values) => translate(DEFAULT_LOCALE, key, values);

const encoder = new TextEncoder();
function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

/** A PendingDocument whose File yields the given text via file.text(). */
function makeDoc(overrides: Partial<PendingDocument> & { text: string }): PendingDocument {
  const { text, ...rest } = overrides;
  const file = new File([text], rest.name ?? "doc.txt", { type: rest.mimeType ?? "text/plain" });
  return {
    id: rest.id ?? "doc-1",
    name: rest.name ?? "doc.txt",
    mimeType: rest.mimeType ?? "text/plain",
    sizeBytes: rest.sizeBytes ?? utf8Bytes(text),
    file,
  };
}

/**
 * A PendingDocument whose read rejects, to exercise the unreadable path. A genuinely unreadable
 * file (e.g. EACCES) rejects whether the extractor reads the whole file (`file.text()`) or only a
 * bounded prefix (`file.slice(...).text()` — GEN-PERF-CHAT-013), so both entry points reject here.
 */
function makeUnreadableDoc(name: string): PendingDocument {
  const file = new File(["unused"], name, { type: "text/plain" });
  const reject = () => Promise.reject(new Error("/Users/secret/denied: EACCES permission denied"));
  Object.defineProperty(file, "text", { value: reject });
  Object.defineProperty(file, "slice", {
    value: () => ({ text: reject }),
  });
  return { id: "bad-1", name, mimeType: "text/plain", sizeBytes: 10, file };
}

describe("server-parity constants", () => {
  it("per-entry cap is exactly 64 KiB", () => {
    expect(MAX_DOCUMENT_CONTEXT_TEXT_BYTES).toBe(65_536);
  });
  it("aggregate cap is exactly 256 KiB", () => {
    expect(MAX_AGGREGATE_DOCUMENT_BYTES).toBe(262_144);
  });
  it("entry count cap is 16", () => {
    expect(MAX_DOCUMENT_CONTEXT_ENTRIES).toBe(16);
  });
  it("truncation marker is the fixed sentinel", () => {
    expect(DOCUMENT_TRUNCATION_MARKER).toBe("\n…[truncated]");
  });
});

describe("isTextExtractableMime", () => {
  it("accepts text/* and json/yaml", () => {
    expect(isTextExtractableMime("text/plain")).toBe(true);
    expect(isTextExtractableMime("text/markdown")).toBe(true);
    expect(isTextExtractableMime("application/json")).toBe(true);
    expect(isTextExtractableMime("application/x-yaml")).toBe(true);
    expect(isTextExtractableMime("application/yaml")).toBe(true);
  });
  it("rejects binary documents like PDF", () => {
    expect(isTextExtractableMime("application/pdf")).toBe(false);
    expect(isTextExtractableMime("image/png")).toBe(false);
  });
});

// Review of #4581: the browser reads a plain-text file as strict UTF-8 and decides truncation from
// the bytes, and the formats Keiko's reader parses never go raw, whichever type the system names.
describe("readsAsPlainText", () => {
  it("sends HTML and CSV to Keiko's reader under every type and reads other text itself", () => {
    expect(readsAsPlainText("page.html", "text/html")).toBe(false);
    expect(readsAsPlainText("page.htm", "text/plain")).toBe(false);
    expect(readsAsPlainText("rows.csv", "text/csv")).toBe(false);
    expect(readsAsPlainText("rows.CSV", "application/vnd.ms-excel")).toBe(false);
    expect(readsAsPlainText("export", "text/csv")).toBe(false);
    expect(readsAsPlainText("notes.md", "text/markdown")).toBe(true);
    expect(readsAsPlainText("data.json", "application/json")).toBe(true);
    expect(readsAsPlainText("report.pdf", "application/pdf")).toBe(false);
  });

  // Review of #4581: the reader parses tab-separated tables and parameterized types too; the browser
  // read them raw and cut a row in half.
  it("sends every format the reader parses there, by any type spelling or extension", () => {
    expect(readsAsPlainText("rows.tsv", "text/tab-separated-values")).toBe(false);
    expect(readsAsPlainText("rows.tab", "text/plain")).toBe(false);
    expect(readsAsPlainText("export", "text/Tab-Separated-Values")).toBe(false);
    expect(readsAsPlainText("page", "text/HTML; charset=utf-8")).toBe(false);
    expect(readsAsPlainText("page", "application/xhtml+xml")).toBe(false);
    expect(readsAsPlainText("notes.txt", "text/plain; charset=utf-8")).toBe(true);
    expect(readsAsPlainText("data", "application/json; charset=utf-8")).toBe(true);
  });
});

describe("strictUtf8 and readPlainText", () => {
  const bytes = (...values: number[]): Uint8Array<ArrayBuffer> => new Uint8Array(values);

  it("refuses Latin-1 bytes instead of replacing them", async () => {
    expect(strictUtf8(bytes(0x63, 0x61, 0x66, 0xe9), false)).toBeUndefined();
    const file = new File([bytes(0x63, 0x61, 0x66, 0xe9)], "latin1.txt", { type: "text/plain" });
    await expect(readPlainText(file, 1_024)).resolves.toBe("not-utf8");
  });

  it("drops a byte-order mark and reports no truncation for a whole small file", async () => {
    const file = new File([bytes(0xef, 0xbb, 0xbf, 0x68, 0x69)], "bom.txt", { type: "text/plain" });
    await expect(readPlainText(file, 1_024)).resolves.toEqual({ text: "hi", truncated: false });
  });

  it("keeps a genuine U+FFFD and leaves out a code point the bound cut in half", async () => {
    expect(strictUtf8(new TextEncoder().encode("a\uFFFDb"), false)).toBe("a\uFFFDb");
    const file = new File(["aé"], "cut.txt", { type: "text/plain" });
    await expect(readPlainText(file, 2)).resolves.toEqual({ text: "a", truncated: true });
    // The same open tail in a whole file is malformed: the file, not the bound, ends there.
    expect(strictUtf8(bytes(0x61, 0xc3), false)).toBeUndefined();
    expect(strictUtf8(bytes(0x61, 0xc3), true)).toBe("a");
  });

  it("refuses a malformed byte at the end of a cut read and an overlong encoding", () => {
    expect(strictUtf8(bytes(0x61, 0x80), true)).toBeUndefined();
    expect(strictUtf8(bytes(0xc0, 0xaf), false)).toBeUndefined();
    expect(strictUtf8(bytes(0xed, 0xa0, 0x80), false)).toBeUndefined();
  });
});

// 0.3.0 release audit — the conversation send wire carries attachment METADATA only, so a staged
// image contributes nothing to the prompt. It used to be accepted, previewed, modality-validated
// and then dropped without a word. These pin the disclosure that replaces the silence.
describe("undeliverableAttachmentNotices", () => {
  it("names every staged image, says the model will not receive it, and leaks no path", () => {
    const notices = undeliverableAttachmentNotices(
      [
        { kind: "image", name: "/Users/secret/screen.png" },
        { kind: "document", name: "notes.txt" },
        { kind: "image", name: "chart.webp" },
      ],
      t,
    );
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain('"screen.png"');
    expect(notices[0]).not.toContain("/Users/");
    expect(notices[0]).toMatch(/model/i);
    expect(notices[1]).toContain('"chart.webp"');
  });

  it("stays silent for an empty queue and for documents, which extraction already reports", () => {
    expect(undeliverableAttachmentNotices([], t)).toEqual([]);
    expect(undeliverableAttachmentNotices([{ kind: "document", name: "spec.pdf" }], t)).toEqual([]);
  });
});

describe("extractDocumentContext — single document", () => {
  it("emits a full-text entry with truncated:false and correct UTF-8 extractedBytes", async () => {
    const text = "# Title\nbody with unicode 漢字 and emoji 🎉";
    const { entries, failures } = await extractDocumentContext(
      [makeDoc({ id: "d1", name: "notes.md", mimeType: "text/markdown", text })],
      t,
    );

    expect(failures).toEqual([]);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    expect(entry.id).toBe("d1");
    expect(entry.displayName).toBe("notes.md");
    expect(entry.mimeType).toBe("text/markdown");
    expect(entry.text).toBe(text);
    expect(entry.truncated).toBe(false);
    expect(entry.truncationMarker).toBeUndefined();
    expect(entry.extractedBytes).toBe(utf8Bytes(text));
  });

  it("uses the basename only — never a path component (AC #4)", async () => {
    const { entries } = await extractDocumentContext(
      [makeDoc({ id: "d1", name: "/Users/secret/Projects/report.txt", text: "hello" })],
      t,
    );
    expect(entries[0]?.displayName).toBe("report.txt");
    expect(entries[0]?.displayName).not.toContain("/Users/");
  });

  it("strips Windows path separators too", async () => {
    const { entries } = await extractDocumentContext(
      [makeDoc({ id: "d1", name: "C:\\Users\\me\\notes.txt", text: "hi" })],
      t,
    );
    expect(entries[0]?.displayName).toBe("notes.txt");
  });
});

// Review of #4581: Chat's browser read is the Workbench's: strict UTF-8, and HTML through the reader.
describe("extractDocumentContext — plain text read", () => {
  it("names a Latin-1 file as unreadable and reads an HTML page through Keiko's reader", async () => {
    const latin1: PendingDocument = {
      id: "l1",
      name: "latin1.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File([new Uint8Array([0x63, 0x61, 0x66, 0xe9])], "latin1.txt", {
        type: "text/plain",
      }),
    };
    readTextMock.mockResolvedValueOnce({ outcome: "extracted", format: "html", text: "Policy" });
    const page = makeDoc({
      id: "h1",
      name: "page.html",
      mimeType: "text/html",
      text: "<h1>x</h1>",
    });
    const { entries, failures } = await extractDocumentContext([latin1, page], t);
    expect(entries.map((entry) => [entry.id, entry.text])).toEqual([["h1", "Policy"]]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("latin1.txt");
    expect(readTextMock).toHaveBeenCalledTimes(1);
  });
});

describe("extractDocumentContext — per-entry budget", () => {
  it("truncates an over-budget document to <= the byte cap and appends the marker", async () => {
    // 70 000 ASCII bytes — over the 65 536 cap.
    const big = "a".repeat(70_000);
    const { entries } = await extractDocumentContext([makeDoc({ id: "big", text: big })], t);

    const entry = entries[0];
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    expect(entry.truncated).toBe(true);
    expect(entry.truncationMarker).toBe(DOCUMENT_TRUNCATION_MARKER);
    expect(utf8Bytes(entry.text)).toBeLessThanOrEqual(MAX_DOCUMENT_CONTEXT_TEXT_BYTES);
    expect(entry.extractedBytes).toBe(utf8Bytes(entry.text));
    expect(entry.text).toHaveLength(MAX_DOCUMENT_CONTEXT_TEXT_BYTES);
  });

  it("never splits a multi-byte code point at the budget boundary", async () => {
    // Each 漢 is 3 UTF-8 bytes. 22_000 of them = 66_000 bytes (> 65_536). The truncation
    // must land on a code-point boundary so the result re-encodes without replacement chars.
    const big = "漢".repeat(22_000);
    const { entries } = await extractDocumentContext([makeDoc({ id: "cjk", text: big })], t);

    const entry = entries[0];
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    expect(utf8Bytes(entry.text)).toBeLessThanOrEqual(MAX_DOCUMENT_CONTEXT_TEXT_BYTES);
    // Re-encode/decode round-trips with no replacement char => no split surrogate.
    expect(entry.text).not.toContain("\uFFFD");
    // 65_536 / 3 = 21_845 whole chars; the 21_846th would overflow.
    expect(entry.text).toHaveLength(21_845);
  });
});

describe("extractDocumentContext — aggregate budget", () => {
  it("truncates a later document so the running total never exceeds the aggregate cap", async () => {
    // First doc consumes the full per-entry cap (64 KiB). Three more of 64 KiB each would be
    // 256 KiB total which is exactly the aggregate cap; a fifth must be dropped.
    const chunk = "a".repeat(MAX_DOCUMENT_CONTEXT_TEXT_BYTES);
    const docs: PendingDocument[] = [
      makeDoc({ id: "a", name: "a.txt", text: chunk }),
      makeDoc({ id: "b", name: "b.txt", text: chunk }),
      makeDoc({ id: "c", name: "c.txt", text: chunk }),
      makeDoc({ id: "d", name: "d.txt", text: chunk }),
    ];
    const { entries } = await extractDocumentContext(docs, t);

    const total = entries.reduce(
      (sum, e) => sum + utf8Bytes(e.text) + utf8Bytes(e.truncationMarker ?? ""),
      0,
    );
    expect(total).toBeLessThanOrEqual(MAX_AGGREGATE_DOCUMENT_BYTES);
    // a + b + c each 64 KiB = 192 KiB; d gets the remaining 64 KiB minus the markers already
    // spent — so d is present but truncated.
    expect(entries.map((e) => e.id)).toEqual(["a", "b", "c", "d"]);
    expect(entries[3]?.truncated).toBe(true);
  });

  it("drops a document entirely when zero aggregate budget remains — and says so (C075)", async () => {
    const chunk = "a".repeat(MAX_DOCUMENT_CONTEXT_TEXT_BYTES);
    // Four full 64 KiB docs already saturate the 256 KiB aggregate; a fifth gets nothing.
    const docs: PendingDocument[] = [
      makeDoc({ id: "a", name: "a.txt", text: chunk }),
      makeDoc({ id: "b", name: "b.txt", text: chunk }),
      makeDoc({ id: "c", name: "c.txt", text: chunk }),
      makeDoc({ id: "d", name: "d.txt", text: chunk }),
      makeDoc({ id: "e", name: "/Users/secret/e.txt", text: chunk }),
    ];
    const { entries, failures } = await extractDocumentContext(docs, t);
    expect(entries.map((e) => e.id)).not.toContain("e");
    const total = entries.reduce(
      (sum, e) => sum + utf8Bytes(e.text) + utf8Bytes(e.truncationMarker ?? ""),
      0,
    );
    expect(total).toBeLessThanOrEqual(MAX_AGGREGATE_DOCUMENT_BYTES);
    // The completely-dropped document must surface a basename-only message instead of vanishing.
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('"e.txt"');
    expect(failures[0]).toContain("256 KB");
    expect(failures[0]).not.toContain("/Users/");
  });

  it("caps the number of emitted entries at MAX_DOCUMENT_CONTEXT_ENTRIES and reports the rest (C075)", async () => {
    const docs: PendingDocument[] = Array.from({ length: 20 }, (_unused, i) =>
      makeDoc({ id: `d${String(i)}`, name: `d${String(i)}.txt`, text: "x" }),
    );
    const { entries, failures } = await extractDocumentContext(docs, t);
    expect(entries.length).toBeLessThanOrEqual(MAX_DOCUMENT_CONTEXT_ENTRIES);
    // d16..d19 fall over the 16-entry cap — each must produce a count-skip message.
    expect(failures).toHaveLength(4);
    expect(failures.join(" ")).toContain('"d16.txt"');
    expect(failures.join(" ")).toContain('"d19.txt"');
    expect(failures.join(" ")).toContain("first 16 documents");
  });

  it("stays silent for genuinely empty files but discloses a document no text came from", async () => {
    const { entries, failures } = await extractDocumentContext(
      [
        makeDoc({ id: "empty", name: "empty.txt", text: "" }),
        {
          ...makeDoc({ id: "pdf", name: "/Users/secret/spec.pdf", text: "x" }),
          mimeType: "application/pdf",
        },
      ],
      t,
    );
    expect(entries).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('"spec.pdf"');
    expect(failures[0]).toContain("without document text");
    expect(failures[0]).not.toContain("/Users/");
  });
});

// Owner decision 2026-11-29: every format is accepted. A document the browser cannot read is read
// by Keiko's attachment reader, so its text reaches every model, whether or not it reads files.
describe("extractDocumentContext — documents read by Keiko's attachment reader", () => {
  const pdf = (name = "spec.pdf"): PendingDocument => ({
    ...makeDoc({ id: "pdf", name, text: "%PDF-1.7" }),
    mimeType: "application/pdf",
  });

  it("puts a PDF's text into the context, sent once to the reader", async () => {
    readTextMock.mockResolvedValue({ outcome: "extracted", format: "pdf", text: "Revenue 42" });
    const { entries, failures } = await extractDocumentContext([pdf()], t);
    expect(failures).toEqual([]);
    expect(entries).toEqual([
      expect.objectContaining({ displayName: "spec.pdf", text: "Revenue 42", truncated: false }),
    ]);
    expect(readTextMock).toHaveBeenCalledTimes(1);
    expect(readTextMock.mock.calls[0]?.[0]).toMatchObject({
      name: "spec.pdf",
      mimeType: "application/pdf",
      contentBase64: btoa("%PDF-1.7"),
    });
  });

  it("marks a text the reader already cut as truncated", async () => {
    readTextMock.mockResolvedValue({ outcome: "extracted", text: "head", truncated: true });
    const { entries } = await extractDocumentContext([pdf()], t);
    expect(entries[0]).toMatchObject({
      text: "head",
      truncated: true,
      truncationMarker: DOCUMENT_TRUNCATION_MARKER,
    });
  });

  it.each([
    ["no-text-layer", "holds no readable text"],
    ["empty", "holds no readable text"],
    ["encrypted", "protected (password or certificate) or stored in an old Office format"],
    ["malformed", "without document text"],
    ["unsupported-format", "without document text"],
  ])("names why no text came from a %s document", async (outcome, notice) => {
    readTextMock.mockResolvedValue({ outcome });
    const { entries, failures } = await extractDocumentContext([pdf("/Users/secret/a.pdf")], t);
    expect(entries).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('"a.pdf"');
    expect(failures[0]).toContain(notice);
    expect(failures[0]).not.toContain("/Users/");
  });

  // FU-1223-01.3: a small file can unpack above the size limit, so the notice names that size and
  // the way out in both languages instead of the generic "no text" sentence.
  it.each([
    [
      "en",
      '"a.docx" is too large when unpacked — your message will be sent without it. Split the document into smaller files and attach those.',
    ],
    [
      "de",
      "„a.docx“ ist entpackt zu groß — deine Nachricht wird ohne die Datei gesendet. Teile das Dokument in kleinere Dateien auf und hänge diese an.",
    ],
  ] as const)("names the unpacked size and the next step in %s", async (locale, notice) => {
    await loadLocaleMessages(locale);
    onTestFinished(resetLoadedMessageCatalogs);
    readTextMock.mockResolvedValue({ outcome: "oversized" });
    const { entries, failures } = await extractDocumentContext(
      [pdf("/Users/secret/a.docx")],
      (key, values) => translate(locale, key, values),
    );
    expect(entries).toEqual([]);
    expect(failures).toEqual([notice]);
  });

  it("drops a document whose reading failed, naming it, and keeps the others", async () => {
    readTextMock.mockRejectedValue(new Error("network down"));
    const { entries, failures } = await extractDocumentContext(
      [pdf(), makeDoc({ id: "t", name: "notes.txt", text: "kept" })],
      t,
    );
    expect(entries.map((entry) => entry.displayName)).toEqual(["notes.txt"]);
    expect(failures[0]).toContain('"spec.pdf"');
  });
  // Review 2026-11-29: a cancelled send kept uploading and reading every later attachment.
  it("passes the send's signal to the reader and starts no file after a cancel", async () => {
    const controller = new AbortController();
    readTextMock.mockImplementation(async (_input: unknown, signal?: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });
    const { entries } = await extractDocumentContext(
      [pdf(), pdf("second.pdf"), makeDoc({ id: "t", name: "notes.txt", text: "later" })],
      t,
      controller.signal,
    );
    expect(readTextMock).toHaveBeenCalledTimes(1);
    expect(entries).toEqual([]);
  });
});

describe("extractDocumentContext — bounded prefix read (GEN-PERF-CHAT-013)", () => {
  it("reads only the budgeted prefix via slice(), never the whole file", async () => {
    // 8 MiB file. The whole-file path would call file.text() (or slice the whole blob); the
    // bounded path must slice at most ~64 KiB + marker + a few bytes of overshoot.
    const eightMiB = "a".repeat(8 * 1024 * 1024);
    const file = new File([eightMiB], "big.txt", { type: "text/plain" });

    const sliceCalls: Array<{ start?: number | undefined; end?: number | undefined }> = [];
    const realSlice = file.slice.bind(file);
    let wholeTextCalled = false;
    Object.defineProperty(file, "slice", {
      value: (start?: number, end?: number, contentType?: string) => {
        sliceCalls.push({ start, end });
        return realSlice(start, end, contentType);
      },
    });
    Object.defineProperty(file, "text", {
      value: () => {
        wholeTextCalled = true;
        return Promise.resolve(eightMiB);
      },
    });

    const doc: PendingDocument = {
      id: "big",
      name: "big.txt",
      mimeType: "text/plain",
      sizeBytes: eightMiB.length,
      file,
    };
    const { entries } = await extractDocumentContext([doc], t);

    // The whole-file text() reader must NOT be used.
    expect(wholeTextCalled).toBe(false);
    // Exactly one slice, bounded well under the file size.
    expect(sliceCalls).toHaveLength(1);
    const call = sliceCalls[0];
    expect(call?.start).toBe(0);
    expect(call?.end).toBeDefined();
    // end <= 64 KiB + marker bytes + 4 (overshoot); comfortably under a MiB.
    const markerBytes = utf8Bytes(DOCUMENT_TRUNCATION_MARKER);
    expect(call?.end).toBeLessThanOrEqual(MAX_DOCUMENT_CONTEXT_TEXT_BYTES + markerBytes + 4);
    // Still produces a correctly truncated entry.
    expect(entries[0]?.truncated).toBe(true);
    expect(utf8Bytes(entries[0]?.text ?? "")).toBeLessThanOrEqual(MAX_DOCUMENT_CONTEXT_TEXT_BYTES);
  });

  it("yields a byte-identical entry to the whole-file path for a below-budget file", async () => {
    const text = "# Notes\nHello 漢字 🎉 world.";
    // Reference entry from the ordinary (real File) path.
    const { entries: ref } = await extractDocumentContext(
      [makeDoc({ id: "d1", name: "notes.md", mimeType: "text/markdown", text })],
      t,
    );

    // A File whose whole-file text() throws — proving the bounded prefix slice produced the entry.
    const file = new File([text], "notes.md", { type: "text/markdown" });
    Object.defineProperty(file, "text", {
      value: () => Promise.reject(new Error("whole-file text() must not be called")),
    });
    const doc: PendingDocument = {
      id: "d1",
      name: "notes.md",
      mimeType: "text/markdown",
      sizeBytes: utf8Bytes(text),
      file,
    };
    const { entries: bounded } = await extractDocumentContext([doc], t);

    expect(bounded).toEqual(ref);
    expect(bounded[0]?.text).toBe(text);
    expect(bounded[0]?.truncated).toBe(false);
  });
});

describe("extractDocumentContext — unreadable files", () => {
  it("reports a fixed, path-safe failure and never throws", async () => {
    const { entries, failures } = await extractDocumentContext(
      [makeUnreadableDoc("locked.txt")],
      t,
    );
    expect(entries).toEqual([]);
    expect(failures).toHaveLength(1);
    const message = failures[0] ?? "";
    expect(message).toContain("locked.txt");
    expect(message).not.toContain("/Users/");
    expect(message).not.toContain("EACCES");
    // C317 — the message is shown BEFORE the send and must not claim other attachments
    // "were still sent" (false for a single attachment, past tense before the send).
    expect(message).not.toContain("other attachments");
    expect(message).not.toContain("were still sent");
  });

  it("emits readable docs and reports only the unreadable ones", async () => {
    const { entries, failures } = await extractDocumentContext(
      [makeDoc({ id: "ok", name: "ok.txt", text: "fine" }), makeUnreadableDoc("bad.txt")],
      t,
    );
    expect(entries.map((e) => e.id)).toEqual(["ok"]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("bad.txt");
  });
});
