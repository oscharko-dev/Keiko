import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import type { DocumentId, LargeDocumentResourcePolicy } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it, vi } from "vitest";

import {
  runProgressiveExtraction,
  syntheticProgressiveExtractor,
  syntheticStreamingSource,
} from "./index.js";
import type { ProgressiveExtractionOptions, ProgressiveExtractionWindow } from "./index.js";

const DOC = "doc-1" as DocumentId;

function expectedPageText(pageNumber: number, pageChars: number): string {
  let out = "";
  for (let k = 0; k < pageChars; k += 1) {
    out += String.fromCharCode(0x41 + ((pageNumber + k) % 26));
  }
  return out;
}

function expectedDocText(totalPages: number, pageChars: number): string {
  const pages: string[] = [];
  for (let p = 1; p <= totalPages; p += 1) pages.push(expectedPageText(p, pageChars));
  return pages.join("\n\n");
}

function options(
  overrides: Partial<ProgressiveExtractionOptions> = {},
  policy: LargeDocumentResourcePolicy = DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
): ProgressiveExtractionOptions {
  return {
    documentId: DOC,
    extension: "synthetic",
    mediaType: "application/octet-stream",
    policy,
    now: () => 0,
    ...overrides,
  };
}

function collectingSink(): {
  windows: ProgressiveExtractionWindow[];
  text: () => string;
  onWindow: (w: ProgressiveExtractionWindow) => void;
} {
  const windows: ProgressiveExtractionWindow[] = [];
  return {
    windows,
    text: () => windows.map((w) => w.text).join(""),
    onWindow: (w): void => {
      windows.push(w);
    },
  };
}

