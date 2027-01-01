// A real MemoriaViva vault in a temporary directory holding one accepted project fact.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryId, MemoryProjectId } from "@oscharko-dev/keiko-contracts";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";

const directories: string[] = [];
const vaults: MemoryVaultStore[] = [];

export function closeMemoryFixtures(): void {
  for (const vault of vaults.splice(0)) vault.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function mismatchedTopic(): Promise<{
  semanticById: ReadonlyMap<MemoryId, number>;
  semanticMinScore: number;
}> {
  return Promise.resolve({
    semanticById: new Map([["mem-go-topic" as MemoryId, 0.1]]),
    semanticMinScore: 0.4,
  });
}

export const PROJECT_FACT_ID = "mem-coding-1" as MemoryId;
export const PROJECT_FACT_BODY = "This repository formats with Prettier.";

export function vaultWithProjectFact(repositoryRoot: string): MemoryVaultStore {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-coding-memory-"));
  directories.push(directory);
  const vault = createMemoryVault({ memoryDir: directory, redactString: (value) => value });
  vaults.push(vault);
  addProjectFact(vault, repositoryRoot, PROJECT_FACT_ID, PROJECT_FACT_BODY);
  return vault;
}

/** Adds one more accepted project fact, captured at the fixture's time. */
export function addProjectFact(
  vault: MemoryVaultStore,
  repositoryRoot: string,
  id: MemoryId,
  body: string,
): void {
  const now = 1_700_000_000_000;
  vault.insertMemory({
    id,
    schemaVersion: "1",
    scope: { kind: "project", projectId: repositoryRoot as MemoryProjectId },
    type: "preference",
    body,
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: now,
      confidence: 0.9,
      sensitivity: "public",
    },
    validity: { validFrom: now },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
  });
}
