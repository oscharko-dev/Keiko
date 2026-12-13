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
    expect(port.memoriesUsedInRun?.("run-start")).toEqual([]);
    prepared.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-start")).toEqual([
      { memoryId: PROJECT_FACT_ID, bodyExcerpt: PROJECT_FACT_BODY, via: "start" },
    ]);
    expect(port.memoriesUsedInRun?.("another-run")).toEqual([]);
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
    expect(port.memoriesUsedInRun?.("run-recall")).toEqual([]);
    recalled?.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-recall")).toEqual([
      { memoryId: PROJECT_FACT_ID, bodyExcerpt: PROJECT_FACT_BODY, via: "recall" },
    ]);
    const prepared = await port.getContextForRun({
      runId: "run-recall",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-recall").map(({ via }) => via)).toEqual(["recall"]);
  });

  it("recalls and lists nothing while memory is off, and drops a memory forgotten since", async () => {
    let enabled = false;
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault, () => enabled);
    const request = { runId: "run-off", taskIntent: "Prettier formatting", scopes };
    expect(await port.recallForRun?.(request)).toEqual({ text: "", includedMemoryIds: [] });
    enabled = true;
    (await port.recallForRun?.(request))?.recordUse?.();
    expect(port.memoriesUsedInRun?.("run-off")).toHaveLength(1);
    enabled = false;
    expect(port.memoriesUsedInRun?.("run-off")).toEqual([]);
    enabled = true;
    vault.updateMemory(PROJECT_FACT_ID, { status: "forgotten" }, 1_700_000_000_001);
    expect(port.memoriesUsedInRun?.("run-off")).toEqual([]);
  });
});

describe("CodingRunMemoryLedger", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");
  const ids = (count: number, prefix = "m"): MemoryId[] =>
    Array.from({ length: count }, (_, index) => `${prefix}-${String(index)}` as MemoryId);

  it("keeps the first way a memory came and at most 200 memories per run", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("run-1", scopes, ids(2), "start");
    ledger.record("run-1", scopes, ids(250), "recall");
    const used = ledger.run("run-1")?.used;
    expect(used?.size).toBe(200);
    expect(used?.get("m-0" as MemoryId)).toBe("start");
    expect(used?.get("m-2" as MemoryId)).toBe("recall");
    expect(used?.has("m-200" as MemoryId)).toBe(false);
  });

  it("forgets the least recently used run beyond 64 and ignores an empty use", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("run-0", scopes, [], "start");
    expect(ledger.run("run-0")).toBeUndefined();
    for (let run = 1; run <= 64; run += 1)
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
    ledger.record("run-1", scopes, ids(1, "again"), "recall");
    ledger.record("run-65", scopes, ids(1), "start");
    expect(ledger.run("run-2")).toBeUndefined();
    expect(ledger.run("run-1")?.used.size).toBe(2);
    expect(ledger.run("run-65")).toBeDefined();
  });
});
