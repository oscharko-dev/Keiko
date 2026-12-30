// Unit tests for the upgrade lab's model mock front, browser pairing, result file and real-folder
// guard (scripts/testing/upgrade-lab/session, #4956). The model mock test starts the e2e mock as a
// child process on a free loopback port; nothing leaves loopback, and no browser is launched.
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { URL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  allowedRequestUrl,
  openPairedBrowser,
  pairingUrl,
} from "../testing/upgrade-lab/session/browser.mjs";
import {
  CHAT_MODEL_ID,
  READINESS_TOOL,
  frontAnswer,
  killMockProcesses,
  startModelMock,
} from "../testing/upgrade-lab/session/model-mock.mjs";
import {
  listingDigest,
  realFolderHolding,
  realKeikoFolders,
} from "../testing/upgrade-lab/session/real-folders.mjs";
import {
  canonicalJson,
  claimLabOutput,
  exitCodeFor,
  labSourceDigest,
  lockLabOutput,
  recordJson,
  resetLabFolder,
  verdictDigest,
  writeLabResult,
} from "../testing/upgrade-lab/session/result-file.mjs";

const roots = [];
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "upgrade-lab-support-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const probe = (extra = {}) =>
  JSON.stringify({
    tools: [{ type: "function", function: { name: READINESS_TOOL } }],
    messages: [{ role: "user", content: "x" }],
    ...extra,
  });

describe("frontAnswer", () => {
  it("lists the chat and embedding models for discovery", () => {
    const answer = frontAnswer("GET", "/v1/models", "");
    expect(answer.kind).toBe("json");
    expect(answer.body.data.map((model) => model.id)).toContain(CHAT_MODEL_ID);
  });

  it("answers the tool-calling probe with its tool call, buffered or streamed", () => {
    expect(frontAnswer("POST", "/v1/chat/completions", probe())).toEqual({
      kind: "tool-call",
      stream: false,
    });
    expect(frontAnswer("POST", "/v1/chat/completions", probe({ stream: true }))).toEqual({
      kind: "tool-call",
      stream: true,
    });
  });

  it("leaves the continuation after the tool result, ordinary chat and other routes to the mock", () => {
    const continuation = probe({
      messages: [{ role: "user" }, { role: "assistant" }, { role: "tool", content: "ok" }],
    });
    expect(frontAnswer("POST", "/v1/chat/completions", continuation)).toBeUndefined();
    expect(
      frontAnswer("POST", "/v1/chat/completions", JSON.stringify({ messages: [] })),
    ).toBeUndefined();
    expect(frontAnswer("POST", "/v1/embeddings", "{}")).toBeUndefined();
    expect(frontAnswer("DELETE", "/v1/models", "")).toBeUndefined();
  });

  it("treats hostile bodies as ordinary chat", () => {
    for (const body of [
      "",
      "not json",
      "[1,2]",
      "null",
      JSON.stringify({ tools: "x" }),
      JSON.stringify({ tools: [null] }),
    ]) {
      expect(frontAnswer("POST", "/v1/chat/completions", body)).toBeUndefined();
    }
    expect(
      frontAnswer(
        "POST",
        "/v1/chat/completions",
        JSON.stringify({ tools: [{ function: { name: READINESS_TOOL } }], messages: "x" }),
      ),
    ).toEqual({
      kind: "tool-call",
      stream: false,
    });
  });
});

