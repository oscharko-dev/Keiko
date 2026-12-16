import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, expect, it, vi } from "vitest";
import {
  connectExternalMcp,
  MCP_EXTERNAL_CLEANUP_MAX_MS,
  MCP_EXTERNAL_CONNECT_TIMEOUT_MS,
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

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function fixture(): {
  options: ExternalMcpClientOptions;
  abort: AbortController;
  released: Promise<void>;
  release: () => Promise<void>;
  launch: Awaited<ReturnType<typeof ownedStdioLaunch>>;
} {
  const abort = new AbortController();
  const released = deferred<undefined>();
  const release = vi.fn((): Promise<void> => {
    released.resolve(undefined);
    return Promise.resolve();
  });
  const launch = {
    command: process.execPath,
    args: ["--input-type=module", "--eval", program],
    env: {},
    releaseOwner: release,
  };
  vi.mocked(ownedStdioLaunch).mockResolvedValueOnce(launch);
  return {
    abort,
    released: released.promise,
    release,
    launch,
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

function delayLaunch(test: ReturnType<typeof fixture>): () => void {
  const ready = deferred<typeof test.launch>();
  vi.mocked(ownedStdioLaunch).mockReset().mockReturnValueOnce(ready.promise);
  return (): void => {
    ready.resolve(test.launch);
  };
}

it.each(["aborted", "deadline-exceeded"])(
  "ends preparation as %s and releases a late lease without starting the SDK",
  async (reason) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const test = fixture();
    const ready = delayLaunch(test);
    const sdk = vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    const failed = connectExternalMcp(test.options).catch((error: unknown) => error);
    try {
      if (reason === "aborted") test.abort.abort();
      else await vi.advanceTimersByTimeAsync(MCP_EXTERNAL_CONNECT_TIMEOUT_MS);
      expect(await failed).toMatchObject({ reason });
      expect(sdk).not.toHaveBeenCalled();
      expect(test.release).not.toHaveBeenCalled();
      ready();
      await test.released;
      expect(test.release).toHaveBeenCalledTimes(1);
    } finally {
      ready();
    }
  },
);

it("gives the SDK only the time left after supervisor preparation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const test = fixture();
  const ready = delayLaunch(test);
  const probe = deferred<undefined>();
  const entered = deferred<number | undefined>();
  vi.spyOn(Client.prototype, "connect").mockImplementationOnce((_transport, options) => {
    entered.resolve(options?.timeout);
    return probe.promise;
  });
  const failed = connectExternalMcp(test.options).catch((error: unknown) => error);
  try {
    const remaining = 20_000;
    await vi.advanceTimersByTimeAsync(MCP_EXTERNAL_CONNECT_TIMEOUT_MS - remaining);
    ready();
    expect(await entered.promise).toBe(remaining);
    await vi.advanceTimersByTimeAsync(remaining);
    probe.resolve(undefined);
    expect(await failed).toMatchObject({ reason: "deadline-exceeded" });
    expect(test.release).toHaveBeenCalledTimes(1);
  } finally {
    ready();
    probe.resolve(undefined);
  }
});

it("rechecks cancellation immediately before the session transport starts after the probe", async () => {
  const test = fixture();
  const spawn = vi.spyOn(StdioClientTransport.prototype, "start").mockResolvedValue();
  const checked = deferred<undefined>();
  vi.spyOn(Client.prototype, "connect").mockImplementationOnce(async (transport) => {
    expect(Object.getPrototypeOf(transport)).toBe(StdioClientTransport.prototype);
    test.abort.abort();
    try {
      await expect(transport.start()).rejects.toMatchObject({ reason: "aborted" });
    } finally {
      checked.resolve(undefined);
    }
  });
  await expect(connectExternalMcp(test.options)).rejects.toMatchObject({ reason: "aborted" });
  await checked.promise;
  expect(spawn).not.toHaveBeenCalled();
  expect(test.release).toHaveBeenCalledTimes(1);
});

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
  const sdkProbe = deferred<undefined>();
  const entered = deferred<undefined>();
  vi.spyOn(Client.prototype, "connect").mockImplementationOnce((transport): Promise<void> => {
    expect(Object.getPrototypeOf(transport)).toBe(StdioClientTransport.prototype);
    entered.resolve(undefined);
    return sdkProbe.promise.then((): never => {
      throw new Error("synthetic finished probe");
    });
  });
  try {
    const cancelled = expect(connectExternalMcp(test.options)).rejects.toMatchObject({
      reason: "aborted",
    });
    await entered.promise;
    test.abort.abort();
    await vi.advanceTimersByTimeAsync(MCP_EXTERNAL_CLEANUP_MAX_MS);
    await cancelled;
    expect(test.release).not.toHaveBeenCalled();
    sdkProbe.resolve(undefined);
    await test.released;
    expect(test.release).toHaveBeenCalledTimes(1);
  } finally {
    sdkProbe.resolve(undefined);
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
