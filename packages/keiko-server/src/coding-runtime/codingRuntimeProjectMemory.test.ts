// #4214: the coding run's project memory port honours the memory switches, asked at every run start.

import { afterEach, describe, expect, it } from "vitest";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { auditRunIdFor } from "../memory-audit-handler.js";
import {
  closeMemoryFixtures,
  PROJECT_FACT_BODY,
  PROJECT_FACT_ID,
  vaultWithProjectFact,
} from "./test-support/projectMemory.js";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";
import {
  CodingRunMemoryLedger,
  codingRuntimeProjectMemoryScopes,
  createCodingRuntimeProjectMemoryPort,
} from "./codingRuntimeProjectMemory.js";

afterEach(closeMemoryFixtures);

describe("createCodingRuntimeProjectMemoryPort", () => {
  it("records project memory use only when the enabled initial prompt takes it", async () => {
    const now = 1_700_000_000_000;
    const evidenceStore = createInMemoryEvidenceStore();
    let enabled = true;
    const port = createCodingRuntimeProjectMemoryPort({
      vault: vaultWithProjectFact("/repo"),
      evidenceStore,
      redactString: (value) => value,
      now: () => now,
      isEnabled: () => enabled,
    });
    const prepared = await port.getContextForRun({
      runId: "run-1",
      taskIntent: "format the repository with Prettier",
      scopes: codingRuntimeProjectMemoryScopes("/repo"),
    });
    const evidence = (): string => evidenceStore.get(auditRunIdFor(now)) ?? "";
    expect(evidence()).toContain("memory:retrieved");
    expect(evidence()).not.toContain("memory:workflow-used");

    enabled = false;
    prepared.recordUse?.();
    expect(evidence()).not.toContain("memory:workflow-used");

    enabled = true;
    prepared.recordUse?.();
    expect(evidence()).toContain("memory:workflow-used");
  });

  it("reads project memory while it is enabled and not while the switches are off", async () => {
    const repositoryRoot = "/repo";
    let enabled = true;
    const port = createCodingRuntimeProjectMemoryPort({
      vault: vaultWithProjectFact(repositoryRoot),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: () => enabled,
    });
    const request = {
      runId: "run-1",
      taskIntent: "format the repository with Prettier",
      scopes: codingRuntimeProjectMemoryScopes(repositoryRoot),
    };

    expect((await port.getContextForRun(request)).includedMemoryIds).toEqual(["mem-coding-1"]);
    expect(port.isEnabled?.()).toBe(true);

    enabled = false;
    expect(port.isEnabled?.()).toBe(false);
    expect(await port.getContextForRun(request)).toEqual({ text: "", includedMemoryIds: [] });

    enabled = true;
    expect((await port.getContextForRun(request)).includedMemoryIds).toEqual(["mem-coding-1"]);
  });

  it("stays always on when no switch is wired, as before", async () => {
    const repositoryRoot = "/repo";
    const port = createCodingRuntimeProjectMemoryPort({
      vault: vaultWithProjectFact(repositoryRoot),
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
    });
    expect(port.isEnabled).toBeUndefined();
    const context = await port.getContextForRun({
      runId: "run-2",
      taskIntent: "format the repository with Prettier",
      scopes: codingRuntimeProjectMemoryScopes(repositoryRoot),
    });
    expect(context.includedMemoryIds).toEqual(["mem-coding-1"]);
  });
});

