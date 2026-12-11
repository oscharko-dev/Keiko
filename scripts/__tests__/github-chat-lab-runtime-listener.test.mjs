// The labs that start native Coding compose the product the way `keiko ui` does (ADR-0141): the
// runtime routes get their own loopback listener, named in the composition environment, and one
// owner releases that listener, the composed product and the process logger on every failed start.
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getServerLogger } from "@oscharko-dev/keiko-activity-log";

import { listenRuntimeLoopback } from "../../packages/keiko-server/dist/runtime-loopback.js";
import { startLabProduct } from "../testing/github-chat-lab/settings-browser.mjs";

const CSP = "default-src 'none'";

const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function labDirectory() {
  const root = mkdtempSync(join(tmpdir(), "keiko-lab-start-"));
  roots.push(root);
  return root;
}

function accepts(port) {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function failedStart(options, port = 1) {
  const logger = getServerLogger();
  const dispose = vi.fn();
  let runtimePort;
  const failure = await startLabProduct(labDirectory(), port, {
    csp: CSP,
    ...options,
    compose: (env, activityLog) => {
      expect(activityLog).toBeDefined();
      runtimePort = Number(env.KEIKO_RUNTIME_PORT);
      return { dispose: options.dispose ?? dispose, store: {} };
    },
  }).catch((error) => error);
  return { failure, dispose, runtimePort, loggerRestored: getServerLogger() === logger };
}

describe("lab product start", () => {
  it("releases the runtime listener, the product and the logger when preparation fails", async () => {
    const { failure, dispose, runtimePort, loggerRestored } = await failedStart({
      nativeCoding: true,
      prepare: () => {
        throw Object.assign(new Error("workspace is a file"), { code: "EEXIST" });
      },
    });
    expect(failure.code).toBe("EEXIST");
    expect(Number.isInteger(runtimePort)).toBe(true);
    await expect(accepts(runtimePort)).resolves.toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
    expect(loggerRestored).toBe(true);
  });

  it("releases everything when the product's own port is taken", async () => {
    const blocker = createServer();
    await new Promise((ready) => blocker.listen(0, "127.0.0.1", ready));
    try {
      const { failure, dispose, runtimePort, loggerRestored } = await failedStart(
        { nativeCoding: true },
        blocker.address().port,
      );
      expect(failure.code).toBe("EADDRINUSE");
      await expect(accepts(runtimePort)).resolves.toBe(false);
      expect(dispose).toHaveBeenCalledOnce();
      expect(loggerRestored).toBe(true);
    } finally {
      blocker.close();
    }
  });

  it("opens no runtime listener without native Coding", async () => {
    const { runtimePort, dispose } = await failedStart({
      nativeCoding: false,
      prepare: () => {
        throw new Error("stop");
      },
    });
    expect(Number.isNaN(runtimePort)).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  // #4673: a cleanup failure never replaces the fault that stopped the start, and the logger is
  // always released.
  it("keeps the starting fault and releases the logger when disposal also fails", async () => {
    const { failure, runtimePort, loggerRestored } = await failedStart({
      nativeCoding: true,
      dispose: () => Promise.reject(new Error("dispose failed")),
      prepare: () => {
        throw Object.assign(new Error("workspace is a file"), { code: "EEXIST" });
      },
    });
    expect(failure.code).toBe("EEXIST");
    await expect(accepts(runtimePort)).resolves.toBe(false);
    expect(loggerRestored).toBe(true);
  });

  // #4673: a disposer that throws synchronously is settled like a rejecting one.
  it("keeps the starting fault when disposal throws synchronously", async () => {
    const { failure, runtimePort, loggerRestored } = await failedStart({
      nativeCoding: true,
      dispose: () => {
        throw Object.assign(new Error("dispose failed"), { code: "EKEIKO_DISPOSE" });
      },
      prepare: () => {
        throw Object.assign(new Error("workspace is a file"), { code: "EEXIST" });
      },
    });
    expect(failure.code).toBe("EEXIST");
    await expect(accepts(runtimePort)).resolves.toBe(false);
    expect(loggerRestored).toBe(true);
  });

  // #4673: a runtime listener fault after the start stops the whole lab, and stopping it reports
  // that fault instead of hiding it.
  it("stops both listeners on a runtime fault after the start and rejects its stop with it", async () => {
    const logger = getServerLogger();
    let runtime;
    const dispose = vi.fn();
    const stop = await startLabProduct(labDirectory(), 0, {
      nativeCoding: true,
      csp: CSP,
      listenRuntime: async () => {
        runtime = await listenRuntimeLoopback();
        return runtime;
      },
      compose: () => ({ dispose, store: {}, env: {} }),
    });
    const fault = Object.assign(new Error("runtime listener fault"), { code: "ECONNRESET" });
    runtime.server.emit("error", fault);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
    await expect(accepts(runtime.port)).resolves.toBe(false);
    expect(getServerLogger()).toBe(logger);
    await expect(stop()).rejects.toBe(fault);
    expect(dispose).toHaveBeenCalledOnce();
  });
});
