// ADR-0013 — chats CRUD scoped to a project; FK cascade behaviours.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInMemoryUiStore, createNodeUiStore, UiStoreError, type UiStore } from "./index.js";
import { MAX_CHAT_TITLE_LEN } from "./chats.js";
import type { ChatConnectedScope, ChatGitChangeScope, ChatLocalKnowledgeScope } from "./types.js";

let tmp: string;
let proj: string;
let store: UiStore;

beforeEach(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "keiko-chats-"));
  proj = join(tmp, "p");
  mkdirSync(proj);
  let t = 1;
  store = createInMemoryUiStore({ now: () => ++t });
  store.createProject(proj);
});

afterEach(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("createChat", () => {
  it.each([
    "azure/example-chat@germanywestcentral",
    "vertex/example-chat@eu",
    "bedrock/example-chat@eu-central-1",
  ])("persists and updates a region-qualified registry id: %s", (modelId) => {
    const chat = store.createChat(proj, "Regional model", modelId);
    expect(store.findChatById(chat.id)?.selectedModel).toBe(modelId);
    store.updateChat(chat.id, { selectedModel: "example-chat" });
    store.updateChat(chat.id, { selectedModel: modelId });
    expect(store.listChats(proj)[0]?.selectedModel).toBe(modelId);
  });

  it.each([
    "person@example.com",
    "chat@eu@other",
    "chat@",
    "chat@-eu",
    "chat@eu/other",
    "https://user@host.example/model",
    "chat?api_key=secret@eu",
    `${"m".repeat(160)}@eu`,
  ])("rejects unsafe or malformed region-qualified ids: %s", (modelId) => {
    expect(() => store.createChat(proj, "Rejected model", modelId)).toThrow(UiStoreError);
    const chat = store.createChat(proj, "Existing model", "example-chat");
    expect(() => store.updateChat(chat.id, { selectedModel: modelId })).toThrow(UiStoreError);
    expect(store.findChatById(chat.id)?.selectedModel).toBe("example-chat");
  });

  it("creates a chat scoped to the project", () => {
    const c = store.createChat(proj, "Hello", "example-chat-model", { branchLabel: "main" });
    expect(c.projectPath).toBe(proj);
    expect(c.title).toBe("Hello");
    expect(c.selectedModel).toBe("example-chat-model");
    expect(c.branchLabel).toBe("main");
    expect(c.status).toBeUndefined();
    expect(typeof c.id).toBe("string");
    expect(c.id.length).toBeGreaterThan(0);
  });

  it("rejects creating a chat for an unknown project", () => {
    expect(() => store.createChat(join(tmp, "nope"), "t", "m")).toThrow(UiStoreError);
  });

  it("rejects creating a chat for an unavailable project path", () => {
    rmSync(proj, { recursive: true, force: true });
    expect(() => store.createChat(proj, "t", "m")).toThrow(UiStoreError);
  });

  it("rejects an empty title", () => {
    expect(() => store.createChat(proj, "", "example-chat-model")).toThrow(UiStoreError);
  });

  it("rejects an empty selectedModel", () => {
    expect(() => store.createChat(proj, "t", "")).toThrow(UiStoreError);
  });

  it("rejects provider-shaped selectedModel values before persistence", () => {
    expect(() => store.createChat(proj, "t", "https://provider.example/model")).toThrow(
      UiStoreError,
    );
  });

  it("rejects JSON-shaped selectedModel values before persistence", () => {
    expect(() =>
      store.createChat(proj, "t", '{"provider":"azure","modelId":"example-chat-model"}'),
    ).toThrow(UiStoreError);
  });

  it("rejects secret-shaped selectedModel values before persistence", () => {
    expect(() => store.createChat(proj, "t", "secret-token")).toThrow(UiStoreError);
  });

  it("lists chats for the given project only", () => {
    const otherProj = join(tmp, "other");
    mkdirSync(otherProj);
    store.createProject(otherProj);
    store.createChat(proj, "A", "m1");
    store.createChat(proj, "B", "m1");
    store.createChat(otherProj, "C", "m1");
    expect(
      store
        .listChats(proj)
        .map((c) => c.title)
        .sort(),
    ).toEqual(["A", "B"]);
    expect(store.listChats(otherProj).map((c) => c.title)).toEqual(["C"]);
  });
});

// 0.3.0 release audit — every production reader of the chat list passes a limit (the sidebar
// route, the Chat History route, and the create/send envelope). The limited page therefore
// decides which conversations a user can see and which one the session resumes: it must be the
// most RECENTLY updated page, never the oldest one.
// Issue #4459 — a Windows API or CLI caller may name a registered project with either separator.
describe("project path separators", () => {
  it.runIf(process.platform === "win32")(
    "creates and lists a chat with a forward-slash Windows project path",
    () => {
      const forward = proj.replaceAll("\\", "/");
      expect(forward).not.toBe(proj);
      const chat = store.createChat(forward, "Forward", "example-chat-model");
      expect(chat.projectPath).toBe(proj);
      expect(store.listChats(forward).map((c) => c.id)).toEqual([chat.id]);
      expect(store.listChats(proj).map((c) => c.id)).toEqual([chat.id]);
      expect(store.listChats(forward, 10).map((c) => c.id)).toEqual([chat.id]);
    },
  );

  // A POSIX backslash is a character of a file name, never a separator. A canonical workspace root
  // cannot carry one (workspace-contract-primitives), so no project is registered under such a
  // name; what the store owes is that the name never resolves to the nested project `a/b`.
  it.runIf(process.platform !== "win32")(
    "keeps a literal POSIX backslash apart from the path separator",
    () => {
      const nested = join(tmp, "a", "b");
      mkdirSync(nested, { recursive: true });
      store.createProject(nested);
      const chat = store.createChat(nested, "Nested", "example-chat-model");
      const literal = join(tmp, "a\\b");
      expect(chat.projectPath).toBe(nested);
      expect(store.listChats(nested).map((c) => c.id)).toEqual([chat.id]);
      expect(store.listChats(literal)).toEqual([]);
      expect(store.listChats(literal, 10)).toEqual([]);
    },
  );
});

describe("listChats — limited page window", () => {
  it("bounds history at the store even when the caller skips HTTP validation", () => {
    expect(() => {
      Reflect.apply(store.listChatHistory, store, [proj, undefined, 1]);
    }).toThrow(UiStoreError);
    for (const limit of [0, -1, 0.5, 201]) {
      expect(() => store.listChatHistory(proj, limit)).toThrow(UiStoreError);
    }
    for (const cursor of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => store.listChatHistory(proj, 1, cursor)).toThrow(UiStoreError);
    }
  });

  it("seeks only ordinary chats of the selected project, including after an update", () => {
    const other = join(tmp, "another");
    mkdirSync(other);
    store.createProject(other);
    const oldest = store.createChat(proj, "First", "m1");
    store.createChat(other, "Elsewhere", "m1");
    const latest = store.createChat(proj, "Second", "m1");
    const history = store.codingHistory;
    if (history === undefined) throw new Error("Missing coding history");
    history.create({
      projectPath: proj,
      title: "Coding task",
      modelId: "m1",
      workspaceId: "ws_parser",
      taskId: "task_parser",
      branch: "keiko/task/parser",
      operatorDigest: "a".repeat(64),
    });
    store.updateChat(oldest.id, { title: "Now recent" });
    expect(store.listChats(proj, 1)[0]?.id).toBe(oldest.id);
    const page = store.listChatHistory(proj, 1);
    expect(page.chats.map((chat) => chat.id)).toEqual([latest.id]);
    const earlier = store.listChatHistory(proj, 1, Number(page.nextCursor));
    expect(earlier.chats.map((chat) => chat.id)).toEqual([oldest.id]);
    expect(earlier.nextCursor).toBeUndefined();
  });

  it("pages the history of every folder and leaves Coding tasks out", () => {
    const other = join(tmp, "another");
    mkdirSync(other);
    store.createProject(other);
    const first = store.createChat(proj, "First", "m1");
    const elsewhere = store.createChat(other, "Elsewhere", "m1");
    store.codingHistory?.create({
      projectPath: other,
      title: "Coding task",
      modelId: "m1",
      workspaceId: "ws_all",
      taskId: "task_all",
      branch: "keiko/task/all",
      operatorDigest: "a".repeat(64),
    });
    const newest = store.createChat(proj, "Newest", "m1");
    const page = store.listChatHistory(undefined, 2);
    expect(page.chats.map((chat) => chat.id)).toEqual([newest.id, elsewhere.id]);
    const earlier = store.listChatHistory(undefined, 2, Number(page.nextCursor));
    expect(earlier).toMatchObject({ chats: [{ id: first.id }] });
    expect(earlier.nextCursor).toBeUndefined();
  });

  it("rejects a page boundary without a limit instead of listing all chats", () => {
    const chat = store.createChat(proj, "Boundary", "m1");
    expect(() => {
      Reflect.apply(store.listChats, store, [proj, undefined, { id: chat.id }]);
    }).toThrow(UiStoreError);
  });

  it("returns the most recently updated chats, not the oldest", () => {
    const oldest = store.createChat(proj, "oldest", "m1");
    store.createChat(proj, "middle", "m1");
    store.createChat(proj, "newest", "m1");

    expect(store.listChats(proj, 2).map((c) => c.title)).toEqual(["newest", "middle"]);

    // Touching the oldest chat must pull it back into the page — recency, not creation order.
    store.updateChat(oldest.id, { title: "oldest-renamed" });
    expect(store.listChats(proj, 2).map((c) => c.title)).toEqual(["oldest-renamed", "newest"]);
  });

  it("breaks an equal-updatedAt tie by insertion order, newest first", () => {
    const fixed = createInMemoryUiStore({ now: () => 42 });
    try {
      fixed.createProject(proj);
      fixed.createChat(proj, "a", "m1");
      fixed.createChat(proj, "b", "m1");
      fixed.createChat(proj, "c", "m1");
      expect(fixed.listChats(proj, 2).map((chat) => chat.title)).toEqual(["c", "b"]);
    } finally {
      fixed.close();
    }
  });

  it("rejects a non-positive or non-integer limit", () => {
    store.createChat(proj, "a", "m1");
    expect(() => store.listChats(proj, 0)).toThrow(UiStoreError);
    expect(() => store.listChats(proj, -1)).toThrow(UiStoreError);
    expect(() => store.listChats(proj, 1.5)).toThrow(UiStoreError);
  });

  it("returns every chat when the limit exceeds the row count", () => {
    store.createChat(proj, "a", "m1");
    store.createChat(proj, "b", "m1");
    expect(store.listChats(proj, 10).map((c) => c.title)).toEqual(["b", "a"]);
  });
});

