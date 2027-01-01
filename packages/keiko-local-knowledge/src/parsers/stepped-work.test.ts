import { describe, expect, it } from "vitest";

import { runAtOnce, runOverTurns, WORK_PER_TURN, type SteppedWork } from "./stepped-work.js";
import { emitProjectedLinesInSteps, projectTableInSteps, type TabularRow } from "./tabular.js";
import { selectionFromText } from "./parser-test-fixtures.js";
import { buildParserOptions } from "./registry.js";
import { applyMergedCells, type MergeCell, type MergeRow } from "./xlsx-merged-cells.js";

function* steps(sizes: readonly number[]): SteppedWork<string> {
  for (const size of sizes) yield size;
  return "done";
}

/** The turns of the event loop that pass while the work runs. */
async function turnsDuring(work: SteppedWork<unknown>): Promise<number> {
  let turns = 0;
  let handle: NodeJS.Immediate | undefined;
  const next = (): void => {
    turns += 1;
    handle = setImmediate(next);
  };
  handle = setImmediate(next);
  try {
    await runOverTurns(work);
    return turns;
  } finally {
    clearImmediate(handle);
  }
}

function sizesOf(work: SteppedWork<unknown>): readonly number[] {
  return [...work];
}

describe("runOverTurns", () => {
  it("returns the value of the work", async () => {
    await expect(runOverTurns(steps([1, WORK_PER_TURN, 1]))).resolves.toBe("done");
    await expect(runOverTurns(steps([]))).resolves.toBe("done");
  });

  it("keeps small work in one turn and gives a turn back per full share", async () => {
    expect(await turnsDuring(steps([WORK_PER_TURN - 1]))).toBe(0);
    expect(await turnsDuring(steps(Array.from({ length: 6 }, () => WORK_PER_TURN / 2)))).toBe(3);
  });

  it.each([1, WORK_PER_TURN])("keeps a non-Error cause after %i units", async (size) => {
    const cause = Symbol("parser");
    function* failing(): SteppedWork<void> {
      yield size;
      AbortSignal.abort(cause).throwIfAborted();
    }
    const result = runOverTurns(failing());
    await expect(result).rejects.toBeInstanceOf(Error);
    await expect(result).rejects.toHaveProperty("cause", cause);
  });

  it("rejects with the error of the work", async () => {
    function* failing(): SteppedWork<never> {
      yield WORK_PER_TURN;
      throw new Error("broken part");
    }
    await expect(runOverTurns(failing())).rejects.toThrow("broken part");
  });
});

describe("runAtOnce", () => {
  it("returns the same value without a turn", () => {
    expect(runAtOnce(steps([WORK_PER_TURN, WORK_PER_TURN]))).toBe("done");
  });
});

describe("the phases between the rows and the text are steps too", () => {
  const rows: readonly TabularRow[] = Array.from({ length: 50 }, (_row, index) => ({
    rowNumber: index + 1,
    // Numbers only: no row is a header, so the search for one visits every row.
    cells: [{ columnIndex: 0, value: String(1_000 + index) }],
  }));

  it("the header search and the projection each step once per row", () => {
    const sizes = sizesOf(projectTableInSteps("T", rows, String));
    expect(sizes).toHaveLength(2 * rows.length);
    expect(sizes.every((size) => size > 0)).toBe(true);
  });

  it("the emission steps by the text it wrote", () => {
    const lines = runAtOnce(projectTableInSteps("T", rows, String));
    const work = emitProjectedLinesInSteps(
      lines,
      selectionFromText("", { extension: "xlsx" }),
      buildParserOptions({ now: () => 0 }),
      0,
    );
    expect(sizesOf(work)).toEqual(lines.map((line) => line.text.length));
  });

  it("a merged range steps once per row it covers", () => {
    const merged: MergeRow<MergeCell>[] = rows.map((row) => ({
      rowNumber: row.rowNumber,
      cells: [{ columnIndex: row.rowNumber === 1 ? 0 : 1, value: "x" }],
      folded: false,
    }));
    const range = { firstRow: 1, lastRow: rows.length, firstColumn: 0, lastColumn: 0 };
    const work = applyMergedCells(merged, [range], (columnIndex, value) => ({
      columnIndex,
      value,
    }));
    expect(sizesOf(work)).toHaveLength(rows.length - 1);
  });
});
