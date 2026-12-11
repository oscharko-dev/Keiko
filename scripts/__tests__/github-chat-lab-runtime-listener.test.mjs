// The labs that start native Coding compose the product the way `keiko ui` does (ADR-0141): the
// runtime routes get their own loopback listener, named in the composition environment, and a
// failed composition does not leave that listener open.
import { connect } from "node:net";
import { describe, expect, it } from "vitest";

import { composeWithRuntimeListener } from "../testing/github-chat-lab/settings-browser.mjs";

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

describe("lab runtime listener composition", () => {
  it("names a listening runtime port in the composition environment", async () => {
    const { deps, runtimeLoopback } = await composeWithRuntimeListener(true, (env) => env);
    try {
      expect(deps).toEqual({ KEIKO_RUNTIME_PORT: String(runtimeLoopback.port) });
      await expect(accepts(runtimeLoopback.port)).resolves.toBe(true);
    } finally {
      await runtimeLoopback.close();
    }
  });

  it("closes the runtime listener when composition fails", async () => {
    let port;
    await expect(
      composeWithRuntimeListener(true, (env) => {
        port = Number(env.KEIKO_RUNTIME_PORT);
        throw new Error("composition failed");
      }),
    ).rejects.toThrow("composition failed");
    await expect(accepts(port)).resolves.toBe(false);
  });

  it("opens no listener without native Coding", async () => {
    const { deps, runtimeLoopback } = await composeWithRuntimeListener(false, (env) => env);
    expect(deps).toEqual({});
    expect(runtimeLoopback).toBeUndefined();
  });
});