describe("memories a Coding run used", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");

  function portFor(
    vault: ReturnType<typeof vaultWithProjectFact>,
    enabled: () => boolean,
  ): ReturnType<typeof createCodingRuntimeProjectMemoryPort> {
    return createCodingRuntimeProjectMemoryPort({
      vault,
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: enabled,
    });
  }

  it("lists a start-context memory only once the run's prompt took it", async () => {
    const port = portFor(vaultWithProjectFact("/repo"), () => true);
    const prepared = await port.getContextForRun({
      runId: "run-start",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    expect(port.memoriesUsedInRun?.("run-start").memories).toEqual([]);
    prepared.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-start").memories).toEqual([
      { memoryId: PROJECT_FACT_ID, bodyExcerpt: PROJECT_FACT_BODY, via: "start" },
    ]);
    expect(port.memoriesUsedInRun?.("another-run").memories).toEqual([]);
  });

  it("records a mid-run recall once its receipt is committed, and keeps how a memory first came", async () => {
    const port = portFor(vaultWithProjectFact("/repo"), () => true);
    const recalled = await port.recallForRun?.({
      runId: "run-recall",
      taskIntent: "Which formatter does this repository use? Prettier?",
      scopes,
    });
    expect(recalled?.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
    expect(recalled?.text).toContain(PROJECT_FACT_BODY);
    // Found is not used: nothing is recorded until the answer was delivered.
    expect(port.memoriesUsedInRun?.("run-recall").memories).toEqual([]);
    recalled?.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-recall").memories).toEqual([
      { memoryId: PROJECT_FACT_ID, bodyExcerpt: PROJECT_FACT_BODY, via: "recall" },
    ]);
    const prepared = await port.getContextForRun({
      runId: "run-recall",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-recall").memories.map(({ via }) => via)).toEqual([
      "recall",
    ]);
  });

  // #4698 review: the list shows what the run received. An edit in place keeps the id, so the
  // receipt is bound to the body's digest, and a memory edited since is no longer listed.
  it("does not show an edited memory's new wording as what an earlier run received", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault, () => true);
    const prepared = await port.getContextForRun({
      runId: "run-edited",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-edited").memories).toHaveLength(1);
    vault.updateMemory(PROJECT_FACT_ID, { body: "Use Biome, not Prettier." }, 1_700_000_000_002);
    expect(port.memoriesUsedInRun?.("run-edited").memories).toEqual([]);
  });

  it("credits only the memories a bounded answer delivered", async () => {
    const port = portFor(vaultWithProjectFact("/repo"), () => true);
    const recalled = await port.recallForRun?.({
      runId: "run-cut",
      taskIntent: "Which formatter does this repository use? Prettier?",
      scopes,
    });
    expect(recalled?.entries?.map(({ memoryId }) => memoryId)).toEqual([PROJECT_FACT_ID]);
    recalled?.recordUse?.([]);
    expect(port.memoriesUsedInRun?.("run-cut").memories).toEqual([]);
    recalled?.recordUse?.([PROJECT_FACT_ID]);
    expect(port.memoriesUsedInRun?.("run-cut").memories).toHaveLength(1);
  });

  it("recalls and lists nothing while memory is off, and drops a memory forgotten since", async () => {
    let enabled = false;
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault, () => enabled);
    const request = { runId: "run-off", taskIntent: "Prettier formatting", scopes };
    expect(await port.recallForRun?.(request)).toEqual({ text: "", includedMemoryIds: [] });
    enabled = true;
    (await port.recallForRun?.(request))?.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-off").memories).toHaveLength(1);
    enabled = false;
    expect(port.memoriesUsedInRun?.("run-off").memories).toEqual([]);
    enabled = true;
    vault.updateMemory(PROJECT_FACT_ID, { status: "forgotten" }, 1_700_000_000_001);
    expect(port.memoriesUsedInRun?.("run-off").memories).toEqual([]);
  });
});

