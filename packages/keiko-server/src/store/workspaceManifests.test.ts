import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { workspaceTrustRootBindingsMatch } from "@oscharko-dev/keiko-contracts/runtime/workspace-trust";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNodeUiStore, SCHEMA_VERSION, UiStoreSchemaVersionError } from "./index.js";
import { restoreV13SchemaFixture } from "./legacySchemaTestFixture.js";
import { inspectWorkspaceRootIdentity } from "../workspace-root-identity.js";
import {
  holderPathNoLongerNamesObject,
  invalidatedRootRefs,
  releaseStaleObjectIdentity,
} from "./workspaceManifests.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";

let tmp: string;
let project: string;
let dbPath: string;

interface RootIdentityFixture {
  readonly identityDigest: string;
  readonly objectIdentityDigest: string | null;
}

function trustRootBinding(
  rootRef: string,
  identity: RootIdentityFixture | undefined,
):
  | {
      readonly rootRef: string;
      readonly rootIdentityDigest: string;
      readonly rootIdentityProvenanceDigest: string | null;
    }
  | undefined {
  return identity === undefined
    ? undefined
    : {
        rootRef,
        rootIdentityDigest: identity.identityDigest,
        rootIdentityProvenanceDigest: identity.objectIdentityDigest,
      };
}