// Epic #177 audit: grounded-ask and chat PATCH paths used a project-scan + chat-scan helper
// that fired O(projects × chats) row fetches per request. `findChatById` is the single-row
// SELECT replacement; these tests pin its three semantic boundaries.
describe("findChatById (#177)", () => {
  it("returns the chat regardless of which project owns it", () => {
    const otherProj = join(tmp, "other");
    mkdirSync(otherProj);
    store.createProject(otherProj);
    const a = store.createChat(proj, "A", "m1");
    const c = store.createChat(otherProj, "C", "m1");
    expect(store.findChatById(a.id)?.title).toBe("A");
    expect(store.findChatById(c.id)?.title).toBe("C");
  });

  it("returns undefined for an unknown chat id without throwing", () => {
    expect(store.findChatById("does-not-exist")).toBeUndefined();
  });

  it("returns the same Chat shape as listChats (round-trip equality)", () => {
    const created = store.createChat(proj, "Round", "m1", { branchLabel: "feature" });
    const listed = store.listChats(proj).find((c) => c.id === created.id);
    const found = store.findChatById(created.id);
    expect(found).toEqual(listed);
  });
});

describe("updateChat", () => {
  it("updates fields and bumps updatedAt", () => {
    const c = store.createChat(proj, "t", "m");
    const u = store.updateChat(c.id, { title: "renamed", status: "closed" });
    expect(u.title).toBe("renamed");
    expect(u.status).toBe("closed");
    expect(u.updatedAt).toBeGreaterThan(c.updatedAt);
  });

  it("throws not_found for unknown id", () => {
    expect(() => store.updateChat("missing-id", { title: "x" })).toThrow(UiStoreError);
  });

  it("rejects invalid selectedModel patches", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, { selectedModel: '{"apiKey":"secret","modelId":"m"}' }),
    ).toThrow(UiStoreError);
  });
});