describe("startModelMock", () => {
  it("serves discovery and the probe itself, forwards chat to the mock and counts chat requests", async () => {
    const mock = await startModelMock({ token: "lab-token", marker: "LAB_MARKER" });
    const auth = { authorization: "Bearer lab-token" };
    try {
      // A request without the seeded token, or with another one, is refused and not counted.
      for (const headers of [{}, { authorization: "Bearer other" }]) {
        const refused = await globalThis.fetch(`${mock.baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: probe(),
        });
        expect(refused.status).toBe(401);
        await refused.text();
      }
      expect(mock.chatRequests()).toBe(0);
      const models = await globalThis
        .fetch(`${mock.baseUrl}/models`, { headers: auth })
        .then((response) => response.json());
      expect(models.data[0].id).toBe(CHAT_MODEL_ID);
      const buffered = await globalThis
        .fetch(`${mock.baseUrl}/chat/completions`, { method: "POST", headers: auth, body: probe() })
        .then((response) => response.json());
      expect(buffered.choices[0].message.tool_calls[0].function).toEqual({
        name: READINESS_TOOL,
        arguments: '{"status":"ok"}',
      });
      const streamed = await globalThis
        .fetch(`${mock.baseUrl}/chat/completions`, {
          method: "POST",
          headers: auth,
          body: probe({ stream: true }),
        })
        .then((response) => response.text());
      expect(streamed).toContain('"finish_reason":"tool_calls"');
      expect(streamed.trimEnd().endsWith("data: [DONE]")).toBe(true);
      for (const content of ["ping", "context: LAB_MARKER"]) {
        const chat = await globalThis.fetch(`${mock.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...auth },
          body: JSON.stringify({ model: CHAT_MODEL_ID, messages: [{ role: "user", content }] }),
        });
        expect(chat.status).toBe(200);
        await chat.text();
      }
      expect(mock.chatRequests()).toBe(4);
      // Only the two probes offered the readiness tool; the ordinary chats are no readiness check.
      expect(mock.readinessRequests()).toBe(2);
      // Only the chat whose body held the marker carried it.
      expect(mock.markedRequests()).toBe(1);
      expect(mock.alive()).toBe(true);
    } finally {
      await mock.stop();
    }
    expect(mock.alive()).toBe(false);
  }, 60_000);

  it("stops its mock process and is a start failure when the front's port is taken", async () => {
    const { createServer } = await import("node:net");
    const holder = createServer();
    await new Promise((resolveListen) => holder.listen(0, "127.0.0.1", resolveListen));
    const events = [];
    const spawn = () => {
      const child = new EventEmitter();
      child.kill = () => {
        events.push("killed");
        globalThis.queueMicrotask(() => {
          events.push("exited");
          child.emit("exit", null, "SIGTERM");
        });
      };
      return child;
    };
    try {
      await expect(
        startModelMock({
          port: holder.address().port,
          spawn,
          reservePort: async () => 9,
          fetchImpl: async () => ({ ok: true, body: null }),
        }),
      ).rejects.toMatchObject({ reason: "start" });
      // The start waits for the mock's exit before it fails, so no mock outlives it.
      expect(events).toEqual(["killed", "exited"]);
      expect(killMockProcesses()).toBe(0);
    } finally {
      await new Promise((resolveClose) => holder.close(resolveClose));
    }
  });

  it("is a start failure when the mock process dies at once", async () => {
    const spawn = () => {
      const child = new EventEmitter();
      child.kill = () => undefined;
      globalThis.queueMicrotask(() => child.emit("exit", 1));
      return child;
    };
    await expect(
      startModelMock({
        spawn,
        reservePort: async () => 9,
        fetchImpl: async () => {
          throw new Error("refused");
        },
      }),
    ).rejects.toMatchObject({ reason: "start" });
  });

  it("counts time spent waiting for mock health and caps the last request at the deadline", async () => {
    let elapsed = 0;
    const timeouts = [];
    const child = new EventEmitter();
    child.kill = vi.fn(() => child.emit("exit", null, "SIGTERM"));
    const signal = new globalThis.AbortController().signal;
    const timeout = vi.spyOn(globalThis.AbortSignal, "timeout").mockImplementation((ms) => {
      timeouts.push(ms);
      return signal;
    });
    try {
      const start = await startModelMock({
        spawn: () => child,
        reservePort: async () => 0,
        now: () => elapsed,
        pause: async (ms) => {
          elapsed += ms;
        },
        fetchImpl: async () => {
          elapsed += timeouts.at(-1) ?? 5_000;
          // A health response arriving at the deadline must not make the mock ready.
          return { ok: elapsed >= 30_000, body: null };
        },
      }).catch((error) => error);
      if (typeof start.stop === "function") await start.stop();
      expect(start).toMatchObject({ reason: "start" });
      expect(timeouts).toEqual([5_000, 5_000, 5_000, 5_000, 5_000, 4_500]);
      expect(elapsed).toBe(30_000);
      expect(child.kill).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });

  it("rejects a malformed request target and still serves a valid authenticated request", async () => {
    const moduleUrl = new URL("../testing/upgrade-lab/session/model-mock.mjs", import.meta.url)
      .href;
    // Keep an unexpected unhandled rejection inside this isolated HTTP fixture.
    const program = `
      import { EventEmitter } from "node:events";
      import { get } from "node:http";
      import { startModelMock } from ${JSON.stringify(moduleUrl)};
      const child = new EventEmitter();
      child.kill = () => child.emit("exit", 0);
      const mock = await startModelMock({
        reservePort: async () => 0,
        spawn: () => child,
        fetchImpl: async () => ({ ok: true, body: null }),
        token: "fixture",
      });
      const status = (path) => new Promise((resolve, reject) => {
        get({ host: "127.0.0.1", port: mock.port, path, headers: { authorization: "Bearer fixture" } },
          (reply) => { reply.resume(); resolve(reply.statusCode); }).on("error", reject);
      });
      try {
        process.stdout.write(JSON.stringify([await status("//["), await status("/v1/models")]));
      } finally {
        await mock.stop();
      }
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--unhandled-rejections=strict", "--input-type=module", "--eval", program],
      { timeout: 5_000 },
    );
    expect(JSON.parse(stdout)).toEqual([400, 200]);
  });

  it("kills a mock process that is still starting when the run is interrupted", async () => {
    const kills = [];
    let child;
    const spawn = () => {
      child = new EventEmitter();
      child.kill = () => {
        kills.push("killed");
        globalThis.queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
      };
      return child;
    };
    let polls = 0;
    const starting = startModelMock({
      spawn,
      reservePort: async () => 9,
      fetchImpl: async () => {
        polls += 1;
        // The interrupt lands while the mock is still polled for readiness.
        if (polls === 1) expect(killMockProcesses()).toBe(1);
        throw new Error("refused");
      },
    });
    await expect(starting).rejects.toMatchObject({ reason: "start" });
    expect(kills[0]).toBe("killed");
    expect(killMockProcesses()).toBe(0);
  });
});

describe("browser", () => {
  it("lets only loopback, data and blob requests through", () => {
    for (const url of [
      "http://127.0.0.1:4000/x",
      "https://localhost/",
      "ws://127.0.0.1:1/s",
      "http://[::1]:3/",
      "data:text/plain,x",
      "blob:http://127.0.0.1/1",
    ]) {
      expect(allowedRequestUrl(url)).toBe(true);
    }
    for (const url of [
      "https://example.com/",
      "http://127.0.0.1.example.com/",
      "file:///etc/passwd",
      "ftp://127.0.0.1/",
      "not a url",
      "http://10.0.0.1/",
    ]) {
      expect(allowedRequestUrl(url)).toBe(false);
    }
  });

  it("builds the pairing address from the minted attestation", () => {
    const seen = [];
    const modules = {
      mint: (input) => {
        seen.push(input);
        return "attestation";
      },
      fragment: (attestation) => `#keiko-app-session=${attestation}`,
    };
    expect(pairingUrl({ origin: "http://127.0.0.1:5", secret: "s", issuedAtMs: 7, modules })).toBe(
      "http://127.0.0.1:5/#keiko-app-session=attestation",
    );
    expect(seen[0]).toMatchObject({ secret: "s", issuedAtMs: 7 });
    expect(seen[0].requestId).toMatch(/^upgrade-lab-/u);
  });

  const fakeModules = {
    mint: () => "attestation",
    fragment: (attestation) => `#keiko-app-session=${attestation}`,
  };

  function fakeChromium({ cookieAfterGoto, gotoError }) {
    const state = { routes: [], visited: [], closed: 0, cookie: undefined, launch: undefined };
    const page = {
      goto: async (url) => {
        state.visited.push(url);
        if (gotoError !== undefined) throw gotoError;
        if (cookieAfterGoto) state.cookie = `cookie-${String(state.visited.length)}`;
      },
    };
    const context = {
      route: async (pattern, handler) => state.routes.push([pattern, handler]),
      pages: () => [],
      newPage: async () => page,
      cookies: async () =>
        state.cookie === undefined
          ? []
          : [{ name: "keiko_coding_app_session", domain: "127.0.0.1", value: state.cookie }],
      browser: () => "browser",
      close: async () => {
        state.closed += 1;
      },
    };
    return {
      state,
      chromium: {
        launchPersistentContext: async (_profile, options) => {
          state.launch = options;
          return context;
        },
      },
      loadModules: async () => fakeModules,
    };
  }

  const routeRequest = (url) => {
    const result = {};
    return {
      route: {
        request: () => ({ url: () => url }),
        continue: () => (result.action = "continue"),
        abort: () => (result.action = "abort"),
      },
      result,
    };
  };

  it("is a pairing failure, with its cause, when the page does not load, and closes the browser", async () => {
    const gotoError = new Error("net::ERR_CONNECTION_REFUSED");
    const { state, chromium, loadModules } = fakeChromium({ cookieAfterGoto: true, gotoError });
    await expect(
      openPairedBrowser({
        origin: "http://127.0.0.1:4100",
        launcherSecret: "x".repeat(64),
        profileDir: tempRoot(),
        chromium,
        loadModules,
      }),
    ).rejects.toMatchObject({
      reason: "pairing",
      message: "the page did not load",
      cause: gotoError,
    });
    expect(state.closed).toBe(1);
  });

  it("pairs through the launcher attestation, blocks foreign requests and pairs again", async () => {
    const { state, chromium, loadModules } = fakeChromium({ cookieAfterGoto: true });
    const before = [];
    const session = await openPairedBrowser({
      origin: "http://127.0.0.1:4100",
      launcherSecret: "x".repeat(64),
      profileDir: tempRoot(),
      chromium,
      loadModules,
      proxyUrl: "http://127.0.0.1:9",
      beforeFirstNavigation: () => before.push(state.visited.length),
    });
    expect(session.pairedVia).toBe("launcher-attestation");
    // A service worker's or a WebSocket's request that leaves loopback meets the closed proxy.
    // The lab ends an interrupted run itself, with exit 2.
    expect(state.launch).toMatchObject({
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    expect(state.launch.proxy).toEqual({
      server: "http://127.0.0.1:9",
      bypass: "127.0.0.1,localhost,[::1]",
    });
    expect(before).toEqual([0]);
    expect(state.visited[0]).toMatch(/^http:\/\/127\.0\.0\.1:4100\/#/u);
    const foreign = routeRequest("https://example.com/x");
    state.routes[0][1](foreign.route);
    const local = routeRequest("http://127.0.0.1:4100/api/health");
    state.routes[0][1](local.route);
    expect([foreign.result.action, local.result.action, session.blockedRequests()]).toEqual([
      "abort",
      "continue",
      1,
    ]);
    expect(await session.pairAgain()).toBe("launcher-attestation");
    await session.close();
    expect(state.closed).toBe(1);
  });

  it("accepts an unpaired page only when pairing is optional, and closes the browser when it fails", async () => {
    const optional = fakeChromium({ cookieAfterGoto: false });
    const session = await openPairedBrowser({
      origin: "http://127.0.0.1:4101",
      launcherSecret: "y".repeat(64),
      profileDir: tempRoot(),
      chromium: optional.chromium,
      loadModules: optional.loadModules,
      pairingRequired: false,
      pairingTimeoutMs: 1,
    });
    expect(session.pairedVia).toBe("not-paired");
    expect(optional.state.launch.proxy).toBeUndefined();
    const required = fakeChromium({ cookieAfterGoto: false });
    await expect(
      openPairedBrowser({
        origin: "http://127.0.0.1:4102",
        launcherSecret: "z".repeat(64),
        profileDir: tempRoot(),
        chromium: required.chromium,
        loadModules: required.loadModules,
        pairingTimeoutMs: 1,
      }),
    ).rejects.toMatchObject({ reason: "pairing" });
    expect(required.state.closed).toBe(1);
  });

  it("closes the browser when its request filter cannot be set up", async () => {
    const { state, chromium, loadModules } = fakeChromium({ cookieAfterGoto: true });
    const launch = chromium.launchPersistentContext;
    chromium.launchPersistentContext = async (...args) => {
      const context = await launch(...args);
      context.route = async () => {
        throw new Error("Target page, context or browser has been closed");
      };
      return context;
    };
    await expect(
      openPairedBrowser({
        origin: "http://127.0.0.1:4103",
        launcherSecret: "w".repeat(64),
        profileDir: tempRoot(),
        chromium,
        loadModules,
      }),
    ).rejects.toThrow("has been closed");
    expect(state.closed).toBe(1);
  });

  it("is a browser failure when Chromium does not start", async () => {
    const chromium = {
      launchPersistentContext: async () => {
        throw new Error("no chromium");
      },
    };
    await expect(
      openPairedBrowser({
        origin: "http://127.0.0.1:1",
        launcherSecret: "s",
        profileDir: tempRoot(),
        chromium,
      }),
    ).rejects.toMatchObject({ reason: "browser" });
  });
});

describe("result file", () => {
  it("sorts keys and drops durations and the volatile section from the verdict", () => {
    expect(
      canonicalJson({ b: 1, a: [{ d: 2, durationMs: 9 }], volatile: { x: 1 }, c: undefined }),
    ).toBe('{"a":[{"d":2}],"b":1}');
    const left = { checks: [{ id: "a", status: "kept", durationMs: 1 }], volatile: { refused: 3 } };
    const right = {
      volatile: { refused: 0 },
      checks: [{ durationMs: 999, status: "kept", id: "a" }],
    };
    expect(verdictDigest(left)).toBe(verdictDigest(right));
    expect(verdictDigest({ ...left, verdictDigest: "old" })).toBe(verdictDigest(left));
    expect(verdictDigest({ checks: [{ id: "a", status: "lost" }] })).not.toBe(verdictDigest(left));
  });

  it("compares a record by every field, and sorts keys by code unit, not by locale", () => {
    // A record field may be called like a volatile key: it still counts when records are compared.
    expect(recordJson({ durationMs: 1, b: 2 })).toBe('{"b":2,"durationMs":1}');
    expect(recordJson({ durationMs: 1 })).not.toBe(recordJson({ durationMs: 2 }));
    expect(canonicalJson({ b: 1, B: 2, a: 3, Z: 4 })).toBe('{"B":2,"Z":4,"a":3,"b":1}');
  });

  it("maps a bench failure to 2, a failing status to 1, everything else to 0", () => {
    const checks = [{ status: "kept" }, { status: "not-applicable" }];
    expect(
      exitCodeFor({ benchFailure: { reason: "start" }, checks, failingStatuses: ["lost"] }),
    ).toBe(2);
    expect(
      exitCodeFor({
        benchFailure: null,
        checks: [...checks, { status: "lost" }],
        failingStatuses: ["lost"],
      }),
    ).toBe(1);
    expect(exitCodeFor({ benchFailure: undefined, checks, failingStatuses: ["lost"] })).toBe(0);
  });

  it("claims a new or own folder and refuses foreign content, links and the working directory", () => {
    const root = tempRoot();
    const out = claimLabOutput(join(root, "out"), "upgrade-lab");
    expect(claimLabOutput(out, "upgrade-lab")).toBe(out);
    const foreign = join(root, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "keep.txt"), "x");
    expect(() => claimLabOutput(foreign, "upgrade-lab")).toThrow(
      expect.objectContaining({ reason: "output-folder" }),
    );
    // A folder this bench owns is still refused while it holds the working directory.
    const inside = join(out, "work");
    mkdirSync(inside);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(inside);
    try {
      expect(() => claimLabOutput(out, "upgrade-lab")).toThrow(
        expect.objectContaining({
          reason: "output-folder",
          message: "refusing a root, the working directory or its parent",
        }),
      );
      expect(() => claimLabOutput(inside, "upgrade-lab")).toThrow(
        expect.objectContaining({ reason: "output-folder" }),
      );
    } finally {
      cwd.mockRestore();
    }
    rmSync(inside, { recursive: true });
    expect(claimLabOutput(out, "upgrade-lab")).toBe(out);
    expect(() => claimLabOutput(join(root, "x"), "Bad Name")).toThrow(TypeError);
    const link = join(root, "link");
    symlinkSync(out, link, "junction");
    expect(() => claimLabOutput(link, "upgrade-lab")).toThrow(
      expect.objectContaining({ reason: "output-folder" }),
    );
  });

  it("recognizes a complete output stamp published by a concurrent first claimant", () => {
    const out = join(tempRoot(), "out");
    const publishFirst = (path, body, options) => {
      writeFileSync(path, body);
      writeFileSync(path, body, options);
    };
    expect(claimLabOutput(out, "upgrade-lab", publishFirst)).toBe(out);
  });

  it("refuses a concurrent incomplete output stamp as an output-folder failure", () => {
    const out = join(tempRoot(), "out");
    const startFirst = (path, body, options) => {
      writeFileSync(path, "");
      writeFileSync(path, body, options);
    };
    expect(() => claimLabOutput(out, "upgrade-lab", startFirst)).toThrow(
      expect.objectContaining({ reason: "output-folder" }),
    );
    expect(readFileSync(join(out, ".keiko-lab-upgrade-lab-output"), "utf8")).toBe("");
  });

  it("marks an output folder as in use, refuses a running holder and takes over a stale mark", () => {
    const out = claimLabOutput(join(tempRoot(), "out"), "upgrade-lab");
    const mark = join(out, ".keiko-lab-upgrade-lab-running");
    const release = lockLabOutput(out, "upgrade-lab", { pid: 100, alive: () => true });
    const first = readdirSync(mark);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/^owner-100-/u);
    for (const pid of [100, 200]) {
      expect(() => lockLabOutput(out, "upgrade-lab", { pid, alive: () => true })).toThrow(
        expect.objectContaining({
          reason: "output-folder",
          message: "another lab run (process 100) uses this output folder",
        }),
      );
    }
    const taken = lockLabOutput(out, "upgrade-lab", { pid: 200, alive: () => false });
    expect(readdirSync(mark)[0]).toMatch(/^owner-200-/u);
    release();
    expect(existsSync(mark)).toBe(true);
    taken();
    const reacquired = lockLabOutput(out, "upgrade-lab", { pid: 200 });
    taken();
    expect(existsSync(mark)).toBe(true);
    reacquired();
    expect(existsSync(mark)).toBe(false);
  });

  it("recovers empty marks and marks released during a stale-owner check", () => {
    const out = claimLabOutput(join(tempRoot(), "out"), "upgrade-lab");
    const mark = join(out, ".keiko-lab-upgrade-lab-running");
    mkdirSync(mark);
    const release = lockLabOutput(out, "upgrade-lab", { pid: 100 });
    const successor = lockLabOutput(out, "upgrade-lab", {
      pid: 200,
      alive: () => {
        release();
        return false;
      },
    });
    expect(readdirSync(mark)[0]).toMatch(/^owner-200-/u);
    successor();
    expect(existsSync(mark)).toBe(false);
  });

  it("refuses malformed locks and preserves filesystem failures", () => {
    const out = claimLabOutput(join(tempRoot(), "out"), "upgrade-lab");
    const mark = join(out, ".keiko-lab-upgrade-lab-running");
    mkdirSync(mark);
    const badEntry = join(mark, "owner-9999999999-00000000-0000-0000-0000-000000000000");
    writeFileSync(badEntry, "");
    expect(() => lockLabOutput(out, "upgrade-lab")).toThrow(
      expect.objectContaining({ reason: "output-folder" }),
    );
    expect(existsSync(badEntry)).toBe(true);
    rmSync(mark, { recursive: true });
    expect(() =>
      lockLabOutput(out, "upgrade-lab", {
        rename: () => {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        },
      }),
    ).toThrow("denied");
    expect(readdirSync(out)).toEqual([".keiko-lab-upgrade-lab-output"]);
    expect(() => lockLabOutput(join(out, "missing", "deeper"), "upgrade-lab")).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
  });

  it("refuses an output lock opened exclusively before the first claimant writes its PID", () => {
    const out = claimLabOutput(join(tempRoot(), "out"), "upgrade-lab");
    const mark = join(out, ".keiko-lab-upgrade-lab-running");
    const first = openSync(mark, "wx");
    try {
      expect(() => lockLabOutput(out, "upgrade-lab", { pid: 200, alive: () => true })).toThrow(
        expect.objectContaining({ reason: "output-folder" }),
      );
      writeFileSync(first, "100\n");
      expect(readFileSync(mark, "utf8")).toBe("100\n");
    } finally {
      closeSync(first);
    }
  });

  it("does not expose a live successor to a third contender while clearing a stale output lock", () => {
    const out = claimLabOutput(join(tempRoot(), "out"), "upgrade-lab");
    lockLabOutput(out, "upgrade-lab", { pid: 100 });
    const contend = (pid) => lockLabOutput(out, "upgrade-lab", { pid, alive: () => true });
    let releaseFirst;
    let releaseThird;
    const third = vi.fn(() => {
      try {
        releaseThird = contend(400);
        return "admitted";
      } catch (error) {
        expect(error).toMatchObject({ reason: "output-folder" });
        return "refused";
      }
    });
    const second = () =>
      lockLabOutput(out, "upgrade-lab", {
        pid: 200,
        alive: (pid) => {
          expect(pid).toBe(100);
          releaseFirst = lockLabOutput(out, "upgrade-lab", { pid: 300, alive: () => false });
          return false;
        },
        rename: (from, to) => {
          try {
            renameSync(from, to);
          } finally {
            third();
          }
        },
      });
    try {
      expect(second).toThrow(expect.objectContaining({ reason: "output-folder" }));
      expect(releaseFirst).toBeTypeOf("function");
      expect(third).toHaveNthReturnedWith(1, "refused");
    } finally {
      releaseFirst?.();
      releaseThird?.();
    }
  });

  it("empties only a direct sub-folder of the claimed folder", () => {
    const out = claimLabOutput(join(tempRoot(), "out"), "upgrade-lab");
    const sub = resetLabFolder(out, "sandboxes");
    writeFileSync(join(sub, "old.txt"), "x");
    resetLabFolder(out, "sandboxes");
    expect(() => readFileSync(join(sub, "old.txt"))).toThrow();
    expect(() => resetLabFolder(out, "../escape")).toThrow(
      expect.objectContaining({ reason: "output-folder" }),
    );
    expect(() => resetLabFolder(out, "a/b")).toThrow(
      expect.objectContaining({ reason: "output-folder" }),
    );
  });

  it("writes result.json with its digest and the summary, and refuses undeclared statuses", () => {
    const out = claimLabOutput(join(tempRoot(), "out"), "upgrade-lab");
    const base = {
      outDir: out,
      bench: "upgrade-lab",
      labVersion: 1,
      statuses: ["kept", "lost"],
      failingStatuses: ["lost"],
    };
    const { exitCode, document } = writeLabResult({
      ...base,
      checks: [{ id: "a", status: "kept" }],
      body: { to: "x" },
      summary: (doc) => `digest ${doc.verdictDigest}`,
    });
    expect(exitCode).toBe(0);
    const written = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    expect(written).toEqual(document);
    expect(written.verdictDigest).toBe(verdictDigest(written));
    expect(readFileSync(join(out, "summary.md"), "utf8")).toBe(`digest ${written.verdictDigest}`);
    writeLabResult({ ...base, checks: [] });
    expect(readFileSync(join(out, "summary.md"), "utf8")).toBe("");
    expect(() => writeLabResult({ ...base, checks: [{ id: "a", status: "maybe" }] })).toThrow(
      expect.objectContaining({ reason: "internal" }),
    );
  });

  it("digests the lab source by names and contents, line endings aside", () => {
    const one = tempRoot();
    const two = tempRoot();
    for (const [root, text] of [
      [one, "a\r\nb"],
      [two, "a\nb"],
    ]) {
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, "sub", "f.mjs"), text);
    }
    expect(labSourceDigest(one)).toBe(labSourceDigest(two));
    writeFileSync(join(two, "sub", "g.mjs"), "");
    expect(labSourceDigest(one)).not.toBe(labSourceDigest(two));
  });

  it("ignores stray files beside the sources and fixtures", () => {
    const root = tempRoot();
    const fixtures = join(root, "fixtures");
    mkdirSync(fixtures);
    writeFileSync(join(root, "lab.mjs"), "lab");
    writeFileSync(join(fixtures, "input.md"), "fixture");
    const before = labSourceDigest(root);
    writeFileSync(join(root, ".DS_Store"), "metadata");
    writeFileSync(join(fixtures, ".DS_Store"), "metadata");
    expect(labSourceDigest(root)).toBe(before);
    writeFileSync(join(fixtures, "input.md"), "changed");
    expect(labSourceDigest(root)).not.toBe(before);
  });

  it("digests the shared sources outside the lab by their names relative to the base", () => {
    const base = tempRoot();
    const lab = join(base, "lab");
    mkdirSync(lab);
    writeFileSync(join(lab, "a.mjs"), "a");
    const shared = join(base, "shared.mjs");
    writeFileSync(shared, "one");
    const withShared = labSourceDigest(lab, { extras: [shared], base });
    expect(withShared).not.toBe(labSourceDigest(lab));
    writeFileSync(shared, "two");
    expect(labSourceDigest(lab, { extras: [shared], base })).not.toBe(withShared);
  });
});

