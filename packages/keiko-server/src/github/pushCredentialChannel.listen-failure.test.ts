import { once } from "node:events";
import { spawn as spawnProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { SpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";

// Fault injection: every server the channel creates fails to listen, as a taken pipe name, a
// refused socket path or an exhausted descriptor table would make it fail on a customer machine.
vi.mock("node:net", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:net")>();
  return {
    ...actual,
    createServer: (
      ...args: Parameters<typeof actual.createServer>
    ): ReturnType<typeof actual.createServer> => {
      const server = actual.createServer(...args);
      server.listen = ((): typeof server => {
        const error = Object.assign(new Error("Synthetic listen failure"), { code: "EADDRINUSE" });
        process.nextTick(() => server.emit("error", error));
        return server;
      }) as typeof server.listen;
      return server;
    },
  };
});

const { createGitHubPushCredentialChannel } = await import("./pushCredentialChannel.js");

describe("GitHub push credential channel that cannot listen", () => {
  it("records the closed cause and ends Git instead of letting it wait", async () => {
    const record = vi.fn();
    const resolve = vi.fn(() => "synthetic-credential-for-listen-failure");
    const channel = createGitHubPushCredentialChannel({
      destination: new URL("https://forge.example/team/project.git"),
      current: () => true,
      resolve,
      record,
    });
    const spawn: SpawnFn = (command, args, settings) => spawnProcess(command, [...args], settings);
    const child = channel.wrapSpawn(spawn)(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60_000)"],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" },
        shell: false,
        detached: false,
        windowsHide: true,
      },
    );
    const [code, signal] = (await once(child, "close")) as [number | null, string | null];
    expect(code === 0 && signal === null).toBe(false);
    expect(child.killed).toBe(true);
    expect(record).toHaveBeenCalledExactlyOnceWith("channel-unavailable", "address-in-use");
    expect(resolve).not.toHaveBeenCalled();
  });
});
