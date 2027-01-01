import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { openKnowledgeStore, resolveKnowledgeStorePath } from "@oscharko-dev/keiko-local-knowledge";
import { createMemoryVault } from "@oscharko-dev/keiko-memory-vault";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { serializeSessionCookies } from "./coding-app-session/sessionCookie.js";
import { closeDamagedDataNotice, readDamagedData, unreadDamagedData } from "./damaged-data.js";
import { createNodeEditorSettingsControl } from "./editor/settings/editorSettingsControlFactory.js";
import { editorSettingsUserRecordPath } from "./editor/settings/editorSettingsStore.js";
import type { UiHandlerDeps } from "./deps.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { API_ROUTES, type RouteContext } from "./routes.js";
import { createNodeUiStore } from "./store/index.js";

const PATTERN = "/api/workspace/damaged-data";
const DAMAGE = "this was a database once";

let root: string;
let uiDbPath: string;
let memoryDir: string;

function deps(): UiHandlerDeps {
  return { uiDbPath, env: { KEIKO_MEMORY_DIR: memoryDir } } as unknown as UiHandlerDeps;
}

function put(body: unknown): RouteContext {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
  Object.assign(req, { method: "PUT", headers: { "content-type": "application/json" } });
  return {
    req,
    res: {} as RouteContext["res"],
    params: {},
    url: new URL(`http://127.0.0.1${PATTERN}`),
    correlationId: "corr-damaged-data",
  };
}