// 0.3.0 release audit — the title guard lived only in insertChat, so PATCH could persist an
// empty title (COALESCE('', title) keeps '') and any title the 256 KB body cap admitted. The
// guard belongs to the store layer that owns the column, so create, update, and any future
// writer are held to the same bound.
describe("chat title validation (create and update)", () => {
  const overLong = "x".repeat(MAX_CHAT_TITLE_LEN + 1);

  it("rejects an empty title on update and leaves the stored title untouched", () => {
    const c = store.createChat(proj, "keep me", "m1");
    expect(() => store.updateChat(c.id, { title: "" })).toThrow(UiStoreError);
    expect(store.findChatById(c.id)?.title).toBe("keep me");
  });

  it("rejects an over-long title on create and on update", () => {
    expect(() => store.createChat(proj, overLong, "m1")).toThrow(UiStoreError);
    const c = store.createChat(proj, "keep me", "m1");
    expect(() => store.updateChat(c.id, { title: overLong })).toThrow(UiStoreError);
    expect(store.findChatById(c.id)?.title).toBe("keep me");
  });

  it("accepts a title exactly at the bound on both paths", () => {
    const atBound = "y".repeat(MAX_CHAT_TITLE_LEN);
    const created = store.createChat(proj, atBound, "m1");
    expect(created.title).toBe(atBound);
    const renamed = store.updateChat(created.id, { title: atBound });
    expect(renamed.title).toBe(atBound);
  });

  it("leaves the title untouched when the patch omits it", () => {
    const c = store.createChat(proj, "keep me", "m1");
    const updated = store.updateChat(c.id, { status: "closed" });
    expect(updated.title).toBe("keep me");
  });
});

