// Unit tests for the upgrade lab's shared session helpers (scripts/testing/upgrade-lab/session,
// #4956): the sandbox environment, the closed proxy, the server start and both stops with fake
// processes, the artifact record check and the error reasons. No test starts Keiko or a browser.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BENCH_FAILURE_REASONS,
  BenchError,
  benchFailureReason,
} from "../testing/upgrade-lab/session/bench-error.mjs";
import { startDenyProxy } from "../testing/upgrade-lab/session/deny-proxy.mjs";
import {
  LAUNCHER_SECRET_CHANNEL_ENV,
  LAUNCHER_SECRET_ENV,
  SHUTDOWN_REQUEST_FILE,
  keikoArgs,
  portFree,
  processAlive,
  secretHandoff,
  killLiveServers,
  refuseNewServers,
  startKeiko,
} from "../testing/upgrade-lab/session/keiko-process.mjs";
import {
  killWindowsTree,
  launchNode,
  signalOwnGroup,
} from "../testing/upgrade-lab/session/owned-node.mjs";
import {
  buildIdentity,
  checkoutBuildProblem,
  checkoutBuildSteps,
  parseTarget,
  prepareKeiko,
  validateArtifactRecord,
} from "../testing/upgrade-lab/session/prepare.mjs";
import {
  CLOSED_LOOPBACK_URL,
  assertLabel,
  createSandbox,
  newLauncherSecret,
  sandboxEnv,
  sandboxLayout,
} from "../testing/upgrade-lab/session/sandbox.mjs";

const roots = [];
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "upgrade-lab-session-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BUILD_ALL = "run npm run build, npm run prepare:bin and npm run build:ui";
const day = (number) => new Date(2026, 0, 1 + number);

/** Writes `path` as of `time`; its folders stay at day 1, as when a file there only changed. */
function checkoutFile(root, path, time, text = "x") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  utimesSync(join(root, path), time, time);
  for (let folder = dirname(path); folder !== "."; folder = dirname(folder))
    utimesSync(join(root, folder), day(1), day(1));
}

/** A small checkout whose sources date from day 1 and whose whole build dates from day 2. */
function builtCheckout() {
  const root = tempRoot();
  const bundleDependencies = ["@oscharko-dev/keiko-server", "@oscharko-dev/keiko-contracts"];
  checkoutFile(root, "package.json", day(1), JSON.stringify({ bundleDependencies }));
  const dependencies = {
    "@oscharko-dev/keiko-contracts": "1.0.0",
    "@oscharko-dev/keiko-editor": "1.0.0",
    react: "1.0.0",
  };
  checkoutFile(root, "packages/keiko-ui/package.json", day(1), JSON.stringify({ dependencies }));
  const steps = checkoutBuildSteps(root);
  for (const input of steps.flatMap((step) => step.inputs)) {
    if (existsSync(join(root, input))) continue;
    if (/\.\w+$/u.test(input)) checkoutFile(root, input, day(1));
    else {
      mkdirSync(join(root, input), { recursive: true });
      utimesSync(join(root, input), day(1), day(1));
    }
  }
  for (const output of steps.flatMap((step) => step.outputs)) checkoutFile(root, output, day(2));
  return root;
}

describe("sandbox", () => {
  it("refuses labels that are not one plain folder name", () => {
    for (const label of ["", "..", "../x", "A", "a/b", "a\\b", "-a", "x".repeat(65), 7]) {
      expect(() => assertLabel(label)).toThrow(TypeError);
    }
    expect(assertLabel("1.5.15-clean")).toBe("1.5.15-clean");
  });

  it("keeps every home, data and temp folder inside the sandbox", () => {
    const layout = sandboxLayout("/lab", "v1");
    const env = sandboxEnv(layout, {
      source: {
        PATH: "/bin",
        HOME: "/real/home",
        APPDATA: "/real/appdata",
        KEIKO_STATE_DIR: "/real/.keiko",
        SECRET_TOKEN: "x",
      },
    });
    for (const name of [
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "XDG_CONFIG_HOME",
      "TEMP",
      "TMP",
      "TMPDIR",
      "KEIKO_STATE_DIR",
    ]) {
      expect(env[name].startsWith(layout.root)).toBe(true);
    }
    expect(env.KEIKO_STATE_DIR).toBe(join(layout.homeDir, ".keiko"));
    expect(env.PATH).toBe("/bin");
    expect(env.SECRET_TOKEN).toBeUndefined();
  });

  it("points HOMEDRIVE and HOMEPATH into the sandbox on a drive, and sets neither elsewhere", () => {
    const drive = sandboxEnv(
      { ...sandboxLayout("/lab", "v1"), homeDir: "D:\\lab\\v1\\home" },
      { source: { HOMEDRIVE: "C:", HOMEPATH: "\\Users\\person" } },
    );
    expect(drive).toMatchObject({ HOMEDRIVE: "D:", HOMEPATH: "\\lab\\v1\\home" });
    const posix = sandboxEnv(
      { ...sandboxLayout("/lab", "v1"), homeDir: "/lab/v1/home" },
      { source: { HOMEDRIVE: "C:", HOMEPATH: "\\Users\\person" } },
    );
    expect(posix.HOMEDRIVE).toBeUndefined();
    expect(posix.HOMEPATH).toBeUndefined();
  });

  it("switches the keychain off and closes every way out but loopback", () => {
    const env = sandboxEnv(sandboxLayout("/lab", "v1"), {
      source: {},
      proxyUrl: "http://127.0.0.1:4000",
    });
    expect(env.KEIKO_OS_KEYCHAIN).toBe("off");
    expect([env.HTTP_PROXY, env.HTTPS_PROXY, env.KEIKO_HTTP_PROXY, env.KEIKO_HTTPS_PROXY]).toEqual(
      Array(4).fill("http://127.0.0.1:4000"),
    );
    expect(env.NO_PROXY).toContain("127.0.0.1");
    expect(env["npm_config_@oscharko-dev:registry"]).toBe(`${CLOSED_LOOPBACK_URL}/`);
    expect(sandboxEnv(sandboxLayout("/lab", "v1"), { source: {} }).HTTP_PROXY).toBe(
      CLOSED_LOOPBACK_URL,
    );
  });

  it("creates the folders, an empty npm configuration and a lab git identity", () => {
    const sandbox = createSandbox({
      root: tempRoot(),
      label: "seed",
      source: {},
      launcherSecret: "s".repeat(64),
    });
    for (const dir of [
      sandbox.homeDir,
      sandbox.dataDir,
      sandbox.startDir,
      sandbox.workDir,
      sandbox.profileDir,
      sandbox.logDir,
    ]) {
      expect(existsSync(dir)).toBe(true);
    }
    expect(readFileSync(join(sandbox.homeDir, ".npmrc"), "utf8")).toBe("");
    expect(readFileSync(join(sandbox.homeDir, ".gitconfig"), "utf8")).toContain(
      "upgrade-lab@example.invalid",
    );
    expect(sandbox.launcherSecret).toBe("s".repeat(64));
    expect(
      createSandbox({ root: tempRoot(), label: "x", source: {} }).launcherSecret.length,
    ).toBeGreaterThanOrEqual(64);
  });

  it("draws a fresh secret from the random source", () => {
    expect(newLauncherSecret((size) => Buffer.alloc(size, 1))).toBe(
      Buffer.alloc(48, 1).toString("base64url"),
    );
  });
});