describe("runProgressiveExtraction", () => {
  it("extracts a document in bounded windows whose texts concatenate to the full document", async () => {
    const config = { totalPages: 5, pageChars: 10, pagesPerWindow: 2 };
    const sink = collectingSink();
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options(),
      sink,
    );

    expect(summary.pageCount).toBe(5);
    expect(summary.windowCount).toBe(3);
    expect(summary.coverage).toBe("complete");
    expect(summary.stopReason).toBe("completed");
    // No window holds more than one window's worth of pages.
    for (const w of sink.windows) {
      expect(w.pages.length).toBeLessThanOrEqual(config.pagesPerWindow);
    }
    expect(sink.text()).toBe(expectedDocText(5, 10));
  });

  it("aligns page character offsets with the concatenated persisted text", async () => {
    const config = { totalPages: 4, pageChars: 8, pagesPerWindow: 2 };
    const sink = collectingSink();
    await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options(),
      sink,
    );
    const fullText = sink.text();
    for (const w of sink.windows) {
      for (const page of w.pages) {
        expect(fullText.slice(page.characterStart, page.characterEnd)).toBe(
          expectedPageText(page.pageNumber, config.pageChars),
        );
      }
    }
  });

  it("stops at the extracted-text byte limit with partial coverage and a policy diagnostic", async () => {
    const config = { totalPages: 100, pageChars: 100, pagesPerWindow: 1 };
    const sink = collectingSink();
    const policy: LargeDocumentResourcePolicy = {
      ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
      maxExtractedTextBytes: 250,
    };
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options({}, policy),
      sink,
    );
    expect(summary.coverage).toBe("partial");
    expect(summary.stopReason).toBe("extracted-text-limit");
    expect(summary.diagnostics.some((d) => d.code === "RESOURCE_POLICY_EXCEEDED")).toBe(true);
    // The over-limit window was not persisted.
    expect(summary.extractedTextBytes).toBeLessThanOrEqual(250);
  });

  it("stops at the parser-unit limit", async () => {
    const config = { totalPages: 50, pageChars: 5, pagesPerWindow: 1 };
    const policy: LargeDocumentResourcePolicy = {
      ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
      maxParserUnits: 3,
    };
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options({}, policy),
      collectingSink(),
    );
    expect(summary.stopReason).toBe("unit-limit");
    expect(summary.pageCount).toBeLessThanOrEqual(3);
  });

  it("cancels deterministically with partial coverage when the signal is aborted", async () => {
    const config = { totalPages: 20, pageChars: 10, pagesPerWindow: 2 };
    const controller = new AbortController();
    const sink = {
      count: 0,
      onWindow: (): void => {
        sink.count += 1;
        if (sink.count === 2) controller.abort();
      },
    };
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options({ signal: controller.signal }),
      sink,
    );
    expect(summary.stopReason).toBe("cancelled");
    expect(summary.coverage).toBe("partial");
    expect(summary.pageCount).toBeLessThan(40);
  });

  it("reports cancelled, not complete, when the extractor stops on abort without another window", async () => {
    // The PDF extractor returns silently when it sees the abort between pages; the driver never
    // sees a further window, so the loop ends "naturally" with pages missing.
    const config = { totalPages: 20, pageChars: 10, pagesPerWindow: 2 };
    const controller = new AbortController();
    const inner = syntheticProgressiveExtractor(config);
    const extractor = {
      ...inner,
      extractWindows: async function* (
        source: Parameters<typeof inner.extractWindows>[0],
        opts: Parameters<typeof inner.extractWindows>[1],
      ): AsyncGenerator<ProgressiveExtractionWindow> {
        for await (const window of inner.extractWindows(source, opts)) {
          yield window;
          controller.abort();
          return;
        }
      },
    };
    const summary = await runProgressiveExtraction(
      extractor,
      syntheticStreamingSource(config),
      options({ signal: controller.signal }),
      collectingSink(),
    );
    expect(summary.stopReason).toBe("cancelled");
    expect(summary.coverage).toBe("partial");
    expect(summary.pageCount).toBe(2);
  });

  it("keeps a run that finished before any abort complete", async () => {
    const config = { totalPages: 4, pageChars: 10, pagesPerWindow: 2 };
    const controller = new AbortController();
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options({ signal: controller.signal }),
      collectingSink(),
    );
    expect(summary.stopReason).toBe("completed");
    expect(summary.coverage).toBe("complete");
  });

  it("resumes from a page cursor and keeps offsets aligned with a full run", async () => {
    const config = { totalPages: 6, pageChars: 7, pagesPerWindow: 2 };
    // Page boundaries: page p ends at characterEnd. After pages 1..2 (each 7 chars + one "\n\n"):
    const endOfPage2 = config.pageChars + 2 + config.pageChars; // 7 + 2 + 7 = 16
    const sink = collectingSink();
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options({ resumeFromPage: 2, resumeCharacterStart: endOfPage2 }),
      sink,
    );
    expect(summary.pageCount).toBe(6); // durable cursor after pages 3..6 are appended
    const fullText = expectedDocText(6, config.pageChars);
    for (const w of sink.windows) {
      for (const page of w.pages) {
        expect(fullText.slice(page.characterStart, page.characterEnd)).toBe(
          expectedPageText(page.pageNumber, config.pageChars),
        );
      }
    }
  });

  it("keeps reading a healthy document whose whole run is longer than the wall-clock bound", async () => {
    // Owner decision 2026-11-24: a fixed bound that ends healthy work is a defect. Each window
    // finishes well inside the bound, so the run must complete however long it takes in total.
    const config = { totalPages: 6, pageChars: 5, pagesPerWindow: 1 };
    const policy: LargeDocumentResourcePolicy = {
      ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
      maxWallClockMs: 1_000,
    };
    let clock = 0;
    const tick = (): number => {
      clock += 400;
      return clock;
    };
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options({ now: tick }, policy),
      collectingSink(),
    );
    expect(clock).toBeGreaterThan(policy.maxWallClockMs);
    expect(summary.stopReason).toBe("completed");
    expect(summary.coverage).toBe("complete");
    expect(summary.pageCount).toBe(6);
  });

  it.each(["timeout", "cancelled"])(
    "settles a pending read even if the reader ignores its signal (%s)",
    async (reason) => {
      vi.useFakeTimers();
      const config = { totalPages: 2, pageChars: 4, pagesPerWindow: 1 };
      const inner = syntheticProgressiveExtractor(config);
      const controller = new AbortController();
      const sink = collectingSink();
      let resume: (() => void) | undefined;
      const stalled = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let reader: AbortSignal | undefined;
      const extractor = {
        ...inner,
        async *extractWindows(
          source: Parameters<typeof inner.extractWindows>[0],
          opts: ProgressiveExtractionOptions,
        ): AsyncGenerator<ProgressiveExtractionWindow> {
          reader = opts.windowSignal;
          for await (const window of inner.extractWindows(source, opts)) {
            yield window;
            await stalled;
            throw new Error("late reader failure");
          }
        },
      };
      try {
        const result = runProgressiveExtraction(
          extractor,
          syntheticStreamingSource(config),
          options(
            { signal: controller.signal },
            { ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY, maxWallClockMs: 100 },
          ),
          sink,
        );
        const done = vi.fn();
        void result.then(done);
        await vi.advanceTimersByTimeAsync(99);
        expect(sink.windows).toHaveLength(1);
        expect(done).not.toHaveBeenCalled();
        if (reason === "cancelled") controller.abort();
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toHaveBeenCalledWith(
          expect.objectContaining({ stopReason: reason, coverage: "partial", pageCount: 1 }),
        );
        expect(reader?.aborted).toBe(true);
        expect(controller.signal.aborted).toBe(reason === "cancelled");
        expect(vi.getTimerCount()).toBe(0);
        const summary = await result;
        expect(summary.diagnostics).toHaveLength(reason === "timeout" ? 1 : 0);
      } finally {
        resume?.();
        vi.useRealTimers();
      }
    },
  );

  it("still stops a window that makes no progress within the wall-clock bound", async () => {
    const config = { totalPages: 6, pageChars: 5, pagesPerWindow: 1 };
    const policy: LargeDocumentResourcePolicy = {
      ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
      maxWallClockMs: 1_000,
    };
    // start, then (check, flushed) per window: two quick windows, then a stalled third.
    const times = [0, 100, 200, 300, 400, 5_000];
    let call = 0;
    const clock = (): number => times[Math.min(call++, times.length - 1)] ?? 0;
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options({ now: clock }, policy),
      collectingSink(),
    );
    expect(summary.stopReason).toBe("timeout");
    expect(summary.coverage).toBe("partial");
    expect(summary.pageCount).toBe(2);
  });

  it.each(["OCR_ENGINE_FAILED", "OCR_TIMEOUT", "OCR_INPUT_REFUSED"])(
    "reports partial coverage when a page was refused with %s",
    async (code) => {
      const extractor = syntheticProgressiveExtractor({
        totalPages: 2,
        pageChars: 8,
        pagesPerWindow: 2,
      });
      const summary = await runProgressiveExtraction(
        {
          ...extractor,
          async *extractWindows(input, extraction) {
            for await (const window of extractor.extractWindows(input, extraction)) {
              yield {
                ...window,
                diagnostics: [{ documentId: DOC, code, severity: "warning", message: "refused" }],
              };
            }
          },
        },
        syntheticStreamingSource({ totalPages: 2, pageChars: 8, pagesPerWindow: 2 }),
        options(),
        collectingSink(),
      );

      expect(summary.coverage).toBe("partial");
    },
  );

  it("reports no coverage for an empty document", async () => {
    const config = { totalPages: 0, pageChars: 10, pagesPerWindow: 2 };
    const summary = await runProgressiveExtraction(
      syntheticProgressiveExtractor(config),
      syntheticStreamingSource(config),
      options(),
      collectingSink(),
    );
    expect(summary.pageCount).toBe(0);
    expect(summary.coverage).toBe("none");
  });
});

describe("syntheticStreamingSource", () => {
  it("generates deterministic windowed bytes without materializing the whole document", async () => {
    const config = { totalPages: 1024, pageChars: 1024, pagesPerWindow: 8 };
    const source = syntheticStreamingSource(config);
    expect(source.totalBytes).toBe(1024 * (1024 + 2) - 2);
    const a = await source.readWindow?.(0, 16);
    const b = await source.readWindow?.(0, 16);
    expect(a).toEqual(b);
    expect(a?.length).toBe(16);
  });
});
