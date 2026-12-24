import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createReasoningDemandStore } from "./reasoning-demand-store.js";

const directories: string[] = [];
function directory(): string {
  const created = mkdtempSync(join(tmpdir(), "keiko-demands-"));
  directories.push(created);
  return created;
}
afterEach(() => {
  for (const created of directories.splice(0)) rmSync(created, { recursive: true, force: true });
});

const DEPLOYMENT = "a".repeat(64);

describe("reasoning demand store", () => {
  it("remembers a deployment beyond a restart and forgets it again", () => {
    const state = directory();
    createReasoningDemandStore(state).add(DEPLOYMENT);
    const restarted = createReasoningDemandStore(state);
    expect(restarted.has(DEPLOYMENT)).toBe(true);
    restarted.delete(DEPLOYMENT);
    expect(createReasoningDemandStore(state).has(DEPLOYMENT)).toBe(false);
  });

  it("writes fingerprints only", () => {
    const state = directory();
    createReasoningDemandStore(state).add(DEPLOYMENT);
    expect(JSON.parse(readFileSync(join(state, "reasoning-demands.json"), "utf8"))).toEqual([
      DEPLOYMENT,
    ]);
  });

  it.each(["not json", '{"a":1}', '["../../etc", 7]'])("starts empty from %s", (content) => {
    const state = directory();
    writeFileSync(join(state, "reasoning-demands.json"), content);
    expect(createReasoningDemandStore(state).has(DEPLOYMENT)).toBe(false);
  });
});