describe("deny proxy", () => {
  it("refuses plain requests and tunnels and only counts them", async () => {
    const proxy = await startDenyProxy();
    const { port } = new URL(proxy.url);
    const status = await new Promise((resolveStatus, reject) => {
      request({ host: "127.0.0.1", port, path: "http://example.invalid/x" }, (response) => {
        response.resume();
        resolveStatus(response.statusCode);
      })
        .on("error", reject)
        .end();
    });
    expect(status).toBe(403);
    const reply = await new Promise((resolveReply, reject) => {
      const socket = connect(Number(port), "127.0.0.1", () =>
        socket.write("CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n"),
      );
      let text = "";
      socket.on("data", (chunk) => {
        text += chunk.toString("latin1");
      });
      socket.on("end", () => resolveReply(text));
      socket.on("error", reject);
    });
    expect(reply).toMatch(/^HTTP\/1\.1 403/u);
    const garbage = connect(Number(port), "127.0.0.1", () =>
      garbage.end("\u0000\u0001 not http\r\n\r\n"),
    );
    await new Promise((resolveClose) => garbage.on("close", resolveClose));
    expect(proxy.attempts()).toBe(2);
    await proxy.close();
  });

  it("closes with a tunnel still held open, and survives a client that resets its tunnel", async () => {
    const proxy = await startDenyProxy();
    const port = Number(new URL(proxy.url).port);
    const tunnel = (after) =>
      new Promise((resolveTunnel) => {
        const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true }, () =>
          socket.write("CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n"),
        );
        socket.on("error", () => undefined);
        socket.once("data", () => resolveTunnel(after(socket)));
      });
    // A reset arrives at the proxy as a socket error: the proxy must not throw on it.
    await tunnel((socket) => socket.resetAndDestroy());
    // A client that keeps its side open does not hold the proxy's close: the proxy ends its tunnel.
    const held = await tunnel((socket) => socket);
    try {
      await proxy.close();
    } finally {
      held.destroy();
    }
    expect(proxy.attempts()).toBe(2);
  });
});

