// #4673: `keiko task-workspace` reaches a running UI through the operator capability that UI
// published in its state directory, and the browser-session refusal stays in place without it.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { operatorCapabilityFileName } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { buildUiHandlerDeps, createUiServer, UI_HOST } from "@oscharko-dev/keiko-server";
import type { CliIo } from "./runner.js";
import { runTaskWorkspaceCli } from "./task-workspace.js";

const TOKEN = "A".repeat(43);
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function io(): { readonly io: CliIo; readonly err: () => string } {
  const errors: string[] = [];
  return {
    io: {
      out: (): void => undefined,
      err: (text): void => {
        errors.push(text);
      },
    },
    err: (): string => errors.join(""),
  };
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((ready) => probe.listen(0, UI_HOST, ready));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((closed) => {
    probe.close(() => {
      closed();
    });
  });
  return port;
}

async function startUi(stateDir: string): Promise<number> {
  const port = await freePort();
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(stateDir, "evidence"),
    uiDbPath: join(stateDir, "ui.db"),
    env: {},
    modelPortFactory: () => undefined,
    operatorCapability: {
      verify: (presented) => presented === TOKEN,
      publish: () => undefined,
      dispose: () => undefined,
    },
  });
  const server: Server = createUiServer({
    staticRoot: stateDir,
    csp: "default-src 'none'",
    handlerDeps: deps,
    port,
  });
  await new Promise<void>((ready) => server.listen(port, UI_HOST, ready));
  cleanups.push(async () => {
    await new Promise<void>((closed) => {
      server.close(() => {
        closed();
      });
    });
    await deps.dispose?.();
  });
  return port;
}

describe("task-workspace CLI against a running UI", () => {
  it("reads the health report with the published capability and is refused without it", async () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-cli-operator-")));
    cleanups.push(() => {
      rmSync(stateDir, { recursive: true, force: true });
    });
    const port = await startUi(stateDir);
    const env = { KEIKO_UI_PORT: String(port), KEIKO_STATE_DIR: stateDir };

    const refused = io();
    expect(await runTaskWorkspaceCli(["health"], refused.io, env)).toBe(1);
    expect(refused.err()).toContain("HTTP 401 (BROWSER_SESSION_REQUIRED)");

    writeFileSync(
      join(stateDir, operatorCapabilityFileName(port)),
      JSON.stringify({ schemaVersion: 1, token: TOKEN }),
      { mode: 0o600 },
    );
    const admitted = io();
    const code = await runTaskWorkspaceCli(["health"], admitted.io, env);
    expect(admitted.err()).toBe("");
    expect(code).toBe(0);
  });
});

describe("task-workspace CLI capability custody (#4673)", () => {
  it("stops with a custody error instead of a request failure for an untrusted file", async () => {
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-cli-operator-")));
    cleanups.push(() => {
      rmSync(stateDir, { recursive: true, force: true });
    });
    const port = await freePort();
    writeFileSync(
      join(stateDir, operatorCapabilityFileName(port)),
      JSON.stringify({ schemaVersion: 9, token: TOKEN }),
      { mode: 0o600 },
    );
    const refused = io();
    const env = { KEIKO_UI_PORT: String(port), KEIKO_STATE_DIR: stateDir };
    expect(await runTaskWorkspaceCli(["health"], refused.io, env)).toBe(1);
    expect(refused.err()).toBe(
      "keiko task-workspace: operator capability file refused (unsupported-version).\n",
    );
  });
});