// Issue #184 — round-trip tests for the connectedScope wire round-trip through SQLite.
// Three-state semantics: undefined (omit) leaves the binding alone; null clears; a value writes.
describe("updateChat — connectedScope round-trip (#184)", () => {
  it("createChat leaves connectedScope undefined", () => {
    const c = store.createChat(proj, "t", "m");
    expect(c.connectedScope).toBeUndefined();
  });

  it("sets a connectedScope and round-trips it through SELECT", () => {
    const c = store.createChat(proj, "t", "m");
    const updated = store.updateChat(c.id, {
      connectedScope: {
        kind: "files",
        relativePaths: ["src/lib", "src/app/page.tsx"],
        connectedAtMs: 42,
      },
    });
    expect(updated.connectedScope).toEqual({
      kind: "files",
      relativePaths: ["src/lib", "src/app/page.tsx"],
      connectedAtMs: 42,
    });
    const fetched = store.listChats(proj).find((x) => x.id === c.id);
    expect(fetched?.connectedScope).toEqual({
      kind: "files",
      relativePaths: ["src/lib", "src/app/page.tsx"],
      connectedAtMs: 42,
    });
  });

  it("sets a repository-root connectedScope with empty relativePaths", () => {
    const c = store.createChat(proj, "t", "m");
    const updated = store.updateChat(c.id, {
      connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 42 },
    });
    expect(updated.connectedScope).toEqual({
      kind: "workspace-root",
      relativePaths: [],
      connectedAtMs: 42,
    });
  });

  it("round-trips an external scope root through SELECT (#532)", () => {
    const c = store.createChat(proj, "t", "m");
    const externalRoot = "/Users/someone/Documents/quarterly-reports";
    const updated = store.updateChat(c.id, {
      connectedScope: {
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: 99,
        root: externalRoot,
      },
    });
    expect(updated.connectedScope?.root).toBe(externalRoot);
    const fetched = store.listChats(proj).find((x) => x.id === c.id);
    // The root must survive the JSON column encode/decode — a connected folder outside the chat's
    // project is otherwise silently lost and the grounded path falls back to the wrong root.
    expect(fetched?.connectedScope?.root).toBe(externalRoot);
  });

  it("rejects a deny-listed connectedScope.root before persistence", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, {
        connectedScope: {
          kind: "workspace-root",
          relativePaths: [],
          connectedAtMs: 1,
          root: join(tmp, ".ssh", "work"),
        },
      }),
    ).toThrow(UiStoreError);
  });

  it("rejects credential-shaped connectedScope metadata before persistence", () => {
    const c = store.createChat(proj, "t", "m");
    const tokenPath = `sk-${"a".repeat(20)}.txt`;
    expect(() =>
      store.updateChat(c.id, {
        connectedScope: { kind: "files", relativePaths: [tokenPath], connectedAtMs: 1 },
      }),
    ).toThrow(UiStoreError);
    expect(() =>
      store.updateChat(c.id, {
        connectedScope: {
          kind: "workspace-root",
          relativePaths: [],
          connectedAtMs: 1,
          root: join(tmp, `sk-${"b".repeat(20)}`, "work"),
        },
      }),
    ).toThrow(UiStoreError);
  });

  it("collapses a tampered row whose persisted connectedScope.root is deny-listed", () => {
    const dbPath = join(tmp, "ui.db");
    const diskStore = createNodeUiStore(dbPath, { now: () => 100 });
    const diskProject = diskStore.createProject(proj);
    const chat = diskStore.createChat(diskProject.path, "t", "m");
    diskStore.close();

    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        "UPDATE chats SET connected_scope_paths = ?, connected_scope_at = ? WHERE id = ?",
      ).run(
        JSON.stringify({
          kind: "workspace-root",
          relativePaths: [],
          connectedAtMs: 1,
          root: join(tmp, ".ssh", "work"),
        }),
        1,
        chat.id,
      );
    } finally {
      db.close();
    }

    const reopened = createNodeUiStore(dbPath);
    try {
      const fetched = reopened.findChatById(chat.id);
      expect(fetched?.connectedScope).toBeUndefined();
      expect(fetched?.connectedScopes ?? []).toHaveLength(0);
    } finally {
      reopened.close();
    }
  });

  it("collapses tampered rows with credential-shaped connectedScope metadata", () => {
    const dbPath = join(tmp, "ui.db");
    const diskStore = createNodeUiStore(dbPath, { now: () => 100 });
    const diskProject = diskStore.createProject(proj);
    const relativeSecret = `src/sk-${"a".repeat(20)}.ts`;
    const rootSecret = join(tmp, `sk-${"b".repeat(20)}`, "root");
    const relativeChat = diskStore.createChat(diskProject.path, "relative", "m");
    const rootChat = diskStore.createChat(diskProject.path, "root", "m");
    diskStore.close();

    const db = new DatabaseSync(dbPath);
    try {
      const update = db.prepare(
        "UPDATE chats SET connected_scope_paths = ?, connected_scope_at = ? WHERE id = ?",
      );
      update.run(
        JSON.stringify({
          kind: "files",
          relativePaths: [relativeSecret],
          connectedAtMs: 1,
        }),
        1,
        relativeChat.id,
      );
      update.run(
        JSON.stringify({
          kind: "workspace-root",
          relativePaths: [],
          connectedAtMs: 1,
          root: rootSecret,
        }),
        1,
        rootChat.id,
      );
    } finally {
      db.close();
    }

    const reopened = createNodeUiStore(dbPath);
    try {
      expect(reopened.findChatById(relativeChat.id)?.connectedScope).toBeUndefined();
      expect(reopened.findChatById(rootChat.id)?.connectedScope).toBeUndefined();
    } finally {
      reopened.close();
    }
  });

  it("leaves connectedScope.root undefined when not provided (#532)", () => {
    const c = store.createChat(proj, "t", "m");
    const updated = store.updateChat(c.id, {
      connectedScope: { kind: "workspace-root", relativePaths: [], connectedAtMs: 1 },
    });
    expect(updated.connectedScope?.root).toBeUndefined();
  });

  it("clears connectedScope when patched with null", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, {
      connectedScope: { kind: "files", relativePaths: ["src/a"], connectedAtMs: 1 },
    });
    const cleared = store.updateChat(c.id, { connectedScope: null });
    expect(cleared.connectedScope).toBeUndefined();
    const fetched = store.listChats(proj).find((x) => x.id === c.id);
    expect(fetched?.connectedScope).toBeUndefined();
  });

  it("leaves connectedScope untouched when the field is omitted from the patch", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, {
      connectedScope: { kind: "files", relativePaths: ["src/keep"], connectedAtMs: 7 },
    });
    const renamed = store.updateChat(c.id, { title: "renamed" });
    expect(renamed.title).toBe("renamed");
    expect(renamed.connectedScope).toEqual({
      kind: "files",
      relativePaths: ["src/keep"],
      connectedAtMs: 7,
    });
  });

  it("supports replacement: a second scope patch overwrites the prior binding", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, {
      connectedScope: { kind: "files", relativePaths: ["src/a"], connectedAtMs: 1 },
    });
    const replaced = store.updateChat(c.id, {
      connectedScope: { kind: "files", relativePaths: ["src/b", "src/c"], connectedAtMs: 2 },
    });
    expect(replaced.connectedScope).toEqual({
      kind: "files",
      relativePaths: ["src/b", "src/c"],
      connectedAtMs: 2,
    });
  });

  it("rejects an empty relativePaths array", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, {
        connectedScope: { kind: "files", relativePaths: [], connectedAtMs: 1 },
      }),
    ).toThrow(UiStoreError);
  });

  it("rejects a non-integer connectedAtMs", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, {
        connectedScope: { kind: "files", relativePaths: ["src/a"], connectedAtMs: 1.5 },
      }),
    ).toThrow(UiStoreError);
  });
});

