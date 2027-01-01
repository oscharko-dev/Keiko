// A workbook is read on the server's event loop. Read in one piece, a sheet of 20,000 rows held every
// other request for seconds (FU-1223-01.2). These tests measure turns of the event loop, never time:
// the injected clock notes the turn in which the parser asks it, which it does once per shared string,
// between rows and once per projected line.

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { CancelledError } from "@oscharko-dev/keiko-security";

import { freshStore, sampleCapsuleInput } from "../_support.js";
import { extractBoundedDocumentText } from "../bounded-document-extraction.js";
import { createCapsule } from "../capsule-lifecycle.js";
import { extractDocument } from "../discovery/extract.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import type { KnowledgeStore } from "../store.js";
import { createDefaultParserRegistry } from "./index.js";
import { selectionFromBytes } from "./parser-test-fixtures.js";
import { buildParserOptions } from "./registry.js";
import { buildWorkbook, rowXml, sheetXml } from "./xlsx-workbook-fixtures.js";
import { xlsxParser } from "./xlsx-parser.js";

const ROWS = 2_000;
const COLUMNS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"] as const;
const MAX_BYTES = 8 * 1024 * 1024;

/** Every cell a shared string, the way Excel stores text. */
function largeWorkbook(edition = "Value"): Uint8Array {
  const strings: string[] = [];
  const rows = Array.from({ length: ROWS }, (_row, index) => {
    const cells = COLUMNS.map((column) => {
      strings.push(
        index === 0 ? `Header ${column}` : `${edition} of ${column} in row ${String(index)}`,
      );
      return `<c r="${column}${String(index + 1)}" t="s"><v>${String(strings.length - 1)}</v></c>`;
    });
    return rowXml(index + 1, cells.join(""));
  });
  return buildWorkbook({
    sheets: [{ name: "Data", xml: sheetXml(rows.join("")) }],
    sharedStrings: `<sst>${strings.map((text) => `<si><t>${text}</t></si>`).join("")}</sst>`,
  });
}

interface TurnClock {
  readonly now: () => number;
  /** The turn of each reading of the clock, in order. */
  readonly turns: readonly number[];
}

let stopTurns: () => void = () => undefined;

function turnClock(onReading: (readings: number) => void = () => undefined): TurnClock {
  const turns: number[] = [];
  let turn = 0;
  let handle: NodeJS.Immediate | undefined;
  const next = (): void => {
    turn += 1;
    handle = setImmediate(next);
  };
  handle = setImmediate(next);
  stopTurns = (): void => {
    clearImmediate(handle);
  };
  return {
    turns,
    now: (): number => {
      turns.push(turn);
      onReading(turns.length);
      return 0;
    },
  };
}

/** The share of all clock readings that fell into the busiest single turn of the event loop. */
function busiestTurnShare(clock: TurnClock): number {
  expect(clock.turns.length).toBeGreaterThan(0);
  const readings = new Map<number, number>();
  for (const turn of clock.turns) readings.set(turn, (readings.get(turn) ?? 0) + 1);
  return Math.max(...readings.values()) / clock.turns.length;
}

afterEach(() => {
  stopTurns();
});

