import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  DUPES_BASELINE,
  FALLOW_DUPES_ARGS,
  ownedGroups,
  pruneAction,
  staleEntries,
} from "../check-semantic-duplication.mjs";

const group = (...files) => ({
  instances: files.map((file) => ({ file, start_line: 1, end_line: 12 })),
});

describe("semantic duplication gate (#3898)", () => {
  it("owns every new group for a whole-project run", () => {
    const groups = [group("a.ts", "b.ts"), group("c.ts", "d.ts")];
    expect(ownedGroups(groups, undefined)).toEqual(groups);
  });

  it("owns a new group only when one of its instances is in a changed file", () => {
    const touching = group("src/changed.ts", "src/old.ts");
    const elsewhere = group("src/old.ts", "src/other.ts");
    expect(ownedGroups([touching, elsewhere], new Set(["src/changed.ts"]))).toEqual([touching]);
  });

  it("counts stale baseline entries, so the baseline only shrinks", () => {
    expect(staleEntries({ stale_entries: 3 })).toBe(3);
    expect(staleEntries({ stale_entries: 0 })).toBe(0);
    expect(staleEntries(undefined)).toBe(0);
  });

  it("prunes only gone entries and refuses while any clone group is not baselined", () => {
    const stale = (count) => ({ stale_entries: count, baseline_entries: 5 });
    expect(pruneAction({ clone_groups: [], baseline_staleness: stale(2) })).toBe("save");
    expect(pruneAction({ clone_groups: [], baseline_staleness: stale(0) })).toBe("current");
    expect(pruneAction({ clone_groups: [], baseline_staleness: undefined })).toBe("current");
    // A swap (one gone, one new) must not be recorded: the count alone would not notice it.
    expect(
      pruneAction({ clone_groups: [group("x.ts", "y.ts")], baseline_staleness: stale(1) }),
    ).toBe("refuse");
    expect(
      pruneAction({ clone_groups: [group("x.ts", "y.ts")], baseline_staleness: stale(0) }),
    ).toBe("refuse");
  });

  it("analyzes the whole project with the reviewed settings and a committed baseline", () => {
    expect(FALLOW_DUPES_ARGS).toEqual([
      "dupes",
      "--mode",
      "semantic",
      "--min-tokens",
      "100",
      "--min-lines",
      "10",
      "--ignore-imports",
      "--no-package-baselines",
    ]);
    const baseline = JSON.parse(
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "..", "..", DUPES_BASELINE),
        "utf8",
      ),
    );
    expect(baseline.kind).toBe("dupes");
    expect(baseline.clone_groups.length).toBeGreaterThan(0);
    // Generated files are excluded by `.fallowrc.json`, never frozen into the baseline.
    expect(baseline.clone_groups.some((key) => key.includes(".generated."))).toBe(false);
  });
});