beforeEach(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "keiko-manifest-migration-"));
  project = join(tmp, "project");
  dbPath = join(tmp, "ui.db");
  mkdirSync(project);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("workspace manifest migration", () => {
  it("upgrades pre-M11 projects deterministically without changing the project registry", () => {
    const initial = createNodeUiStore(dbPath, { now: () => 42 });
    initial.createProject(project, "Project");
    const expected = initial.listWorkspaceManifestRecords()[0];
    initial.close();
    if (expected === undefined) throw new Error("missing initial manifest");

    const legacy = new DatabaseSync(dbPath);
    restoreV13SchemaFixture(legacy);
    legacy.close();

    const migrated = createNodeUiStore(dbPath, { now: () => 999 });
    expect(migrated.listProjects()).toHaveLength(1);
    expect(migrated.listWorkspaceManifestRecords()).toHaveLength(1);
    expect(migrated.listWorkspaceManifestRecords()[0]?.recordJson).toBe(expected.recordJson);
    migrated.close();
  });

  it("rejects a future schema with a typed downgrade reason and no reinterpretation", () => {
    const store = createNodeUiStore(dbPath);
    store.close();
    const future = new DatabaseSync(dbPath);
    future.exec(`PRAGMA user_version = ${String(SCHEMA_VERSION + 1)}`);
    future.close();

    try {
      createNodeUiStore(dbPath);
      throw new Error("expected schema rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(UiStoreSchemaVersionError);
      expect((error as UiStoreSchemaVersionError).code).toBe("UI_STORE_SCHEMA_NEWER");
    }
  });
});

describe("workspace manifest registration (#2768)", () => {
  it("reuses registered membership for a canonical root alias", () => {
    const alias = join(tmp, "alias");
    symlinkSync(project, alias, "dir");
    const store = createNodeUiStore(dbPath, { now: () => 1 });
    const original = store.createProject(project, "Project");
    const reopened = store.createProject(alias);
    expect(reopened.path).toBe(original.path);
    expect(reopened.name).toBe("Project");
    expect(store.listProjects()).toHaveLength(1);
    expect(store.listWorkspaceManifestRecords()).toHaveLength(1);
    expect(store.findWorkspaceManifestRecordByProject(reopened.path)).toBeDefined();
    store.close();
  });
});

describe("a folder that moved on disk", () => {
  function objectIdentities(): ReadonlyMap<string, string | null> {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT project_path, object_identity_digest FROM workspace_manifest_roots")
        .all() as unknown as readonly {
        readonly project_path: string;
        readonly object_identity_digest: string | null;
      }[];
      return new Map(rows.map((row) => [row.project_path, row.object_identity_digest] as const));
    } finally {
      db.close();
    }
  }

  function releasedLines(register: (store: ReturnType<typeof createNodeUiStore>) => void): number {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const store = createNodeUiStore(dbPath, { now: () => 1 });
      try {
        register(store);
      } finally {
        store.close();
      }
    } finally {
      resetServerLogger();
    }
    return sink.events.filter((event) => event.op === "task-workspace.repository.identity-released")
      .length;
  }

  it("logs one body-free line when a stale registration releases the folder's identity", () => {
    const lines = releasedLines((store) => {
      store.createProject(project, "Project");
      const moved = join(tmp, "moved");
      renameSync(project, moved);
      store.createProject(moved);
    });
    expect(lines).toBe(1);
  });

  it("logs a reconnect's release under the reconnect request's correlation", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const store = createNodeUiStore(dbPath, { now: () => 1 });
      try {
        const original = store.createProject(project, "Project");
        const moved = join(tmp, "moved");
        renameSync(project, moved);
        store.createProject(moved, undefined, "req-create-correlation-1");
        renameSync(moved, project);
        store.reconnectProject(original.path, "req-reconnect-correlation-1");
      } finally {
        store.close();
      }
    } finally {
      resetServerLogger();
    }
    const released = sink.events.filter(
      (event) => event.op === "task-workspace.repository.identity-released",
    );
    expect(released.map((event) => event.correlationId)).toEqual([
      "req-create-correlation-1",
      "req-reconnect-correlation-1",
    ]);
  });

  describe("inside a caller's transaction", () => {
    const task = (
      title: string,
      projectPath: string,
    ): Parameters<
      NonNullable<ReturnType<typeof createNodeUiStore>["codingHistory"]>["create"]
    >[0] => ({
      projectPath,
      title,
      modelId: "coding",
      workspaceId: "ws_release",
      taskId: "task_release",
      branch: "keiko/task/release",
      operatorDigest: "a".repeat(64),
    });

    it("reports a release once, after the caller commits it", () => {
      const lines = releasedLines((store) => {
        store.createProject(project, "Project");
        const moved = join(tmp, "moved");
        renameSync(project, moved);
        store.codingHistory?.create(task("Moved", moved));
      });
      expect(lines).toBe(1);
    });

    it("reports nothing when the caller rolls the registration back", () => {
      // The blank title is refused after the registration released the stale identity inside the
      // same transaction; the rollback restores it, so no release may have been reported.
      const lines = releasedLines((store) => {
        store.createProject(project, "Project");
        const moved = join(tmp, "moved");
        renameSync(project, moved);
        expect(() => store.codingHistory?.create(task("   ", moved))).toThrow();
      });
      expect(lines).toBe(0);
    });
  });

  it("logs nothing when the registration is refused and rolled back", () => {
    const lines = releasedLines((store) => {
      store.createProject(project, "Project");
      expect(() => store.createProject(join(tmp, "missing"))).toThrow();
    });
    expect(lines).toBe(0);
  });

  it("registers its new location; the old registration stays listed and loses the object", () => {
    const store = createNodeUiStore(dbPath, { now: () => 1 });
    const original = store.createProject(project, "Project");
    const moved = join(tmp, "moved");
    renameSync(project, moved);
    const relocated = store.createProject(moved);
    expect(relocated.path).toBe(realpathSync(moved));
    expect(store.listProjects().map((entry) => entry.path)).toEqual(
      expect.arrayContaining([original.path, relocated.path]),
    );
    store.close();
    const identities = objectIdentities();
    // The vanished path no longer names the object, so only the new root holds its identity.
    expect(identities.get(original.path)).toBeNull();
    expect(identities.get(relocated.path)).toEqual(expect.any(String));
  });

  it("reconnects the old registration when the folder moves back", () => {
    const store = createNodeUiStore(dbPath, { now: () => 1 });
    const original = store.createProject(project, "Project");
    const moved = join(tmp, "moved");
    renameSync(project, moved);
    store.createProject(moved);
    renameSync(moved, project);
    expect(store.reconnectProject(original.path).path).toBe(original.path);
    store.close();
    expect(objectIdentities().get(original.path)).toEqual(expect.any(String));
  });
});

