import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { originProblem } from "../check-editor-evidence-origin.mjs";

const EVIDENCE = resolve(
  import.meta.dirname,
  ...["..", "..", "docs", "release", "1209-bundle-evidence.json"],
);
const committed = JSON.parse(readFileSync(EVIDENCE, "utf8"));

/** The same build measured on another processor: only the compressed sizes move. */
function elsewhere() {
  const measured = structuredClone(committed);
  for (const entry of [...measured.workers, ...measured.editorRuntimeChunks]) entry.gzipBytes += 7;
  measured.b2.shipsTotalBytes += 21;
  measured.b2.loadedTotalBytes += 21;
  measured.b3.largestWorkerBytes += 7;
  measured.b3.largestLoadedWorkerBytes += 7;
  measured.measurementSha256 = "0".repeat(64);
  // The sizes decide the order of the entries, so it can differ as well.
  measured.workers.reverse();
  measured.editorRuntimeChunks.reverse();
  return measured;
}

describe("the origin of the committed editor evidence", () => {
  it("accepts evidence of this build that another processor measured", () => {
    expect(originProblem(committed, elsewhere())).toBeUndefined();
  });

  it("refuses evidence measured on this kind of machine", () => {
    expect(originProblem(committed, structuredClone(committed))).toContain("Linux x64");
  });

  it("refuses a build over a budget, although the evidence describes it", () => {
    const [evidence, measured] = [structuredClone(committed), elsewhere()];
    for (const entry of [evidence, measured]) entry.b3.ok = false;
    expect(originProblem(evidence, measured)).toContain("budget b3");
  });

  it.each([
    ["another file", (evidence) => (evidence.editorRuntimeChunks[0].path += "x")],
    ["another size", (evidence) => (evidence.editorRuntimeChunks[0].rawBytes += 1)],
    ["another file count", (evidence) => (evidence.staticExport.fileCount += 1)],
    ["a missing chunk", (evidence) => evidence.editorRuntimeChunks.pop()],
  ])("refuses evidence with %s", (_name, change) => {
    const measured = elsewhere();
    change(measured);
    expect(originProblem(committed, measured)).toContain("current editor bundle");
  });
});
