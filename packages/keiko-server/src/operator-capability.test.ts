// #4673: the operator capability opens exactly the `keiko task-workspace` routes, nothing else.
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OPERATOR_CAPABILITY_HEADER } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { buildUiHandlerDeps } from "./deps.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  createOperatorCapability,
  operatorCapabilityFilePath,
  publishOperatorCapability,
  resolveOperatorCapability,
} from "./operator-capability.js";
import { createUiServer, UI_HOST } from "./server.js";
import { closeUiTestServer, startUiTestServer } from "./ui-test-server/_support.js";

const roots: string[] = [];

afterEach(async () => {
  resetServerLogger();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "keiko-operator-capability-")));
  roots.push(root);
  return root;
}

describe("operator capability (#4673)", () => {
  it("publishes an owner-only token file and removes it on dispose", async () => {
    const root = await tempRoot();
    const capability = publishOperatorCapability(root, 41_234);
    const path = operatorCapabilityFilePath(root, 41_234);
    const { token } = JSON.parse(await readFile(path, "utf8")) as { token: string };
    expect(capability.verify(token)).toBe(true);
    expect(capability.verify(`${token}x`)).toBe(false);
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o077).toBe(0);
    capability.dispose();
    await expect(stat(path)).rejects.toThrow();
  });

  it("is never published under test or without a launched UI's state directory and port", () => {
    expect(
      resolveOperatorCapability({ NODE_ENV: "test", KEIKO_STATE_DIR: "/x", KEIKO_UI_PORT: "1" }),
    ).toBeUndefined();
    expect(resolveOperatorCapability({ KEIKO_UI_PORT: "1983" })).toBeUndefined();
    expect(
      resolveOperatorCapability({ KEIKO_STATE_DIR: "/x", KEIKO_UI_PORT: "0" }),
    ).toBeUndefined();
  });

  it("admits only the task-workspace report and recovery routes, and logs each admission", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const root = await tempRoot();
    const capability = publishOperatorCapability(root, 41_235);
    const { token } = JSON.parse(
      await readFile(operatorCapabilityFilePath(root, 41_235), "utf8"),
    ) as { token: string };
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(root, "evidence"),
      uiDbPath: join(root, "ui.db"),
      env: {},
      modelPortFactory: () => undefined,
      operatorCapability: capability,
    });
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: deps,
    });
    const origin = `http://${UI_HOST}:${String(port)}`;
    const get = (path: string, presented?: string): Promise<Response> =>
      fetch(`${origin}${path}`, {
        headers: presented === undefined ? {} : { [OPERATOR_CAPABILITY_HEADER]: presented },
      });
    try {
      expect((await get("/api/task-workspaces/health")).status).toBe(401);
      expect((await get("/api/task-workspaces/health", `${token.slice(1)}x`)).status).toBe(401);
      expect((await get("/api/task-workspaces/health", token)).status).not.toBe(401);
      expect((await get("/api/task-workspaces/reconciliation", token)).status).not.toBe(401);
      // Any other human route still needs a paired browser.
      expect((await get("/api/task-workspaces", token)).status).toBe(401);
      expect((await get("/api/projects", token)).status).toBe(401);
      const lines = sink.events.filter(
        (event) => event.op === "bff.route-authority.operator-capability",
      );
      expect(lines).toHaveLength(2);
      const persisted = expectActivityLogProof(
        "bff.route-authority.operator-capability.line",
        formatActivityLogProofLine(lines[0] ?? {}),
      );
      expect(persisted).toMatchObject({
        routeTemplate: "/api/task-workspaces/health",
        method: "GET",
      });
      expect(JSON.stringify(sink.events)).not.toContain(token);
    } finally {
      await closeUiTestServer(server);
      await deps.dispose?.();
      capability.dispose();
    }
  });

  it("never replaces or removes the publication of the instance that holds the port", async () => {
    const root = await tempRoot();
    const holderDeps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(root, "evidence"),
      uiDbPath: join(root, "ui.db"),
      env: {},
      modelPortFactory: () => undefined,
    });
    const { server, port } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: holderDeps,
    });
    const holder = createOperatorCapability(root, port);
    holder.publish();
    const path = operatorCapabilityFilePath(root, port);
    const published = await readFile(path, "utf8");
    const loserDeps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(root, "evidence-2"),
      uiDbPath: join(root, "ui-2.db"),
      env: {},
      modelPortFactory: () => undefined,
      operatorCapability: createOperatorCapability(root, port),
    });
    const loser = createUiServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: loserDeps,
      port,
    });
    try {
      const failure = await new Promise<NodeJS.ErrnoException>((settle) => {
        loser.once("error", settle);
        loser.listen(port, UI_HOST);
      });
      expect(failure.code).toBe("EADDRINUSE");
      await loserDeps.dispose?.();
      expect(await readFile(path, "utf8")).toBe(published);
      const { token } = JSON.parse(published) as { token: string };
      expect(holder.verify(token)).toBe(true);
    } finally {
      await closeUiTestServer(server);
      await holderDeps.dispose?.();
      holder.dispose();
    }
    await expect(stat(path)).rejects.toThrow();
  });

  it("removes only a file that still carries its own token", async () => {
    const root = await tempRoot();
    const first = publishOperatorCapability(root, 41_236);
    const successor = publishOperatorCapability(root, 41_236);
    const path = operatorCapabilityFilePath(root, 41_236);
    first.dispose();
    const { token } = JSON.parse(await readFile(path, "utf8")) as { token: string };
    expect(successor.verify(token)).toBe(true);
    successor.dispose();
    await expect(stat(path)).rejects.toThrow();
  });

  it("publishes once its own listener is bound and withdraws on close", async () => {
    const root = await tempRoot();
    const path = operatorCapabilityFilePath(root, 41_237);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(root, "evidence"),
      uiDbPath: join(root, "ui.db"),
      env: {},
      modelPortFactory: () => undefined,
      operatorCapability: createOperatorCapability(root, 41_237),
    });
    await expect(stat(path)).rejects.toThrow();
    const { server } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: deps,
    });
    try {
      expect((await stat(path)).isFile()).toBe(true);
    } finally {
      await closeUiTestServer(server);
      await deps.dispose?.();
    }
    await expect(stat(path)).rejects.toThrow();
  });

  // #4673: an orderly restart. The capability is withdrawn while the old server still holds its
  // port, before `close` releases it, so the successor that binds next publishes into an empty slot
  // and the old process's later cleanup leaves that publication alone.
  it("withdraws before the port is released and never removes a successor's publication", async () => {
    const root = await tempRoot();
    const path = operatorCapabilityFilePath(root, 41_238);
    const deps = buildUiHandlerDeps({
      configPath: undefined,
      evidenceDir: join(root, "evidence"),
      uiDbPath: join(root, "ui.db"),
      env: {},
      modelPortFactory: () => undefined,
      operatorCapability: createOperatorCapability(root, 41_238),
    });
    const { server } = await startUiTestServer({
      staticRoot: root,
      csp: "default-src 'none'",
      handlerDeps: deps,
    });
    expect((await stat(path)).isFile()).toBe(true);
    const closed = closeUiTestServer(server);
    // Still holding the port here: the publication is already gone.
    await expect(stat(path)).rejects.toThrow();
    await closed;
    const successor = publishOperatorCapability(root, 41_238);
    const published = await readFile(path, "utf8");
    await deps.dispose?.();
    expect(await readFile(path, "utf8")).toBe(published);
    successor.dispose();
    await expect(stat(path)).rejects.toThrow();
  });
});
