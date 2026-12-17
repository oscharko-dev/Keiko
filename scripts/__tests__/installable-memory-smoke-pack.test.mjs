import { describe, expect, it } from "vitest";
import { packArguments } from "../installable-memory-smoke.mjs";

// #4810: the memory smoke ran `npm pack` with its lifecycle scripts, so every pull request ran
// the complete prepack chain a second time in the same job.
describe("installable memory smoke packing", () => {
  it("packs the already-built payload without lifecycle scripts when CI opts in", () => {
    expect(packArguments({ KEIKO_SMOKE_PACK_IGNORE_SCRIPTS: "1" })).toEqual([
      "pack",
      "--silent",
      "--ignore-scripts",
    ]);
  });

  it("keeps the full prepack chain for every other caller", () => {
    expect(packArguments({})).toEqual(["pack", "--silent"]);
    expect(packArguments({ KEIKO_SMOKE_PACK_IGNORE_SCRIPTS: "true" })).toEqual([
      "pack",
      "--silent",
    ]);
  });
});