describe("CodingRunMemoryLedger", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");
  // Each memory with the digest of the body the run received.
  const ids = (count: number, prefix = "m"): ReadonlyMap<MemoryId, string> =>
    new Map(
      Array.from({ length: count }, (_, index) => [
        `${prefix}-${String(index)}` as MemoryId,
        "d".repeat(64),
      ]),
    );

  it("keeps the first way a memory came and at most 200 memories per run, saying when it cut", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("run-1", scopes, ids(2), "start");
    ledger.record("run-1", scopes, ids(200), "recall");
    expect(ledger.run("run-1")?.partial).toBe(false);
    ledger.record("run-1", scopes, ids(250), "recall");
    const run = ledger.run("run-1");
    expect(run?.used.size).toBe(200);
    expect(run?.partial).toBe(true);
    expect(run?.used.get("m-0" as MemoryId)?.via).toBe("start");
    expect(run?.used.get("m-2" as MemoryId)?.via).toBe("recall");
    expect(run?.used.has("m-200" as MemoryId)).toBe(false);
  });

  it("still updates a held memory's digest after a full list refused a new one", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("run-1", scopes, ids(200), "start");
    const edited = "e".repeat(64);
    ledger.record(
      "run-1",
      scopes,
      new Map([
        ["new-1" as MemoryId, "d".repeat(64)],
        ["m-5" as MemoryId, edited],
      ]),
      "recall",
    );
    const run = ledger.run("run-1");
    expect(run?.partial).toBe(true);
    expect(run?.used.has("new-1" as MemoryId)).toBe(false);
    expect(run?.used.get("m-5" as MemoryId)).toEqual({ via: "start", bodySha256: edited });
  });

  it("keeps a run settled that ended before its first use was recorded", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.settle("early");
    expect(ledger.run("early")).toBeUndefined();
    ledger.record("early", scopes, ids(1), "start");
    for (let run = 1; run <= 64; run += 1) {
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
      ledger.settle(`run-${String(run)}`);
    }
    // 65 runs, all settled: the one settled first gives way, as any settled run would.
    expect(ledger.run("early")).toBeUndefined();
    expect(ledger.run("run-1")).toBeDefined();
  });

  it("pins the bound of 256 settled ids, and never evicts a live run for them", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, ids(1), "start");
    ledger.settle("first");
    for (let run = 1; run <= 256; run += 1) ledger.settle(`run-${String(run)}`);
    // The oldest settled id gave way, so a late use of it counts as a live run again.
    ledger.record("first", scopes, ids(1), "start");
    for (let run = 1; run <= 64; run += 1) {
      ledger.record(`late-${String(run)}`, scopes, ids(1), "start");
      ledger.settle(`late-${String(run)}`);
    }
    expect(ledger.run("first")).toBeDefined();
    expect(ledger.run("live")).toBeDefined();
  });

  it("never drops a live run for newer ones and ignores an empty use", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("run-0", scopes, new Map(), "start");
    expect(ledger.run("run-0")).toBeUndefined();
    for (let run = 1; run <= 100; run += 1)
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
    expect(ledger.run("run-1")).toBeDefined();
    expect(ledger.run("run-100")).toBeDefined();
  });

  it("lets the oldest settled runs give way beyond 64, live runs stay", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, ids(1), "start");
    for (let run = 1; run <= 64; run += 1) {
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
      ledger.settle(`run-${String(run)}`);
    }
    // 65 runs, one live: the run settled first gives way, the live one stays.
    expect(ledger.run("run-1")).toBeUndefined();
    expect(ledger.run("live")).toBeDefined();
    ledger.settle("run-2");
    ledger.record("run-65", scopes, ids(1), "start");
    // run-2 settled again last, so run-3 is now the oldest settled.
    expect(ledger.run("run-2")).toBeDefined();
    expect(ledger.run("run-3")).toBeUndefined();
    ledger.settle("unknown");
    expect(ledger.run("unknown")).toBeUndefined();
  });

  it("forgets a run that left the run ledger, live or settled, and nothing else", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, ids(1), "start");
    ledger.record("settled", scopes, ids(1), "recall");
    ledger.settle("settled");
    ledger.record("kept", scopes, ids(1), "start");

    ledger.forget("live");
    ledger.forget("settled");
    ledger.forget("unknown");

    expect(ledger.run("live")).toBeUndefined();
    expect(ledger.run("settled")).toBeUndefined();
    expect(ledger.run("kept")).toBeDefined();
  });

  it("drops the least recently used run only past the hard ceiling of 256", () => {
    const ledger = new CodingRunMemoryLedger();
    for (let run = 1; run <= 257; run += 1)
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
    expect(ledger.run("run-1")).toBeUndefined();
    expect(ledger.run("run-2")).toBeDefined();
  });
});