function damageChats(): void {
  for (const name of readdirSync(dirname(uiDbPath)))
    if (name === "keiko-ui.db-wal" || name === "keiko-ui.db-shm")
      rmSync(join(dirname(uiDbPath), name));
  writeFileSync(uiDbPath, DAMAGE);
  createNodeUiStore(uiDbPath).close();
}

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-damaged-"));
  mkdirSync(join(root, "ui"));
  uiDbPath = join(root, "ui", "keiko-ui.db");
  memoryDir = join(root, "memory");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the message about data Keiko could not read", () => {
  it("says nothing before anything was damaged, also without the folders of the other stores", () => {
    createNodeUiStore(uiDbPath).close();
    expect(unreadDamagedData(deps())).toEqual([]);
  });

  it("leaves an unsafe editor settings link and its target alone", async () => {
    const stateDir = dirname(uiDbPath);
    const target = join(root, "outside-user.json");
    const path = editorSettingsUserRecordPath(stateDir);
    writeFileSync(target, "{");
    symlinkSync(target, path);
    const control = createNodeEditorSettingsControl({ stateDir });
    await control.read();
    expect(readFileSync(path, "utf8")).toBe("{");
    expect(readFileSync(target, "utf8")).toBe("{");
    expect(unreadDamagedData(deps())).toEqual([]);
  });

  it.each(["{}", "x".repeat(600 * 1024)])(
    "leaves oversized and unknown records intact (%#)",
    async (bytes) => {
      const stateDir = dirname(uiDbPath);
      const path = editorSettingsUserRecordPath(stateDir);
      writeFileSync(path, bytes);
      const control = createNodeEditorSettingsControl({ stateDir });
      expect((await control.read()).storeState).toBe("unavailable");
      expect(readFileSync(path, "utf8")).toBe(bytes);
      expect(unreadDamagedData(deps())).toEqual([]);
    },
  );

  it.each(["", '{"editor.fontSize":17,"edi'])(
    "keeps damaged settings, explains the reset and accepts new preferences (%#)",
    async (broken) => {
      const stateDir = dirname(uiDbPath);
      const path = editorSettingsUserRecordPath(stateDir);
      writeFileSync(path, broken);
      const recovery = createBufferedServerLogSink();
      const settings = createNodeEditorSettingsControl({ stateDir, activityLog: recovery });
      expect((await settings.read()).storeState).toBe("absent");
      const putAside = recovery.events.find(({ op }) => op === "editor.settings.put-aside");
      expect(
        expectActivityLogProof(
          "editor.settings.put-aside.line",
          formatActivityLogProofLine(putAside ?? {}),
        ),
      ).toMatchObject({ byteCount: Buffer.byteLength(broken) });
      expect(JSON.stringify(recovery.events)).not.toContain(stateDir);
      const [notice] = unreadDamagedData(deps());
      expect(notice?.store).toBe("editor");
      expect(readFileSync(notice?.path ?? "", "utf8")).toBe(broken);
      await expect(
        settings.mutate({
          action: "set",
          expectedRevision: 0,
          idempotencyKey: "after-damaged-file",
          scope: "user",
          values: { fontSize: 15 },
        }),
      ).resolves.toMatchObject({ kind: "ok", changed: true });
      const snapshot = await createNodeEditorSettingsControl({ stateDir }).read();
      expect(snapshot.settings.find((entry) => entry.id === "fontSize")).toMatchObject({
        value: 15,
        source: "user",
      });
      expect(unreadDamagedData(deps())).toEqual([notice]);
      const activityLog = createBufferedServerLogSink();
      const closed = await closeDamagedDataNotice(put({ store: "editor", through: notice?.at }), {
        ...deps(),
        activityLog,
      });
      expect(closed).toMatchObject({ status: 200, body: { files: [] } });
      const line = activityLog.events.find((event) => event.op === "store.damaged-notice-closed");
      expect(line).toMatchObject({
        correlationId: "corr-damaged-data",
        extra: { store: "editor", fileCount: 1 },
      });
      expect(JSON.stringify(activityLog.events)).not.toContain(stateDir);
    },
  );

  it("names what each store put aside, and the original lies where the message says", () => {
    damageChats();
    const knowledge = resolveKnowledgeStorePath({ runtimeStateDir: dirname(uiDbPath) });
    mkdirSync(dirname(knowledge), { recursive: true });
    writeFileSync(knowledge, DAMAGE);
    openKnowledgeStore({ dbPath: knowledge }).close();
    mkdirSync(memoryDir);
    writeFileSync(join(memoryDir, "keiko-memory.db"), DAMAGE);
    createMemoryVault({ memoryDir }).close();

    const files = unreadDamagedData(deps());
    expect(files.map(({ store }) => store).sort()).toEqual(["chats", "knowledge", "memory"]);
    for (const file of files) {
      expect(readFileSync(file.path, "utf8")).toBe(DAMAGE);
      expect(new Date(Date.parse(file.at)).toISOString()).toBe(file.at);
    }
  });

  it("also knows a file whose report was never written, and no file of another kind", () => {
    const folder = dirname(uiDbPath);
    writeFileSync(`${uiDbPath}.corrupt.2026-12-31T08-01-02-003Z`, DAMAGE);
    for (const other of [
      "keiko-ui.db-wal.corrupt.2026-12-31T08-01-02-003Z",
      "keiko-ui.db.corrupt.2026-12-31T08-01-02-003Z.diagnostic.json",
      "keiko-ui.db.corrupt.yesterday",
      "keiko-ui.db.corrupt.2026-99-99T08-01-02-003Z",
      "notes.db.corrupt.2026-12-31T08-01-02-003Z",
    ])
      writeFileSync(join(folder, other), "");
    mkdirSync(`${uiDbPath}.corrupt.2026-12-30T08-01-02-003Z`);
    expect(unreadDamagedData(deps())).toEqual([
      {
        store: "chats",
        at: "2026-12-31T08:01:02.003Z",
        path: `${uiDbPath}.corrupt.2026-12-31T08-01-02-003Z`,
      },
    ]);
  });

  it("reports a folder it cannot look at and still names what the others put aside", () => {
    damageChats();
    const records: ServerDiagnosticRecord[] = [];
    const files = unreadDamagedData({
      ...deps(),
      env: { KEIKO_MEMORY_DIR: "not/an/absolute/folder" },
      diagnostics: { record: (record) => void records.push(record) },
    });
    expect(files).toMatchObject([{ store: "chats" }]);
    expect(records).toMatchObject([
      { operation: "store.damaged-data.read", source: "damaged-data.memory" },
    ]);
    expect(JSON.stringify(records)).not.toContain(root);
  });

  it("knows the memories without an interface database", () => {
    expect(unreadDamagedData({ ...deps(), uiDbPath: undefined })).toEqual([]);
  });

  it("stays closed once read, keeps the file, and comes back for later damage", async () => {
    const early = `${uiDbPath}.corrupt.2026-12-30T08-01-02-003Z`;
    const late = `${uiDbPath}.corrupt.2026-12-31T08-01-02-003Z`;
    writeFileSync(early, DAMAGE);
    writeFileSync(late, DAMAGE);
    const activityLog = createBufferedServerLogSink();
    const answered = await closeDamagedDataNotice(
      put({ store: "chats", through: "2026-12-30T08:01:02.003Z" }),
      { ...deps(), activityLog },
    );
    expect(answered).toMatchObject({ status: 200, body: { files: [{ path: late }] } });
    expect(readFileSync(early, "utf8")).toBe(DAMAGE);
    expect(readDamagedData(put({}), deps())).toMatchObject({ body: { files: [{ path: late }] } });

    const line = activityLog.events.find(({ op }) => op === "store.damaged-notice-closed");
    expect(line?.correlationId).toBe("corr-damaged-data");
    expect(
      expectActivityLogProof(
        "store.damaged-notice-closed.line",
        formatActivityLogProofLine(line ?? {}),
      ),
    ).toMatchObject({ store: "chats", fileCount: 1 });
    expect(JSON.stringify(activityLog.events)).not.toContain(root);
  });

  it("closes one store's message only, and twice without an error", async () => {
    writeFileSync(`${uiDbPath}.corrupt.2026-12-31T08-01-02-003Z`, DAMAGE);
    const memory = await closeDamagedDataNotice(
      put({ store: "memory", through: "2027-01-01T00:00:00.000Z" }),
      deps(),
    );
    expect(memory).toMatchObject({ body: { files: [{ store: "chats" }] } });
    const close = (): ReturnType<typeof closeDamagedDataNotice> =>
      closeDamagedDataNotice(put({ store: "chats", through: "2027-01-01T00:00:00.000Z" }), deps());
    expect(await Promise.all([close(), close()])).toMatchObject([
      { body: { files: [] } },
      { body: { files: [] } },
    ]);
  });

  it.each([
    {},
    { store: "chats" },
    { store: "evidence", through: "2026-12-31T08:01:02.003Z" },
    { store: "chats", through: "soon" },
    { store: "chats", through: 5 },
    { store: "chats", through: "2026-12-31T08:01:02.003Z", path: "/etc/passwd" },
  ])("refuses %j and marks nothing", async (body) => {
    const file = `${uiDbPath}.corrupt.2026-12-31T08-01-02-003Z`;
    writeFileSync(file, DAMAGE);
    expect(await closeDamagedDataNotice(put(body), deps())).toMatchObject({ status: 400 });
    expect(existsSync(`${file}.acknowledged`)).toBe(false);
  });

  it("lies below a path the browser session is sent to", () => {
    const paths = serializeSessionCookies("token", { secure: false, maxAgeSeconds: 60 })
      .filter((cookie) => !cookie.includes("Max-Age=0"))
      .map((cookie) => /Path=([^;]+)/u.exec(cookie)?.[1] ?? "");
    expect(paths.some((path) => PATTERN.startsWith(`${path}/`))).toBe(true);
  });

  it("is served by the two routes of the interface", () => {
    const routes = API_ROUTES.filter(({ pattern }) => pattern === PATTERN);
    expect(routes.map(({ method, handler }) => [method, handler])).toEqual([
      ["GET", readDamagedData],
      ["PUT", closeDamagedDataNotice],
    ]);
  });
});