// Epic #532 — multi-source connectedScopes list round-trip through SQLite. A chat may bind N
// connected folders/files at once; the list is encoded as a JSON ARRAY in connected_scope_paths.
describe("updateChat — connectedScopes list round-trip (#532)", () => {
  it("projects a seeded sixteen-entry duplicate cohort once and rewrites it on a normal update", () => {
    const dbPath = join(tmp, "duplicate-cohort.db");
    const diskStore = createNodeUiStore(dbPath);
    diskStore.createProject(proj);
    const created = diskStore.createChat(proj, "cohort", "m");
    diskStore.close();
    const repeated = Array.from({ length: 16 }, (_, i) => ({
      kind: "workspace-root",
      relativePaths: [],
      root: proj,
      connectedAtMs: i + 1,
    }));
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        "UPDATE chats SET connected_scope_paths = ?, connected_scope_at = ? WHERE id = ?",
      ).run(JSON.stringify(repeated), 16, created.id);
    } finally {
      db.close();
    }
    const reopened = createNodeUiStore(dbPath);
    try {
      const fetched = reopened.findChatById(created.id);
      expect(fetched?.connectedScopes).toEqual([repeated[15]]);
      reopened.updateChat(created.id, { connectedScopes: fetched?.connectedScopes ?? [] });
    } finally {
      reopened.close();
    }
    const verification = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verification
        .prepare("SELECT connected_scope_paths FROM chats WHERE id = ?")
        .get(created.id);
      expect(row?.connected_scope_paths).toBeTypeOf("string");
      const stored: unknown = JSON.parse(String(row?.connected_scope_paths));
      expect(Array.isArray(stored)).toBe(false);
    } finally {
      verification.close();
    }
  });

  it("preserves distinct roots, selected paths, kinds and rootless legacy scopes during projection", () => {
    const created = store.createChat(proj, "distinct", "m");
    const scopes: ChatConnectedScope[] = [
      { kind: "workspace-root", root: proj, relativePaths: [], connectedAtMs: 1 },
      { kind: "workspace-root", root: join(tmp, "other"), relativePaths: [], connectedAtMs: 2 },
      { kind: "directory", root: proj, relativePaths: ["docs"], connectedAtMs: 3 },
      { kind: "files", root: proj, relativePaths: ["docs/a.md"], connectedAtMs: 4 },
      { kind: "files", relativePaths: ["docs/a.md"], connectedAtMs: 5 },
      { kind: "files", relativePaths: ["docs/a.md"], connectedAtMs: 6 },
    ];
    store.updateChat(created.id, { connectedScopes: scopes });
    expect(store.findChatById(created.id)?.connectedScopes).toEqual(scopes);
  });

  it("sets two sources with distinct roots and round-trips both (list + back-compat single)", () => {
    const c = store.createChat(proj, "t", "m");
    const scopes = [
      {
        kind: "directory" as const,
        relativePaths: ["docs"],
        connectedAtMs: 10,
        root: "/srv/alpha",
      },
      {
        kind: "files" as const,
        relativePaths: ["a.md", "b.md"],
        connectedAtMs: 11,
        root: "/srv/beta",
      },
    ];
    const updated = store.updateChat(c.id, { connectedScopes: scopes });
    expect(updated.connectedScopes).toEqual(scopes);
    // Back-compat readers see the first source on the single field.
    expect(updated.connectedScope).toEqual(scopes[0]);
    const fetched = store.findChatById(c.id);
    expect(fetched?.connectedScopes).toEqual(scopes);
    expect(fetched?.connectedScopes?.[0]?.root).toBe("/srv/alpha");
    expect(fetched?.connectedScopes?.[1]?.root).toBe("/srv/beta");
    expect(fetched?.connectedScope).toEqual(scopes[0]);
  });

  it("rejects credential-shaped connectedScopes metadata before persistence", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, {
        connectedScopes: [
          { kind: "files", relativePaths: ["src/safe.ts"], connectedAtMs: 1 },
          {
            kind: "files",
            relativePaths: [`src/sk-${"a".repeat(20)}.ts`],
            connectedAtMs: 2,
          },
        ],
      }),
    ).toThrow(UiStoreError);
    expect(() =>
      store.updateChat(c.id, {
        connectedScopes: [
          { kind: "workspace-root", relativePaths: [], connectedAtMs: 1 },
          {
            kind: "workspace-root",
            relativePaths: [],
            connectedAtMs: 2,
            root: join(tmp, `sk-${"b".repeat(20)}`, "root"),
          },
        ],
      }),
    ).toThrow(UiStoreError);
  });

  it("collapses tampered connectedScopes arrays with credential-shaped metadata", () => {
    const dbPath = join(tmp, "ui.db");
    const diskStore = createNodeUiStore(dbPath, { now: () => 100 });
    const diskProject = diskStore.createProject(proj);
    const chat = diskStore.createChat(diskProject.path, "multi", "m");
    diskStore.close();

    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        "UPDATE chats SET connected_scope_paths = ?, connected_scope_at = ? WHERE id = ?",
      ).run(
        JSON.stringify([
          { kind: "files", relativePaths: ["src/safe.ts"], connectedAtMs: 1 },
          {
            kind: "files",
            relativePaths: [`src/sk-${"a".repeat(20)}.ts`],
            connectedAtMs: 2,
          },
        ]),
        2,
        chat.id,
      );
    } finally {
      db.close();
    }

    const reopened = createNodeUiStore(dbPath);
    try {
      const fetched = reopened.findChatById(chat.id);
      expect(fetched?.connectedScope).toBeUndefined();
      expect(fetched?.connectedScopes ?? []).toHaveLength(0);
    } finally {
      reopened.close();
    }
  });

  it("decodes a legacy single-object row as a 1-element connectedScopes list", () => {
    const c = store.createChat(proj, "t", "m");
    // Write via the single-field path (legacy encoding = one object, not an array).
    store.updateChat(c.id, {
      connectedScope: { kind: "files", relativePaths: ["src/a"], connectedAtMs: 5 },
    });
    const fetched = store.findChatById(c.id);
    expect(fetched?.connectedScopes).toEqual([
      { kind: "files", relativePaths: ["src/a"], connectedAtMs: 5 },
    ]);
    expect(fetched?.connectedScope).toEqual({
      kind: "files",
      relativePaths: ["src/a"],
      connectedAtMs: 5,
    });
  });

  it("clears the list when patched with connectedScopes: null", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, {
      connectedScopes: [{ kind: "files", relativePaths: ["src/a"], connectedAtMs: 1 }],
    });
    const cleared = store.updateChat(c.id, { connectedScopes: null });
    expect(cleared.connectedScopes ?? []).toHaveLength(0);
    expect(cleared.connectedScope).toBeUndefined();
    const fetched = store.findChatById(c.id);
    expect(fetched?.connectedScopes ?? []).toHaveLength(0);
    expect(fetched?.connectedScope).toBeUndefined();
  });

  it("treats a single-element connectedScopes list identically to the legacy single field", () => {
    const c = store.createChat(proj, "t", "m");
    const one = { kind: "files" as const, relativePaths: ["src/x"], connectedAtMs: 3 };
    const viaList = store.updateChat(c.id, { connectedScopes: [one] });
    expect(viaList.connectedScope).toEqual(one);
    expect(viaList.connectedScopes).toEqual([one]);
  });

  it("rejects a list exceeding MAX_CONNECTED_SOURCES (17 entries)", () => {
    const c = store.createChat(proj, "t", "m");
    const tooMany = Array.from({ length: 17 }, (_unused, i) => ({
      kind: "files" as const,
      relativePaths: [`src/f${String(i)}`],
      connectedAtMs: 1,
    }));
    expect(() => store.updateChat(c.id, { connectedScopes: tooMany })).toThrow(UiStoreError);
  });

  it("round-trips a list above the default when the caller supplies a higher resolved limit", () => {
    const c = store.createChat(proj, "t", "m");
    const scopes: ChatConnectedScope[] = Array.from({ length: 17 }, (_unused, i) => ({
      kind: "files",
      relativePaths: [`src/f${String(i)}`],
      connectedAtMs: i + 1,
    }));
    const updated = store.updateChat(
      c.id,
      { connectedScopes: scopes },
      { maxConnectedSources: 17 },
    );
    expect(updated.connectedScopes).toHaveLength(17);
    expect(updated.connectedScope).toEqual(scopes[0]);
    const fetched = store.findChatById(c.id);
    expect(fetched?.connectedScopes).toHaveLength(17);
    expect(fetched?.connectedScopes?.[16]).toEqual(scopes[16]);
  });

  it("rejects a list whose entry has an invalid (absolute) relative path", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, {
        connectedScopes: [{ kind: "files", relativePaths: ["/etc/passwd"], connectedAtMs: 1 }],
      }),
    ).toThrow(UiStoreError);
  });

  it("accepts the maximum allowed list size (16 entries)", () => {
    const c = store.createChat(proj, "t", "m");
    const max = Array.from({ length: 16 }, (_unused, i) => ({
      kind: "files" as const,
      relativePaths: [`src/f${String(i)}`],
      connectedAtMs: 1,
    }));
    const updated = store.updateChat(c.id, { connectedScopes: max });
    expect(updated.connectedScopes).toHaveLength(16);
  });

  // Release 0.2.0 — "up to 16 sources" is a combined total across folder/file/repo scopes AND
  // knowledge-connector scopes. The 17th source must be prevented regardless of which list it
  // would land in; shrinking a pre-existing over-cap chat must stay possible.
  describe("combined source cap (connectedScopes + localKnowledgeScopes)", () => {
    const folderScopes = (n: number): ChatConnectedScope[] =>
      Array.from({ length: n }, (_unused, i) => ({
        kind: "files" as const,
        relativePaths: [`src/f${String(i)}`],
        connectedAtMs: 1,
      }));
    const capsuleScopes = (n: number): ChatLocalKnowledgeScope[] =>
      Array.from({ length: n }, (_unused, i) => ({
        kind: "capsule" as const,
        capsuleId: `cap-${String(i)}`,
        connectedAtMs: 1,
      })) as ChatLocalKnowledgeScope[];

    it("accepts a mixed total of exactly 16 (8 folders + 8 connectors)", () => {
      const c = store.createChat(proj, "t", "m");
      store.updateChat(c.id, { connectedScopes: folderScopes(8) });
      const updated = store.updateChat(c.id, { localKnowledgeScopes: capsuleScopes(8) });
      expect(updated.connectedScopes).toHaveLength(8);
      expect(updated.localKnowledgeScopes).toHaveLength(8);
    });

    it("rejects the 17th source when it would land in connectedScopes", () => {
      const c = store.createChat(proj, "t", "m");
      store.updateChat(c.id, { connectedScopes: folderScopes(8) });
      store.updateChat(c.id, { localKnowledgeScopes: capsuleScopes(8) });
      expect(() => store.updateChat(c.id, { connectedScopes: folderScopes(9) })).toThrow(
        /at most 16 sources in total/,
      );
    });

    it("rejects the 17th source when it would land in localKnowledgeScopes", () => {
      const c = store.createChat(proj, "t", "m");
      store.updateChat(c.id, { connectedScopes: folderScopes(16) });
      expect(() => store.updateChat(c.id, { localKnowledgeScopes: capsuleScopes(1) })).toThrow(
        /at most 16 sources in total/,
      );
    });

    it("frees capacity after removal (remove one folder, then connect one connector)", () => {
      const c = store.createChat(proj, "t", "m");
      store.updateChat(c.id, { connectedScopes: folderScopes(16) });
      store.updateChat(c.id, { connectedScopes: folderScopes(15) });
      const updated = store.updateChat(c.id, { localKnowledgeScopes: capsuleScopes(1) });
      expect(updated.connectedScopes).toHaveLength(15);
      expect(updated.localKnowledgeScopes).toHaveLength(1);
    });

    it("lets a pre-existing over-cap chat shrink but not grow (operator lowered limits)", () => {
      const c = store.createChat(proj, "t", "m");
      // Build a 12+8=20 total under temporarily raised operator limits.
      store.updateChat(c.id, { connectedScopes: folderScopes(12) }, { maxConnectedSources: 20 });
      store.updateChat(
        c.id,
        { localKnowledgeScopes: capsuleScopes(8) },
        { maxConnectedSources: 20, maxLocalKnowledgeSources: 20 },
      );
      // Back on default limits: shrinking the total (20 → 19) must work…
      const shrunk = store.updateChat(c.id, { connectedScopes: folderScopes(11) });
      expect(shrunk.connectedScopes).toHaveLength(11);
      // …but growing it again (19 → 20) must not, even though 12 ≤ 16 per-list.
      expect(() => store.updateChat(c.id, { connectedScopes: folderScopes(12) })).toThrow(
        /at most 16 sources in total/,
      );
    });

    it("keeps the combined cap at the larger per-list limit when an operator raises one list", () => {
      const c = store.createChat(proj, "t", "m");
      const updated = store.updateChat(
        c.id,
        { connectedScopes: folderScopes(17) },
        { maxConnectedSources: 17 },
      );
      expect(updated.connectedScopes).toHaveLength(17);
      // 17 folders + 1 connector = 18 > max(17, 16) → rejected.
      expect(() =>
        store.updateChat(
          c.id,
          { localKnowledgeScopes: capsuleScopes(1) },
          { maxConnectedSources: 17 },
        ),
      ).toThrow(/at most 17 sources in total/);
    });
  });

  it("prefers connectedScopes over connectedScope when both are present in a patch", () => {
    const c = store.createChat(proj, "t", "m");
    const updated = store.updateChat(c.id, {
      connectedScope: { kind: "files", relativePaths: ["src/single"], connectedAtMs: 1 },
      connectedScopes: [{ kind: "files", relativePaths: ["src/list"], connectedAtMs: 2 }],
    });
    expect(updated.connectedScopes).toEqual([
      { kind: "files", relativePaths: ["src/list"], connectedAtMs: 2 },
    ]);
    expect(updated.connectedScope).toEqual({
      kind: "files",
      relativePaths: ["src/list"],
      connectedAtMs: 2,
    });
  });

  it("drops a scope whose persisted root is not absolute (L2 read-side tamper defense, #532)", () => {
    const c = store.createChat(proj, "t", "m");
    // The BFF validates root absoluteness on write; the store write layer does not. A directly
    // tampered DB row (or a caller that bypassed the BFF) could carry a relative root. The
    // read/decode layer must treat a non-absolute root as tampering and collapse the whole scope to
    // undefined rather than ground against an attacker-chosen relative location.
    const written = store.updateChat(c.id, {
      connectedScope: {
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: 9,
        root: "relative/evil",
      },
    });
    expect(written.connectedScope).toBeUndefined();
    expect(written.connectedScopes ?? []).toHaveLength(0);
    const fetched = store.findChatById(c.id);
    expect(fetched?.connectedScope).toBeUndefined();
  });

  it("round-trips a scope whose persisted root IS absolute (L2 allows the valid shape, #532)", () => {
    const c = store.createChat(proj, "t", "m");
    const written = store.updateChat(c.id, {
      connectedScope: {
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: 9,
        root: "/srv/data/reports",
      },
    });
    expect(written.connectedScope?.root).toBe("/srv/data/reports");
    const fetched = store.findChatById(c.id);
    expect(fetched?.connectedScope?.root).toBe("/srv/data/reports");
  });
});

