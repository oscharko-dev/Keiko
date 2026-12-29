import { EventEmitter, once } from "node:events";
import { ChildProcess, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/client";
import { expect, it, vi, type Mock } from "vitest";
import { ownedStdioLaunch, type OwnedStdioLaunch } from "./owned-stdio.js";
import { WindowsStdioTransport } from "./windows-stdio-transport.js";

vi.mock("node:child_process", async (original) => {
  const natives = await original<typeof import("node:child_process")>();
  return { ...natives, spawn: vi.fn(natives.spawn) };
});

interface TestTree {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  onTreeExit(listener: (code: number | null) => void): void;
  readonly terminate: Mock;
  readonly reconcile: Mock<() => Promise<boolean>>;
}

function fixture(): { tree: TestTree; exit: () => void } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exited = (): void => undefined;
  const tree = {
    stdin,
    stdout,
    stderr,
    onTreeExit(listener: (code: number | null) => void): void {
      exited = (): void => {
        listener(1);
      };
    },
    terminate: vi.fn(),
    reconcile: vi.fn(() => Promise.resolve(true)),
  };
  return {
    tree,
    exit: (): void => {
      exited();
    },
  };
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
    reportFrameFailure: vi.fn(),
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
        acquire: () =>
          Promise.resolve({ startTree: (): TestTree => tree, release: () => Promise.resolve() }),
      },
    },
  );
  expect(launch.args.slice(1)).toEqual(["--tracked-tree", "C:\\fixture\\provider.exe", "--test"]);
  expect(launch.env.SERVICE).toBe("");
  expect(launch.env.KEIKO_MCP_STDIO_ENV_0).toBe('["SERVICE","value"]');
});

it("reports one closed error for an oversized frame and a subsequent pipe error", async () => {
  const { tree } = fixture();
  const channel = transport(() => tree);
  const failed = vi.fn();
  channel.onerror = failed;
  await channel.start();
  expect(channel.tracked).toBe(true);
  expect(channel.pid).toBeNull();
  expect(channel.stderr).toBeNull();
  tree.stdout.write(Buffer.alloc(4097, 0x78));
  expect(failed).toHaveBeenCalledOnce();
  tree.stdout.write(Buffer.alloc(4097, 0x78));
  tree.stderr.emit("error", new Error("private diagnostic"));
  await channel.close();
  expect(channel._serverParams.reportFrameFailure).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "closed" }));
  expect(tree.reconcile).toHaveBeenCalledOnce();
  await expect(channel.send({ jsonrpc: "2.0", method: "ping", id: 1 })).rejects.toThrow();
});

it("classifies a worker creation failure without forwarding OS details", async () => {
  const channel = transport(() => {
    throw new Error("private launch data");
  });
  await expect(channel.start()).rejects.toMatchObject({
    name: "ManagedMcpError",
    reason: "closed",
    effect: "none",
    connectCause: "spawn",
    message: "Managed MCP operation failed",
  });
  expect(channel.tracked).toBe(false);
  await channel.close();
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

it.each([false, true])(
  "reaps the SDK probe sibling before the session with cancellation=%s",
  async (cancel) => {
    const roots: ReturnType<typeof fixture>[] = [];
    const control = new AbortController();
    const channel = transport(() => {
      const root = fixture();
      if (cancel)
        root.tree.reconcile.mockImplementationOnce(() => {
          control.abort();
          return Promise.resolve(true);
        });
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
          root.tree.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply }) + "\n",
          );
        });
      });
      return root.tree;
    });
    const client = new Client(
      { name: "fixture", version: "1" },
      { versionNegotiation: { mode: "auto", probe: { maxRetries: 0 } } },
    );
    try {
      const admitted = new WindowsStdioTransport({
        ...channel._serverParams,
        admit: (): void => {
          control.signal.throwIfAborted();
        },
      });
      const pending = client.connect(admitted, { timeout: 2000 });
      if (cancel) {
        await expect(pending).rejects.toThrow();
        expect(roots).toHaveLength(1);
        expect(roots[0]?.tree.reconcile).toHaveBeenCalledOnce();
        return;
      }
      await pending;
      expect(roots).toHaveLength(2);
      expect(roots[0]?.tree.reconcile).toHaveBeenCalledOnce();
      expect(roots[1]?.tree.reconcile).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
    expect(roots[1]?.tree.reconcile).toHaveBeenCalledOnce();
  },
);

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

function jobTransport(script = "process.stdin.resume()"): WindowsStdioTransport {
  const { _serverParams: params } = transport(() => fixture().tree);
  const launch = {
    ...params.launch,
    args: ["-e", script],
    refused: vi.fn(() => true),
  };
  return new WindowsStdioTransport({ ...params, launch });
}

it("bounds a refused Job stop and reports the incomplete exit", async () => {
  const channel = jobTransport();
  const failed = vi.fn();
  channel.onerror = failed;
  await channel.start();
  let exited: Promise<unknown[]> | undefined;
  const kill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementationOnce(function (
    this: ChildProcess,
  ) {
    // Signal the real child after returning a failed stop so the fixture always retires.
    exited = once(this, "exit");
    queueMicrotask(() => this.kill());
    return false;
  });
  try {
    await expect(channel.close()).rejects.toThrow();
    expect(exited).toBeDefined();
    await exited;
    expect(failed).toHaveBeenCalledOnce();
  } finally {
    kill.mockRestore();
  }
});

it("a created Job owns its end, including a failed handshake", async () => {
  const channel = jobTransport("process.stdin.once('data',()=>process.exit(1))");
  const refused = channel._serverParams.launch.refused;
  await channel.start();
  expect(channel.pid).toBeGreaterThan(0);
  const closed = new Promise<void>((resolve) => {
    channel.onclose = resolve;
  });
  await channel.send({ jsonrpc: "2.0", method: "initialize", id: 1 });
  await closed;
  await channel.close();
  expect(refused).not.toHaveBeenCalled();
});

it("uses the authoritative no-PID creation refusal even if a pipe fails first", async () => {
  const { tree } = fixture();
  const startTree = vi.fn(() => tree);
  const base = transport(startTree);
  const params = base._serverParams;
  const rejected = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdout: new PassThrough(),
    stdin: new PassThrough(),
    stderr: new PassThrough(),
    get stdio() {
      return [this.stdin, this.stdout, this.stderr];
    },
  });
  const failure = Object.assign(new Error(), { code: "UNKNOWN", syscall: "spawn private" });
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => {
      rejected.stdout.emit("error", Object.assign(new Error(), { code: "ENOTCONN" }));
      rejected.emit("error", failure);
      rejected.emit("close");
    });
    return rejected as unknown as ChildProcessWithoutNullStreams;
  });
  const refused = vi.fn(() => true);
  const channel = new WindowsStdioTransport({
    ...params,
    launch: { ...params.launch, refused, workerArgs: params.launch.args },
  });
  try {
    await channel.start();
    expect(refused).toHaveBeenCalledWith(failure);
    expect(startTree).toHaveBeenCalledOnce();
  } finally {
    await channel.close();
  }
});