describe("server arguments and secret handoff", () => {
  it("puts preload flags first, then the sqlite flag and the CLI on loopback", () => {
    expect(keikoArgs({ bin: "/k/cli.js", port: 4100, execArgv: ["--import", "x"] })).toEqual([
      "--import",
      "x",
      "--experimental-sqlite",
      "/k/cli.js",
      "ui",
      "--host",
      "127.0.0.1",
      "--port",
      "4100",
    ]);
    for (const port of [0, 65_536, 1.5, "4100"])
      expect(() => keikoArgs({ bin: "/k", port })).toThrow(TypeError);
  });

  it("hands the secret over on standard input or in the environment, nothing else", () => {
    expect(secretHandoff("abc", "stdin")).toEqual({
      env: { [LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" },
      input: "abc",
    });
    expect(secretHandoff("abc", "env")).toEqual({
      env: { [LAUNCHER_SECRET_ENV]: "abc" },
      input: "",
    });
    expect(() => secretHandoff("abc", "argv")).toThrow(TypeError);
  });

  it("knows a live, a foreign and a gone process", () => {
    expect(processAlive(1, () => true)).toBe(true);
    expect(
      processAlive(1, () => {
        throw Object.assign(new Error("x"), { code: "EPERM" });
      }),
    ).toBe(true);
    expect(
      processAlive(1, () => {
        throw Object.assign(new Error("x"), { code: "ESRCH" });
      }),
    ).toBe(false);
  });

  it("sees a taken port as not free", async () => {
    const taken = new EventEmitter();
    taken.listen = () =>
      globalThis.queueMicrotask(() => taken.emit("error", new Error("EADDRINUSE")));
    taken.listening = false;
    expect(await portFree(1, "127.0.0.1", () => taken)).toBe(false);
    const open = new EventEmitter();
    open.listen = () => {
      open.listening = true;
      globalThis.queueMicrotask(() => open.emit("listening"));
    };
    open.close = (done) => done();
    expect(await portFree(1, "127.0.0.1", () => open)).toBe(true);
  });

  it("does not claim a forced stop once the supervisor reports a server exit", async () => {
    const child = Object.assign(new EventEmitter(), { connected: true, disconnect: vi.fn() });
    const run = launchNode([], { stdio: [] }, { platform: "linux", launch: () => child });
    const result = { code: 0, signal: null };
    child.emit("message", { kind: "exit", value: result });
    expect(run.terminate()).toBe(false);
    expect(child.disconnect).not.toHaveBeenCalled();
    child.emit("exit", null, "SIGKILL");
    expect(await run.exited).toEqual(result);
  });

  it("kills the whole tree with taskkill on Windows", () => {
    const calls = [];
    const taskkill =
      (status) =>
      (...args) => {
        calls.push(args);
        return { status };
      };
    expect(killWindowsTree(42, taskkill(0))).toBe(true);
    expect(calls[0][0]).toBe("taskkill");
    expect(calls[0][1]).toEqual(["/PID", "42", "/T", "/F"]);
    expect(calls[0][2]).toMatchObject({ windowsHide: true });
    // 128: the root or a member of its tree was not found.
    expect(killWindowsTree(42, taskkill(128))).toBe(false);
    expect(() => killWindowsTree(42, taskkill(1))).toThrow("taskkill ended with 1");
    const missing = () => ({ status: null, error: new Error("spawn taskkill ENOENT") });
    expect(() => killWindowsTree(42, missing)).toThrow("spawn taskkill ENOENT");
  });

  it("signals only its own group and refuses to fall back to a process number", () => {
    const kill = vi.fn();
    const supervisor = { pid: 42, kill };
    signalOwnGroup(0, supervisor);
    signalOwnGroup("SIGKILL", supervisor);
    expect(kill.mock.calls).toEqual([
      [-42, 0],
      [-42, "SIGKILL"],
    ]);
    for (const code of ["ESRCH", "EPERM"]) {
      kill.mockClear().mockImplementationOnce(() => {
        throw Object.assign(new Error(code), { code });
      });
      expect(() => signalOwnGroup("SIGKILL", supervisor)).toThrow(code);
      expect(kill.mock.calls).toEqual([[-42, "SIGKILL"]]);
    }
  });
});

/** A fake server process and clock: health answers after `readyAfter` polls, exit on demand. */
function fakeWorld({
  readyAfter = 1,
  exitsOnShutdown = true,
  killable = true,
  portFreeAfterExit = true,
  exitAfterKill = "at-once",
} = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  const written = [];
  child.stdin = Object.assign(new EventEmitter(), {
    end: (text) => written.push(text),
    destroy: () => undefined,
  });
  const state = { now: 0, polls: 0, alive: true, started: false, spawnOptions: undefined };
  const exit = (code) => {
    state.alive = false;
    child.emit("exit", code, null);
  };
  const deps = {
    launch: (args, options) =>
      launchNode(args, options, {
        platform: "win32",
        launch: (_command, _args, spawnOptions) => {
          state.spawnOptions = spawnOptions;
          state.started = true;
          return child;
        },
        killWindows: (pid) => deps.killTree(pid),
      }),
    fetch: async () => {
      state.polls += 1;
      if (state.polls < readyAfter) throw new Error("ECONNREFUSED");
      return { ok: true, body: { cancel: async () => undefined } };
    },
    sleep: async (ms) => {
      state.now += ms;
      if (state.pendingExit) {
        state.pendingExit = false;
        exit(1);
      }
    },
    now: () => state.now,
    alive: () => state.alive,
    // The port is free before the start, and after the exit unless the test keeps it taken.
    portFree: () => !state.started || (!state.alive && portFreeAfterExit),
    killTree: () => {
      if (!killable) return;
      // A real kill's exit event comes later, on another turn of the event loop.
      if (exitAfterKill === "next-poll") state.pendingExit = true;
      else exit(1);
      return true;
    },
  };
  return { child, deps, state, written, exit, exitsOnShutdown };
}

function sandboxFor(root) {
  return createSandbox({
    root,
    label: "proc",
    source: {},
    launcherSecret: "secret-value-".repeat(4),
  });
}

describe("startKeiko", () => {
  if (process.platform !== "win32") {
    it("observes the POSIX supervisor exit after requesting termination", async () => {
      const run = launchNode(["-e", "setInterval(() => {}, 10_000)"], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      let result;
      void run.exited.then((exit) => {
        result = exit;
      });
      expect(await run.started).toBeGreaterThan(0);
      const exited = once(run.child, "exit", { signal: globalThis.AbortSignal.timeout(1_000) });
      expect(run.terminate()).toBe(true);
      await exited;
      await nextTurn();
      expect(result).toEqual({ code: null, signal: "SIGKILL" });
    });

    it("does not accept an inner exit zero when the supervisor could not clean up", async () => {
      const preload = join(tempRoot(), "deny-group-kill.mjs");
      writeFileSync(
        preload,
        `
        const kill = process.kill.bind(process);
        process.kill = (pid, signal) => {
          if (pid === -process.pid && signal === "SIGKILL") {
            throw Object.assign(new Error("group cleanup denied"), { code: "EPERM" });
          }
          return kill(pid, signal);
        };
      `,
      );
      const run = launchNode(
        ["-e", "process.exit(0)"],
        { stdio: ["ignore", "ignore", "ignore"] },
        {
          launch: (command, args, options) =>
            spawn(command, ["--import", pathToFileURL(preload).href, ...args], options),
        },
      );
      await expect(run.exited).resolves.toMatchObject({
        code: 1,
        error: { message: "the process supervisor did not complete group cleanup" },
      });
    });

    it("ends a POSIX server's child when the server exits without a stop request", async () => {
      const probe = createServer().listen(0, "127.0.0.1");
      await once(probe, "listening");
      const port = probe.address().port;
      const connected = once(probe, "connection");
      let connection;
      let server;
      try {
        const sandbox = sandboxFor(tempRoot());
        const bin = join(sandbox.startDir, "fake-keiko.mjs");
        writeFileSync(
          bin,
          `
          import { spawn } from "node:child_process";
          spawn(process.execPath, ["-e", \`
            const socket = require("node:net").connect(Number(process.env.LAB_PROBE_PORT), "127.0.0.1");
            socket.resume();
            socket.on("end", () => socket.destroy());
          \`], { stdio: "ignore" });
          process.on("message", () => process.exit(7));
        `,
        );
        server = await startKeiko(
          {
            artifact: { bin },
            sandbox,
            port,
            ipc: true,
            extraEnv: { LAB_PROBE_PORT: String(port) },
          },
          { portFree: async () => true, fetch: async () => ({ ok: true }) },
        );
        [connection] = await connected;
        const closed = once(connection, "close", { signal: globalThis.AbortSignal.timeout(1_000) });
        server.send("exit");
        const [exit] = await Promise.all([server.exited, closed]);
        server = undefined;
        expect(exit).toMatchObject({ code: 7, signal: null });
      } finally {
        connection?.destroy();
        await new Promise((close) => probe.close(close));
        await server?.stopUnclean();
      }
    });
  }

  it("starts on loopback, hands the secret over stdin, and stops cleanly through the shutdown file", async () => {
    const world = fakeWorld({ readyAfter: 3 });
    const sandbox = sandboxFor(tempRoot());
    const server = await startKeiko(
      { artifact: { bin: "/k/cli.js" }, sandbox, port: 4100 },
      world.deps,
    );
    expect(server.origin).toBe("http://127.0.0.1:4100");
    expect(world.written).toEqual([sandbox.launcherSecret]);
    expect(world.state.spawnOptions).toMatchObject({ cwd: sandbox.startDir, windowsHide: true });
    expect(world.state.spawnOptions.env[LAUNCHER_SECRET_ENV]).toBeUndefined();
    expect(() => server.send({})).toThrow(TypeError);
    expect(() => server.onMessage(() => undefined)).toThrow(TypeError);
    const request = join(sandbox.dataDir, SHUTDOWN_REQUEST_FILE);
    const stopping = server.stopClean();
    expect(readFileSync(request, "utf8")).toBe("4242\n");
    world.exit(0);
    expect(await stopping).toEqual({ code: 0, signal: null });
    expect(existsSync(request)).toBe(false);
  });

  it("passes the secret in the environment for the old channel and relays messages with ipc", async () => {
    const world = fakeWorld();
    world.child.send = (message) => world.written.push(message);
    const sandbox = sandboxFor(tempRoot());
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox, port: 4101, secretChannel: "env", ipc: true },
      world.deps,
    );
    expect(world.state.spawnOptions.env[LAUNCHER_SECRET_ENV]).toBe(sandbox.launcherSecret);
    expect(world.state.spawnOptions.stdio).toHaveLength(4);
    server.send({ hello: 1 });
    const seen = [];
    const off = server.onMessage((message) => seen.push(message));
    world.child.emit("message", "m1");
    off();
    world.child.emit("message", "m2");
    expect(seen).toEqual(["m1"]);
    const stopping = server.stopUnclean();
    expect(await stopping).toEqual({ code: 1, signal: null });
  });

  it("is a start failure when the process exits before it is ready", async () => {
    const world = fakeWorld({ readyAfter: 1_000_000 });
    const sandbox = sandboxFor(tempRoot());
    const starting = startKeiko({ artifact: { bin: "/k" }, sandbox, port: 4102 }, world.deps);
    world.exit(3);
    await expect(starting).rejects.toMatchObject({ reason: "start" });
  });

  it("is a readiness failure, and kills the server, when health never answers", async () => {
    const world = fakeWorld({ readyAfter: 1_000_000 });
    const sandbox = sandboxFor(tempRoot());
    const starting = startKeiko(
      { artifact: { bin: "/k" }, sandbox, port: 4103, readinessTimeoutMs: 1_000 },
      world.deps,
    );
    await expect(starting).rejects.toMatchObject({ reason: "readiness" });
    expect(world.state.alive).toBe(false);
  });

  it("waits for the killed server's exit, so the run's end does not find it running", async () => {
    killLiveServers(); // servers earlier tests left to their fakes
    const silent = fakeWorld({ readyAfter: 1_000_000, exitAfterKill: "next-poll" });
    const starting = startKeiko(
      {
        artifact: { bin: "/k" },
        sandbox: sandboxFor(tempRoot()),
        port: 4116,
        readinessTimeoutMs: 1_000,
      },
      silent.deps,
    );
    await expect(starting).rejects.toMatchObject({ reason: "readiness" });
    expect(killLiveServers()).toBe(0);
    const deaf = fakeWorld({ exitAfterKill: "next-poll" });
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4119 },
      deaf.deps,
    );
    await expect(server.stopClean(1_000)).rejects.toMatchObject({ reason: "stop-clean" });
    expect(killLiveServers()).toBe(0);
  });

  it("does not count a server that crashed on its way down as a clean stop", async () => {
    const world = fakeWorld();
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4120 },
      world.deps,
    );
    const stopping = server.stopClean();
    world.exit(3);
    await expect(stopping).rejects.toMatchObject({
      reason: "stop-clean",
      message: "the server ended with code 3",
    });
  });

  it("keeps the readiness and clean-stop reasons when their kill fails, with the kill as cause", async () => {
    const failingKill = () => {
      throw new Error("taskkill ended with 1");
    };
    const silent = fakeWorld({ readyAfter: 1_000_000 });
    silent.deps.killTree = failingKill;
    await expect(
      startKeiko(
        {
          artifact: { bin: "/k" },
          sandbox: sandboxFor(tempRoot()),
          port: 4117,
          readinessTimeoutMs: 1_000,
        },
        silent.deps,
      ),
    ).rejects.toMatchObject({ reason: "readiness", cause: { message: "taskkill ended with 1" } });
    silent.exit(1);
    const deaf = fakeWorld();
    deaf.deps.killTree = failingKill;
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4118 },
      deaf.deps,
    );
    await expect(server.stopClean(1_000)).rejects.toMatchObject({
      reason: "stop-clean",
      cause: { message: "taskkill ended with 1" },
    });
    deaf.exit(1);
    await server.exited;
  });

  it("keeps a server whose kill failed, so the next sweep tries it again", async () => {
    killLiveServers(); // servers earlier tests left to their fakes
    const stubborn = fakeWorld();
    let attempts = 0;
    stubborn.deps.killTree = () => {
      attempts += 1;
      if (attempts === 1) throw new Error("taskkill ended with 1");
      stubborn.exit(1);
    };
    await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4121 },
      stubborn.deps,
    );
    expect(() => killLiveServers()).toThrow("1 kill(s) failed");
    expect(killLiveServers()).toBe(1);
    expect(attempts).toBe(2);
    expect(killLiveServers()).toBe(0);
  });

  it("kills every server still running when the bench crashes, and forgets an exited one", async () => {
    killLiveServers(); // servers earlier tests left to their fakes
    const running = fakeWorld();
    await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4111 },
      running.deps,
    );
    const gone = fakeWorld();
    const exited = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4112 },
      gone.deps,
    );
    gone.exit(0);
    await exited.exited;
    expect(killLiveServers()).toBe(1);
    expect(running.state.alive).toBe(false);
    expect(killLiveServers()).toBe(0);
  });

  it("tries every kill, then throws the ones that failed", async () => {
    killLiveServers(); // servers earlier tests left to their fakes
    const stubborn = fakeWorld();
    stubborn.deps.killTree = () => {
      throw new Error("access denied");
    };
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4113 },
      stubborn.deps,
    );
    const running = fakeWorld();
    await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4114 },
      running.deps,
    );
    expect(() => killLiveServers()).toThrow(
      expect.objectContaining({ message: "1 kill(s) failed", live: 2 }),
    );
    expect(running.state.alive).toBe(false);
    expect(() => killLiveServers()).toThrow(expect.objectContaining({ live: 1 }));
    stubborn.exit(1);
    await server.exited;
    expect(killLiveServers()).toBe(0);
  });

  it("names a kill that failed in an unclean stop", async () => {
    const world = fakeWorld();
    world.deps.killTree = () => {
      throw new Error("taskkill ended with 1");
    };
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4115 },
      world.deps,
    );
    await expect(server.stopUnclean()).rejects.toMatchObject({
      reason: "stop-unclean",
      cause: { message: "taskkill ended with 1" },
    });
    world.exit(1);
    await server.exited;
  });

  it("rejects a natural server exit reported while the supervisor disconnects", async () => {
    const world = fakeWorld();
    const child = Object.assign(world.child, {
      connected: true,
      disconnect: () => {
        world.state.alive = false;
        child.emit("message", { kind: "exit", value: { code: 0, signal: null } });
        child.emit("disconnect");
        child.emit("exit", null, "SIGKILL");
      },
    });
    world.deps.launch = (args, options) => {
      const run = launchNode(args, options, { platform: "linux", launch: () => child });
      child.emit("message", { kind: "started", value: child.pid });
      return run;
    };
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4116 },
      world.deps,
    );
    await expect(server.stopUnclean()).rejects.toMatchObject({ reason: "stop-unclean" });
  });

  it.each([undefined, 0, false])("needs positive termination evidence for %s", async (ack) => {
    const world = fakeWorld();
    world.deps.killTree = () => {
      world.exit(1);
      return ack;
    };
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4116 },
      world.deps,
    );
    await expect(server.stopUnclean()).rejects.toMatchObject({ reason: "stop-unclean" });
  });

  it("rejects an unclean stop for a server that already exited without killing a reused process id", async () => {
    const world = fakeWorld();
    const kills = [];
    world.deps.killTree = (pid) => kills.push(pid);
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4116 },
      world.deps,
    );
    world.exit(1);
    await server.exited;
    await expect(server.stopUnclean()).rejects.toMatchObject({ reason: "stop-unclean" });
    expect(kills).toEqual([]);
  });

  it("spawns no server once the run is ending, also when it ends during the port check", async () => {
    const world = fakeWorld();
    // The interrupt lands while the start awaits its port check, the last await before the spawn.
    world.deps.portFree = async () => {
      refuseNewServers();
      return true;
    };
    try {
      await expect(
        startKeiko(
          { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4111 },
          world.deps,
        ),
      ).rejects.toMatchObject({ reason: "start", message: expect.stringContaining("ending") });
      expect(world.state.started).toBe(false);
    } finally {
      refuseNewServers(false);
    }
  });

  it("refuses a port another process holds, before anything is spawned", async () => {
    const world = fakeWorld();
    world.deps.portFree = () => false;
    await expect(
      startKeiko(
        { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4109 },
        world.deps,
      ),
    ).rejects.toMatchObject({ reason: "port-left" });
    expect(world.state.started).toBe(false);
  });

  it("does not take a health answer as the start when its own process is gone", async () => {
    const world = fakeWorld();
    world.deps.alive = () => false;
    await expect(
      startKeiko(
        { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4110 },
        world.deps,
      ),
    ).rejects.toMatchObject({ reason: "start" });
  });

  it("is a start failure when no process came up", async () => {
    const world = fakeWorld();
    world.child.pid = undefined;
    await expect(
      startKeiko(
        { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4104 },
        world.deps,
      ),
    ).rejects.toMatchObject({ reason: "start" });
  });

  it("kills a server that ignores the shutdown request and reports the clean stop as failed", async () => {
    const world = fakeWorld();
    const server = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4105 },
      world.deps,
    );
    await expect(server.stopClean(1_000)).rejects.toMatchObject({ reason: "stop-clean" });
    expect(world.state.alive).toBe(false);
  });

  it("reports a process that survives the kill, and a port that stays taken", async () => {
    const stubborn = fakeWorld({ killable: false });
    const first = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4106 },
      stubborn.deps,
    );
    await expect(first.stopUnclean()).rejects.toMatchObject({ reason: "stop-unclean" });
    const taken = fakeWorld({ portFreeAfterExit: false });
    const second = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4107 },
      taken.deps,
    );
    await expect(second.stopUnclean()).rejects.toMatchObject({ reason: "port-left" });
    const lingering = fakeWorld();
    const third = await startKeiko(
      { artifact: { bin: "/k" }, sandbox: sandboxFor(tempRoot()), port: 4108 },
      lingering.deps,
    );
    lingering.deps.alive = () => true;
    const stopping = third.stopClean();
    lingering.child.emit("exit", 0, null);
    await expect(stopping).rejects.toMatchObject({ reason: "process-left" });
  });
});

