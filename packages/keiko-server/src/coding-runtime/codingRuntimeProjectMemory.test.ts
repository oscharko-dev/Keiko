// #4214: the coding run's project memory port honours the memory switches, asked at every run start.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryId, MemoryProjectId } from "@oscharko-dev/keiko-contracts";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import {
  codingRuntimeProjectMemoryScopes,
  createCodingRuntimeProjectMemoryPort,
} from "./codingRuntimeProjectMemory.js";

const directories: string[] = [];
const vaults: MemoryVaultStore[] = [];

afterEach(() => {
  for (const vault of vaults.splice(0)) vault.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function vaultWithProjectFact(repositoryRoot: string): MemoryVaultStore {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-coding-memory-"));
  directories.push(directory);
  const vault = createMemoryVault({ memoryDir: directory, redactString: (value) => value });
  vaults.push(vault);
  const now = 1_700_000_000_000;
  vault.insertMemory({
    id: "mem-coding-1" as MemoryId,
    schemaVersion: "1",
    scope: { kind: "project", projectId: repositoryRoot as MemoryProjectId },
    type: "preference",
    body: "This repository formats with Prettier.",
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
  return vault;
}

describe("createCodingRuntimeProjectMemoryPort", () => {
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
