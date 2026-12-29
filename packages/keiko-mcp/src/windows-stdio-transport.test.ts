import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import { ownedStdioLaunch, type OwnedStdioLaunch } from "./owned-stdio.js";
import { WindowsStdioTransport } from "./windows-stdio-transport.js";

function fixture() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exited = (): void => undefined;
  const tree = {
    stdin,
    stdout,
    stderr,
    onTreeExit(listener: (code: number | null) => void): void {
      exited = () => listener(1);
    },
    terminate: vi.fn(),
    reconcile: vi.fn(() => Promise.resolve(true)),
  };
  return { tree, exit: (): void => exited() };
}

function transport(startTree: NonNullable<OwnedStdioLaunch["startTree"]>): WindowsStdioTransport {
  const launch = {
    command: process.execPath,
    args: ["worker", "--tracked-tree", "provider"],
    env: {},
    startTree,
  };
  return new WindowsStdioTransport({
    command: launch.command,
    launch,
    cwd: process.cwd(),
    maxBufferSize: 4096,
    admit: vi.fn(),
  });
}

it("runs the provider inside the Windows worker with the same encoded environment", async () => {
  const { tree } = fixture();
  const launch = await ownedStdioLaunch(
    ["C:\\fixture\\provider.exe", "--test"],
    { SERVICE: "value" },
    "C:\\fixture",
    {
      platform: "win32",
      systemRoot: "C:\\Windows",
      nativeOwner: {
        acquire: async () => ({ startTree: () => tree, release: async () => undefined }),
      },
    },
  );
  expect(launch.args.slice(1)).toEqual(["--tracked-tree", "C:\\fixture\\provider.exe", "--test"]);
  expect(launch.env.SERVICE).toBe("");
  expect(launch.env.KEIKO_MCP_STDIO_ENV_0).toBe('["SERVICE","value"]');
});

it.each(["disconnect", "provider exit", "invalid frame"])(
  "shares one tree sweep on %s and shutdown",
  async (reason) => {
    const { tree, exit } = fixture();
    const channel = transport(() => tree);
    const closed = vi.fn();
    channel.onclose = closed;
    await channel.start();
    if (reason === "provider exit") exit();
    if (reason === "invalid frame") tree.stdout.write("invalid\n");
    if (reason !== "disconnect") await Promise.resolve();
    await Promise.all([channel.close(), channel.close()]);
    expect(tree.terminate).toHaveBeenCalledExactlyOnceWith("graceful");
    expect(tree.reconcile).toHaveBeenCalledTimes(1);
    expect(closed).toHaveBeenCalledOnce();
    await expect(channel.start()).rejects.toThrow();
  },
);

it("reaps the SDK's legacy probe sibling before the session and closes both", async () => {
  const roots: ReturnType<typeof fixture>[] = [];
  const channel = transport(() => {
    const root = fixture();
    roots.push(root);
    root.tree.stdin.on("data", (bytes: Buffer) => {
      const request = JSON.parse(bytes.toString()) as { id?: number; method: string };
      if (request.id === undefined) return;
      const reply =
        request.method === "initialize"
          ? {
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "fixture", version: "1" },
              },
            }
          : { error: { code: -32601, message: "Method not found" } };
      queueMicrotask(() => {
        root.tree.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }) + "\n");
      });
    });
    return root.tree;
  });
  const client = new Client(
    { name: "fixture", version: "1" },
    { versionNegotiation: { mode: "auto", probe: { maxRetries: 0 } } },
  );
  try {
    await client.connect(channel, { timeout: 2000 });
    expect(roots).toHaveLength(2);
    expect(roots[0]?.tree.reconcile).toHaveBeenCalledOnce();
    expect(roots[1]?.tree.reconcile).not.toHaveBeenCalled();
  } finally {
    await client.close();
  }
  expect(roots[1]?.tree.reconcile).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "starts a worker after no PID only with a verified refusal (%s)",
  async (allowed) => {
    const { tree } = fixture();
    const startTree = vi.fn(() => tree);
    const channel = transport(startTree);
    const { launch } = channel._serverParams;
    const refused = vi.fn(() => allowed);
    const missing = "missing-owner-executable-9d417e.exe";
    const session = new WindowsStdioTransport({
      ...channel._serverParams,
      command: missing,
      launch: { ...launch, command: missing, refused, workerArgs: launch.args },
    });
    try {
      if (allowed) {
        await session.start();
        expect(startTree).toHaveBeenCalledWith(expect.objectContaining({ args: launch.args }));
        expect(session.tracked).toBe(true);
      } else {
        await expect(session.start()).rejects.toThrow();
        expect(startTree).not.toHaveBeenCalled();
      }
      expect(refused).toHaveBeenCalledOnce();
    } finally {
      await session.close();
    }
  },
);
