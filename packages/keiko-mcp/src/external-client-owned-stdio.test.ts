import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, expect, it, vi } from "vitest";
import {
  connectExternalMcp,
  MCP_EXTERNAL_CLEANUP_MAX_MS,
  type ExternalMcpClientOptions,
} from "./external-client.js";
import { ownedStdioLaunch } from "./owned-stdio.js";

vi.mock("./owned-stdio.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./owned-stdio.js")>();
  return { ...actual, ownedStdioLaunch: vi.fn() };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const program = `
  import { createInterface } from "node:readline";
  createInterface({ input: process.stdin }).on("line", (line) => {
    const rpc = JSON.parse(line);
    if (rpc.id === undefined) return;
    let result;
    if (rpc.method === "initialize") {
      result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    }
    if (rpc.method === "tools/list") {
      result = { tools: [{ name: "probe", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
    }
    if (rpc.method === "tools/call") process.exit(1);
    const payload = result === undefined ? { error: { code: -32601, message: "Method not found" } } : { result };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...payload }) + "\\n");
  });
`;

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let settle = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: settle };
}

function fixture(): {
  options: ExternalMcpClientOptions;
  abort: AbortController;
  released: Promise<void>;
  release: () => Promise<void>;
} {
  const abort = new AbortController();
  const released = deferred();
  const release = vi.fn((): Promise<void> => {
    released.resolve();
    return Promise.resolve();
  });
  vi.mocked(ownedStdioLaunch).mockReturnValueOnce({
    command: process.execPath,
    args: ["--input-type=module", "--eval", program],
    env: {},
    releaseOwner: release,
  });
  return {
    abort,
    released: released.promise,
    release,
    options: {
      transport: {
        kind: "local",
        command: [process.execPath],
        cwd: process.cwd(),
        environment: {},
      },
      correlationId: "fixture-connection",
      log: { write: () => undefined },
      signal: abort.signal,
    },
  };
}

it.each(["close", "spontaneous"])(
  "releases the stdio owner once on %s termination",
  async (how) => {
    const test = fixture();
    const connection = await connectExternalMcp(test.options);
    try {
      expect(connection.tools.map(({ name }) => name)).toEqual(["probe"]);
      expect(test.release).not.toHaveBeenCalled();
      if (how === "spontaneous") {
        await expect(
          connection.call(
            "probe",
            {},
            {
              invocationId: "fixture-invocation",
              correlationId: "fixture-connection",
              signal: test.abort.signal,
              beforeEffect: () => true,
            },
          ),
        ).rejects.toBeDefined();
        await test.released;
      }
    } finally {
      await connection.close();
    }
    expect(test.release).toHaveBeenCalledTimes(1);
  },
);

it("retains the owner after caller cancellation until the raw SDK probe settles", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const test = fixture();
  const sdkProbe = deferred();
  vi.spyOn(Client.prototype, "connect").mockImplementationOnce((transport): Promise<void> => {
    expect(Object.getPrototypeOf(transport)).toBe(StdioClientTransport.prototype);
    return sdkProbe.promise.then((): never => {
      throw new Error("synthetic finished probe");
    });
  });
  try {
    const cancelled = expect(connectExternalMcp(test.options)).rejects.toMatchObject({
      reason: "aborted",
    });
    test.abort.abort();
    await vi.advanceTimersByTimeAsync(MCP_EXTERNAL_CLEANUP_MAX_MS);
    await cancelled;
    expect(test.release).not.toHaveBeenCalled();
    sdkProbe.resolve();
    await test.released;
    expect(test.release).toHaveBeenCalledTimes(1);
  } finally {
    sdkProbe.resolve();
  }
});

it("releases the owner when client construction fails before it can connect", async () => {
  const test = fixture();
  vi.spyOn(Client.prototype, "setNotificationHandler").mockImplementationOnce((): never => {
    throw new Error("synthetic client construction error");
  });
  await expect(connectExternalMcp(test.options)).rejects.toThrow(
    "synthetic client construction error",
  );
  expect(test.release).toHaveBeenCalledTimes(1);
});
