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
// short jobs without which nothing starts, the question about a signed proof with what follows it,
// and the two jobs the SBOM attestation descends from (see the order job in ci.yml).
const RECORDS = "measurement-records";
const RECORDS_ONLY = "${{ needs.change-scope.outputs.measurements-only == 'true' }}";
const FORWARDED = "${{ needs.change-scope.outputs.measurements-only }}";
const PRODUCT_ORDER =
  "${{ !contains(needs.verified-tree.outputs.ci-out, ',coverage-first,') && !cancelled() && github.event_name == 'pull_request' && github.event.pull_request.state == 'open' && needs.verified-tree.outputs.measurements-only != 'true' }}";
const BESIDE_THE_SHARDS = [
  "build-scan-sbom-smoke",
  "change-scope",
  "coverage-first",
  "hotfix-lane",
  "mac-coverage",
  "mac-proof",
  "mac-smoke-proof",
  "protected-branch-gate",
  "secret-scan",
  "ui",
  "verified-tree",
];
/** A condition with one of these is not skipped merely because a job further up was skipped. */
const STATUS_FUNCTION = /!cancelled\(\)|always\(\)/u;

function needsOf(name) {
  return [jobs[name].needs ?? []].flat();
}

/** Every job `name` waits for, directly or through another job. */
function waitsFor(name) {
  return needsOf(name).flatMap((need) => [need, ...waitsFor(need)]);
}

const behind = Object.keys(jobs).filter((name) => waitsFor(name).includes("coverage-first"));

describe("the coverage shards are queued first", () => {
  it("proves that the records job and the shard queue are mutually exclusive", () => {
    expect(jobs[RECORDS].needs).toBe("change-scope");
    expect(jobs[RECORDS].if).toBe(RECORDS_ONLY);
    expect(jobs["verified-tree"].outputs["measurements-only"]).toBe(FORWARDED);
    expect(jobs["coverage-first"].if).toBe(PRODUCT_ORDER);
  });

  it("keeps every other early job out of the product plan", () => {
    const early = Object.keys(jobs).filter(
      (name) =>
        !SHARDS.includes(name) &&
        !BESIDE_THE_SHARDS.includes(name) &&
        !waitsFor(name).some((need) => ["coverage-first", "mac-proof", ...SHARDS].includes(need)) &&
        name !== "sbom-provenance",
    );

    // The opposite conditions above prevent the records job and the shards sharing a queue.
    expect(early).toEqual([RECORDS]);
  });

  it("queues the order job as soon as the shards can be queued, without waiting for the Mac", () => {
    for (const shard of SHARDS) {
      expect(needsOf("coverage-first")).toEqual(
        needsOf(shard).filter((need) => need !== "mac-coverage"),
      );
    }
  });

  it("lets no job behind the order job be skipped because the order job was", () => {
    expect(behind.length).toBeGreaterThan(SHARDS.length);
    for (const name of behind) {
      expect(jobs[name].if, name).toMatch(STATUS_FUNCTION);
      expect(jobs[name].if, name).not.toContain("needs.coverage-first");
    }
  });

  it("starts on pull requests only and holds no permission", () => {
    expect(jobs["coverage-first"].if).toContain("github.event_name == 'pull_request'");
    expect(jobs["coverage-first"].permissions).toEqual({});
  });
});

describe("checkout recovery is confined to setup", () => {
  it.each(["secret-scan", "coverage-scripts"])("bounds one retry of %s checkout", (id) => {
    const [initial, retry, next] = jobs[id].steps;
    expect(initial.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/u);
    expect(initial).toMatchObject({
      id: "initial-checkout",
      "timeout-minutes": 2,
      "continue-on-error": true,
    });
    expect(retry).toMatchObject({
      uses: initial.uses,
      if: "${{ !cancelled() && steps.initial-checkout.outcome == 'failure' }}",
      with: initial.with,
      "timeout-minutes": 2,
    });
    expect(retry["continue-on-error"]).toBeUndefined();
    expect(next.uses).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/u);
  });
});
