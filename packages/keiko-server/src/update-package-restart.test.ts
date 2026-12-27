import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { KEIKO_UI_LAUNCH_ID_ENV } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { createKeikoRestarter } from "./update-package-restart.js";

let root = "";

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-restart-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("createKeikoRestarter", () => {
  it("runs the installed command outside this process tree, without one-time launch facts", async () => {
    // It says who its parent is and what it was given.
    const cli = `
      const { readFileSync, writeFileSync, renameSync } = require("node:fs");
      const out = process.env.KEIKO_TEST_OUT;
      // A direct child would be ended together with the server's process tree.
      const serverChild = process.ppid === Number(process.env.KEIKO_TEST_SERVER);
      const once = ${JSON.stringify([
        KEIKO_UI_LAUNCH_ID_ENV,
        CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
        CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
      ])}.filter((name) => name in process.env);
      writeFileSync(out + ".tmp", JSON.stringify({ args: process.argv.slice(2), once, serverChild }));
      renameSync(out + ".tmp", out);`;
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    writeFileSync(join(root, "dist", "cli", "index.js"), cli);
    const out = join(root, "out.json");
    let relay: ChildProcess | undefined;
    const restart = createKeikoRestarter({
      env: {
        ...process.env,
        KEIKO_TEST_OUT: out,
        KEIKO_TEST_SERVER: String(process.pid),
        [KEIKO_UI_LAUNCH_ID_ENV]: "launch",
        [CODING_APP_SESSION_LAUNCHER_SECRET_ENV]: "once",
        [CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]: "once",
      },
      packageRoot: () => root,
      cwd: () => root,
      spawnFn: ((command: string, args: readonly string[], options: object) => {
        relay = spawn(command, args, options);
        return relay;
      }) as typeof spawn,
    });
    expect(restart(["restart", "--port", "4100"], "restart-correlation")).toBe(true);
    // The started command must outlive the process it was started from.
    await new Promise((resolveExit) => relay?.once("exit", resolveExit));
    const seen = await vi.waitFor(() => JSON.parse(readFileSync(out, "utf8")) as unknown, 10_000);
    expect(seen).toEqual({
      args: ["restart", "--port", "4100", "--open"],
      once: [],
      serverChild: false,
    });
  });

  it("hands nothing over when the installation is unknown", () => {
    const spawnFn = vi.fn();
    const restart = createKeikoRestarter({
      env: {},
      packageRoot: () => undefined,
      spawnFn: spawnFn,
    });
    expect(restart(["restart"], "restart-correlation")).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("reports a refused start under the update's correlation and without the path", () => {
    const events: ServerDiagnosticRecord[] = [];
    const diagnostics = {
      record: (event: ServerDiagnosticRecord): void => void events.push(event),
    };
    const refused = createKeikoRestarter({
      env: {},
      packageRoot: () => root,
      diagnostics,
      spawnFn: () => {
        throw new Error(`spawn EPERM ${root}`);
      },
    });
    expect(refused(["restart"], "restart-correlation")).toBe(false);

    const child = Object.assign(new EventEmitter(), { pid: undefined, unref: vi.fn() });
    const missing = createKeikoRestarter({
      env: {},
      packageRoot: () => root,
      diagnostics,
      spawnFn: (() => child) as unknown as typeof spawn,
    });
    expect(missing(["restart"], "")).toBe(false);
    child.emit("error", new Error(`spawn ENOENT ${root}`));

    expect(events.map(({ operation, correlationId }) => [operation, correlationId])).toEqual([
      ["update.session.restart", "restart-correlation"],
      ["update.session.restart", "unknown-correlation-id"],
    ]);
    expect(JSON.stringify(events)).not.toContain(root);
  });
});