// Epic #189 — multi-source localKnowledgeScopes list round-trip through SQLite. A chat may bind N
// connector sources (capsules/capsule-sets); the list is encoded as a JSON ARRAY in the existing
// local_knowledge_scope_json column (single object kept for the legacy 1-element form).
describe("updateChat — localKnowledgeScopes list round-trip (#189)", () => {
  it("sets two connector sources and round-trips both (list + back-compat single)", () => {
    const c = store.createChat(proj, "t", "m");
    const scopes = [
      { kind: "capsule" as const, capsuleId: "cap-a", connectedAtMs: 10 },
      { kind: "capsule-set" as const, capsuleSetId: "set-b", connectedAtMs: 11 },
    ] as ChatLocalKnowledgeScope[];
    const updated = store.updateChat(c.id, { localKnowledgeScopes: scopes });
    expect(updated.localKnowledgeScopes).toEqual(scopes);
    expect(updated.localKnowledgeScope).toEqual(scopes[0]);
    const fetched = store.findChatById(c.id);
    expect(fetched?.localKnowledgeScopes).toEqual(scopes);
    expect(fetched?.localKnowledgeScope).toEqual(scopes[0]);
  });

  it("decodes a legacy single-object row as a 1-element localKnowledgeScopes list", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, {
      localKnowledgeScope: {
        kind: "capsule",
        capsuleId: "cap-x",
        connectedAtMs: 5,
      } as ChatLocalKnowledgeScope,
    });
    const fetched = store.findChatById(c.id);
    expect(fetched?.localKnowledgeScopes).toEqual([
      { kind: "capsule", capsuleId: "cap-x", connectedAtMs: 5 },
    ]);
    expect(fetched?.localKnowledgeScope).toEqual({
      kind: "capsule",
      capsuleId: "cap-x",
      connectedAtMs: 5,
    });
  });

  it("clears the list when patched with localKnowledgeScopes: null", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, {
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: "cap-a", connectedAtMs: 1 },
      ] as ChatLocalKnowledgeScope[],
    });
    const cleared = store.updateChat(c.id, { localKnowledgeScopes: null });
    expect(cleared.localKnowledgeScopes ?? []).toHaveLength(0);
    expect(cleared.localKnowledgeScope).toBeUndefined();
    const fetched = store.findChatById(c.id);
    expect(fetched?.localKnowledgeScopes ?? []).toHaveLength(0);
    expect(fetched?.localKnowledgeScope).toBeUndefined();
  });

  it("treats a single-element localKnowledgeScopes list identically to the legacy single field", () => {
    const c = store.createChat(proj, "t", "m");
    const one = {
      kind: "capsule-set" as const,
      capsuleSetId: "set-x",
      connectedAtMs: 3,
    } as ChatLocalKnowledgeScope;
    const viaList = store.updateChat(c.id, { localKnowledgeScopes: [one] });
    expect(viaList.localKnowledgeScope).toEqual(one);
    expect(viaList.localKnowledgeScopes).toEqual([one]);
  });

  it("rejects a list exceeding MAX_LOCAL_KNOWLEDGE_SOURCES (17 entries)", () => {
    const c = store.createChat(proj, "t", "m");
    const tooMany = Array.from({ length: 17 }, (_unused, i) => ({
      kind: "capsule" as const,
      capsuleId: `cap-${String(i)}`,
      connectedAtMs: 1,
    })) as ChatLocalKnowledgeScope[];
    expect(() => store.updateChat(c.id, { localKnowledgeScopes: tooMany })).toThrow(UiStoreError);
  });

  it("accepts the maximum allowed list size (16 entries)", () => {
    const c = store.createChat(proj, "t", "m");
    const max = Array.from({ length: 16 }, (_unused, i) => ({
      kind: "capsule" as const,
      capsuleId: `cap-${String(i)}`,
      connectedAtMs: 1,
    })) as ChatLocalKnowledgeScope[];
    const updated = store.updateChat(c.id, { localKnowledgeScopes: max });
    expect(updated.localKnowledgeScopes).toHaveLength(16);
  });

  it("rejects a list entry with an empty capsule id", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, {
        localKnowledgeScopes: [
          { kind: "capsule", capsuleId: "", connectedAtMs: 1 },
        ] as ChatLocalKnowledgeScope[],
      }),
    ).toThrow(UiStoreError);
  });

  it("rejects a list entry with a whitespace-only capsule id", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, {
        localKnowledgeScopes: [
          { kind: "capsule", capsuleId: "   ", connectedAtMs: 1 },
        ] as ChatLocalKnowledgeScope[],
      }),
    ).toThrow(UiStoreError);
  });

  it("trims connector ids before persistence", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, {
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: " cap-a ", connectedAtMs: 1 },
        { kind: "capsule-set", capsuleSetId: " set-b ", connectedAtMs: 2 },
      ] as ChatLocalKnowledgeScope[],
    });
    const fetched = store.findChatById(c.id);
    expect(fetched?.localKnowledgeScopes).toEqual([
      { kind: "capsule", capsuleId: "cap-a", connectedAtMs: 1 },
      { kind: "capsule-set", capsuleSetId: "set-b", connectedAtMs: 2 },
    ]);
  });

  it("prefers localKnowledgeScopes over localKnowledgeScope when both are present in a patch", () => {
    const c = store.createChat(proj, "t", "m");
    const updated = store.updateChat(c.id, {
      localKnowledgeScope: {
        kind: "capsule",
        capsuleId: "cap-single",
        connectedAtMs: 1,
      } as ChatLocalKnowledgeScope,
      localKnowledgeScopes: [
        { kind: "capsule", capsuleId: "cap-list", connectedAtMs: 2 },
      ] as ChatLocalKnowledgeScope[],
    });
    expect(updated.localKnowledgeScopes).toEqual([
      { kind: "capsule", capsuleId: "cap-list", connectedAtMs: 2 },
    ]);
    expect(updated.localKnowledgeScope).toEqual({
      kind: "capsule",
      capsuleId: "cap-list",
      connectedAtMs: 2,
    });
  });
});

