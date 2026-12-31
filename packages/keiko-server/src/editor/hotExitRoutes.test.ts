import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EditorHotExitSnapshotV1 } from "@oscharko-dev/keiko-contracts";
import { EDITOR_HOT_EXIT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-hot-exit";
import {
  buildRedactor,
  createInMemoryUiStore,
  type RouteContext,
  type UiHandlerDeps,
} from "../index.js";
import type { UiStore } from "../store/index.js";
import type { EditorHotExitStore, EditorHotExitStoredSnapshot } from "./hotExitStore.js";
import {
  handleEditorHotExitDelete,
  handleEditorHotExitRead,
  handleEditorHotExitWrite,
} from "./hotExitRoutes.js";

interface FakeHotExitStore {
  readonly store: EditorHotExitStore;
  readonly writes: readonly EditorHotExitSnapshotV1[];
  readonly deletes: readonly string[];
}

let root: string;
let uiStore: UiStore;

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function snapshotRefFor(workspaceRoot: string, relativePath: string): string {
  return `hot-exit:${sha256Hex(`${workspaceRoot}\0${relativePath}`)}`;
}

// serverReceivedAt is stamped here (as store.write() itself would) so the shape-pin test below
// exercises the same persistence-internal field the real store persists, not a fixture that
// happens to omit exactly the property under test.
function storedSnapshot(snapshot: EditorHotExitSnapshotV1): EditorHotExitStoredSnapshot {
  return {
    schemaVersion: 1,
    content: snapshot.content,
    baseVersion: snapshot.baseVersion,
    contentHash: snapshot.contentHash,
    savedContentHash: snapshot.savedContentHash,
    contentSizeBytes: Buffer.byteLength(snapshot.content, "utf8"),
    updatedAt: snapshot.updatedAt,
    serverReceivedAt: snapshot.updatedAt + 5,
    paneId: snapshot.paneId,
    windowId: snapshot.windowId,
  };
}

// Exactly the fields the declared wire contract promises for a hot-exit read response's
// `snapshot` object (see keiko-ui's EditorHotExitReadResponse in packages/keiko-ui/src/lib/api.ts,
// derived from EditorHotExitSnapshotV1 minus the identity fields plus contentSizeBytes). Anything
// outside this set -- most notably the persistence-internal serverReceivedAt -- must never reach
// the wire.
const DECLARED_HOT_EXIT_SNAPSHOT_KEYS = [
  "schemaVersion",
  "content",
  "baseVersion",
  "contentHash",
  "savedContentHash",
  "contentSizeBytes",
  "updatedAt",
  "paneId",
  "windowId",
].sort();

function createFakeHotExitStore(): FakeHotExitStore {
  const snapshots = new Map<string, EditorHotExitStoredSnapshot>();
  const writes: EditorHotExitSnapshotV1[] = [];
  const deletes: string[] = [];
  const store: EditorHotExitStore = {
    snapshotRefFor,
    write(snapshot, snapshotRef) {
      writes.push(snapshot);
      const stored = storedSnapshot(snapshot);
      snapshots.set(snapshotRef, stored);
      return {
        snapshotRef,
        contentSizeBytes: stored.contentSizeBytes,
        serverReceivedAt: stored.serverReceivedAt ?? snapshot.updatedAt,
      };
    },
    read(snapshotRef) {
      return snapshots.get(snapshotRef) ?? null;
    },
    delete(snapshotRef) {
      deletes.push(snapshotRef);
      snapshots.delete(snapshotRef);
    },
  };
  return { store, writes, deletes };
}

function postContext(pathname: string, body: unknown): RouteContext {
  const req = Readable.from([
    Buffer.from(JSON.stringify(body), "utf8"),
  ]) as unknown as IncomingMessage;
  (req as { method?: string }).method = "POST";
  return {
    correlationId: undefined,
    req,
    res: {} as unknown as ServerResponse,
    params: {},
    url: new URL(`http://localhost${pathname}`),
  };
}

function deps(hotExitStore: EditorHotExitStore): UiHandlerDeps {
  return {
    store: uiStore,
    redactor: buildRedactor({}),
    editorHotExitStore: hotExitStore,
  } as unknown as UiHandlerDeps;
}

function snapshot(overrides: Partial<EditorHotExitSnapshotV1> = {}): EditorHotExitSnapshotV1 {
  return {
    schemaVersion: EDITOR_HOT_EXIT_SCHEMA_VERSION,
    workspaceRoot: root,
    relativePath: "src/app.ts",
    content: "const value = 1;\n",
    baseVersion: { sizeBytes: 16, modifiedAt: 1, contentHash: "a".repeat(64) },
    contentHash: "b".repeat(64),
    savedContentHash: "a".repeat(64),
    updatedAt: 1_000,
    paneId: "pane-1",
    windowId: "editor-1",
    ...overrides,
  };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "keiko-hot-exit-route-")));
  uiStore = createInMemoryUiStore();
  uiStore.createProject(root, "fixture");
});