describe("real Keiko folders", () => {
  it("names the data and program folders of every platform from the environment", () => {
    const folders = realKeikoFolders(
      { HOME: "/h", USERPROFILE: "/u", LOCALAPPDATA: "/l", APPDATA: "/r" },
      "win32",
    );
    expect(folders).toEqual(
      expect.arrayContaining([
        join("/u", ".keiko"),
        join("/u", ".keiko-standalone"),
        join("/l", "Keiko"),
        join("/l", "Programs", "Keiko"),
        join("/r", "Keiko"),
      ]),
    );
    expect(realKeikoFolders({ HOME: "/h" })).toContain(join("/h", ".keiko"));
    expect(realKeikoFolders({ HOME: "/h" }, "linux")).toContain(
      join("/h", ".local", "state", "keiko"),
    );
    // The macOS app bundle is guarded on macOS only.
    expect(realKeikoFolders({ HOME: "/h" }, "darwin")).toContain("/Applications/Keiko.app");
    expect(realKeikoFolders({ HOME: "/h" }, "linux")).not.toContain("/Applications/Keiko.app");
    expect(realKeikoFolders({}, "linux")).toEqual([]);
    expect(realKeikoFolders({ HOME: "" }, "darwin")).toEqual(["/Applications/Keiko.app"]);
    // A person who moved Keiko's folders by environment variable keeps them guarded too.
    const moved = resolve("/moved/state");
    expect(
      realKeikoFolders({ KEIKO_STATE_DIR: moved, KEIKO_UI_DATA_DIR: "relative/ui" }, "linux"),
    ).toEqual([moved, resolve("relative/ui")]);
  });

  it.each(["KEIKO_STATE_DIR", "KEIKO_UI_DATA_DIR", "KEIKO_MEMORY_DIR"])(
    "guards relative %s against nested output and ignores empty overrides",
    (name) => {
      const folders = realKeikoFolders({ [name]: "local/../data" }, "linux");
      expect(realFolderHolding(resolve("data", "output"), folders)).toBe(resolve("data"));
      expect(realKeikoFolders({ [name]: "" }, "linux")).toEqual([]);
    },
  );

  it("counts a shared configured folder once", () => {
    expect(
      realKeikoFolders({ KEIKO_STATE_DIR: "state", KEIKO_MEMORY_DIR: resolve("state") }, "linux"),
    ).toEqual([resolve("state")]);
  });

  it.each(["linux", "darwin"])("guards HOME even with USERPROFILE set on %s", (platform) => {
    const folders = realKeikoFolders({ HOME: "/home/me", USERPROFILE: "/elsewhere" }, platform);
    expect(folders).toContain(join("/home/me", ".keiko"));
    expect(folders).not.toContain(join("/elsewhere", ".keiko"));
  });

  it("finds the guarded folder that holds a path, by whole segments", () => {
    const keiko = resolve("/home/p/.keiko");
    expect(realFolderHolding(keiko, [keiko], "linux")).toBe(keiko);
    expect(realFolderHolding(join(keiko, "ui", "run"), [keiko], "linux")).toBe(keiko);
    // A sibling that only starts with the same letters is not inside it.
    expect(realFolderHolding(`${keiko}-standalone`, [keiko], "linux")).toBeUndefined();
    expect(realFolderHolding(resolve("/home/p"), [keiko], "linux")).toBeUndefined();
    // Windows ignores case, other platforms do not.
    const upper = join(keiko.toUpperCase(), "run");
    expect(realFolderHolding(upper, [keiko], "win32")).toBe(keiko);
    expect(realFolderHolding(upper, [keiko], "linux")).toBeUndefined();
    expect(realFolderHolding(join(keiko, "x"), [`${keiko}${sep}`], "linux")).toBe(`${keiko}${sep}`);
  });

  it("finds the guarded folder also behind a link on the way to the path", () => {
    const root = tempRoot();
    const keiko = join(root, "Keiko");
    mkdirSync(keiko);
    const link = join(root, "j");
    symlinkSync(keiko, link, "junction");
    // The output folder does not exist yet; its existing ancestor is the link into Keiko's folder.
    expect(realFolderHolding(join(link, "lab", "run"), [keiko])).toBe(keiko);
    expect(realFolderHolding(join(root, "elsewhere", "run"), [keiko])).toBeUndefined();
    // A guarded folder that does not exist is compared as written.
    expect(realFolderHolding(join(root, "gone", "x"), [join(root, "gone")])).toBe(
      join(root, "gone"),
    );
  });

  it("finds a guarded folder that is itself a link, ignores case on Windows, and fails closed", () => {
    const data = resolve("/DATA/keiko-state");
    const guarded = resolve("/home/p/.keiko");
    // The guarded folder is a link to /DATA/keiko-state; the output folder lies in the real place.
    const real = (path) => {
      if (path === guarded) return data;
      throw Object.assign(new Error("absent"), { code: "ENOENT" });
    };
    expect(realFolderHolding(join(data, "lab"), [guarded], "linux", real)).toBe(guarded);
    // Resolved, the output folder's case differs from the guarded folder's: equal on Windows only.
    const inData = resolve("/data/keiko-state/lab");
    expect(realFolderHolding(inData, [guarded], "win32", real)).toBe(guarded);
    expect(realFolderHolding(inData, [guarded], "linux", real)).toBeUndefined();
    // A link on the way that cannot be resolved refuses the output folder.
    const denied = () => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    };
    expect(() => realFolderHolding(resolve("/x/lab"), [guarded], "win32", denied)).toThrow(
      expect.objectContaining({ reason: "output-folder" }),
    );
    // A guarded folder that cannot be resolved is compared as written; the others still count.
    const deniedFolder = (path) => {
      if (path === guarded) throw Object.assign(new Error("denied"), { code: "EACCES" });
      throw Object.assign(new Error("absent"), { code: "ENOENT" });
    };
    const other = resolve("/elsewhere");
    expect(realFolderHolding(join(other, "lab"), [guarded, other], "linux", deniedFolder)).toBe(
      other,
    );
    expect(
      realFolderHolding(resolve("/third/lab"), [guarded], "linux", deniedFolder),
    ).toBeUndefined();
  });

  it("lists a guarded folder that is a link where it points, and a dangling one as gone", () => {
    const root = tempRoot();
    const real = join(root, "real");
    mkdirSync(real);
    writeFileSync(join(real, "a.json"), "1");
    const link = join(root, ".keiko");
    symlinkSync(real, link, "junction");
    const before = listingDigest([link]);
    expect(before.present).toBe(1);
    writeFileSync(join(real, "b.json"), "2");
    expect(listingDigest([link]).digest).not.toBe(before.digest);
    rmSync(real, { recursive: true });
    const dangling = listingDigest([link]);
    expect(dangling.present).toBe(1);
    expect(dangling.digest).not.toBe(before.digest);
  });

  it.each([false, true])("bounds wide directory reads when entries vanish: %s", (vanish) => {
    const root = tempRoot();
    const rootStats = lstatSync(root);
    const file = {
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => true,
      size: 1,
      mtimeMs: 1,
    };
    let enumerated = 0;
    let inspected = 0;
    let closed = false;
    function* entries() {
      try {
        for (let index = 0; index < 200_016; index += 1) {
          enumerated += 1;
          yield String(index);
        }
      } finally {
        closed = true;
      }
    }
    const listing = listingDigest([root], {
      readdir: () => ({
        [Symbol.iterator]: entries,
        toSorted: (compare) => [...entries()].toSorted(compare),
      }),
      lstat: (path) => {
        if (path === root) return rootStats;
        inspected += 1;
        return vanish ? undefined : file;
      },
    });
    expect({ enumerated, inspected, closed }).toEqual({
      enumerated: 199_999,
      inspected: 199_999,
      closed: true,
    });
    expect(listing).toMatchObject({ present: 1, truncated: true, unreadable: false });
  });

  it("marks a listing incomplete when a nested link hides changes behind it", () => {
    const root = tempRoot();
    const folder = join(root, ".keiko");
    const target = join(root, "other");
    mkdirSync(folder);
    mkdirSync(target);
    symlinkSync(target, join(folder, "linked"), "junction");
    const before = listingDigest([folder]);
    writeFileSync(join(target, "new-file"), "changed");
    const after = listingDigest([folder]);
    expect(before.digest).toBe(after.digest);
    expect([before.unreadable, after.unreadable]).toEqual([true, true]);
  });

  it("says so when something could not be read, so equal digests prove nothing", () => {
    const root = tempRoot();
    const folder = join(root, ".keiko");
    mkdirSync(join(folder, "ui"), { recursive: true });
    writeFileSync(join(folder, "ui", "a.json"), "1");
    expect(listingDigest([folder, join(root, "absent")]).unreadable).toBe(false);
    const denied = () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    const failingAt = (name, real) => (path, options) =>
      String(path).endsWith(name) ? denied() : real(path, options);
    for (const io of [
      { readdir: failingAt("ui", readdirSync) },
      { lstat: failingAt("a.json", lstatSync) },
      { lstat: failingAt(".keiko", lstatSync) },
    ]) {
      expect(listingDigest([folder], io).unreadable).toBe(true);
    }
    const link = join(root, "linked");
    symlinkSync(folder, link, "junction");
    expect(listingDigest([link], { stat: failingAt("linked", statSync) }).unreadable).toBe(true);
  });

  it("changes its digest when anything in a folder changes, and ignores absent folders", () => {
    const root = tempRoot();
    const folder = join(root, ".keiko");
    mkdirSync(join(folder, "ui"), { recursive: true });
    writeFileSync(join(folder, "ui", "a.json"), "1");
    const before = listingDigest([folder, join(root, "absent")]);
    expect(before.present).toBe(1);
    expect(before.truncated).toBe(false);
    expect(listingDigest([folder]).digest).toBe(before.digest);
    writeFileSync(join(folder, "ui", "b.json"), "2");
    expect(listingDigest([folder]).digest).not.toBe(before.digest);
    const file = join(root, "plain");
    writeFileSync(file, "x");
    expect(listingDigest([file]).present).toBe(1);
  });
});