describe("releasing a stale object identity", () => {
  function holderOf(digest: string): { readonly rootRef: string; readonly db: DatabaseSync } {
    const store = createNodeUiStore(dbPath, { now: () => 1 });
    store.createProject(project, "Project");
    store.close();
    const db = new DatabaseSync(dbPath);
    const row = db
      .prepare("SELECT root_ref FROM workspace_manifest_roots LIMIT 1")
      .get() as unknown as { readonly root_ref: string };
    db.prepare("UPDATE workspace_manifest_roots SET object_identity_digest = ?").run(digest);
    return { rootRef: row.root_ref, db };
  }
  const DIGEST = "a".repeat(64);
  const stored = (db: DatabaseSync): unknown =>
    (
      db.prepare("SELECT object_identity_digest AS digest FROM workspace_manifest_roots").get() as {
        readonly digest: string | null;
      }
    ).digest;

  it("clears the holder's identity when its directory no longer is that object", () => {
    const { db } = holderOf(DIGEST);
    releaseStaleObjectIdentity(db, DIGEST, "another-root", () => "b".repeat(64));
    expect(stored(db)).toBeNull();
    db.close();
  });

  it("refuses a second registration of an object the holder still is, as a conflict", () => {
    const { db } = holderOf(DIGEST);
    expect(() => {
      releaseStaleObjectIdentity(db, DIGEST, "another-root", () => DIGEST);
    }).toThrow(expect.objectContaining({ code: "PROJECT_EXISTS", status: 409 }));
    expect(stored(db)).toBe(DIGEST);
    db.close();
  });

  it("leaves a root alone that is its own holder, and a root with no durable identity", () => {
    const { db, rootRef } = holderOf(DIGEST);
    releaseStaleObjectIdentity(db, DIGEST, rootRef, () => undefined);
    releaseStaleObjectIdentity(db, undefined, "another-root", () => undefined);
    expect(stored(db)).toBe(DIGEST);
    db.close();
  });

  it("releases the identity of a holder whose recorded directory is gone, through the real read", () => {
    const { db } = holderOf(DIGEST);
    rmSync(project, { recursive: true, force: true });
    releaseStaleObjectIdentity(db, DIGEST, "another-root");
    expect(stored(db)).toBeNull();
    db.close();
  });

  it("keeps the holder's identity when only its permissions changed", () => {
    const store = createNodeUiStore(dbPath, { now: () => 1 });
    store.createProject(project, "Project");
    store.close();
    const live = inspectWorkspaceRootIdentity(project);
    const before = statSync(project).mode;
    // Toggle the others-execute bit of whatever mode the umask produced, so the mode always moves.
    chmodSync(project, (before & 0o7777) ^ 0o001);
    expect(statSync(project).mode).not.toBe(before);
    const changed = inspectWorkspaceRootIdentity(project);
    // The mode is part of the legacy identity digest, so a permission change moves it; the object
    // and the canonical root stay the same.
    expect(changed.identityDigest).not.toBe(live.identityDigest);
    expect(changed.objectIdentityDigest).toBe(live.objectIdentityDigest);
    const db = new DatabaseSync(dbPath);
    try {
      const holder = db
        .prepare("SELECT object_identity_digest AS digest FROM workspace_manifest_roots")
        .get() as unknown as { readonly digest: string | null };
      expect(holder.digest).toBe(live.objectIdentityDigest);
      // Another path claims the same object; the default inspector re-reads the holder for real.
      expect(() => {
        releaseStaleObjectIdentity(db, live.objectIdentityDigest, "another-root");
      }).toThrow(expect.objectContaining({ code: "PROJECT_EXISTS", status: 409 }));
      expect(
        (
          db
            .prepare("SELECT object_identity_digest AS digest FROM workspace_manifest_roots")
            .get() as unknown as { readonly digest: string | null }
        ).digest,
      ).toBe(live.objectIdentityDigest);
    } finally {
      db.close();
    }
  });

  it("keeps the identity of a holder its real read still proves, and refuses as a conflict", () => {
    const live = inspectWorkspaceRootIdentity(project).objectIdentityDigest;
    if (live === undefined) throw new Error("this filesystem reports no object identity");
    const { db } = holderOf(live);
    expect(() => {
      releaseStaleObjectIdentity(db, live, "another-root");
    }).toThrow(expect.objectContaining({ code: "PROJECT_EXISTS", status: 409 }));
    expect(stored(db)).toBe(live);
    db.close();
  });

  it("refuses rather than releases when the holder's real read fails without proving it gone", () => {
    const { db } = holderOf(DIGEST);
    // A read that fails for a reason other than a vanished or replaced directory (here a name the
    // filesystem cannot even look up) proves nothing about the holder's object.
    db.prepare("UPDATE workspace_manifest_roots SET canonical_root = ?").run(
      join(project, "x".repeat(300)),
    );
    expect(() => {
      releaseStaleObjectIdentity(db, DIGEST, "another-root");
    }).toThrow(expect.objectContaining({ code: "PROJECT_EXISTS", status: 409 }));
    expect(stored(db)).toBe(DIGEST);
    db.close();
  });
});

