import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createNodeGitWorktreeAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { runMigrations } from "../store/schema.js";
import { createWorkspaceMutexRegistry } from "./mutex.js";
import { createWorkspaceProvisioningService } from "./provisioning.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "./store.js";

it("requires a fresh choice if the worktree is removed after checking the request", async () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "keiko-resume-only-")));
  const db = new DatabaseSync(":memory:");
  try {
    const repo = join(fixture, "repo");
    mkdirSync(repo);
    const git = (...args: string[]): void => {
      execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    };
    git("init", "-q", "-b", "main", "--template=");
    git("config", "core.hooksPath", join(fixture, "no-hooks"));
    git(
      "-c",
      "user.name=Keiko Test",
      "-c",
      "user.email=test@keiko.example",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "Initial",
    );
    runMigrations(db);
    const store = buildWorkspaceInstanceStoreOverDatabase(db);
    const activityLog = createBufferedServerLogSink();
    const probe: { afterProvisioningWrite?: () => void } = {};
    let id = 0;
    const service = createWorkspaceProvisioningService({
      store: {
        ...store,
        upsert: (instance) => {
          const saved = store.upsert(instance);
          if (instance.lifecycleState === "provisioning") probe.afterProvisioningWrite?.();
          return saved;
        },
      },
      evidenceStore: createInMemoryEvidenceStore(),
      managedRoot: join(fixture, "managed"),
      createAdapter: (workspace) => createNodeGitWorktreeAdapter({ workspace }),
      redactString: (value) => value,
      now: () => 1_700_000_000_000,
      newId: () => `fixture-${String(++id)}`,
      mutex: createWorkspaceMutexRegistry(),
      activityLog,
    });
    const request = {
      repositoryRequestPath: repo,
      taskId: "task",
      baseBranch: "main",
      requestedBy: "operator",
    };
    const { instance } = await service.provision(request);
    const previous = store.upsert({ ...instance, lifecycleState: "recovery-required" });
    probe.afterProvisioningWrite = (): void => {
      git("worktree", "remove", "--force", instance.managedWorktreePath);
    };

    await expect(
      service.provision({ ...request, resumeOnly: true, correlationId: "resume-fixture" }),
    ).rejects.toMatchObject({ code: "PLACE_CHOICE_REQUIRED" });
    expect(existsSync(instance.managedWorktreePath)).toBe(false);
    expect(store.getById(instance.workspaceId)).toEqual(previous);
    expect(activityLog.events.filter((line) => line.correlationId === "resume-fixture")).toEqual([
      expect.objectContaining({
        op: "task-workspace.lifecycle",
        errorKind: "authority-denied",
        extra: expect.objectContaining({
          failureKind: "PLACE_CHOICE_REQUIRED",
          driftMarker: "worktree-missing",
        }) as unknown,
      }),
    ]);
  } finally {
    db.close();
    rmSync(fixture, { recursive: true, force: true });
  }
});
