import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS,
  decodeCodingAppSessionPairingFragment,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { computeLauncherPairingClaim } from "@oscharko-dev/keiko-server";
import {
  BrowserOpenerError,
  WindowsSystemBinaryMissingError,
  type SecurityLogEvent,
  resolveMacUrlOpener,
} from "@oscharko-dev/keiko-security";
import { SDK_VERSION } from "@oscharko-dev/keiko-sdk";

import {
  performBrowserHandoff,
  resolveExternalOpener,
  runLifecycleCli,
  safeKillProcess,
} from "./lifecycle.js";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
} from "./install-layout.js";
import type { CliIo } from "./runner.js";
import {
  readPidRecord,
  UI_LAUNCH_ID_FLAG,
  writeExclusivePidFile,
  writeOpenPrograms,
} from "./state-paths.js";
import { virtualSleep } from "./test-support/virtual-clock.js";

const TEST_LAUNCH_ID = "ab".repeat(16);

function readCurrentLaunchId(root: string, stateDirectory = ".keiko"): string | undefined {
  return readPidRecord(join(root, stateDirectory, "ui.pid"))?.launchId;
}

async function runLifecycle(
  ...args: Parameters<typeof runLifecycleCli>
): ReturnType<typeof runLifecycleCli> {
  const deps = args[4] ?? {};
  const syntheticIdentity =
    deps.killProcess === undefined || deps.verifyLaunchIdentity !== undefined
      ? {}
      : { verifyLaunchIdentity: (): boolean => true };
  return runLifecycleCli(args[0], args[1], args[2], args[3], {
    openExternal: vi.fn(),
    // Hermetic: the real Windows gateway setup resolves the installed helper.
    ...syntheticIdentity,
    ...deps,
  });
}

interface Captured {
  readonly io: CliIo;
  readonly out: () => string;
  readonly err: () => string;
}

async function withEnvVar<T>(
  key: string,
  value: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const previous = process.env[key];
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = previous;
    }
  }
}

function makeIo(): Captured {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  return {
    io: {
      out: (text: string): void => {
        outChunks.push(text);
      },
      err: (text: string): void => {
        errChunks.push(text);
      },
    },
    out: (): string => outChunks.join(""),
    err: (): string => errChunks.join(""),
  };
}

const tempRoots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-lifecycle-"));
  tempRoots.push(root);
  return root;
}

// #3532: the detached UI child inherits no descriptor of the launcher. Its raw stdout/stderr is
// never persisted (`ui.log` is retired); every diagnostic it produces is an Activity Log line. Its
// standard input is a fresh pipe that carries only the pairing secret and is then closed
// (ADR-0141 D2), never the launcher's own input.
function expectNoPersistedChildOutput(opts: SpawnOptions): void {
  expect(opts.stdio).toStrictEqual(["pipe", "ignore", "ignore"]);
}

async function withHealthServer<T>(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  run: (port: number) => Promise<T>,
): Promise<T> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP address");
  try {
    return await run(address.port);
  } finally {
    await new Promise<void>((resolveClose) => {
      server.close(() => {
        resolveClose();
      });
    });
  }
}

