import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";

import {
  codingRuntimeRepeatability,
  formatCodingRuntimeRepeatability,
  runStudy,
} from "../instrument-msa.mjs";

function rows(table) {
  return table.split(/\r?\n/u).map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim().replace(/^-{3,}$/u, "---")),
  );
}

const published = readFileSync(
  new URL("../../docs/qa/instruments/msa/2026-12-18-stage-1.md", import.meta.url),
  "utf8",
)
  .split(/\r?\n\r?\n/u)
  .filter((block) => block.startsWith("|"))
  .map(rows);

it("reproduces both nightly detection horizons in the stage 1 study", () => {
  const week = rows(runStudy(["stability-power"]));
  const month = rows(runStudy(["stability-power", "--nights", "30"]));
  // The study published only the first five rates, through 20%.
  const combined = week.slice(0, 7).map((row, index) => [...row, month[index][2]]);
  expect(published[0]).toEqual(combined);
});

it("reproduces the stage 1 performance table from its original calibration and budget", () => {
  // Only the procedure, metric samples and ceilings from ce206c5e belong to this dated study.
  const { calibration, budget } = JSON.parse(
    readFileSync(new URL("./fixtures/instrument-msa-ce206c5e.json", import.meta.url), "utf8"),
  );
  const metrics = codingRuntimeRepeatability(calibration, budget);
  expect(published[1]).toEqual(rows(formatCodingRuntimeRepeatability(metrics)));
});
