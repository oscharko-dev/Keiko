// The recall trace against the real product (#4205), offline: a real chat turn and a real
// `POST /api/memory/context` answer from a server the lab starts itself, scripted model, no network.
// Pins, end to end, that the often-used neighbours of the measured scenario no longer push the needed
// memory out of the chat block: the token budget decides, the chat's limit is only a safety bound.
// The `beyond-limit` reading of a needed memory behind a full chat block stays pinned at its own
// layer, the pure stage derivation in memory-lab-recall-trace.test.mjs. Through the real product it
// arises only for a store with more than the chat's limit of admitted memories ahead of the needed
// one (the second case); the route lists twelve, so the needed memory is then one the route omitted
// by its own limit, and it still reads `beyond-limit`.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../testing/coding-workbench-lab/lab-common.mjs";
import { normalizeOptions, runLab } from "../testing/memory-lab/run.mjs";

const SCENARIO_DIR = join(REPO_ROOT, "scripts", "testing", "memory-lab", "scenarios-next");
const SCENARIO_ID = "long-horizon-oft-genutzt-en";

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

  // Runs the measured scenario, optionally crowded with further often-used neighbours, and returns
  // the recall trace of its `caterer` probe.
  async function traceOf(crowd) {
    const id = crowd === 0 ? SCENARIO_ID : `long-horizon-oft-genutzt-crowded-${String(crowd)}-en`;
    const scenario = JSON.parse(readFileSync(join(SCENARIO_DIR, `${SCENARIO_ID}.json`), "utf8"));
    scenario.id = id;
    for (let index = 0; index < crowd; index += 1) {
      scenario.seed.records.push({
        key: `crowd-${String(index)}`,
        body: `The team offsite item ${String(index)} is handled by Priya.`,
        type: "semantic-fact",
        scope: "project",
        status: "accepted",
        ageDays: 20,
        accessCount: 9,
        lastAccessDays: 1,
      });
    }
    const scenarios = join(root, `scenarios-${id}`);
    mkdirSync(scenarios, { recursive: true });
    writeFileSync(join(scenarios, `${id}.json`), JSON.stringify(scenario));
    const out = join(root, `run-${id}`);
    await runLab(
      normalizeOptions({
        mode: "offline",
        out,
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
    const unit = JSON.parse(readFileSync(join(out, "runs", `${id}.product.r0.json`), "utf8"));
    expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).metadata).toMatchObject({
      recallTrace: "on",
    });
    return unit.probes.find((probe) => probe.id === "caterer").recallTrace;
  }

  it("supplies a needed memory that often-used neighbours used to push out of the chat block", async () => {
    const trace = await traceOf(0);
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
  }, 300_000);

  it("reads a needed memory behind a full block of the chat's limit as beyond the limit", async () => {
    const trace = await traceOf(40);
    expect(trace.limitFailure).toBeUndefined();
    // The block is full: the chat supplied exactly its limit of retrieved memories.
    expect(trace.chatRetrievedCount).toBe(trace.chatLimit);
    const needed = trace.needed.filter((entry) => entry.key === "caterer");
    expect(needed).not.toHaveLength(0);
    for (const entry of needed) {
      expect(entry.suppliedByChat).toBe(false);
      expect(entry.stage).toBe("beyond-limit");
    }
    expect(JSON.stringify(trace)).not.toMatch(/refused-by-chat|moved-down/u);
  }, 300_000);
});