function completedInstall({ code = 0, signal = null, error, stdout = "" } = {}) {
  return {
    child: { stdout: Readable.from([Buffer.from(stdout)]), stderr: null },
    exited: Promise.resolve({ code, signal, error }),
  };
}

function pendingInstall() {
  const { promise: exited, resolve } = Promise.withResolvers();
  return {
    child: { stdout: null, stderr: null },
    exited,
    terminate: vi.fn(() => resolve({ code: null, signal: "SIGKILL" })),
  };
}

describe("prepare", () => {
  it("reads a version, a package file and the checkout", () => {
    expect(parseTarget("1.7.2")).toEqual({ from: "npm", source: "1.7.2", label: "1.7.2" });
    expect(parseTarget("checkout")).toEqual({
      from: "checkout",
      source: undefined,
      label: "checkout",
    });
    expect(parseTarget("pkg/Keiko.TGZ")).toMatchObject({
      from: "tarball",
      source: resolve("pkg/Keiko.TGZ"),
      label: expect.stringMatching(/^tarball-keiko-[0-9a-f]{12}$/u),
    });
    // Two package files never share an install folder, even with the same file name.
    expect(parseTarget("a/keiko 1.8.tgz").label).not.toBe(parseTarget("b/keiko 1.8.tgz").label);
    expect(parseTarget("a/keiko 1.8.tgz").label).toMatch(/^tarball-keiko-1\.8-[0-9a-f]{12}$/u);
    // Every label makes valid sandbox labels, also for the longest scenario.
    for (const file of ["C:/x/Keiko.tgz", `/x/${"Very-Long_Build.Name".repeat(6)}.tgz`]) {
      const { label } = parseTarget(file);
      expect(() => sandboxLayout(tempRoot(), `${label}-unclean`)).not.toThrow();
    }
    for (const value of [
      "",
      "latest",
      "1.7",
      "../x",
      undefined,
      "1.8.0-RC.1",
      `1.8.0-${"a".repeat(60)}`,
    ])
      expect(() => parseTarget(value)).toThrow(BenchError);
  });

  const bin = resolve("/k/bin/keiko.js");
  const record = {
    schemaVersion: 1,
    from: "npm",
    productVersion: "1.7.2",
    bin,
    installDir: resolve("/k"),
  };
  const yes = () => true;

  it("accepts a complete record of the requested version", () => {
    expect(validateArtifactRecord(record, parseTarget("1.7.2"), yes)).toEqual({
      from: "npm",
      productVersion: "1.7.2",
      bin,
      installDir: resolve("/k"),
    });
  });

  it.each([
    ["another schema", { ...record, schemaVersion: 2 }],
    ["no record", null],
    ["another source", { ...record, from: "checkout" }],
    ["an unknown source", { ...record, from: "git" }],
    ["another version", { ...record, productVersion: "1.7.3" }],
    ["no exact version", { ...record, productVersion: "1.7" }],
    ["a relative CLI", { ...record, bin: "bin/keiko.js" }],
    ["no CLI field", { ...record, bin: "" }],
  ])("refuses %s", (_name, candidate) => {
    expect(() => validateArtifactRecord(candidate, parseTarget("1.7.2"), yes)).toThrow(
      expect.objectContaining({ reason: "artifact-record" }),
    );
  });

  it("refuses a CLI that is not on disk", () => {
    expect(() => validateArtifactRecord(record, parseTarget("1.7.2"), () => false)).toThrow(
      expect.objectContaining({ reason: "artifact-record" }),
    );
  });

  it("lets the event loop run while the install is still in progress", async () => {
    const out = tempRoot();
    const writeRecord = () => writeFileSync(join(out, "artifact.json"), JSON.stringify(record));
    const { promise: exited, resolve: finish } = Promise.withResolvers();
    const pending = prepareKeiko(
      { target: parseTarget("1.7.2"), out },
      {
        exists: yes,
        identify: () => ({}),
        writeLog: () => undefined,
        start: () => ({
          child: { stdout: null, stderr: null },
          exited,
          terminate: () => finish({ code: null, signal: "SIGKILL" }),
        }),
      },
    );
    let finished = false;
    const observed = Promise.resolve(pending).then((result) => {
      finished = true;
      return result;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    writeRecord();
    finish({ code: 0, signal: null });
    await expect(observed).resolves.toMatchObject({ reused: false, productVersion: "1.7.2" });
  });

  it("reuses an installed published version and installs a checkout fresh", async () => {
    const out = tempRoot();
    writeFileSync(join(out, "artifact.json"), JSON.stringify(record));
    const calls = [];
    const start = (...args) => {
      calls.push(args);
      return completedInstall({ stdout: "ok" });
    };
    const logs = [];
    const writeLog = (file, text) => logs.push([file, text]);
    const identify = (target) => ({ from: target.from, id: "fake" });
    const deps = { start, exists: yes, writeLog, root: builtCheckout(), identify };
    const reused = await prepareKeiko({ target: parseTarget("1.7.2"), out }, deps);
    expect(reused).toMatchObject({ reused: true, build: { from: "npm", id: "fake" } });
    expect(calls).toHaveLength(0);
    writeFileSync(join(out, "artifact.json"), JSON.stringify({ ...record, from: "checkout" }));
    const fresh = await prepareKeiko({ target: parseTarget("checkout"), out }, deps);
    expect(fresh).toMatchObject({ reused: false, build: { from: "checkout", id: "fake" } });
    expect(calls[0][0]).toEqual(
      expect.arrayContaining(["--out", resolve(out), "--from", "checkout"]),
    );
    expect(calls[0][1].stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(logs[0]).toEqual([`${resolve(out)}.prepare.log`, "ok"]);
  });

  it("installs a published version again when the record there is broken, and fails on a failed install", async () => {
    const out = tempRoot();
    writeFileSync(join(out, "artifact.json"), "{}");
    const prepare = (start) =>
      prepareKeiko(
        { target: parseTarget("1.6.0"), out },
        {
          start,
          exists: existsSync,
          writeLog: () => undefined,
          identify: () => ({}),
        },
      );
    await expect(prepare(() => completedInstall({ code: 1 }))).rejects.toMatchObject({
      reason: "prepare",
      message: "preparing 1.6.0 failed (exit 1)",
    });
    const cause = new Error("could not execute the installer");
    const killed = () => completedInstall({ code: null, signal: "SIGTERM", error: cause });
    await expect(prepare(killed)).rejects.toMatchObject({
      message: "preparing 1.6.0 failed (signal SIGTERM)",
      cause,
    });
  });

  it("ends the installer when its existing time limit expires", async () => {
    vi.useFakeTimers();
    try {
      const job = pendingInstall();
      const pending = prepareKeiko(
        { target: parseTarget("1.6.0"), out: tempRoot() },
        {
          start: () => job,
          writeLog: () => undefined,
        },
      );
      const failure = expect(pending).rejects.toMatchObject({
        reason: "prepare",
        cause: { message: "the installer timed out" },
      });
      await vi.advanceTimersByTimeAsync(1_799_999);
      expect(job.terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(job.terminate).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends an installer that exceeds the existing output bound", async () => {
    const job = pendingInstall();
    const out = new PassThrough();
    job.child.stdout = out;
    const writeLog = vi.fn();
    const pending = prepareKeiko(
      { target: parseTarget("1.6.0"), out: tempRoot() },
      {
        start: () => job,
        writeLog,
      },
    );
    out.end(Buffer.alloc(1024 * 1024 + 1, "x"));
    await expect(pending).rejects.toMatchObject({
      reason: "prepare",
      cause: { message: "the installer output exceeded 1 MiB" },
    });
    expect(job.terminate).toHaveBeenCalledOnce();
    expect(writeLog.mock.calls[0][1]).toHaveLength(1024 * 1024);
  });

  it("waits for the owned installer to exit when an output stream fails", async () => {
    const installer = Promise.withResolvers();
    const stopping = Promise.withResolvers();
    const stdout = new PassThrough();
    const writeLog = vi.fn();
    const fault = new Error("install pipe failed");
    const prepare = prepareKeiko(
      { target: parseTarget("1.6.0"), out: tempRoot() },
      {
        start: () => ({
          child: { stdout, stderr: null },
          exited: installer.promise,
          terminate: stopping.resolve,
        }),
        writeLog,
      },
    );
    let settled = false;
    const outcome = prepare.catch((error) => {
      settled = true;
      return error;
    });
    stdout.destroy(fault);
    await stopping.promise;
    try {
      await nextTurn();
      expect(settled).toBe(false);
    } finally {
      installer.resolve({ code: null, signal: "SIGKILL" });
    }
    await expect(outcome).resolves.toMatchObject({ reason: "prepare", cause: fault });
  });

  it("reports a termination error when the installer never exits during cleanup", async () => {
    vi.useFakeTimers();
    try {
      const controller = new globalThis.AbortController();
      const interrupted = new Error("interrupted");
      const denied = new Error("permission denied");
      const installer = Promise.withResolvers();
      const terminate = vi.fn(() => {
        throw denied;
      });
      const prepare = prepareKeiko(
        { target: parseTarget("1.6.0"), out: tempRoot(), signal: controller.signal },
        {
          start: () => ({
            child: { stdout: null, stderr: null },
            exited: installer.promise,
            terminate,
          }),
          writeLog: () => undefined,
        },
      );
      const failure = expect(prepare).rejects.toMatchObject({
        reason: "prepare",
        message: "the installer stayed running after termination was requested",
        cause: { errors: [interrupted, denied] },
      });
      controller.abort(interrupted);
      await vi.advanceTimersByTimeAsync(30_000);
      await failure;
      expect(terminate).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the owned installer when its caller is interrupted", async () => {
    const job = pendingInstall();
    const controller = new globalThis.AbortController();
    const reason = new Error("interrupted");
    const pending = prepareKeiko(
      { target: parseTarget("1.6.0"), out: tempRoot(), signal: controller.signal },
      { start: () => job, writeLog: () => undefined },
    );
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(job.terminate).toHaveBeenCalledOnce();
  });

  it("refuses a checkout with a stale build before installing anything", async () => {
    const calls = [];
    const root = builtCheckout();
    checkoutFile(root, "packages/keiko-server/src/index.ts", day(3));
    await expect(
      prepareKeiko(
        { target: parseTarget("checkout"), out: tempRoot() },
        {
          start: (...args) => calls.push(args),
          exists: yes,
          writeLog: () => undefined,
          root,
          identify: () => ({}),
        },
      ),
    ).rejects.toMatchObject({
      reason: "prepare",
      message: `the checkout's dist/cli/index.js is older than packages/keiko-server/src/index.ts: ${BUILD_ALL}`,
    });
    expect(calls).toHaveLength(0);
  });

  it("names a missing build output", () => {
    const root = builtCheckout();
    for (const output of ["dist/ui/csp-hashes.json", "dist/ui/static/index.html"]) {
      rmSync(join(root, output));
      expect(checkoutBuildProblem(root)).toBe(
        `the checkout has no ${output}: run npm run build:ui`,
      );
    }
    for (const output of ["packages/keiko-server/dist/index.js", "dist/cli/index.js"]) {
      rmSync(join(root, output));
      expect(checkoutBuildProblem(root)).toBe(`the checkout has no ${output}: ${BUILD_ALL}`);
    }
    rmSync(join(root, "node_modules/.package-lock.json"));
    expect(checkoutBuildProblem(root)).toMatch(
      /^the checkout has no node_modules\/\.package-lock\.json: run npm install, /u,
    );
  });

  it("refuses server and CLI code older than its sources, also beside a fresh UI build", () => {
    const pulled = [
      ["packages/keiko-server/src/deep/route.ts", "packages/keiko-server/dist/index.js"],
      ["src/cli/index.ts", "dist/cli/index.js"],
    ];
    for (const [source, output] of pulled) {
      // `git pull` wrote the source, then only `npm run build:ui` ran.
      const root = builtCheckout();
      checkoutFile(root, source, day(3));
      for (const ui of ["dist/ui/static/index.html", "dist/ui/csp-hashes.json"])
        checkoutFile(root, ui, day(4));
      expect(checkoutBuildProblem(root)).toBe(
        `the checkout's dist/cli/index.js is older than ${source}: ${BUILD_ALL}`,
      );
      // Building everything but the one output that holds the source is not enough.
      const [, ...builds] = checkoutBuildSteps(root);
      const outputs = builds.flatMap((step) => step.outputs);
      for (const other of outputs) if (other !== output) checkoutFile(root, other, day(4));
      expect(checkoutBuildProblem(root)).toBe(
        `the checkout's ${output} is older than ${source}: ${BUILD_ALL}`,
      );
      checkoutFile(root, output, day(4));
      expect(checkoutBuildProblem(root)).toBeUndefined();
    }
  });

  it("refuses a UI build older than its own sources or than the packages it bundles", () => {
    const root = builtCheckout();
    checkoutFile(root, "packages/keiko-ui/src/deep/app.tsx", day(3));
    expect(checkoutBuildProblem(root)).toBe(
      "the checkout's dist/ui/static/index.html is older than packages/keiko-ui/src/deep/app.tsx: run npm run build:ui",
    );
    checkoutFile(root, "dist/ui/static/index.html", day(4));
    expect(checkoutBuildProblem(root)).toBe(
      "the checkout's dist/ui/csp-hashes.json is older than dist/ui/static/index.html: run npm run build:ui",
    );
    checkoutFile(root, "dist/ui/csp-hashes.json", day(4));
    expect(checkoutBuildProblem(root)).toBeUndefined();
    // Building the packages after the UI is too late: the UI holds their earlier build.
    checkoutFile(root, "packages/keiko-contracts/dist/index.js", day(5));
    expect(checkoutBuildProblem(root)).toBe(
      "the checkout's dist/ui/static/index.html is older than packages/keiko-contracts/dist/index.js: run npm run build:ui",
    );
  });

  it("refuses a UI build that ended between its pages and their hashes, with no source changed", () => {
    const root = builtCheckout();
    // The build replaces the pages first and writes their hashes last.
    checkoutFile(root, "dist/ui/static/index.html", day(3));
    expect(checkoutBuildProblem(root)).toBe(
      "the checkout's dist/ui/csp-hashes.json is older than dist/ui/static/index.html: run npm run build:ui",
    );
  });

  it("refuses a fresh UI build that bundled an old build of a package only the UI uses", () => {
    const root = builtCheckout();
    checkoutFile(root, "packages/keiko-editor/src/index.ts", day(3));
    for (const ui of ["dist/ui/static/index.html", "dist/ui/csp-hashes.json"])
      checkoutFile(root, ui, day(4));
    expect(checkoutBuildProblem(root)).toBe(
      `the checkout's dist/cli/index.js is older than packages/keiko-editor/src/index.ts: ${BUILD_ALL}`,
    );
  });

  it("refuses a build made before the packages were installed", () => {
    const root = builtCheckout();
    checkoutFile(root, "node_modules/.package-lock.json", day(3));
    expect(checkoutBuildProblem(root)).toBe(
      `the checkout's dist/cli/index.js is older than node_modules/.package-lock.json: ${BUILD_ALL}`,
    );
  });

  it("compares every input of every step, and a build as old as its source is current", () => {
    const root = builtCheckout();
    for (const { outputs, inputs, command } of checkoutBuildSteps(root)) {
      for (const input of inputs) {
        utimesSync(join(root, input), day(3), day(3));
        const problem = checkoutBuildProblem(root);
        expect(problem).toContain(` is older than ${input}: run npm `);
        utimesSync(join(root, input), day(2), day(2));
        expect(checkoutBuildProblem(root)).toBeUndefined();
      }
      for (const output of outputs) {
        utimesSync(join(root, output), day(0), day(0));
        expect(checkoutBuildProblem(root)).toMatch(
          new RegExp(`^the checkout's ${output} is older than .*: run ${command}$`, "u"),
        );
        utimesSync(join(root, output), day(2), day(2));
      }
    }
  });

  it("sees a source that was only deleted: its folder is newer than the build", () => {
    const root = builtCheckout();
    const page = "packages/keiko-ui/src/app/old/page.tsx";
    checkoutFile(root, page, day(1));
    expect(checkoutBuildProblem(root)).toBeUndefined();
    rmSync(join(root, page));
    expect(checkoutBuildProblem(root)).toMatch(
      /is older than packages\/keiko-ui\/src\/app\/old: run npm run build:ui$/u,
    );
  });

  it("names a build input that is gone instead of skipping it", () => {
    const root = builtCheckout();
    rmSync(join(root, "tsconfig.base.json"));
    expect(checkoutBuildProblem(root)).toBe(
      "the checkout has no tsconfig.base.json, which its build needs",
    );
  });

  /** `script` and every script it imports, directly or through another, as paths from the root. */
  function importedScripts(script, found = new Set()) {
    if (found.has(script)) return found;
    found.add(script);
    const text = readFileSync(join(REPO_ROOT, script), "utf8");
    for (const [, specifier] of text.matchAll(/\bfrom "(\.[^"]+)"/gu))
      importedScripts(posix.join(posix.dirname(script), specifier), found);
    return found;
  }

  it("covers what this repository really packs and builds from", () => {
    const manifest = (path) => JSON.parse(readFileSync(join(REPO_ROOT, path), "utf8"));
    const rootManifest = manifest("package.json");
    const steps = checkoutBuildSteps(REPO_ROOT);
    const [install, build, ui] = steps;
    const all = steps.flatMap((step) => step.inputs);
    const built = new Set(steps.flatMap((step) => step.outputs));
    const sources = all.filter((input) => !built.has(input));
    expect(sources.filter((input) => !existsSync(join(REPO_ROOT, input)))).toEqual([]);
    // The CLI and the module entry that the package publishes.
    expect(build.outputs).toEqual(
      expect.arrayContaining([
        rootManifest.bin.keiko,
        rootManifest.exports["."].import.replace("./", ""),
      ]),
    );
    // Every bundled package and every workspace package of the UI: its sources, and its own build.
    const uiPackages = Object.keys(manifest("packages/keiko-ui/package.json").dependencies);
    const shipped = [...rootManifest.bundleDependencies, ...uiPackages]
      .filter((name) => name.startsWith("@oscharko-dev/"))
      .map((name) => name.replace("@oscharko-dev/", "packages/"));
    expect(shipped).toEqual(
      expect.arrayContaining(["packages/keiko-server", "packages/keiko-editor"]),
    );
    for (const folder of shipped) {
      for (const input of ["src", "package.json", "tsconfig.json"])
        expect(build.inputs).toContain(`${folder}/${input}`);
      expect(build.outputs).toContain(`${folder}/dist/index.js`);
      expect(ui.inputs).toContain(`${folder}/dist/index.js`);
    }
    // The configuration and the scripts each step reads beside the packages.
    const uiScripts = [...importedScripts("scripts/build-ui.mjs")];
    expect(uiScripts).toContain("scripts/lib/ui-static-root-boundary.mjs");
    expect([...importedScripts("scripts/build-packages.mjs")]).toEqual([
      "scripts/build-packages.mjs",
    ]);
    expect(install.inputs).toEqual(["package-lock.json"]);
    expect(build.inputs).toEqual(
      expect.arrayContaining([
        "node_modules/.package-lock.json",
        "package.json",
        "scripts/build-packages.mjs",
        "src",
        ...["base", "build", "packages"].map((name) => `tsconfig.${name}.json`),
        "tsconfig.json",
      ]),
    );
    expect(ui.inputs).toEqual(
      expect.arrayContaining([
        "node_modules/.package-lock.json",
        "design-system",
        ...uiScripts,
        ...[
          "src",
          "public",
          "package.json",
          "tsconfig.json",
          "tsconfig.build.json",
          "next.config.mjs",
          "postcss.config.mjs",
          "design-tokens.mjs",
        ].map((name) => `packages/keiko-ui/${name}`),
      ]),
    );
  });

  it("names a package file that cannot be read as a failed install", async () => {
    const target = parseTarget(join(tempRoot(), "missing.tgz"));
    await expect(prepareKeiko({ target, out: tempRoot() })).rejects.toThrow(
      expect.objectContaining({
        reason: "prepare",
        message: "the package file cannot be read",
        cause: expect.objectContaining({ code: "ENOENT" }),
      }),
    );
  });

  it("names a build by its version, its file digest or its commit", () => {
    expect(buildIdentity(parseTarget("1.6.0"))).toEqual({ from: "npm", version: "1.6.0" });
    const tarball = join(tempRoot(), "keiko-1.7.2.tgz");
    writeFileSync(tarball, "package bytes");
    expect(buildIdentity({ from: "tarball", source: tarball })).toEqual({
      from: "tarball",
      sha256: createHash("sha256").update("package bytes").digest("hex"),
    });
    const git = (answers) => (args) => answers[args[0]];
    expect(
      buildIdentity(parseTarget("checkout"), { git: git({ "rev-parse": "abc", status: "" }) }),
    ).toEqual({
      from: "checkout",
      commit: "abc",
      dirty: false,
    });
    expect(
      buildIdentity(parseTarget("checkout"), {
        git: git({ "rev-parse": "abc", status: " M a.ts" }),
      }),
    ).toMatchObject({ dirty: true });
  });
});

describe("bench errors", () => {
  it("keeps declared reasons and maps everything else to internal", () => {
    expect(new BenchError("start", "x").reason).toBe("start");
    expect(new BenchError("made-up", "x").reason).toBe("internal");
    expect(benchFailureReason(new BenchError("seed", "x"))).toBe("seed");
    expect(benchFailureReason(new Error("x"))).toBe("internal");
    expect(BENCH_FAILURE_REASONS).toContain("negative-control");
  });
});