afterEach(async () => {
  uiStore.close();
  await rm(root, { recursive: true, force: true });
});

describe("editor hot-exit routes", () => {
  it("rejects denied paths before durable recovery content is written", async () => {
    const fake = createFakeHotExitStore();

    const result = await handleEditorHotExitWrite(
      postContext("/api/editor/hot-exit/write", {
        snapshot: snapshot({ relativePath: ".env" }),
      }),
      deps(fake.store),
    );

    expect(result).toMatchObject({ status: 403, body: { error: { code: "DENIED" } } });
    expect(fake.writes).toHaveLength(0);
  });

  it("suppresses secret-shaped dirty buffers and clears any previous recovery snapshot", async () => {
    const fake = createFakeHotExitStore();
    const result = await handleEditorHotExitWrite(
      postContext("/api/editor/hot-exit/write", {
        snapshot: snapshot({
          content: "API_KEY=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
        }),
      }),
      deps(fake.store),
    );
    const expectedRef = snapshotRefFor(root, "src/app.ts");

    expect(result).toMatchObject({
      status: 200,
      body: { snapshotRef: expectedRef, contentSizeBytes: 0, suppressed: true },
    });
    expect(fake.writes).toHaveLength(0);
    expect(fake.deletes).toEqual([expectedRef]);
  });

  it("returns the server receipt timestamp on successful hot-exit writes", async () => {
    const fake = createFakeHotExitStore();
    const stored = snapshot({ updatedAt: 2_000 });

    const result = await handleEditorHotExitWrite(
      postContext("/api/editor/hot-exit/write", { snapshot: stored }),
      deps(fake.store),
    );

    expect(result).toMatchObject({
      status: 200,
      body: {
        snapshotRef: snapshotRefFor(root, "src/app.ts"),
        contentSizeBytes: Buffer.byteLength(stored.content, "utf8"),
        serverReceivedAt: 2_005,
      },
    });
  });

  it("binds recovery reads to the workspace root and relative path", async () => {
    const fake = createFakeHotExitStore();
    const write = await handleEditorHotExitWrite(
      postContext("/api/editor/hot-exit/write", { snapshot: snapshot() }),
      deps(fake.store),
    );
    const snapshotRef = (write.body as { readonly snapshotRef: string }).snapshotRef;

    const mismatched = await handleEditorHotExitRead(
      postContext("/api/editor/hot-exit/read", {
        workspaceRoot: root,
        relativePath: "src/other.ts",
        snapshotRef,
      }),
      deps(fake.store),
    );
    const matched = await handleEditorHotExitRead(
      postContext("/api/editor/hot-exit/read", {
        workspaceRoot: root,
        relativePath: "src/app.ts",
        snapshotRef,
      }),
      deps(fake.store),
    );

    expect(mismatched).toMatchObject({
      status: 403,
      body: { error: { code: "HOT_EXIT_REF_MISMATCH" } },
    });
    expect(matched).toMatchObject({ status: 200, body: { found: true } });
  });

  it("fails closed on delete when the recovery ref does not match the requested file", async () => {
    const fake = createFakeHotExitStore();
    const write = await handleEditorHotExitWrite(
      postContext("/api/editor/hot-exit/write", { snapshot: snapshot() }),
      deps(fake.store),
    );
    const snapshotRef = (write.body as { readonly snapshotRef: string }).snapshotRef;

    const mismatched = await handleEditorHotExitDelete(
      postContext("/api/editor/hot-exit/delete", {
        workspaceRoot: root,
        relativePath: "src/other.ts",
        snapshotRef,
      }),
      deps(fake.store),
    );
    const matchedRead = await handleEditorHotExitRead(
      postContext("/api/editor/hot-exit/read", {
        workspaceRoot: root,
        relativePath: "src/app.ts",
        snapshotRef,
      }),
      deps(fake.store),
    );

    expect(mismatched).toMatchObject({
      status: 403,
      body: { error: { code: "HOT_EXIT_REF_MISMATCH" } },
    });
    expect(fake.deletes).toHaveLength(0);
    expect(matchedRead).toMatchObject({ status: 200, body: { found: true } });
  });

  // KEIKO-0209: write() must persist under the same resolved-root + normalized-path ref that
  // read/delete always recompute via expectedSnapshotRef/validateSnapshotBinding, not under a ref
  // recomputed a second time from the raw, un-normalized client fields. A non-canonical
  // relativePath ("./src/app.ts") exercises this: normalizeRelativePath collapses it to
  // "src/app.ts", so a write path that bypasses normalization stores under a different ref than
  // every subsequent read/delete for the identical file expects.
  it("roundtrips write-then-read for a non-canonical relative path", async () => {
    const fake = createFakeHotExitStore();

    const write = await handleEditorHotExitWrite(
      postContext("/api/editor/hot-exit/write", {
        snapshot: snapshot({ relativePath: "./src/app.ts" }),
      }),
      deps(fake.store),
    );
    const snapshotRef = (write.body as { readonly snapshotRef: string }).snapshotRef;

    const read = await handleEditorHotExitRead(
      postContext("/api/editor/hot-exit/read", {
        workspaceRoot: root,
        relativePath: "./src/app.ts",
        snapshotRef,
      }),
      deps(fake.store),
    );

    expect(write.status).toBe(200);
    expect(read).toMatchObject({ status: 200, body: { found: true } });
  });

  // The page can end before it learns the reference of its last write; the file names it then.
  it("reads and deletes a file's snapshot without a reference, and refuses a damaged one", async () => {
    const fake = createFakeHotExitStore();
    const file = { workspaceRoot: root, relativePath: "src/app.ts" };
    const read = (body: object): ReturnType<typeof handleEditorHotExitRead> =>
      handleEditorHotExitRead(postContext("/api/editor/hot-exit/read", body), deps(fake.store));
    await handleEditorHotExitWrite(
      postContext("/api/editor/hot-exit/write", { snapshot: snapshot() }),
      deps(fake.store),
    );
    expect(await read(file)).toMatchObject({ status: 200, body: { found: true } });
    expect(await read({ ...file, relativePath: "src/other.ts" })).toMatchObject({
      body: { found: false },
    });
    expect(await read({ ...file, snapshotRef: "" })).toMatchObject({ status: 400 });
    const deleted = await handleEditorHotExitDelete(
      postContext("/api/editor/hot-exit/delete", file),
      deps(fake.store),
    );
    expect(deleted.status).toBe(204);
    expect(fake.deletes).toEqual([snapshotRefFor(root, "src/app.ts")]);
    expect(await read(file)).toMatchObject({ body: { found: false } });
  });

  // Shape pin: EditorHotExitStoredSnapshot (packages/keiko-server/src/editor/hotExitStore.ts) is
  // the store's own persistence record and carries serverReceivedAt, a trust-boundary internal
  // (r6/r8: the server-receipt TTL basis) that the declared wire contract
  // (keiko-ui's EditorHotExitReadResponse) never lists. The read route must project the stored
  // snapshot onto exactly the declared fields before it goes on the wire -- not return the stored
  // record verbatim.
  it("never leaks the persistence-internal serverReceivedAt onto the read response wire", async () => {
    const fake = createFakeHotExitStore();
    const write = await handleEditorHotExitWrite(
      postContext("/api/editor/hot-exit/write", { snapshot: snapshot() }),
      deps(fake.store),
    );
    const snapshotRef = (write.body as { readonly snapshotRef: string }).snapshotRef;

    const read = await handleEditorHotExitRead(
      postContext("/api/editor/hot-exit/read", {
        workspaceRoot: root,
        relativePath: "src/app.ts",
        snapshotRef,
      }),
      deps(fake.store),
    );

    const body = read.body as { readonly found: boolean; readonly snapshot?: object };
    expect(body.found).toBe(true);
    const wireSnapshot = body.snapshot as Record<string, unknown>;
    expect(wireSnapshot).not.toHaveProperty("serverReceivedAt");
    expect(Object.keys(wireSnapshot).sort()).toEqual(DECLARED_HOT_EXIT_SNAPSHOT_KEYS);
  });
});
