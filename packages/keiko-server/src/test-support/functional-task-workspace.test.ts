import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { afterEach, describe, expect, it } from "vitest";

import {
  createFunctionalTaskWorkspaceOwners,
  provisionFunctionalTaskWorkspace,
} from "./functional-task-workspace.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function committedRepository(root: string): string {
  const repository = join(root, "repository");
  mkdirSync(repository);
  writeFileSync(join(repository, "example.txt"), "fixture\n");
  const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"];
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "."],
    [...identity, "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture"],
  ]) {
    expect(spawnSync("git", args, { cwd: repository }).status).toBe(0);
  }
  return repository;
}

describe("functional task-workspace owners", () => {
  it("persists the canonical worktree when the managed root arrives under another spelling", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-functional-owners-")));
    roots.push(root);
    const target = join(root, "state");
    const alias = join(root, "alias");
    mkdirSync(target);
    symlinkSync(target, alias, "junction");

    const owners = createFunctionalTaskWorkspaceOwners(
      join(alias, "task-workspaces"),
      createInMemoryEvidenceStore(),
    );
    try {
      const worktree = await provisionFunctionalTaskWorkspace(
        owners,
        committedRepository(root),
        "task-4713",
      );
      expect(owners.managedRoot).toBe(join(target, "task-workspaces"));
      expect(worktree.startsWith(`${owners.managedRoot}${sep}`)).toBe(true);
      expect(realpathSync.native(worktree)).toBe(worktree);
      expect(owners.instances.listAll().map((row) => row.managedWorktreePath)).toEqual([worktree]);
    } finally {
      owners.db.close();
    }
  });
});