// Issue #3400 (epic #3384) — the third, sibling git-change scope list. No legacy single-object
// field exists for this scope kind (mirrors the localKnowledgeScopes plural-only shape).
function gitChangeScope(patch: Partial<ChatGitChangeScope> = {}): ChatGitChangeScope {
  return {
    kind: "git-change",
    relationshipId: "rel-1",
    remoteDigest: "d".repeat(64),
    comparisonLabel: "main...feature/x",
    baseRef: "main",
    headRef: "feature/x",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "c".repeat(40),
    snapshotDigest: "e".repeat(64),
    fileCount: 3,
    totalFiles: 3,
    omittedFiles: 0,
    truncatedFiles: 0,
    descriptionStatus: "current",
    connectedAtMs: 10,
    ...patch,
  };
}

describe("updateChat — gitChangeScopes round-trip (#3400)", () => {
  it("sets a git-change scope and round-trips it through SQLite", () => {
    const c = store.createChat(proj, "t", "m");
    const scope = gitChangeScope();
    const updated = store.updateChat(c.id, { gitChangeScopes: [scope] });
    expect(updated.gitChangeScopes).toEqual([scope]);
    const fetched = store.findChatById(c.id);
    expect(fetched?.gitChangeScopes).toEqual([scope]);
  });

  it("round-trips the bounded server-held description proposal id", () => {
    const c = store.createChat(proj, "t", "m");
    const scope = gitChangeScope({ descriptionProposalId: "proposal-chat-1" });
    store.updateChat(c.id, { gitChangeScopes: [scope] });
    expect(store.findChatById(c.id)?.gitChangeScopes).toEqual([scope]);
    expect(() =>
      store.updateChat(c.id, {
        gitChangeScopes: [gitChangeScope({ descriptionProposalId: "x".repeat(129) })],
      }),
    ).toThrow(/well-formed/u);
  });

  it("clears the list when patched with gitChangeScopes: null", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, { gitChangeScopes: [gitChangeScope()] });
    const cleared = store.updateChat(c.id, { gitChangeScopes: null });
    expect(cleared.gitChangeScopes ?? []).toHaveLength(0);
    const fetched = store.findChatById(c.id);
    expect(fetched?.gitChangeScopes ?? []).toHaveLength(0);
  });

  it("leaves gitChangeScopes untouched when the patch omits the field", () => {
    const c = store.createChat(proj, "t", "m");
    store.updateChat(c.id, { gitChangeScopes: [gitChangeScope()] });
    store.updateChat(c.id, { title: "renamed" });
    const fetched = store.findChatById(c.id);
    expect(fetched?.gitChangeScopes).toEqual([gitChangeScope()]);
  });

  it("rejects a malformed git-change scope entry (defense-in-depth against a tampered PATCH)", () => {
    const c = store.createChat(proj, "t", "m");
    expect(() =>
      store.updateChat(c.id, {
        gitChangeScopes: [gitChangeScope({ remoteDigest: "not-a-digest" })],
      }),
    ).toThrow(UiStoreError);
  });

  it("does not overload connectedScopes or localKnowledgeScopes (contract correction 2)", () => {
    const c = store.createChat(proj, "t", "m");
    const updated = store.updateChat(c.id, { gitChangeScopes: [gitChangeScope()] });
    expect(updated.connectedScopes ?? []).toHaveLength(0);
    expect(updated.localKnowledgeScopes ?? []).toHaveLength(0);
  });

  it("changes groundingScopeIdentity when the git-change snapshotDigest changes", () => {
    const c = store.createChat(proj, "t", "m");
    const before = store.updateChat(c.id, {
      gitChangeScopes: [gitChangeScope({ snapshotDigest: "1".repeat(64) })],
    });
    const after = store.updateChat(c.id, {
      gitChangeScopes: [gitChangeScope({ snapshotDigest: "2".repeat(64) })],
    });
    expect(after.groundingScopeIdentity).not.toBe(before.groundingScopeIdentity);
  });
});

describe("deleteChat", () => {
  it("deletes the chat and cascades to messages", () => {
    const c = store.createChat(proj, "t", "m");
    store.createMessage({
      chatId: c.id,
      role: "user",
      content: "hi",
      timestamp: 1,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    store.deleteChat(c.id);
    expect(store.listChats(proj)).toHaveLength(0);
    expect(store.listMessages(c.id)).toHaveLength(0);
  });

  it("throws not_found for unknown id", () => {
    expect(() => {
      store.deleteChat("missing");
    }).toThrow(UiStoreError);
  });
});