async function expectNativeHealthStartFailure(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<void> {
  let probes = 0;
  await withHealthServer(
    (request, response) => {
      probes += 1;
      handler(request, response);
    },
    async (port) => {
      const root = makeRoot();
      const c = makeIo();
      const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
      let now = 0;
      const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
      // #KEIKO-0437: cmdStart's unhealthy branch now runs the shared terminateAndConfirm
      // loop. Model the child as "SIGTERM-responsive" so the terminate loop exits at its
      // first liveness poll — realistic behavior for a child that received SIGTERM, and
      // keeps these tests bounded to the wait-for-health path they exist to exercise.
      let aliveCalls = 0;
      try {
        const code = await runLifecycle(
          "start",
          ["--port", String(port), "--start-timeout", "1", "--stop-timeout", "1"],
          c.io,
          {},
          {
            cwd: root,
            spawnFn: () => child,
            isProcessAlive: () => {
              aliveCalls += 1;
              return aliveCalls === 1;
            },
            isPortAvailable: () => Promise.resolve(true),
            killProcess: vi.fn(),
            sleep: (ms): Promise<void> => {
              now += ms;
              return Promise.resolve();
            },
          },
        );
        expect(probes).toBeGreaterThan(0);
        expect(code).toBe(1);
        expect(c.err()).toContain("UI did not become healthy");
      } finally {
        nowSpy.mockRestore();
      }
    },
  );
}

afterEach(() => {
  vi.useRealTimers();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("runLifecycleCli", () => {
  it.each(["1", "9007199254740"])(
    "keeps a positive representable duration %s valid",
    async (value) => {
      const c = makeIo();
      const code = await runLifecycle(
        "status",
        ["--start-timeout", value, "--stop-timeout", value],
        c.io,
        {},
        { cwd: makeRoot() },
      );
      expect(code).not.toBe(2);
      expect(c.err()).not.toContain("Usage:");
      expect(c.out()).toContain("not running");
    },
  );

  it.each(
    ["--start-timeout", "--stop-timeout"].flatMap((flag) =>
      ["9".repeat(400), "9007199254741"].map((value) => ({ flag, value })),
    ),
  )(
    "rejects a non-finite or unsafe duration %# for $flag before lifecycle work",
    async ({ flag, value }) => {
      const root = makeRoot();
      const c = makeIo();
      const spawnFn = vi.fn();
      const code = await runLifecycle("status", [flag, value], c.io, {}, { cwd: root, spawnFn });
      expect(code).toBe(2);
      expect(c.err()).toContain("Usage:");
      expect(spawnFn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["invalid alphabet", "%%%"],
    ["non-canonical base64url", "a"],
    ["malformed JSON", Buffer.from("{", "utf8").toString("base64url")],
    ["non-object JSON", Buffer.from('"launch"', "utf8").toString("base64url")],
    [
      "missing launch id",
      Buffer.from(JSON.stringify({ expectedVersion: SDK_VERSION }), "utf8").toString("base64url"),
    ],
    [
      "malformed launch id",
      Buffer.from(JSON.stringify({ launchId: "not-a-launch-id" }), "utf8").toString("base64url"),
    ],
  ])("fails closed for a recovered launch with %s", async (_label, encoded) => {
    const root = makeRoot();
    const c = makeIo();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { KEIKO_PORTABLE_RECOVERED_LAUNCH: encoded },
      {
        cwd: root,
        spawnFn,
        isPortAvailable: () => Promise.resolve(true),
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("recovered portable launch identity is invalid");
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("uses the bounded native HTTP health probe instead of fetch", async () => {
    const root = makeRoot();
    const c = makeIo();
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ version: SDK_VERSION, launchId: readCurrentLaunchId(root) }));
    });
    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP address");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not run"));
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    try {
      const code = await runLifecycle(
        "start",
        ["--port", String(address.port)],
        c.io,
        {},
        {
          cwd: root,
          spawnFn: () => child,
          isProcessAlive: () => true,
          isPortAvailable: () => Promise.resolve(true),
        },
      );
      expect(code).toBe(0);
      expect(c.out()).toContain("Keiko UI running on");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
    }
  });

  it("fails closed when the native HTTP health probe returns an HTTP error", async () => {
    await expectNativeHealthStartFailure((_request, response) => {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ version: SDK_VERSION }));
    });
  });

  it("fails closed when the native HTTP health probe returns malformed JSON", async () => {
    await expectNativeHealthStartFailure((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{not-json");
    });
  });

  it("fails closed when the native HTTP health probe returns a different version", async () => {
    await expectNativeHealthStartFailure((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ version: "0.0.0-wrong" }));
    });
  });

  it("fails closed when the native HTTP health probe response exceeds the size cap", async () => {
    await expectNativeHealthStartFailure((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ version: "x".repeat(70 * 1024) }));
    });
  });

  it("fails closed when the native HTTP health probe times out", async () => {
    await expectNativeHealthStartFailure((_request, response) => {
      response.once("close", () => {
        response.destroy();
      });
    });
  });

  it("reports not running when no pid file exists", async () => {
    const root = makeRoot();
    const c = makeIo();

    const code = await runLifecycle("status", [], c.io, {}, { cwd: root });

    expect(code).toBe(0);
    expect(c.out()).toContain("not running");
    expect(c.err()).toBe("");
  });

  it.each([
    {
      noted: [777],
      alive: true,
      says: "A program of a coding run may still be running (process id 777).",
    },
    {
      noted: [],
      alive: false,
      says: "A program of a coding run may still be running. It does not keep",
    },
    { noted: [777], alive: false, says: undefined },
  ])(
    "names what the last server left open: $noted, alive $alive",
    async ({ noted, alive, says }) => {
      const root = makeRoot();
      mkdirSync(join(root, ".keiko"), { recursive: true });
      writeOpenPrograms(join(root, ".keiko"), noted);
      const c = makeIo();

      const code = await runLifecycle(
        "stop",
        [],
        c.io,
        {},
        { cwd: root, isProcessAlive: () => alive },
      );

      expect(code).toBe(0);
      expect(c.out()).toContain("Keiko UI is not running.");
      if (says === undefined) expect(c.out()).not.toContain("may still be running");
      else expect(c.out()).toContain(says);
      expect(existsSync(join(root, ".keiko", "ui.open-programs"))).toBe(alive);
    },
  );

  it("stops cleanly when no process is running", async () => {
    const root = makeRoot();
    const c = makeIo();

    const code = await runLifecycle("stop", [], c.io, {}, { cwd: root });

    expect(code).toBe(0);
    expect(c.out()).toContain("not running");
    expect(c.err()).toBe("");
  });

  it("refuses stop when launch-identity verification rejects the pid record", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const killProcess = vi.fn();
    const code = await runLifecycle(
      "stop",
      [],
      c.io,
      {},
      {
        cwd: root,
        isProcessAlive: () => true,
        killProcess,
        verifyLaunchIdentity: () => false,
        sleep: virtualSleep(),
      },
    );
    expect(code).toBe(1);
    expect(killProcess).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".keiko", "ui.pid"))).toBe(true);
  });

  it("refuses to start when a stale ui.shutdown path is a directory", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko", "ui.shutdown"), { recursive: true });
    const c = makeIo();
    const code = await runLifecycle(
      "start",
      [],
      c.io,
      {},
      {
        cwd: root,
        isPortAvailable: () => Promise.resolve(true),
        spawnFn: () => {
          throw new Error("must not spawn");
        },
      },
    );
    expect(code).toBe(1);
    expect(c.err()).toContain("failed to clear a stale shutdown request");
  });

  it("prints lifecycle help without touching runtime state", async () => {
    const root = makeRoot();
    const c = makeIo();
    const spawnFn = vi.fn();

    const code = await runLifecycle("start", ["--help"], c.io, {}, { cwd: root, spawnFn });

    expect(code).toBe(0);
    expect(c.out()).toContain("keiko start");
    expect(c.out()).toContain("keiko status");
    expect(c.err()).toBe("");
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("reports a live pid and the server's diagnostic readiness through status", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        Response.json({
          status: "ok",
          version: SDK_VERSION,
          launchId: readCurrentLaunchId(root),
          diagnostics: {
            readiness: "degraded",
            reasons: ["level-silent"],
            writer: "production-file",
            lostEvents: 2,
          },
        }),
      ),
    );

    const code = await runLifecycle(
      "status",
      [],
      c.io,
      {},
      {
        cwd: root,
        fetchImpl,
        isProcessAlive: () => true,
      },
    );

    expect(code).toBe(0);
    expect(c.out()).toContain("Keiko UI is running on http://127.0.0.1:1983");
    expect(c.out()).toContain("pid 12345");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(c.out()).toContain("Diagnostic evidence: degraded (level-silent); lost events: 2.");
  });

  it("reports readiness as unknown when the health body carries no valid diagnostics block", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        Response.json({
          status: "ok",
          version: SDK_VERSION,
          launchId: readCurrentLaunchId(root),
          diagnostics: { readiness: "fine" },
        }),
      ),
    );

    const code = await runLifecycle(
      "status",
      [],
      c.io,
      {},
      { cwd: root, fetchImpl, isProcessAlive: () => true },
    );

    expect(code).toBe(0);
    expect(c.out()).toContain("Diagnostic evidence: unknown (health check unavailable).");
  });

  it("starts the packaged UI through the compiled CLI entry and records runtime state", async () => {
    const root = makeRoot();
    const c = makeIo();
    const spawned: { command: string; args: readonly string[]; opts: SpawnOptions }[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;

    const code = await runLifecycle(
      "start",
      ["--port", "4321", "--state-dir", ".keiko/test"],
      c.io,
      {},
      {
        cwd: root,
        // #KEIKO-0330: --state-dir is now home-contained; treat the test root as home so the
        // ".keiko/test" fixture resolves inside the approved boundary.
        homedir: () => root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root, ".keiko/test") },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    const spawn = spawned[0];
    if (spawn === undefined) {
      throw new Error("Expected keiko start to spawn the UI process");
    }
    expect(spawn.args).toEqual(
      expect.arrayContaining(["ui", "--port", "4321", "--host", "127.0.0.1"]),
    );
    expect(spawn.opts.argv0).toBe("Keiko");
    const pidFileText = readFileSync(join(root, ".keiko/test", "ui.pid"), "utf8");
    expect(pidFileText).toMatch(/^12345\n[0-9a-f]{32}\nbrowser-open-v1\n$/);
    const launchId = pidFileText.split("\n")[1];
    expect(spawn.args).toEqual(expect.arrayContaining(["--launch-id", launchId]));
    expect(spawn.opts.env).toMatchObject({
      KEIKO_STATE_DIR: join(root, ".keiko/test"),
      KEIKO_UI_LAUNCH_ID: pidFileText.split("\n")[1],
    });
    expectNoPersistedChildOutput(spawn.opts);
    expect(existsSync(join(root, ".keiko/test", "ui.log"))).toBe(false);
    expect(c.out()).toContain("Keiko UI running");
    expect(c.out()).toContain(`Activity Log: ${join(root, ".keiko/test", "logs")}`);
  });

  it("uses the plan-bound launch id for a recovered portable start", async () => {
    const root = makeRoot();
    const c = makeIo();
    const spawned: { readonly args: readonly string[]; readonly opts: SpawnOptions }[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const launchId = "3".repeat(32);
    const descriptor = Buffer.from(JSON.stringify({ launchId }), "utf8").toString("base64url");
    const code = await runLifecycle(
      "start",
      ["--state-dir", ".keiko/test"],
      c.io,
      { KEIKO_PORTABLE_RECOVERED_LAUNCH: descriptor },
      {
        cwd: root,
        homedir: () => root,
        spawnFn: (_command, args, opts) => {
          spawned.push({ args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root, ".keiko/test") },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(spawned[0]?.args).toEqual(expect.arrayContaining(["--launch-id", launchId]));
    expect(spawned[0]?.opts.env).toMatchObject({ KEIKO_UI_LAUNCH_ID: launchId });
    expect(readFileSync(join(root, ".keiko/test", "ui.pid"), "utf8")).toBe(
      `12345\n${launchId}\nbrowser-open-v1\n`,
    );
  });

  it("prefers the active published CLI entry when KEIKO_CLI_BIN_PATH is set, even beside an older local package", async () => {
    const root = makeRoot();
    // #KEIKO-0285: the env override must be an ABSOLUTE, EXISTING file — the value is
    // validated through `absoluteExistingPath` (the same guard install-layout.ts applies)
    // instead of returned verbatim. Anchor the fixture to a real file inside the test root
    // so the "env override is honored when valid" behavior is exercised without conflating
    // it with the unvalidated pass-through that #KEIKO-0285 removed.
    //
    // KEIKO-0553: the launcher reads KEIKO_CLI_BIN_PATH from the caller-supplied
    // EnvSource only (no per-key process.env fallback). Pass the value through the env
    // argument rather than by stubbing process.env — that ambient value is the exact
    // leak the fix closes.
    const binPath = join(root, "published-keiko-bin.js");
    const staticRoot = join(root, "published-ui");
    mkdirSync(staticRoot);
    writeFileSync(binPath, "#!/usr/bin/env node\n", "utf8");
    const localDist = join(root, "node_modules", "@oscharko-dev", "keiko", "dist");
    mkdirSync(join(localDist, "cli"), { recursive: true });
    mkdirSync(join(localDist, "ui", "static"), { recursive: true });
    writeFileSync(join(localDist, "cli", "index.js"), "", "utf8");
    writeFileSync(join(localDist, "ui", "static", "index.html"), "", "utf8");
    const c = makeIo();
    const spawned: { command: string; args: readonly string[]; opts: SpawnOptions }[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { KEIKO_CLI_BIN_PATH: binPath, KEIKO_UI_STATIC_ROOT: staticRoot },
      {
        cwd: root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args[0]).toBe(binPath);
    expect(spawned[0]?.opts.env).toMatchObject({
      KEIKO_CLI_BIN_PATH: binPath,
      KEIKO_UI_STATIC_ROOT: staticRoot,
    });
  });

  it("refuses a KEIKO_STATE_DIR that resolves outside the user's home with STATE_DIR_ESCAPE", async (ctx) => {
    // #KEIKO-0330 must-fail-before-fix: buildLifecycleOptions/resolveStateDir accepted a
    // planted KEIKO_STATE_DIR unconditionally and `keiko start` proceeded to mkdir it.
    // After the fix, the same F4 assertRealpathContained(home, resolved) launcher enforces
    // is applied here — a value resolving outside home refuses with STATE_DIR_ESCAPE and
    // never creates the directory.
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const escapeRoot = makeRoot();
    const escapeDir = join(escapeRoot, "keiko-escape");
    const c = makeIo();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { KEIKO_STATE_DIR: escapeDir },
      {
        cwd: root,
        homedir: () => home,
        spawnFn,
        isProcessAlive: () => false,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("KEIKO_STATE_DIR");
    expect(c.err()).toContain("outside the user's home directory");
    expect(existsSync(escapeDir)).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("refuses a --state-dir that resolves outside the user's home with STATE_DIR_ESCAPE", async (ctx) => {
    // Same F4 guard applies to the explicit --state-dir flag: a CLI-injected value
    // that escapes home is refused the same way as the env-planted variant.
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const escapeRoot = makeRoot();
    const escapeDir = join(escapeRoot, "keiko-escape-arg");
    const c = makeIo();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "start",
      ["--state-dir", escapeDir],
      c.io,
      {},
      {
        cwd: root,
        homedir: () => home,
        spawnFn,
        isProcessAlive: () => false,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("--state-dir");
    expect(c.err()).toContain("outside the user's home directory");
    expect(existsSync(escapeDir)).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  // #4491: the UI process refuses a data folder inside its start folder (outside `.keiko`), so a state
  // directory there made every `keiko start` end in "Keiko stopped while it was starting".
  it("refuses a state directory inside the start folder before spawning, with its reason", async () => {
    const root = makeRoot();
    const stateDir = join(root, "lab-state");
    const c = makeIo();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { KEIKO_STATE_DIR: stateDir },
      {
        cwd: root,
        homedir: () => root,
        spawnFn,
        isProcessAlive: () => false,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("inside the folder Keiko starts from");
    expect(existsSync(stateDir)).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  // PR #4568 review: the running UI keeps the folder it was started from, so a healthy Keiko is
  // reused from any folder; only a start that launches a new UI process checks the placement.
  it("reuses a healthy Keiko when called from a folder that contains its state directory", async () => {
    const root = makeRoot();
    const stateDir = join(root, "lab-state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { KEIKO_STATE_DIR: stateDir },
      {
        cwd: root,
        homedir: () => root,
        spawnFn,
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { status: "ok", version: SDK_VERSION, launchId: TEST_LAUNCH_ID },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(c.err()).not.toContain("inside the folder Keiko starts from");
    expect(c.out()).toContain("already running");
    expect(spawnFn).not.toHaveBeenCalled();
  });

  // PR #4568 review: a stale UI is stopped only for its replacement, so a replacement the placement
  // refuses leaves the stale UI running instead of leaving Keiko stopped.
  it("refuses a stale-version replacement inside the start folder before stopping Keiko", async () => {
    const root = makeRoot();
    const stateDir = join(root, "lab-state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const killProcess = vi.fn();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { KEIKO_STATE_DIR: stateDir },
      {
        cwd: root,
        homedir: () => root,
        spawnFn,
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { status: "ok", version: "0.0.1", launchId: TEST_LAUNCH_ID },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        killProcess,
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("inside the folder Keiko starts from");
    expect(c.out()).not.toContain("restarting pid");
    expect(killProcess).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("refuses a restart into a state directory inside the start folder before stopping Keiko", async () => {
    const root = makeRoot();
    const stateDir = join(root, "lab-state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const killProcess = vi.fn();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "restart",
      [],
      c.io,
      { KEIKO_STATE_DIR: stateDir },
      {
        cwd: root,
        homedir: () => root,
        spawnFn,
        isProcessAlive: () => true,
        killProcess,
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("inside the folder Keiko starts from");
    expect(killProcess).not.toHaveBeenCalled();
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("refuses a KEIKO_CLI_BIN_PATH that is not absolute — falls back to the packaged entry", async () => {
    // #KEIKO-0285 must-fail-before-fix: cliEntryPath used to return
    // process.env.KEIKO_CLI_BIN_PATH verbatim, so a relative value was spawned as
    // the child script. After the fix, `absoluteExistingPath` refuses non-absolute
    // values and the launcher falls through to the packaged import.meta.url entry.
    // The injected EnvSource is the primary source, matching the rest of this file's
    // `optionOrEnv` pattern.
    const root = makeRoot();
    const c = makeIo();
    const spawned: { command: string; args: readonly string[]; opts: SpawnOptions }[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { KEIKO_CLI_BIN_PATH: "relative/bin.js" },
      {
        cwd: root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    // The relative value must never reach spawnFn as the child entry script.
    expect(spawned[0]?.args[0]).not.toBe("relative/bin.js");
    // The fallback entry lives under this package's dist and ends in `index.js`.
    expect(spawned[0]?.args[0]).toMatch(/index\.js$/u);
  });

  it("refuses a KEIKO_CLI_BIN_PATH absolute path that does not exist — falls back to the packaged entry", async () => {
    // #KEIKO-0285: `absoluteExistingPath` also requires `existsSync(value)`, so an
    // attacker-planted absolute path (wrapper script in a dev-container .env, an exported
    // env var in a parent shell) is refused before spawn instead of being executed by Node.
    const root = makeRoot();
    const c = makeIo();
    const spawned: { command: string; args: readonly string[]; opts: SpawnOptions }[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { KEIKO_CLI_BIN_PATH: "/nonexistent/keiko-bin-planted.js" },
      {
        cwd: root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args[0]).not.toBe("/nonexistent/keiko-bin-planted.js");
    expect(spawned[0]?.args[0]).toMatch(/index\.js$/u);
  });

  it("prefers the built workspace checkout over a stale inherited global bin", async () => {
    const root = makeRoot();
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"@oscharko-dev/keiko"}\n', "utf8");
    writeFileSync(join(root, "dist", "cli", "index.js"), "#!/usr/bin/env node\n", "utf8");
    writeFileSync(join(root, "dist", "ui", "static", "index.html"), "<html></html>\n", "utf8");
    const c = makeIo();
    const spawned: { command: string; args: readonly string[]; opts: SpawnOptions }[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;

    const code = await withEnvVar(
      "KEIKO_CLI_BIN_PATH",
      "/opt/old-keiko/dist/cli/index.js",
      async () =>
        withEnvVar("KEIKO_UI_STATIC_ROOT", "/opt/old-keiko/dist/ui/static", async () =>
          runLifecycle(
            "start",
            [],
            c.io,
            {},
            {
              cwd: root,
              spawnFn: (command, args, opts) => {
                spawned.push({ command, args, opts });
                return child;
              },
              fetchImpl: () =>
                Promise.resolve(
                  Response.json(
                    { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
                    { status: 200 },
                  ),
                ),
              isProcessAlive: () => true,
              isPortAvailable: () => Promise.resolve(true),
              killProcess: vi.fn(),
              sleep: () => Promise.resolve(),
            },
          ),
        ),
    );

    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args[0]).toBe(join(root, "dist", "cli", "index.js"));
    expect(spawned[0]?.opts.env).toMatchObject({
      KEIKO_CLI_BIN_PATH: join(root, "dist", "cli", "index.js"),
      KEIKO_UI_STATIC_ROOT: join(root, "dist", "ui", "static"),
    });
  });

  // #2478 (ADR-0141 W1.5): `keiko start --open` is the launcher-automatic pairing flow — the
  // spawned BFF receives a process-scoped pairing secret, and the opened URL carries one
  // single-use attestation in the fragment whose HMAC claim verifies against that same secret.
  // The secret reaches the BFF on its standard input; its exec environment, which any process of
  // the same account can read on macOS (KERN_PROCARGS2), names only the channel.
  function stdinCapturingChild(): { readonly child: ChildProcess; readonly written: string[] } {
    const written: string[] = [];
    const stdin = {
      once: vi.fn(),
      end: (chunk: string): number => written.push(chunk),
      destroy: vi.fn(),
    };
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn(), stdin } as unknown as ChildProcess;
    return { child, written };
  }

  function expectSecretOnlyOnStdin(
    spawnedEnv: NodeJS.ProcessEnv | undefined,
    written: readonly string[],
  ): string {
    expect(spawnedEnv?.[CODING_APP_SESSION_LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(spawnedEnv?.[CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV]).toBe("stdin");
    expect(written).toHaveLength(1);
    const secret = written[0] ?? "";
    expect(Object.values(spawnedEnv ?? {})).not.toContain(secret);
    return secret;
  }

  function expectPairedOpen(provisionedSecret: string, opened: string): void {
    expect(provisionedSecret.length).toBeGreaterThanOrEqual(
      CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS,
    );
    expect(opened.startsWith("http://127.0.0.1:1983/#keiko-app-session=")).toBe(true);
    const attestation = decodeCodingAppSessionPairingFragment(
      opened.slice("http://127.0.0.1:1983/".length),
    );
    if (attestation === undefined) throw new Error("opened URL carried no valid attestation");
    expect(attestation.claim).toBe(
      computeLauncherPairingClaim(provisionedSecret, attestation.requestId, attestation.issuedAtMs),
    );
  }

  it("accepts --open, provisions the pairing secret, and opens a paired boot URL", async () => {
    const root = makeRoot();
    const c = makeIo();
    const { child, written } = stdinCapturingChild();
    const openExternal = vi.fn();
    const spawnedEnvs: (NodeJS.ProcessEnv | undefined)[] = [];

    const code = await runLifecycle(
      "start",
      ["--open"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: (_command, _args, opts) => {
          spawnedEnvs.push(opts.env);
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        openExternal,
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(c.err()).toBe("");
    expect(openExternal).toHaveBeenCalledTimes(1);
    expectPairedOpen(
      expectSecretOnlyOnStdin(spawnedEnvs[0], written),
      String(openExternal.mock.calls[0]?.[0]),
    );
  });

  // #2478 (Qodo #2514 finding 1): a percent-encoded pairing fragment must never pass through
  // cmd.exe, whose %...% expansion corrupts the URL and leaves the opened window unpaired.
  it("opens Windows URLs through an encoded PowerShell command, never cmd start", () => {
    const url = "http://127.0.0.1:1983/#keiko-app-session=%7B%22requestId%22%3A%22r%22%7D";
    const win = resolveExternalOpener(url, "win32");
    expect(win.command).not.toBe("powershell.exe");
    expect(win.command.toLowerCase()).toMatch(
      /\\system32\\windowspowershell\\v1\.0\\powershell\.exe$/u,
    );
    expect(win.args).not.toContain(url);
    // ADR-0141: the URL reaches the opener only on its standard input.
    expect(win.stdin).toBe(`${url}\n`);
    // #4358: the opener announces its first statement and bounds `Start-Process` to 5 s from there;
    // the caller waits for the 60 s host start allowance plus that limit. The whole program is
    // pinned: nothing but these statements may reach PowerShell, and none of them names the URL.
    expect(Buffer.from(win.args.at(-1) ?? "", "base64").toString("utf16le")).toBe(
      [
        "$PSModuleAutoLoadingPreference = 'None'",
        String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop`,
        "if ($ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') {",
        "[Console]::Out.Write('KEIKO_PROGRAM_STARTED' + [char]10); [Console]::Out.Flush()",
        "$keikoWatchdog = [Threading.CancellationTokenSource]::new(5000)",
        "$null = $keikoWatchdog.Token.Register([Action][Delegate]::CreateDelegate([Action], [Diagnostics.Process]::GetCurrentProcess(), 'Kill'))",
        "}",
        "$ErrorActionPreference = 'Stop'",
        "$keikoUrl = ''",
        "foreach ($line in $input) { $keikoUrl = $line; break }",
        "if ($keikoUrl -eq '') { exit 3 }",
        "Start-Process -FilePath $keikoUrl",
        "exit 86",
      ].join("\n"),
    );
    expect(win.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(win.args).toHaveLength(4);
    expect(win.timeoutMs).toBe(65_000);
    // ADR-0141: macOS too reads the URL from standard input; no argument names it.
    const mac = resolveExternalOpener(url, "darwin");
    expect(mac).toEqual(resolveMacUrlOpener(url));
    expect(mac.stdin).toBe(`${url}\n`);
    expect(mac.args.join(" ")).not.toContain("keiko-app-session");
    expect(resolveExternalOpener(url, "linux")).toEqual({ command: "xdg-open", args: [url] });
  });

  // #4673: the launcher applies the BFF's own acceptance rule, so a padded value is handed over
  // (and signed with) exactly as the BFF verifies it.
  it.each([
    { name: "plain", pad: "" },
    { name: "padded", pad: "  \n" },
  ])("honors a $name operator-provisioned launcher secret for the spawned BFF", async ({ pad }) => {
    const root = makeRoot();
    const c = makeIo();
    const { child, written } = stdinCapturingChild();
    const secret = "operator".padEnd(CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS, "x");
    const provided = `${pad}${secret}${pad}`;
    const spawnedEnvs: (NodeJS.ProcessEnv | undefined)[] = [];

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      { [CODING_APP_SESSION_LAUNCHER_SECRET_ENV]: provided },
      {
        cwd: root,
        spawnFn: (_command, _args, opts) => {
          spawnedEnvs.push(opts.env);
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        openExternal: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(expectSecretOnlyOnStdin(spawnedEnvs[0], written)).toBe(secret);
  });

  it("delegates browser pairing to the running launcher without exposing its secret", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeExclusivePidFile(join(root, ".keiko", "ui.pid"), 12345, TEST_LAUNCH_ID, true);
    const c = makeIo();
    const openExternal = vi.fn();

    const code = await runLifecycle(
      "start",
      ["--open"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: vi.fn(),
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        openExternal,
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(openExternal).not.toHaveBeenCalled();
    const request = readFileSync(join(root, ".keiko", "ui.browser-open"), "utf8").split("\n");
    expect(request).toEqual([
      "12345",
      TEST_LAUNCH_ID,
      expect.stringMatching(/^[0-9a-f-]{36}$/u),
      "127.0.0.1",
      "",
    ]);
  });

  it("keeps an already-running UI when the health version matches the installed package", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      {},
      {
        cwd: root,
        spawnFn,
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { status: "ok", version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(c.out()).toContain("already running");
  });

  it("reopens the browser for an already-running UI when --open is requested", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeExclusivePidFile(join(root, ".keiko", "ui.pid"), 12345, TEST_LAUNCH_ID, true);
    const c = makeIo();
    const spawnFn = vi.fn();
    const openExternal = vi.fn();

    const code = await runLifecycle(
      "start",
      ["--open"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn,
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { status: "ok", version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        killProcess: vi.fn(),
        openExternal,
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".keiko", "ui.browser-open"))).toBe(true);
    expect(c.out()).toContain("already running");
  });

  describe("a running UI tracked on another port (L1)", () => {
    const trackedCommandLine = (port: string, host = "127.0.0.1"): string =>
      `node /opt/keiko/cli.js ui --port ${port} --host ${host} ${UI_LAUNCH_ID_FLAG} ${TEST_LAUNCH_ID}`;

    async function startWithTracked(
      root: string,
      commandLine: string | undefined,
      healthyPorts: readonly string[],
    ): Promise<{
      code: number;
      c: Captured;
      probed: string[];
      killProcess: ReturnType<typeof vi.fn>;
      spawnFn: ReturnType<typeof vi.fn>;
    }> {
      mkdirSync(join(root, ".keiko"), { recursive: true });
      writeExclusivePidFile(join(root, ".keiko", "ui.pid"), 12345, TEST_LAUNCH_ID, true);
      const c = makeIo();
      const probed: string[] = [];
      const killProcess = vi.fn();
      const spawnFn = vi.fn();
      const code = await runLifecycle(
        "start",
        ["--port", "1993", "--start-timeout", "1", "--stop-timeout", "1"],
        c.io,
        {},
        {
          cwd: root,
          spawnFn,
          fetchImpl: (input) => {
            const port = new URL(input).port;
            probed.push(port);
            return healthyPorts.includes(port)
              ? Promise.resolve(
                  Response.json({ status: "ok", version: SDK_VERSION, launchId: TEST_LAUNCH_ID }),
                )
              : Promise.reject(new Error("connect ECONNREFUSED"));
          },
          readCommandLine: () => commandLine,
          isProcessAlive: () => true,
          isPortAvailable: () => Promise.resolve(true),
          killProcess,
          // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
          platform: () => "linux",
          sleep: () => Promise.resolve(),
        },
      );
      return { code, c, probed, killProcess, spawnFn };
    }

    it("reports the healthy instance on its own port and does not stop it", async () => {
      const result = await startWithTracked(makeRoot(), trackedCommandLine("1991"), ["1991"]);
      expect(result.code).toBe(0);
      expect(result.c.out()).toContain("already running on http://127.0.0.1:1991");
      expect(result.c.out()).not.toContain("stale");
      expect(result.probed).toEqual(["1991"]);
      expect(result.killProcess).not.toHaveBeenCalled();
      expect(result.spawnFn).not.toHaveBeenCalled();
    });

    // Until #4504 an unreachable own port restarted the tracked instance. Its process is alive and
    // its launch identity verified, so it is busy: every probe still goes to its own port (L1), and
    // it is left running.
    it("asks the tracked instance on its own port and leaves it running while it does not answer", async () => {
      const result = await startWithTracked(makeRoot(), trackedCommandLine("1991"), []);
      expect(result.probed[0]).toBe("1991");
      expect(new Set(result.probed)).toEqual(new Set(["1991"]));
      expect(result.code).toBe(1);
      expect(result.c.err()).toContain("it was left running");
      expect(result.killProcess).not.toHaveBeenCalled();
      expect(result.spawnFn).not.toHaveBeenCalled();
    });

    it.each([
      ["no readable command line", undefined],
      ["a port outside the valid range", trackedCommandLine("70000")],
      ["a non-numeric port", trackedCommandLine("abc")],
      ["a host that is not loopback", trackedCommandLine("1991", "evil.example")],
      [
        "another launch's command line",
        trackedCommandLine("1991").replace(TEST_LAUNCH_ID, "cd".repeat(16)),
      ],
    ])("falls back to the requested port for %s", async (_label, commandLine) => {
      const result = await startWithTracked(makeRoot(), commandLine, ["1993"]);
      expect(result.probed[0]).toBe("1993");
      expect(result.c.out()).toContain("already running on http://127.0.0.1:1993");
      expect(result.killProcess).not.toHaveBeenCalled();
    });
  });

  it("restarts an already-running UI when the health version is stale", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const spawned: { command: string; args: readonly string[]; opts: SpawnOptions }[] = [];
    const child = { pid: 67890, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    let oldProcessAlive = true;
    const killProcess = vi.fn((pid: number) => {
      if (pid === 12345) oldProcessAlive = false;
    });

    const code = await runLifecycle(
      "start",
      ["--start-timeout", "1", "--stop-timeout", "1"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: (() => {
          let probe = 0;
          return (): Promise<Response> => {
            probe += 1;
            // 1st probe = the stale existing process (triggers the restart); after the restart
            // the freshly-spawned child reports the current SDK version so waitForHealth succeeds.
            return Promise.resolve(
              Response.json(
                probe === 1
                  ? { status: "ok", version: "0.1.2" }
                  : { status: "ok", version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
                { status: 200 },
              ),
            );
          };
        })(),
        isProcessAlive: (pid) => (pid === 12345 ? oldProcessAlive : true),
        isPortAvailable: () => Promise.resolve(true),
        killProcess,
        // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
        platform: () => "linux",
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(c.out()).toContain("stale");
    expect(killProcess).toHaveBeenCalledWith(12345, "SIGTERM");
    expect(spawned).toHaveLength(1);
    expect(readFileSync(join(root, ".keiko", "ui.pid"), "utf8")).toMatch(
      /^67890\n[0-9a-f]{32}\nbrowser-open-v1\n$/,
    );
  });

  it("restarts an existing process when health is reachable but does not expose a version", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const child = { pid: 67890, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    let oldProcessAlive = true;
    const killProcess = vi.fn((pid: number) => {
      if (pid === 12345) oldProcessAlive = false;
    });

    const code = await runLifecycle(
      "start",
      ["--start-timeout", "1", "--stop-timeout", "1"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: () => child,
        fetchImpl: (() => {
          let probe = 0;
          return (): Promise<Response> => {
            probe += 1;
            // 1st probe = existing process with no version field (triggers restart); the fresh
            // child after the restart reports the current SDK version so startup completes.
            return Promise.resolve(
              Response.json(
                probe === 1
                  ? { status: "ok" }
                  : { status: "ok", version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
                { status: 200 },
              ),
            );
          };
        })(),
        isProcessAlive: (pid) => (pid === 12345 ? oldProcessAlive : true),
        isPortAvailable: () => Promise.resolve(true),
        killProcess,
        // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
        platform: () => "linux",
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(c.out()).toContain("health check did not return the current Keiko version");
    expect(killProcess).toHaveBeenCalledWith(12345, "SIGTERM");
    expect(readFileSync(join(root, ".keiko", "ui.pid"), "utf8")).toMatch(
      /^67890\n[0-9a-f]{32}\nbrowser-open-v1\n$/,
    );
  });

  // #4504: before, the first unanswered probe restarted the process. A live, verified UI that
  // answers on the second probe is running, not stale.
  it("keeps an existing process whose health answers only on the second probe", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const child = { pid: 67890, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    let oldProcessAlive = true;
    let fetchCalls = 0;
    const killProcess = vi.fn((pid: number) => {
      if (pid === 12345) oldProcessAlive = false;
    });

    const code = await runLifecycle(
      "start",
      ["--start-timeout", "1", "--stop-timeout", "1"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: () => child,
        fetchImpl: () => {
          fetchCalls += 1;
          return fetchCalls === 1
            ? Promise.reject(new Error("connection refused"))
            : Promise.resolve(
                Response.json(
                  { status: "ok", version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
                  { status: 200 },
                ),
              );
        },
        isProcessAlive: (pid) => (pid === 12345 ? oldProcessAlive : true),
        isPortAvailable: () => Promise.resolve(true),
        killProcess,
        // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
        platform: () => "linux",
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(c.out()).toContain("already running");
    expect(c.out()).not.toContain("stale");
    expect(fetchCalls).toBe(2);
    expect(killProcess).not.toHaveBeenCalled();
  });

  it("returns a usage error for invalid ports", async () => {
    const root = makeRoot();
    const c = makeIo();

    const code = await runLifecycle("start", ["--port", "99999"], c.io, {}, { cwd: root });

    expect(code).toBe(2);
    expect(c.err().toLowerCase()).toContain("usage");
  });

  it("fails before spawning when the requested UI port is already occupied", async () => {
    const root = makeRoot();
    const c = makeIo();
    const spawnFn = vi.fn();

    const code = await runLifecycle(
      "start",
      ["--port", "4321"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn,
        fetchImpl: () => Promise.resolve(new Response("{}", { status: 200 })),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(false),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".keiko", "ui.pid"))).toBe(false);
    expect(c.out()).toBe("");
    expect(c.err()).toContain("port 127.0.0.1:4321 is already in use");
    expect(c.err()).toContain("--port");
  });

  it("does not treat another process health response as a successful child start", async () => {
    const root = makeRoot();
    const c = makeIo();
    const child = { pid: 24680, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const killProcess = vi.fn();

    const code = await runLifecycle(
      "start",
      ["--port", "4321", "--start-timeout", "1"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: () => child,
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { status: "ok", version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => false,
        isPortAvailable: () => Promise.resolve(true),
        killProcess,
        // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
        platform: () => "linux",
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    expect(c.out()).toContain("Starting Keiko UI");
    expect(c.out()).not.toContain("Keiko UI running");
    expect(c.err()).toContain("UI did not become healthy");
    expect(killProcess).toHaveBeenCalledWith(24680, "SIGTERM");
    expect(existsSync(join(root, ".keiko", "ui.pid"))).toBe(false);
  });

  it("rejects a health response whose version does not match the installed SDK version", async () => {
    // RED reason: the old waitForHealth only checked response.ok and isProcessAlive; a
    // 200 with a mismatched version field caused it to return true (healthy) even though
    // the running process is a different version.  fetchImpl was also mutation-blind in
    // the sibling test (isProcessAlive:false short-circuits before the fetch).  After the
    // fix, waitForHealth delegates to probeHealth and checks health.version === SDK_VERSION,
    // so a wrong-version 200 keeps looping until the deadline and returns false.
    // #KEIKO-0437 update: cmdStart's unhealthy branch now runs the shared
    // terminateAndConfirm loop. Advance Date.now monotonically (so the terminate
    // window also exits) and model the child as SIGTERM-responsive so the loop
    // exits at its first liveness poll after SIGTERM.
    const root = makeRoot();
    const c = makeIo();
    const child = { pid: 24681, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        Response.json(
          { status: "ok", version: "0.0.0-wrong", launchId: readCurrentLaunchId(root) },
          { status: 200 },
        ),
      ),
    );
    const killProcess = vi.fn();
    const nowSpy = vi.spyOn(performance, "now");
    let now = 0;
    nowSpy.mockImplementation(() => now);
    let aliveCalls = 0;

    try {
      const code = await runLifecycle(
        "start",
        ["--port", "4322", "--start-timeout", "1", "--stop-timeout", "1"],
        c.io,
        {},
        {
          cwd: root,
          spawnFn: () => child,
          fetchImpl,
          isProcessAlive: () => {
            aliveCalls += 1;
            return aliveCalls === 1;
          },
          isPortAvailable: () => Promise.resolve(true),
          killProcess,
          // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
          platform: () => "linux",
          sleep: (ms): Promise<void> => {
            now += ms;
            return Promise.resolve();
          },
        },
      );

      // fetchImpl must have been called (the seam is exercised)
      expect(fetchImpl).toHaveBeenCalled();
      // A 200 with a mismatched version is not a healthy start
      expect(code).toBe(1);
      expect(c.err()).toContain("UI did not become healthy");
      expect(killProcess).toHaveBeenCalledWith(24681, "SIGTERM");
    } finally {
      nowSpy.mockRestore();
    }
  });

  // A detached spawn can fail ASYNCHRONOUSLY after returning; without an 'error'
  // listener Node throws the event and `keiko start` crashed with a raw stack.
  it("surfaces an async child spawn error cleanly instead of crashing", async () => {
    const root = makeRoot();
    const c = makeIo();
    const child = new EventEmitter() as unknown as ChildProcess & EventEmitter;
    Object.assign(child, { pid: 13579, unref: vi.fn() });

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      {},
      {
        cwd: root,
        // The async failure surfaces only after spawn returned (real EMFILE shape).
        spawnFn: () => {
          queueMicrotask(() => {
            child.emit(
              "error",
              Object.assign(new Error("spawn /private/path EMFILE"), { code: "EMFILE" }),
            );
          });
          return child;
        },
        // The failed child never becomes healthy and is not alive.
        fetchImpl: () => Promise.reject(new Error("connection refused")),
        isProcessAlive: () => false,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    // The content-free class only: the spawn error's text (which can carry a path) never reaches
    // stderr, and the start result is the closed `process-exited`.
    expect(c.err()).toContain("failed to launch (EMFILE)");
    expect(c.err()).not.toContain("/private/path");
    expect(c.err()).toContain("UI did not become healthy (process-exited)");
  });

  it("fails cleanly when the UI child process has no pid", async () => {
    const root = makeRoot();
    const c = makeIo();
    const child = { pid: undefined, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: () => child,
        fetchImpl: () => Promise.resolve(new Response("{}", { status: 200 })),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("failed to spawn");
    expect(existsSync(join(root, ".keiko", "ui.pid"))).toBe(false);
  });

  it("never opens ui.log when spawning the UI process throws", async () => {
    const root = makeRoot();
    const c = makeIo();
    const events: SecurityLogEvent[] = [];
    let spawnOptions: SpawnOptions | undefined;

    const code = await runLifecycle(
      "start",
      [],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: (_command, _args, opts) => {
          spawnOptions = opts;
          throw new Error("spawn failed");
        },
        fetchImpl: () => Promise.resolve(new Response("{}", { status: 200 })),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
        securityLogSink: {
          write: (event): void => {
            events.push(event);
          },
        },
      },
    );

    expect(code).toBe(1);
    expect(c.err()).toContain("failed to spawn");
    expect(spawnOptions).toBeDefined();
    if (spawnOptions !== undefined) expectNoPersistedChildOutput(spawnOptions);
    expect(existsSync(join(root, ".keiko", "ui.log"))).toBe(false);
    expect(existsSync(join(root, ".keiko", "ui.pid"))).toBe(false);
    expect(events.find((event) => event.op === "cli.lifecycle.health")).toMatchObject({
      extra: { outcome: "spawn-refused", launchBound: false },
    });
  });

  it("keeps a healthy start successful when opening the browser fails", async () => {
    const root = makeRoot();
    const c = makeIo();
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;

    const code = await runLifecycle(
      "start",
      ["--open"],
      c.io,
      {},
      {
        cwd: root,
        spawnFn: () => child,
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        openExternal: () => {
          throw new Error("no desktop opener");
        },
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(c.out()).toContain("Keiko UI running");
    expect(c.err()).toContain("failed to open http://127.0.0.1:1983");
  });

  it("does not call a browser that did not answer in time a failure to the person", async () => {
    const c = makeIo();
    const events: SecurityLogEvent[] = [];
    await performBrowserHandoff(
      "http://127.0.0.1:1983",
      c.io,
      () => Promise.reject(new BrowserOpenerError("timeout")),
      { write: (event): void => void events.push(event) },
    );
    expect(c.err()).toBe(
      "keiko start: the browser did not confirm in time that it opened Keiko. Its window may still appear; if it does not, open http://127.0.0.1:1983 yourself.\n",
    );
    expect(events.find((event) => event.op === "cli.lifecycle.browser-handoff")).toMatchObject({
      extra: { outcome: "failed", failureKind: "browser-opener-timeout" },
    });
  });

  it.each([
    [
      "hostile root",
      { SystemRoot: String.raw`\\attacker\share` },
      undefined,
      "security",
      "security.windows-lifecycle-opener.system-root-refused",
      "unsafe-target",
      "WindowsSystemDirectoryError",
    ],
    [
      "missing PowerShell",
      {},
      (): void => {
        throw new WindowsSystemBinaryMissingError();
      },
      "diagnostic",
      "security.windows-lifecycle-opener.system-binary-missing",
      "unavailable",
      "WINDOWS_SYSTEM_BINARY_MISSING",
    ],
  ] as const)(
    "keeps start successful and logs a body-free Windows opener %s failure",
    async (_label, env, openExternal, category, op, errorKind, failureKind) => {
      const root = makeRoot();
      const c = makeIo();
      const events: SecurityLogEvent[] = [];
      const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;

      const code = await runLifecycle("start", ["--open"], c.io, env, {
        cwd: root,
        platform: () => "win32",
        spawnFn: () => child,
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        openExternal,
        securityLogSinkFactory: () => ({
          write: (event): void => {
            events.push(event);
          },
        }),
        sleep: () => Promise.resolve(),
      });

      expect(code).toBe(0);
      expect(c.err()).toContain("failed to open http://127.0.0.1:1983");
      const windowsFailures = events.filter((event) => event.op === op);
      expect(windowsFailures).toHaveLength(1);
      // ADR-0141: Windows writes no `file:` handoff page, which a managed browser may refuse.
      expect(existsSync(join(root, ".keiko", "browser-handoff"))).toBe(false);
      expect(windowsFailures[0]).toMatchObject({ category, op, errorKind, extra: { failureKind } });
      expect(windowsFailures[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(events.find((event) => event.op === "cli.lifecycle.browser-handoff")).toMatchObject({
        extra: { outcome: "failed", attestationProvided: true },
      });
      expect(JSON.stringify(events)).not.toContain("attacker");
    },
  );

  it("records normalized layout evidence before evaluating lifecycle state", async () => {
    const root = makeRoot();
    const c = makeIo();
    const events: SecurityLogEvent[] = [];
    const env = {
      [INSTALL_LAYOUT_OVERRIDES_ENV]: "cli-bin,ui-static-root",
      [INSTALL_LAYOUT_CORRELATION_ID_ENV]: "00000000-0000-4000-8000-000000000001",
    };

    await runLifecycle("status", [], c.io, env, {
      cwd: root,
      securityLogSinkFactory: () => ({
        write: (event): void => {
          events.push(event);
        },
      }),
    });

    expect(events).toEqual([
      expect.objectContaining({
        op: "cli.install-layout.normalized",
        correlationId: "00000000-0000-4000-8000-000000000001",
        extra: {
          completeness: "complete",
          loss: "none",
          overriddenCount: 2,
          overriddenKinds: ["cli-bin", "ui-static-root"],
        },
      }),
    ]);
  });

  it("escalates stop to SIGKILL when the process misses the graceful deadline", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    let alive = true;
    const killProcess = vi.fn((_pid: number, signal?: NodeJS.Signals | 0) => {
      if (signal === "SIGKILL") alive = false;
    });
    // terminateAndConfirm uses performance.now for a monotonic deadline (Codex thread
    // 3771011316); mock it so the graceful loop expires after one iteration.
    const nowSpy = vi.spyOn(performance, "now");
    nowSpy.mockReturnValueOnce(0).mockReturnValueOnce(1_001);

    try {
      const code = await runLifecycle(
        "stop",
        ["--stop-timeout", "1"],
        c.io,
        {},
        {
          cwd: root,
          isProcessAlive: () => alive,
          killProcess,
          // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
          platform: () => "linux",
          sleep: () => Promise.resolve(),
        },
      );

      expect(code).toBe(0);
      expect(killProcess).toHaveBeenNthCalledWith(1, 12345, "SIGTERM");
      expect(killProcess).toHaveBeenNthCalledWith(2, 12345, "SIGKILL");
      expect(c.err()).toContain("sending SIGKILL");
      expect(c.out()).toContain("stopped (forced)");
      expect(existsSync(join(root, ".keiko", "ui.pid"))).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("returns failure when the process is still alive after SIGKILL", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const killProcess = vi.fn();
    // terminateAndConfirm uses performance.now for a monotonic deadline (Codex thread
    // 3771011316); mock it so the graceful loop expires after one iteration.
    const nowSpy = vi.spyOn(performance, "now");
    nowSpy.mockReturnValueOnce(0).mockReturnValueOnce(1_001);

    try {
      const code = await runLifecycle(
        "stop",
        ["--stop-timeout", "1"],
        c.io,
        {},
        {
          cwd: root,
          isProcessAlive: () => true,
          killProcess,
          // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
          platform: () => "linux",
          sleep: () => Promise.resolve(),
        },
      );

      expect(code).toBe(1);
      expect(killProcess).toHaveBeenNthCalledWith(1, 12345, "SIGTERM");
      expect(killProcess).toHaveBeenNthCalledWith(2, 12345, "SIGKILL");
      expect(c.err()).toContain("keiko stop: Keiko UI is still running.");
      expect(c.err()).toContain("End the process with the id 12345 in the system's process list");
      expect(readFileSync(join(root, ".keiko", "ui.pid"), "utf8")).toBe(
        `12345\n${TEST_LAUNCH_ID}\n`,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("ends no living UI process that did not become healthy, and keeps its pid file", async () => {
    // #KEIKO-0437: a UI process that outlives its start is never orphaned; its pid file MUST remain
    // so `keiko stop` can still find and finish it. The start itself does not end it (#4966).
    const root = makeRoot();
    const c = makeIo();
    const child = { pid: 45678, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const killProcess = vi.fn();
    const nowSpy = vi.spyOn(performance, "now");
    let now = 0;
    nowSpy.mockImplementation(() => {
      now += 600;
      return now;
    });

    try {
      const code = await runLifecycle(
        "start",
        ["--start-timeout", "1", "--stop-timeout", "1"],
        c.io,
        {},
        {
          cwd: root,
          spawnFn: () => child,
          fetchImpl: () =>
            Promise.resolve(Response.json({ version: "0.0.0-wrong" }, { status: 200 })),
          isProcessAlive: () => true,
          isPortAvailable: () => Promise.resolve(true),
          killProcess,
          // POSIX semantics on every host: on Windows the stop path would run a real taskkill.
          platform: () => "linux",
          sleep: () => Promise.resolve(),
        },
      );

      expect(code).toBe(1);
      expect(killProcess).not.toHaveBeenCalled();
      expect(existsSync(join(root, ".keiko", "ui.pid"))).toBe(true);
      expect(c.err()).toContain("was left running");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("on Windows stop writes ui.shutdown and never SIGTERMs when the process exits", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    const killProcess = vi.fn();
    const killWindowsTree = vi.fn(() => "succeeded" as const);
    let probe = true;
    const code = await runLifecycle(
      "stop",
      ["--stop-timeout", "10"],
      c.io,
      {},
      {
        cwd: root,
        platform: () => "win32",
        isProcessAlive: () => {
          if (probe) {
            probe = false;
            return true;
          }
          expect(readFileSync(join(root, ".keiko", "ui.shutdown"), "utf8")).toBe(
            `12345\n${TEST_LAUNCH_ID}\n`,
          );
          return false;
        },
        killProcess,
        killWindowsTree,
        sleep: () => Promise.resolve(),
      },
    );
    expect(code).toBe(0);
    expect(killProcess).not.toHaveBeenCalled();
    expect(killWindowsTree).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".keiko", "ui.pid"))).toBe(false);
    expect(existsSync(join(root, ".keiko", "ui.shutdown"))).toBe(false);
    expect(c.out()).toContain("Keiko UI stopped");
    expect(c.out()).not.toContain("forced");
  });

  it("on Windows stop escalates with tree-kill and does not SIGKILL after success", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".keiko"), { recursive: true });
    writeFileSync(join(root, ".keiko", "ui.pid"), `12345\n${TEST_LAUNCH_ID}\n`, "utf8");
    const c = makeIo();
    let alive = true;
    const killProcess = vi.fn();
    const killWindowsTree = vi.fn(() => {
      alive = false;
      return "succeeded" as const;
    });
    const nowSpy = vi.spyOn(performance, "now");
    nowSpy.mockReturnValueOnce(0).mockReturnValueOnce(1_001);
    try {
      const code = await runLifecycle(
        "stop",
        ["--stop-timeout", "1"],
        c.io,
        {},
        {
          cwd: root,
          platform: () => "win32",
          isProcessAlive: () => alive,
          killProcess,
          killWindowsTree,
          sleep: () => Promise.resolve(),
        },
      );
      expect(code).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
    expect(killProcess).not.toHaveBeenCalled();
    expect(killWindowsTree).toHaveBeenCalledWith(12345, expect.any(Object));
    expect(c.err()).toContain("terminating the process tree");
    expect(c.out()).toContain("stopped (forced)");
  });
});

describe("safeKillProcess (ESRCH-safe default killer)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockKillThrowing(code: string): void {
    vi.spyOn(process, "kill").mockImplementation((): never => {
      throw Object.assign(new Error(`kill ${code}`), { code });
    });
  }

  it("swallows ESRCH — the target already exited, which is the intended end state", () => {
    mockKillThrowing("ESRCH");
    expect(() => {
      safeKillProcess(4242, "SIGTERM");
    }).not.toThrow();
  });

  it("rethrows a non-ESRCH error (e.g. EPERM) so real kill failures still surface", () => {
    mockKillThrowing("EPERM");
    expect(() => {
      safeKillProcess(4242, "SIGKILL");
    }).toThrow(/EPERM/u);
  });

  it("delivers the signal when the process exists", () => {
    const spy = vi.spyOn(process, "kill").mockImplementation((): true => true);
    safeKillProcess(4242, "SIGTERM");
    expect(spy).toHaveBeenCalledWith(4242, "SIGTERM");
  });
});

// KEIKO-0886: <stateDir>/ui.log and <stateDir>/ui.pid must refuse to write through a
// pre-planted symlink so a state-dir actor cannot re-point them at any user-writable
// path. Skipped on Windows: NTFS symlink semantics differ and the fallback lstat
// refusal is exercised via cross-platform code review, not test.
describe("keiko start — refuses symlinked ui.log and ui.pid (KEIKO-0886)", () => {
  // #3532 strengthens this pin: `keiko start` no longer opens `ui.log` at all, so a planted
  // symlink can never be followed or written through, and it no longer blocks a start either.
  it("never opens or follows a pre-planted symlinked ui.log and never corrupts its target", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const decoy = join(root, "victim-file.txt");
    const original = "unchanged\n";
    writeFileSync(decoy, original, "utf8");
    // Plant ui.log as a symlink pointing at the decoy.
    symlinkSync(decoy, join(stateDir, "ui.log"));

    const c = makeIo();
    const spawned: unknown[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const code = await runLifecycle(
      "start",
      ["--state-dir", ".keiko"],
      c.io,
      {},
      {
        cwd: root,
        homedir: () => root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    // The start never touches ui.log: the child inherits no descriptor, the decoy is
    // byte-identical, and the planted symlink is left exactly as it was.
    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    expectNoPersistedChildOutput((spawned[0] as { readonly opts: SpawnOptions }).opts);
    expect(readFileSync(decoy, "utf8")).toBe(original);
    expect(lstatSync(join(stateDir, "ui.log")).isSymbolicLink()).toBe(true);
  });

  // #2906 review (comment 3863185744): readPid had NO symlink guard at all (unlike the write
  // side's assertNotSymlink) -- readFileSync always follows a symlink. A symlinked ui.pid pointing
  // at an unrelated pid file would have `keiko stop` read THAT file's number and feed it straight
  // to isProcessAlive/process.kill, letting a state-dir actor steer a real signal at an
  // attacker-chosen process. Deterministic (no race needed): the pre-fix code follows a symlink
  // regardless of when it was planted, so a plain pre-planted one already proves the gap.
  it("refuses to follow a symlinked ui.pid on stop, so it never signals the symlink's target", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // A decoy pid file naming a real, unrelated process id an attacker wants signaled.
    const decoyPidFile = join(root, "decoy-target.pid");
    writeFileSync(decoyPidFile, "999999\n", "utf8");
    symlinkSync(decoyPidFile, join(stateDir, "ui.pid"));

    const c = makeIo();
    const killProcess = vi.fn();
    const code = await runLifecycle(
      "stop",
      [],
      c.io,
      {},
      {
        cwd: root,
        homedir: () => root,
        isProcessAlive: () => true,
        killProcess,
        sleep: () => Promise.resolve(),
      },
    );

    // Unreadable ownership is held: no foreign signal and no claim that the generation is gone.
    expect(killProcess).not.toHaveBeenCalled();
    expect(code).toBe(1);
    expect(c.err()).toContain("uncertain");
    expect(existsSync(join(stateDir, "ui.pid"))).toBe(true);
    expect(readFileSync(decoyPidFile, "utf8")).toBe("999999\n");
  });

  // #2906 review (comment 3865159294): O_NOFOLLOW rejects only a SYMLINK at the final path
  // component; a HARD LINK is a plain directory entry pointing at a real, non-symlink inode, so
  // O_NOFOLLOW has nothing to object to. The pre-fix write path opened with O_TRUNC, which
  // overwrote whatever inode `ui.pid` currently named -- including a hard-linked victim file --
  // before fstat ever ran to reject it (the reviewer reproduced this: "an injected spawnFn
  // hardlink made keiko start return success after replacing the victim content with the PID").
  // Deterministic, no real race needed: the hardlink is planted from INSIDE the injected spawnFn
  // callback, which cmdStart invokes after runningPid's stale-file cleanup has already run but
  // strictly before writePid ever opens the path -- exactly reproducing the reviewer's repro
  // technique without relying on real filesystem timing.
  it("detects a hard-linked ui.pid at write time and never corrupts the hardlink's target file", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const victim = join(root, "victim-file.txt");
    const original = "unchanged\n";
    writeFileSync(victim, original, "utf8");

    const c = makeIo();
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const code = await runLifecycle(
      "start",
      ["--state-dir", ".keiko"],
      c.io,
      {},
      {
        cwd: root,
        homedir: () => root,
        spawnFn: () => {
          linkSync(victim, join(stateDir, "ui.pid"));
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    // The victim file's content is byte-identical before and after: the write path never wrote
    // through the hard-linked inode.
    expect(readFileSync(victim, "utf8")).toBe(original);
    // `keiko start` self-heals per the reviewer's "unlink+recreate" instruction: it unlinks the
    // hostile name and creates a brand-new, single-link inode there instead of refusing outright,
    // so the command still succeeds and the real pid is published safely.
    expect(code).toBe(0);
    expect(readFileSync(join(stateDir, "ui.pid"), "utf8")).toMatch(
      /^12345\n[0-9a-f]{32}\nbrowser-open-v1\n$/,
    );
    expect(lstatSync(join(stateDir, "ui.pid")).nlink).toBe(1);
  });
});

// #2906 round 3 (comment 3865329050): O_NOFOLLOW refuses only a SYMLINK at the final path
// component. A hard link to another user's file has no symlink component (the syscall that
// blocks symlinks has nothing to object to), so it would receive every byte of the child's
// stdout/stderr; a FIFO can block the O_WRONLY open indefinitely before any post-open validation
// could ever run; a directory (or other non-regular entry) is accepted outright. The fix opens
// O_NONBLOCK (so a FIFO's open() fails fast instead of hanging) and fstat-verifies the OPENED
// descriptor is a regular, single-link file before it is ever handed to the child.
// #3532 strengthens these pins: `keiko start` no longer opens `ui.log` at all, so no planted entry
// there can receive child output, hang the start, or be modified — whatever its kind.
describe("keiko start — never opens a planted hard-linked/FIFO/non-regular ui.log (comment 3865329050)", () => {
  it("never writes through a hard-linked ui.log's target file", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const victim = join(root, "victim-log.txt");
    const original = "unchanged\n";
    writeFileSync(victim, original, "utf8");
    // Pre-plant the hard link BEFORE start runs: unlike ui.pid (written after spawn succeeds),
    // ui.log is opened by openUiLogStdio BEFORE spawnFn is ever invoked, so there is no
    // "inside spawnFn" window to plant it in — it must already be there.
    linkSync(victim, join(stateDir, "ui.log"));

    const c = makeIo();
    const spawned: unknown[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const code = await runLifecycle(
      "start",
      ["--state-dir", ".keiko"],
      c.io,
      {},
      {
        cwd: root,
        homedir: () => root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    // The child inherits no descriptor, the victim file's content is byte-identical before and
    // after, and the hard link itself is left exactly as planted.
    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    expectNoPersistedChildOutput((spawned[0] as { readonly opts: SpawnOptions }).opts);
    expect(readFileSync(victim, "utf8")).toBe(original);
    expect(lstatSync(join(stateDir, "ui.log")).nlink).toBeGreaterThan(1);
  });

  it("never opens a FIFO planted at ui.log, so the start cannot hang on it", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    execFileSync("mkfifo", [join(stateDir, "ui.log")]);

    const c = makeIo();
    const spawned: unknown[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const code = await runLifecycle(
      "start",
      ["--state-dir", ".keiko"],
      c.io,
      {},
      {
        cwd: root,
        homedir: () => root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    // A blocking open() with no reader present would hang this test forever; reaching this
    // assertion at all proves the FIFO was never opened.
    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    expectNoPersistedChildOutput((spawned[0] as { readonly opts: SpawnOptions }).opts);
    expect(lstatSync(join(stateDir, "ui.log")).isFIFO()).toBe(true);
  }, 10_000);

  it("leaves a directory planted at ui.log untouched", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(stateDir, "ui.log"));

    const c = makeIo();
    const spawned: unknown[] = [];
    const child = { pid: 12345, unref: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
    const code = await runLifecycle(
      "start",
      ["--state-dir", ".keiko"],
      c.io,
      {},
      {
        cwd: root,
        homedir: () => root,
        spawnFn: (command, args, opts) => {
          spawned.push({ command, args, opts });
          return child;
        },
        fetchImpl: () =>
          Promise.resolve(
            Response.json(
              { version: SDK_VERSION, launchId: readCurrentLaunchId(root) },
              { status: 200 },
            ),
          ),
        isProcessAlive: () => true,
        isPortAvailable: () => Promise.resolve(true),
        killProcess: vi.fn(),
        sleep: () => Promise.resolve(),
      },
    );

    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    // The directory is left exactly as planted — never removed or written into.
    expect(lstatSync(join(stateDir, "ui.log")).isDirectory()).toBe(true);
  });
});