describe("a holder path that no longer names its object", () => {
  const coded = (code: string): Error => Object.assign(new Error(code), { code });

  it.each(["ENOENT", "ENOTDIR"])("is proven by %s", (code) => {
    expect(holderPathNoLongerNamesObject(coded(code))).toBe(true);
  });

  it.each(["WORKSPACE_ROOT_ALIAS_DENIED", "WORKSPACE_ROOT_INVALID"])(
    "is proven when the path now is something else (%s)",
    (message) => {
      expect(holderPathNoLongerNamesObject(new Error(message))).toBe(true);
    },
  );

  it.each(["EACCES", "EPERM", "EIO", "ETIMEDOUT", "EBUSY"])("is not proven by %s", (code) => {
    expect(holderPathNoLongerNamesObject(coded(code))).toBe(false);
  });

  it.each([undefined, "ENOENT", { code: "ENOENT" }, new Error("other")])(
    "is not proven by a value that is no recognised error (%s)",
    (value) => {
      expect(holderPathNoLongerNamesObject(value)).toBe(false);
    },
  );
});

describe("workspace trust identity invalidation (KEIKO-0198)", () => {
  it("invalidates a root introduced only by the next manifest", () => {
    const previous = new Map<string, RootIdentityFixture>();
    const next = new Map<string, RootIdentityFixture>([
      ["next-only-root", { identityDigest: "identity-a", objectIdentityDigest: "object-a" }],
    ]);

    expect(invalidatedRootRefs(previous, next)).toEqual(new Set(["next-only-root"]));
  });

  it("keeps store invalidation and the contracts predicate in agreement for identity changes", () => {
    const rootRef = "root-fixture";
    const previous = new Map<string, RootIdentityFixture>([
      [rootRef, { identityDigest: "identity-a", objectIdentityDigest: "object-a" }],
    ]);
    const cases: readonly [string, ReadonlyMap<string, RootIdentityFixture>][] = [
      [
        "unchanged identity",
        new Map([[rootRef, { identityDigest: "identity-a", objectIdentityDigest: "object-a" }]]),
      ],
      [
        "public identity digest change",
        new Map([[rootRef, { identityDigest: "identity-b", objectIdentityDigest: "object-a" }]]),
      ],
      [
        "private identity provenance change",
        new Map([[rootRef, { identityDigest: "identity-a", objectIdentityDigest: "object-b" }]]),
      ],
      ["root removal", new Map()],
      [
        "root re-registration",
        new Map([[rootRef, { identityDigest: "identity-b", objectIdentityDigest: "object-b" }]]),
      ],
    ];

    for (const [shape, next] of cases) {
      const contractMatches = workspaceTrustRootBindingsMatch(
        trustRootBinding(rootRef, previous.get(rootRef)),
        trustRootBinding(rootRef, next.get(rootRef)),
      );
      expect(invalidatedRootRefs(previous, next).has(rootRef), shape).toBe(!contractMatches);
    }
  });
});
