// ADR-0141 (#4673): a person's successful Files save is explicit activity and renews the browser
// session's inactivity deadline; a passive read never does.
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { hasManagedRootReadAuthority } from "./files.js";
import type { RouteContext } from "./routes.js";
import { createRunRegistry } from "./runs.js";
import { UI_HOST } from "./server.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createPairedBrowserFixture } from "./test-support/paired-browser.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";

const IDLE_TTL_MS = 60_000;

describe("Files save session activity (ADR-0141)", () => {
  it("renews inactivity on a successful save and never on a passive read", async () => {
    let now = 0;
    const { channel, cookie } = createPairedBrowserFixture({
      now: () => now,
      idleTtlMs: IDLE_TTL_MS,
    });
    const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-files-save-session-")));
    await writeFile(join(root, "note.txt"), "before", "utf8");
    const store = createInMemoryUiStore();
    store.createProject(root);
    const deps: UiHandlerDeps = {
      config: undefined,
      configPresent: false,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      store,
      codingAppSessionChannel: channel,
    };
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: deps,
    });
    const base = `http://${UI_HOST}:${String(port)}/api/files/content`;
    const read = (): Promise<Response> =>
      fetch(`${base}?${new URLSearchParams({ root, path: "note.txt" }).toString()}`, {
        headers: { Cookie: cookie },
      });
    const save = (content: string): Promise<Response> =>
      fetch(base, {
        method: "PATCH",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-Keiko-CSRF": "1",
          Origin: `http://${UI_HOST}:${String(port)}`,
        },
        body: JSON.stringify({ root, path: "note.txt", content }),
      });
    try {
      now = 50_000;
      expect((await save("after")).status).toBe(200);
      // Without the save's renewal the session would have expired at 60 s.
      now = 100_000;
      expect((await read()).status).toBe(200);
      // The read at 100 s did not renew: the deadline is still 50 s + idle TTL.
      now = 50_000 + IDLE_TTL_MS;
      expect((await read()).status).toBe(401);
    } finally {
      await closeUiTestServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });

  // A managed-worktree watch re-proves its root through the same check on every rescan. That
  // re-proof is passive: it must not keep an otherwise idle browser session alive (#4673).
  it("never renews inactivity when a managed-root authority check passes", () => {
    let now = 0;
    const { channel, cookie } = createPairedBrowserFixture({
      now: () => now,
      idleTtlMs: IDLE_TTL_MS,
    });
    const deps = { codingAppSessionChannel: channel } as unknown as UiHandlerDeps;
    const ctx = {
      req: { headers: { cookie }, socket: {} } as unknown as IncomingMessage,
    } as unknown as RouteContext;
    now = 50_000;
    expect(hasManagedRootReadAuthority(deps, ctx)).toBe(true);
    now = IDLE_TTL_MS - 1;
    expect(hasManagedRootReadAuthority(deps, ctx)).toBe(true);
    // The checks at 50 s and 59.999 s renewed nothing: the session expires at its first deadline.
    now = IDLE_TTL_MS;
    expect(hasManagedRootReadAuthority(deps, ctx)).toBe(false);
  });
});
