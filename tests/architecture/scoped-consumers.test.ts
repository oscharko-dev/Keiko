import { matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import {
  coverageSelection,
  scopedScriptGuards,
  SCRIPT_TEST_GLOB,
} from "../../scripts/lib/ci-test-selection.mjs";

// Root integration tests run once on a scoped pull request. Register each consumer in
// its own suite so its setup and cleanup stay local. Full runs use the scripts lane.
const guards = scopedScriptGuards(
  coverageSelection(),
  coverageSelection(process.env.KEIKO_CI_COMPLEMENT_PACKAGES ?? ""),
);
for (const guard of guards) {
  describe(guard, async () => {
    await import(/* @vite-ignore */ `../../${guard}`);
  });
}

it("keeps the scoped consumers in the full scripts inventory", () => {
  for (const guard of scopedScriptGuards(["keiko-ui"])) {
    expect(matchesGlob(guard, SCRIPT_TEST_GLOB)).toBe(true);
  }
});
