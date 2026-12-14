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
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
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

// #4698 review: OpenCode replays a retained session's earlier memory text, so a continuation asks
// whether every memory the session holds may still reach the model, and says when it may not.
describe("whether a retained session's memory text still holds", () => {
  const scopes = codingRuntimeProjectMemoryScopes("/repo");
  const NOW = 1_700_000_000_500;
  const held = [{ memoryId: PROJECT_FACT_ID as string, bodySha256: sha256Hex(PROJECT_FACT_BODY) }];

  function portFor(
    vault: ReturnType<typeof vaultWithProjectFact>,
    enabled: () => boolean = () => true,
  ): ReturnType<typeof createCodingRuntimeProjectMemoryPort> {
    return createCodingRuntimeProjectMemoryPort({
      vault,
      evidenceStore: createInMemoryEvidenceStore(),
      redactString: (value) => value,
      isEnabled: enabled,
      now: () => NOW,
    });
  }

  it("holds an unchanged, accepted and valid memory within the run's scopes", () => {
    const continuity = portFor(vaultWithProjectFact("/repo")).sessionContinuity;
    expect(continuity?.holds(held, scopes)).toBe(true);
    expect(continuity?.holds([], scopes)).toBe(true);
  });

  it("no longer holds a forgotten memory", () => {
    const vault = vaultWithProjectFact("/repo");
    vault.updateMemory(PROJECT_FACT_ID, { status: "forgotten" }, NOW);
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("no longer holds a memory edited since the session received it", () => {
    const vault = vaultWithProjectFact("/repo");
    vault.updateMemory(PROJECT_FACT_ID, { body: "Use Biome, not Prettier." }, NOW);
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("no longer holds a memory whose validity ended", () => {
    const vault = vaultWithProjectFact("/repo");
    vault.updateMemory(
      PROJECT_FACT_ID,
      { validity: { validFrom: 1_700_000_000_000, validUntil: NOW + 1 } },
      NOW,
    );
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(true);
    vault.updateMemory(
      PROJECT_FACT_ID,
      { validity: { validFrom: 1_700_000_000_000, validUntil: NOW } },
      NOW,
    );
    expect(portFor(vault).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("no longer holds outside the run's scopes or while Memory is switched off", () => {
    const vault = vaultWithProjectFact("/repo");
    const continuity = portFor(vault).sessionContinuity;
    expect(continuity?.holds(held, codingRuntimeProjectMemoryScopes("/elsewhere"))).toBe(false);
    expect(portFor(vault, () => false).sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  it("names what a run received, by id and digest, and nothing for a run without memory", async () => {
    const port = portFor(vaultWithProjectFact("/repo"));
    expect(port.sessionContinuity?.provenanceOf("run-none")).toEqual({
      memories: [],
      complete: true,
    });
    const prepared = await port.getContextForRun({
      runId: "run-used",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    prepared.recordUse?.();
    expect(port.sessionContinuity?.provenanceOf("run-used")).toEqual({
      memories: held,
      complete: true,
    });
  });

  it("names the version the retrieval read, even when the memory is edited right after", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault);
    const pending = port.getContextForRun({
      runId: "run-raced",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    const edited = Promise.resolve().then(() => {
      vault.updateMemory(PROJECT_FACT_ID, { body: "Use Biome, not Prettier." }, NOW);
    });
    const prepared = await pending;
    await edited;
    expect(prepared.text).toContain(PROJECT_FACT_BODY);
    prepared.recordUse?.();
    expect(port.sessionContinuity?.provenanceOf("run-raced")).toEqual({
      memories: held,
      complete: true,
    });
    expect(port.sessionContinuity?.holds(held, scopes)).toBe(false);
  });

  // Architecture audit: a memory received again after an edit leaves both texts in the session.
  it("names every version a run received, so an edit between two recalls never continues", async () => {
    const vault = vaultWithProjectFact("/repo");
    const port = portFor(vault);
    const request = {
      runId: "run-twice",
      taskIntent: "Which formatter does this repository use? Prettier?",
      scopes,
    };
    const recallAndUse = async (): Promise<void> => {
      const recalled = await port.recallForRun?.(request);
      recalled?.recordUse?.();
    };
    await recallAndUse();
    const edited = "This repository formats with Prettier and a 100 column width.";
    vault.updateMemory(PROJECT_FACT_ID, { body: edited }, NOW);
    await recallAndUse();

    const versions = [...held, { memoryId: PROJECT_FACT_ID, bodySha256: sha256Hex(edited) }];
    expect(port.sessionContinuity?.provenanceOf("run-twice")).toEqual({
      memories: versions,
      complete: true,
    });
    // The old text is still in the session: it does not hold, so a follow-up starts fresh.
    expect(port.sessionContinuity?.holds(versions, scopes)).toBe(false);
    // The person's list shows the version the run holds now.
    expect(port.memoriesUsedInRun?.("run-twice").memories).toMatchObject([
      { memoryId: PROJECT_FACT_ID, bodyExcerpt: edited },
    ]);
  });

  it("cannot name a run's memory text when a delivered memory has no digest", async () => {
    const vault = vaultWithProjectFact("/repo");
    const unreadable = new Proxy(vault, {
      get: (target, key, receiver): unknown =>
        key === "getMemory" ? (): undefined => undefined : Reflect.get(target, key, receiver),
    });
    const port = portFor(unreadable);
    const prepared = await port.getContextForRun({
      runId: "run-unnamed",
      taskIntent: "format the repository with Prettier",
      scopes,
    });
    expect(prepared.includedMemoryIds).toEqual([PROJECT_FACT_ID]);
    prepared.recordUse?.();
    expect(port.sessionContinuity?.provenanceOf("run-unnamed")).toEqual({
      memories: [],
      complete: false,
    });
    expect(port.memoriesUsedInRun?.("run-unnamed").memories).toEqual([]);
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

  it("cannot name what a cut list or a dropped run received", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("cut", scopes, ids(250), "recall");
    expect(ledger.provenance("cut")).toMatchObject({ complete: false });
    expect(ledger.provenance("cut").memories).toHaveLength(128);

    ledger.record("dropped", scopes, ids(1), "start");
    ledger.forget("dropped");
    expect(ledger.provenance("dropped")).toEqual({ memories: [], complete: false });

    ledger.record("empty", scopes, new Map(), "start");
    ledger.forget("empty");
    expect(ledger.provenance("empty")).toEqual({ memories: [], complete: true });
  });

  it("reads every unknown run as unknown once a dropped run's marker gave way", () => {
    const ledger = new CodingRunMemoryLedger();
    for (let run = 0; run < 1024; run += 1) {
      ledger.record(`dropped-${String(run)}`, scopes, ids(1), "start");
      ledger.forget(`dropped-${String(run)}`);
    }
    expect(ledger.provenance("never-seen")).toEqual({ memories: [], complete: true });
    ledger.record("dropped-1024", scopes, ids(1), "start");
    ledger.forget("dropped-1024");
    expect(ledger.provenance("dropped-0")).toEqual({ memories: [], complete: false });
    expect(ledger.provenance("never-seen")).toEqual({ memories: [], complete: false });
  });

  it("says whether a run that has not ended received a memory, never a settled one", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, ids(1, "live"), "recall");
    ledger.record("settled", scopes, ids(1, "settled"), "start");
    ledger.settle("settled");

    expect(ledger.liveRunHolds(["live-0"])).toBe("certain");
    expect(ledger.liveRunHolds(["other", "live-0"])).toBe("certain");
    expect(ledger.liveRunHolds(["settled-0"])).toBeUndefined();
    expect(ledger.liveRunHolds(["unknown"])).toBeUndefined();
    expect(ledger.liveRunHolds([])).toBeUndefined();
  });

  it("a live run that continued a retained session holds what that session held", () => {
    const ledger = new CodingRunMemoryLedger();
    const inherited = { memoryId: "m-old", bodySha256: "f".repeat(64) };
    // Run 2 continues run 1's retained session and has not received the memory again itself.
    ledger.inherit("run-2", scopes, { memories: [inherited], complete: true });

    expect(ledger.liveRunHolds(["m-old"])).toBe("certain");
    expect(ledger.provenance("run-2")).toEqual({ memories: [inherited], complete: true });
    ledger.settle("run-2");
    expect(ledger.liveRunHolds(["m-old"])).toBeUndefined();
  });

  it("names inherited and received text together as the run's provenance", () => {
    const ledger = new CodingRunMemoryLedger();
    const inherited = { memoryId: "m-old", bodySha256: "f".repeat(64) };
    ledger.inherit("run-2", scopes, { memories: [inherited], complete: true });
    ledger.record("run-2", scopes, ids(1), "recall");

    expect(ledger.provenance("run-2")).toEqual({
      memories: [inherited, { memoryId: "m-0", bodySha256: "d".repeat(64) }],
      complete: true,
    });
    // Inherited text alone is not a use the person's run list shows.
    expect([...(ledger.run("run-2")?.used.keys() ?? [])]).toEqual(["m-0"]);
  });

  it("an incomplete inherited provenance makes the run's own incomplete", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.inherit("run-2", scopes, { memories: [], complete: false });
    expect(ledger.provenance("run-2")).toEqual({ memories: [], complete: false });
    ledger.inherit("run-3", scopes, { memories: [], complete: true });
    expect(ledger.run("run-3")).toBeUndefined();
  });

  it("an inherited provenance past the bound is cut, so the run cannot name all of it", () => {
    const ledger = new CodingRunMemoryLedger();
    const memories = [...ids(129).entries()].map(([memoryId, bodySha256]) => ({
      memoryId,
      bodySha256,
    }));
    ledger.inherit("run-2", scopes, { memories, complete: true });
    expect(ledger.provenance("run-2")).toMatchObject({ complete: false });
  });

  it("says a live run may hold a memory when its provenance cannot name all its text", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("live", scopes, new Map(), "recall", true);

    expect(ledger.liveRunHolds(["m-unnamed"])).toBe("possible");
    ledger.record("named", scopes, new Map([["m-unnamed" as MemoryId, "a".repeat(64)]]), "start");
    expect(ledger.liveRunHolds(["m-unnamed"])).toBe("certain");
    ledger.settle("live");
    ledger.settle("named");
    expect(ledger.liveRunHolds(["m-unnamed"])).toBeUndefined();
  });

  it("says a live run may hold a memory once more versions reached it than it can name", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("cut", scopes, ids(128), "recall");
    expect(ledger.liveRunHolds(["elsewhere"])).toBeUndefined();
    ledger.record("cut", scopes, new Map([["m-0" as MemoryId, "e".repeat(64)]]), "recall");
    expect(ledger.liveRunHolds(["elsewhere"])).toBe("possible");
  });

  it("says a live run may hold a memory when it gave way before it settled", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("crashed", scopes, ids(1, "crashed"), "start");
    for (let run = 0; run < 256; run += 1) {
      ledger.record(`live-${String(run)}`, scopes, ids(1, `live-${String(run)}`), "start");
    }
    expect(ledger.run("crashed")).toBeUndefined();

    expect(ledger.liveRunHolds(["crashed-0"])).toBe("possible");
    ledger.settle("crashed");
    for (let run = 0; run < 256; run += 1) ledger.settle(`live-${String(run)}`);
    expect(ledger.liveRunHolds(["crashed-0"])).toBeUndefined();
  });

  it("cannot name a run's memory text once more versions reached it than provenance keeps", () => {
    const ledger = new CodingRunMemoryLedger();
    ledger.record("versions", scopes, ids(128), "recall");
    expect(ledger.provenance("versions")).toMatchObject({ complete: true });
    ledger.record("versions", scopes, new Map([["m-0" as MemoryId, "e".repeat(64)]]), "recall");
    expect(ledger.provenance("versions")).toMatchObject({ complete: false });
    expect(ledger.provenance("versions").memories).toHaveLength(128);
  });

  it("drops the least recently used run only past the hard ceiling of 256", () => {
    const ledger = new CodingRunMemoryLedger();
    for (let run = 1; run <= 257; run += 1)
      ledger.record(`run-${String(run)}`, scopes, ids(1), "start");
    expect(ledger.run("run-1")).toBeUndefined();
    expect(ledger.run("run-2")).toBeDefined();
  });
});
