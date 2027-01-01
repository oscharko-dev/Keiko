import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// A restarted Keiko refuses every read of an open window. Reads that call `fetch` themselves skip the
// one shared repair and collect their own refusals (FU-1220-20.3).

const REFUSAL = { error: { code: "BROWSER_SESSION_REQUIRED", message: "Pair this browser." } };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function refusedOnce(): { readonly sent: string[] } {
  const sent: string[] = [];
  let paired = false;
  vi.stubGlobal("fetch", (path: string) => {
    sent.push(path);
    if (path === "/api/coding-workbench/app-session/local-session") {
      paired = true;
      return Promise.resolve(json({ schemaVersion: "1" }));
    }
    if (path === "/api/coding-workbench/app-session/browser") {
      return Promise.resolve(json({ state: "active", requests: [], approvals: [] }));
    }
    return Promise.resolve(paired ? json({ path }) : json(REFUSAL, 401));
  });
  return { sent };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("a read sent outside the shared transports' cache", () => {
  it("is sent once more after the one session repair", async () => {
    const { sent } = refusedOnce();
    const { sessionRead } = await import("./inflight-reads");
    const response = await sessionRead("/api/workspace/state", { headers: {} });
    expect(response.status).toBe(200);
    expect(sent.filter((path) => path === "/api/workspace/state")).toHaveLength(2);
  });

  it.each([
    ["the trust catalog", "../lib/workspace-trust-api", "fetchVerificationCatalog", "/repo"],
    ["a capsule detail", "../lib/local-knowledge-api", "fetchCapsuleDetail", "capsule"],
    ["the relationship health", "../app/relationships/api", "getHealth", undefined],
  ])(
    "%s repairs instead of collecting its own refusal",
    async (_name, module, reader, argument) => {
      const { sent } = refusedOnce();
      const loaded = (await import(module)) as Record<string, (value?: string) => Promise<unknown>>;
      await loaded[reader]?.(argument).catch(() => undefined);
      expect(sent).toContain("/api/coding-workbench/app-session/local-session");
    },
  );

  it("repairs a refused sent picture read and checks the same address once more", async () => {
    const { sent } = refusedOnce();
    const { chatPictureAddress, chatPictureHeld } = await import("./chatSentPicture");
    const address = chatPictureAddress("question", "picture");
    await expect(chatPictureHeld(address)).resolves.toBe(true);
    expect(sent.filter((path) => path === address)).toHaveLength(2);
    expect(sent.filter((path) => path.endsWith("/local-session"))).toHaveLength(1);
  });

  it("leaves a request that changes something to its caller", async () => {
    const { sent } = refusedOnce();
    const { sessionRead } = await import("./inflight-reads");
    const response = await sessionRead("/api/relationships", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(sent).toEqual(["/api/relationships"]);
  });
});

// Who may call `fetch` itself, and why: the transports, writes, streams, and the one boot read that
// must see the refusal. A new file that reads with `fetch` belongs on `sessionRead` instead.
const OWN_FETCH: Readonly<Record<string, number>> = {
  "app/components/desktop/WorkspacePersistenceBoundary.tsx": 1,
  "app/components/desktop/hooks/useWorkspace.ts": 1,
  "app/components/desktop/widgets/cards/useEditorVerificationRun.ts": 2,
  "app/relationships/api.ts": 4,
  "lib/api.ts": 1,
  "lib/chat-turn-transport.ts": 4, // Turns and cancellation write. Opening the page uses sessionRead.
  "lib/clone-repository-stream.ts": 1,
  "lib/inflight-reads.ts": 5,
  "lib/quality-intelligence-api.ts": 1,
  "lib/workbench-stream-multiplexer.ts": 1,
};

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/u.test(name) && !/\.test\.|test-/u.test(name) ? [path] : [];
  });
}

describe("direct fetch calls", () => {
  it("are made only by the listed files", () => {
    const root = join(__dirname, "..");
    const found: Record<string, number> = {};
    for (const path of sources(root)) {
      const code = readFileSync(path, "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gmu, "");
      const calls = code.match(/(?<![\w.])fetch\(/gu)?.length ?? 0;
      if (calls > 0) found[relative(root, path).replaceAll("\\", "/")] = calls;
    }
    expect(found).toEqual(OWN_FETCH);
  });

  it("is not handed out as a default reader, except to the live channel stream", () => {
    const root = join(__dirname, "..");
    const asDefault = /(?:=|\?\?)\s*(?:globalThis\.|window\.)?fetch\b(?!\()/u;
    const found = sources(root)
      .filter((path) => asDefault.test(readFileSync(path, "utf8")))
      .map((path) => relative(root, path).replaceAll("\\", "/"));
    expect(found).toEqual(["lib/coding-app-session-channel-api.ts"]);
  });
});