describe("a large workbook leaves the event loop free", () => {
  it("is parsed over many turns, with every row intact", async () => {
    const clock = turnClock();
    const result = await xlsxParser.parseAsync(
      selectionFromBytes(largeWorkbook(), { extension: "xlsx" }),
      buildParserOptions({ now: clock.now }),
    );

    expect(result.units).toHaveLength(ROWS - 1);
    expect(result.diagnostics).toEqual([]);
    expect(busiestTurnShare(clock)).toBeLessThan(0.5);
  });

  it("yields inside one very wide row, not only between rows", async () => {
    const cells = Array.from({ length: 12_000 }, () => "<c><v>12345678</v></c>".padEnd(60)).join(
      "",
    );
    const clock = turnClock();
    const result = await xlsxParser.parseAsync(
      selectionFromBytes(
        buildWorkbook({ sheets: [{ name: "W", xml: sheetXml(rowXml(1, cells)) }] }),
        {
          extension: "xlsx",
        },
      ),
      buildParserOptions({ now: clock.now }),
    );

    expect(result.units).toHaveLength(1);
    // The last three readings: before the row is read, before its line is emitted, the end.
    const [beforeRow = 0, beforeLine = 0] = clock.turns.slice(-3);
    expect(beforeLine - beforeRow).toBeGreaterThan(2);
  });

  it("reads an attachment over many turns", async () => {
    const clock = turnClock();
    const result = await extractBoundedDocumentText(
      { bytes: largeWorkbook(), extension: "xlsx" },
      {
        maxInputBytes: MAX_BYTES,
        maxOutputBytes: MAX_BYTES,
        maxUnits: ROWS,
        timeoutMs: 60_000,
        now: clock.now,
      },
    );

    expect(result.outcome).toBe("extracted");
    expect(result.truncated).toBe(false);
    expect(result.text).toContain("Value of A in row 1");
    expect(result.text).toContain(`Value of J in row ${String(ROWS - 1)}`);
    expect(result.text.match(/Value of [A-J] in row \d+/gu)).toHaveLength(
      COLUMNS.length * (ROWS - 1),
    );
    expect(busiestTurnShare(clock)).toBeLessThan(0.5);
  });

  it("stops when the caller aborts while the workbook is being read", async () => {
    const controller = new AbortController();
    const expected = COLUMNS.length * ROWS;
    const clock = turnClock((readings) => {
      // An abort can only arrive as an event, which needs a turn of the event loop.
      if (readings !== 100) return;
      setImmediate(() => {
        controller.abort();
      });
    });

    await expect(
      extractBoundedDocumentText(
        { bytes: largeWorkbook(), extension: "xlsx" },
        {
          maxInputBytes: MAX_BYTES,
          maxOutputBytes: MAX_BYTES,
          maxUnits: ROWS,
          timeoutMs: 60_000,
          signal: controller.signal,
          now: clock.now,
        },
      ).then((result) => result.outcome),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(clock.turns.length).toBeLessThan(expected / 2);
  });
});

describe("a large workbook in a Knowledge Pod leaves the event loop free", () => {
  let store: KnowledgeStore;
  let cleanup: () => void;

  beforeEach(() => {
    ({ store, cleanup } = freshStore());
  });

  afterEach(() => {
    cleanup();
  });

  it("is extracted over many turns", async () => {
    const root = "/fixtures/kb";
    const bytes = largeWorkbook();
    const capsule = createCapsule(store, sampleCapsuleInput());
    const source = addSourceToCapsule(store, capsule.id, {
      id: "src-1" as KnowledgeSourceId,
      displayName: "Fixture",
      tags: [],
      scope: folderScope(root),
    });
    const clock = turnClock();

    const result = await extractDocument(
      {
        store,
        fs: memoryFs(root, [{ relativePath: "data.xlsx", content: bytes }]),
        parserRegistry: createDefaultParserRegistry(),
      },
      {
        capsuleId: capsule.id,
        source,
        file: { relativePath: "data.xlsx", sizeBytes: bytes.byteLength },
        parserOptions: buildParserOptions({ now: clock.now }),
      },
    );

    expect(result.outcome.kind).toBe("persisted");
    expect(busiestTurnShare(clock)).toBeLessThan(0.5);
  });

  it("keeps the previous workbook text when extraction is cancelled", async () => {
    const root = "/fixtures/kb";
    const relativePath = "data.xlsx";
    const capsule = createCapsule(store, sampleCapsuleInput());
    const source = addSourceToCapsule(store, capsule.id, {
      id: "src-1" as KnowledgeSourceId,
      displayName: "Fixture",
      tags: [],
      scope: folderScope(root),
    });
    const parserRegistry = createDefaultParserRegistry();
    const extract = (
      bytes: Uint8Array,
      parserOptions = buildParserOptions(),
    ): ReturnType<typeof extractDocument> =>
      extractDocument(
        { store, fs: memoryFs(root, [{ relativePath, content: bytes }]), parserRegistry },
        {
          capsuleId: capsule.id,
          source,
          file: { relativePath, sizeBytes: bytes.byteLength },
          parserOptions,
        },
      );
    expect((await extract(largeWorkbook("Prior"))).outcome.kind).toBe("persisted");
    const rows = store._internal.db.prepare(
      "SELECT documents.content_hash, length(document_texts.normalized_text) AS chars " +
        "FROM documents JOIN document_texts ON document_texts.capsule_id = documents.capsule_id " +
        "AND document_texts.document_id = documents.id",
    );
    const before = rows.all();
    expect(before).toHaveLength(1);
    expect(typeof before[0]?.content_hash).toBe("string");
    expect(before[0]?.chars).toBeGreaterThan(0);
    const controller = new AbortController();
    const clock = turnClock((readings) => {
      if (readings === 100)
        setImmediate(() => {
          controller.abort();
        });
    });

    const result = await extract(
      largeWorkbook("Later"),
      buildParserOptions({ now: clock.now, signal: controller.signal }),
    );

    expect(result.outcome).toMatchObject({ kind: "failed", error: { code: "CANCELLED" } });
    expect(rows.all()).toEqual(before);
  });
});
