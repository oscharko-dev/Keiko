// quick-check: guard
/* The coverage shards decide when a pull-request run ends, so they have to be queued before the other
 * jobs that start at the same moment. `coverage-first` does that by order alone. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const { jobs } = parse(
  readFileSync(resolve(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8"),
);
const SHARDS = ["coverage-packages", "coverage-scripts", "coverage-ui"];
// Jobs that may be queued beside the shards: what the shards wait for, the order job itself, the
// short jobs without which nothing starts, and the question about a signed proof with what follows it.
const BESIDE_THE_SHARDS = [
  "change-scope",
  "coverage-first",
  "hotfix-lane",
  "mac-coverage",
  "mac-proof",
  "protected-branch-gate",
  "secret-scan",
  "verified-tree",
];

function needsOf(name) {
  return [jobs[name].needs ?? []].flat();
}

/** Every job `name` waits for, directly or through another job. */
function waitsFor(name) {
  return needsOf(name).flatMap((need) => [need, ...waitsFor(need)]);
}

const held = Object.keys(jobs).filter((name) => needsOf(name).includes("coverage-first"));

describe("the coverage shards are queued first", () => {
  it("lets every other job wait for the order job", () => {
    const early = Object.keys(jobs).filter(
      (name) =>
        !SHARDS.includes(name) &&
        !BESIDE_THE_SHARDS.includes(name) &&
        !waitsFor(name).includes("coverage-first") &&
        !waitsFor(name).includes("mac-proof") &&
        !waitsFor(name).some((need) => SHARDS.includes(need)),
    );

    expect(early).toEqual([]);
  });

  it("queues the order job when the shards are queued", () => {
    for (const shard of SHARDS) {
      expect(needsOf("coverage-first")).toEqual(needsOf(shard));
    }
  });

  it("never lets the order job skip a job that waits for it", () => {
    expect(held.length).toBeGreaterThan(0);
    for (const name of held) {
      expect(jobs[name].if, name).toContain("!cancelled()");
      expect(jobs[name].if, name).not.toContain("needs.coverage-first");
    }
  });

  it("starts on pull requests only and holds no permission", () => {
    expect(jobs["coverage-first"].if).toContain("github.event_name == 'pull_request'");
    expect(jobs["coverage-first"].permissions).toEqual({});
  });
});
