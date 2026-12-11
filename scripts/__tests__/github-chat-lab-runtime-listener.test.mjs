// The labs that start native Coding compose the product the way `keiko ui` does (ADR-0141): the
// runtime routes get their own loopback listener, named in the composition environment, and one
// owner releases that listener, the composed product and the process logger on every failed start.
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getServerLogger } from "@oscharko-dev/keiko-activity-log";

import { startLabProduct } from "../testing/github-chat-lab/settings-browser.mjs";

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
    ...options,
    compose: (env, activityLog) => {
      expect(activityLog).toBeDefined();
      runtimePort = Number(env.KEIKO_RUNTIME_PORT);
      return { dispose, store: {} };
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
      expect(failure).toBeInstanceOf(Error);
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
});
