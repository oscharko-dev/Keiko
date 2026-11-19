// The recall trace against the real product (#4205), offline: a real chat turn and a real
// `POST /api/memory/context` answer from a server the lab starts itself, scripted model, no network.
// Pins, end to end, that the often-used neighbours of the measured scenario no longer push the needed
// memory out of the chat block: the token budget decides, the chat's limit is only a safety bound.
// The `beyond-limit` reading of a needed memory behind a full chat block stays pinned at its own
// layer, the pure stage derivation in memory-lab-recall-trace.test.mjs. Through the real product it
// can no longer arise from the route's twelve: the chat's limit is larger than the route's.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../testing/coding-workbench-lab/lab-common.mjs";
import { normalizeOptions, runLab } from "../testing/memory-lab/run.mjs";

const SCENARIO_DIR = join(REPO_ROOT, "scripts", "testing", "memory-lab", "scenarios-next");

describe("the recall trace of a real offline run", () => {
  let root;
  beforeAll(() => {
    if (!existsSync(join(REPO_ROOT, "packages", "keiko-server", "dist", "index.js")))
      throw new Error("memory lab needs built packages; run npm run build:packages");
    root = mkdtempSync(join(tmpdir(), "memory-lab-trace-offline-"));
  });
  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("supplies a needed memory that often-used neighbours used to push out of the chat block", async () => {
    const scenarios = join(root, "scenarios");
    mkdirSync(scenarios, { recursive: true });
    copyFileSync(
      join(SCENARIO_DIR, "long-horizon-oft-genutzt-en.json"),
      join(scenarios, "long-horizon-oft-genutzt-en.json"),
    );
    await runLab(
      normalizeOptions({
        mode: "offline",
        out: join(root, "run"),
        scenarios,
        arms: "product",
        repetitions: "1",
        "generated-at": "0",
        "quiet-ms": "400",
        "max-wait-ms": "30000",
        "turn-timeout-ms": "60000",
      }),
      () => undefined,
    );
    const unit = JSON.parse(
      readFileSync(
        join(root, "run", "runs", "long-horizon-oft-genutzt-en.product.r0.json"),
        "utf8",
      ),
    );
    const trace = unit.probes.find((probe) => probe.id === "caterer").recallTrace;
    // The limit is the product's own, read from its build.
    expect(trace.chatLimit).toBeGreaterThan(0);
    expect(trace.limitFailure).toBeUndefined();
    // The block is not full: more memories than the former limit of six were supplied.
    expect(trace.chatRetrievedCount).toBeGreaterThan(6);
    expect(trace.chatRetrievedCount).toBeLessThanOrEqual(trace.chatLimit);
    const needed = trace.needed.filter((entry) => entry.key === "caterer");
    expect(needed).not.toHaveLength(0);
    // The memory the person stated once reaches the model, however often the neighbours are used.
    for (const entry of needed) expect(entry.suppliedByChat).toBe(true);
    expect(JSON.stringify(trace)).not.toMatch(/beyond-limit|refused-by-chat|moved-down/u);
    expect(
      JSON.parse(readFileSync(join(root, "run", "manifest.json"), "utf8")).metadata,
    ).toMatchObject({ recallTrace: "on" });
  }, 300_000);
});
