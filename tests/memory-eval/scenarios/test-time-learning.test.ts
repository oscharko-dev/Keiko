// A fresh statement can supply a future answer while an older proposal remains unused.
// The baseline workflow lesson stays retrievable throughout the real capture/vault/retrieval run.
import { persistCapturedMemory } from "../../../packages/keiko-server/src/memory-capture-persistence.js";
import { acceptFreshMemoryCapture } from "@oscharko-dev/keiko-memory-governance";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { extractCandidatesFromUserText } from "@oscharko-dev/keiko-memory-capture";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import {
  retrieveMemoryContext,
  type MemoryRetrievalRequest,
} from "@oscharko-dev/keiko-memory-retrieval";
import {
  type MemoryId,
  type MemoryProposal,
  type MemoryProposalId,
  type MemoryRecord,
} from "@oscharko-dev/keiko-contracts/memory";

import {
  FIXED_NOW_MS,
  TEST_VAULT_KEY,
  counterIdSource,
  loadFixture,
  makeRecord,
  memoryId,
  userId,
  userScope,
  vaultPort,
  workflowScopeOf,
} from "../_support.js";
import type { Scorecard } from "../scorecard.js";

const SCENARIO_NAME = "test-time-learning";
const NEW_ID = "captured-during-run";

const cleanups: string[] = [];
afterEach(() => {
  for (const path of cleanups.splice(0)) rmSync(path, { recursive: true, force: true });
});

function freshDir(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-eval-tlearn-"));
  cleanups.push(dir);
  return dir;
}

function openVault(dir: string): MemoryVaultStore {
  const ids = counterIdSource("tomb");
  return createMemoryVault({
    memoryDir: dir,
    env: { KEIKO_MEMORY_DIR: dir },
    now: () => FIXED_NOW_MS,
    newTombstoneId: ids,
    vaultKey: TEST_VAULT_KEY,
  });
}

function seedBaselineLessons(vault: MemoryVaultStore): void {
  const fixture = loadFixture("workflow-lessons.json")[0];
  if (fixture === undefined) throw new Error("expected workflow-lessons fixture");
  for (const m of fixture.memories) {
    vault.insertMemory(makeRecord(m));
  }
}

function captureProposal(): MemoryProposal {
  const text = "remember that the deploy step is gated on the green pipeline status";
  const outcomes = extractCandidatesFromUserText(
    text,
    {
      userId: userId("user-alice"),
      nowMs: FIXED_NOW_MS,
      newMemoryId: () => memoryId(NEW_ID),
      newProposalId: () => "prop-1" as MemoryProposalId,
    },
    { rememberScopeKind: "user" },
  );
  const first = outcomes[0];
  if (first?.kind !== "candidate") {
    throw new Error(`expected candidate outcome, got ${String(first?.kind)}`);
  }
  return first.proposal;
}

function recordFromProposal(proposal: MemoryProposal): MemoryRecord {
  return {
    id: memoryId(NEW_ID),
    schemaVersion: proposal.schemaVersion,
    scope: proposal.scope,
    type: proposal.type,
    body: proposal.body,
    tags: proposal.tags,
    provenance: proposal.provenance,
    validity: proposal.validity,
    status: proposal.initialStatus,
    pinned: false,
    createdAt: proposal.proposedAt,
    updatedAt: proposal.proposedAt,
  };
}

function retrievalRequest(): MemoryRetrievalRequest {
  return {
    scopes: [userScope("user-alice"), workflowScopeOf("wf-investigate")],
    queryText: "read the failing test before editing source and deploy step pipeline status",
    nowMs: FIXED_NOW_MS,
  };
}

function includedIds(ids: readonly { readonly memoryId: MemoryId }[]): readonly string[] {
  return ids.map((m) => String(m.memoryId));
}

function containsOnlyFreshStatement(
  vault: MemoryVaultStore,
  afterIds: readonly string[],
  freshId: MemoryId,
): boolean {
  return (
    afterIds.includes(freshId) &&
    !afterIds.includes(NEW_ID) &&
    vault.getMemory(memoryId(NEW_ID))?.status === "proposed" &&
    afterIds.includes("lesson-investigate-read-first")
  );
}

function runTestTimeLearning(): { passed: boolean; evidence: string } {
  const vault = openVault(freshDir());
  try {
    seedBaselineLessons(vault);
    const port = vaultPort(vault);
    const beforeIds = includedIds(retrieveMemoryContext(retrievalRequest(), port).included);
    const proposal = captureProposal();
    vault.insertMemory(recordFromProposal(proposal));
    const proposedResult = retrieveMemoryContext(retrievalRequest(), port);
    const proposedIds = includedIds(proposedResult.included);
    const proposedOmission = proposedResult.omitted.find(
      (entry) => String(entry.memoryId) === NEW_ID,
    );
    const freshId = memoryId("fresh-statement");
    const fresh = acceptFreshMemoryCapture({
      ...recordFromProposal(captureProposal()),
      id: freshId,
    });
    if (fresh === null) throw new Error("Expected an admitted fresh capture");
    persistCapturedMemory(vault, fresh, true);
    const afterIds = includedIds(retrieveMemoryContext(retrievalRequest(), port).included);
    const proposedSuppressed =
      !proposedIds.includes(NEW_ID) &&
      proposedOmission?.reason === "suppressed-by-status" &&
      proposedOmission.suppressionDetail === "proposed";
    const positivePass = containsOnlyFreshStatement(vault, afterIds, freshId);
    const controlPass =
      beforeIds.includes("lesson-investigate-read-first") && !beforeIds.includes(NEW_ID);
    const proposedDetail = proposedOmission?.suppressionDetail ?? "none";
    return {
      passed: positivePass && controlPass && proposedSuppressed,
      evidence: `before=[${beforeIds.join(",")}] proposed.omitted=${proposedDetail} after=[${afterIds.join(",")}]`,
    };
  } finally {
    vault.close();
  }
}

export async function run(scorecard: Scorecard): Promise<void> {
  const { passed, evidence } = runTestTimeLearning();
  scorecard.recordResult(SCENARIO_NAME, passed, evidence);
  await Promise.resolve();
}

describe(SCENARIO_NAME, () => {
  it("keeps the original proposal suppressed and retrieves the fresh statement", () => {
    const { passed, evidence } = runTestTimeLearning();
    expect(passed, evidence).toBe(true);
  });
});
