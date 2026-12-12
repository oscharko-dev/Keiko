// The `identity-released` line names the repository the way its sibling `task-workspace.repository.*`
// lines do, and every write that releases an identity logs it: a registration, a reconnect and a
// workspace-manifest replacement.

import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WorkspaceManifest, WorkspaceRootDispatch } from "@oscharko-dev/keiko-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  createServerLogger,
  setServerLogger,
  type ServerLogEvent,
} from "../observability/index.js";
import { deriveRepositoryId } from "../task-workspace/naming.js";
import { WorkspaceManifestService } from "../workspace-manifests.js";
import { createNodeUiStore } from "./index.js";

let tmp: string;
let dbPath: string;
let first: string;
let second: string;
let third: string;

beforeEach(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "keiko-identity-released-"));
  dbPath = join(tmp, "ui.db");
  first = join(tmp, "first");
  second = join(tmp, "second");
  third = join(tmp, "third");
  for (const folder of [first, second, third]) mkdirSync(folder);
});

afterEach(() => {
  resetServerLogger();
  rmSync(tmp, { recursive: true, force: true });
});

function releasedLines(
  worker: (store: ReturnType<typeof createNodeUiStore>) => void,
): readonly ServerLogEvent[] {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  const store = createNodeUiStore(dbPath, { now: () => 1 });
  try {
    worker(store);
  } finally {
    store.close();
  }
  return sink.events.filter((event) => event.op === "task-workspace.repository.identity-released");
}

function dispatchOf(manifest: WorkspaceManifest): WorkspaceRootDispatch {
  const root = manifest.roots[0];
  if (root === undefined) throw new Error("missing fixture root");
  return {
    kind: "workspace-root-dispatch",
    schemaVersion: manifest.schemaVersion,
    workspaceId: manifest.workspaceId,
    manifestRef: manifest.manifestRef,
    manifestRevision: manifest.revision,
    manifestDigest: manifest.manifestDigest,
    rootRef: root.rootRef,
    rootIdentityDigest: root.identityDigest,
    operationClass: "mutating",
  };
}

describe("identity-released line", () => {
  it("carries the released repository's id, the one its sibling lines use, never a root reference", () => {
    const lines = releasedLines((store) => {
      store.createProject(first, "First");
      renameSync(first, join(tmp, "moved"));
      store.createProject(join(tmp, "moved"), undefined, "register-correlation-1");
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.correlationId).toBe("register-correlation-1");
    expect(lines[0]?.extra).toMatchObject({ repositoryId: deriveRepositoryId(first) });
    expect(String(lines[0]?.extra?.repositoryId)).not.toMatch(/^root-/u);
  });

  it("logs a release made by a workspace-manifest replacement, which the next registration used to discard", () => {
    const lines = releasedLines((store) => {
      store.createProject(first, "First");
      store.createProject(second, "Second");
      store.createProject(third, "Third");
      const manifests = new WorkspaceManifestService(store).list();
      const firstManifest = manifests.find((entry) => entry.roots[0]?.canonicalRoot === first);
      const secondRow = store
        .listWorkspaceManifestRecords()
        .flatMap((record) => record.rootProjects)
        .find((root) => root.projectPath === second);
      if (firstManifest === undefined || secondRow?.objectIdentityDigest == null) {
        throw new Error("missing fixture roots");
      }
      // The third registration claims the object the second one holds, while its own folder names
      // another object: the stale claim that adding the second root to the first workspace releases.
      const raw = new DatabaseSync(dbPath);
      try {
        const claim = raw.prepare(
          "UPDATE workspace_manifest_roots SET object_identity_digest = ? WHERE project_path = ?",
        );
        claim.run(null, second);
        claim.run(secondRow.objectIdentityDigest, third);
      } finally {
        raw.close();
      }

      new WorkspaceManifestService(store).addRoot(dispatchOf(firstManifest), second);
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.extra).toMatchObject({ repositoryId: deriveRepositoryId(third) });
  });
});
