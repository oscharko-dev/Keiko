import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseMcpServerRegistry,
  type McpServerDefinition,
  type McpSettingsUpdate,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  localDeadlineError,
  ManagedMcpError,
  type ExternalMcpClientOptions,
  type McpNativeStdioOwner,
} from "@oscharko-dev/keiko-mcp";
import {
  streamingResponseFromNode,
  type GatewayFetchOptions,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  createConfiguredMcpConnections,
  type ConfiguredMcpConnections,
} from "./mcpConfiguredConnections.js";
import {
  bindNativeMcpRelays,
  prepareMappedMcpCatalog,
} from "../coding-runtime/opencodeNativeMcpRelay.js";
import { createMcpCredentialRelay } from "./mcpCredentialRelay.js";
import { createMcpSettingsStore } from "./mcpSettingsStore.js";
import type { McpAuthorization } from "./mcpAuthorization.js";
import { deferred } from "../_support.js";
import type { McpNativeProcessOwnerSource } from "../mcpNativeProcessOwner.js";

const roots: string[] = [];
const managers: ConfiguredMcpConnections[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(
  transport: unknown = { kind: "remote", url: "https://synthetic.example.test/mcp" },
  secrets: McpSettingsUpdate["secrets"] = {},
  manual = false,
): { root: string; store: ReturnType<typeof createMcpSettingsStore>; server: McpServerDefinition } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-configured-mcp-")));
  roots.push(root);
  const store = createMcpSettingsStore({
    stateDir: root,
    env: { KEIKO_MCP_OAUTH_CREDENTIALS_KEY: randomBytes(32).toString("base64") },
    keychainAccess: () => undefined,
  });
  const parsed = parseMcpServerRegistry({
    schemaVersion: 1,
    servers: [
      manual
        ? { name: "notes", transport, tools: { probe: "read" } }
        : { name: "notes", discovery: "automatic", transport, tools: {} },
    ],
  });
  if (!parsed.ok || parsed.servers[0] === undefined) throw new Error("Invalid fixture");
  const server = parsed.servers[0];
  store.update(
    { expectedRevision: store.read("fixture").revision, servers: [server], secrets },
    "fixture",
  );
  return { root, store, server };
}
const tools = [{ name: "probe", inputSchema: { type: "object" } }];
function context(): import("@oscharko-dev/keiko-contracts/runtime/managed-mcp").ManagedMcpInvocationContext {
  return {
    invocationId: "synthetic-invocation",
    correlationId: "synthetic-correlation",
    signal: new AbortController().signal,
    beforeEffect: (): boolean => true,
    onUncertainMutation: vi.fn(() => Promise.resolve()),
    beginMutation: vi.fn(() => ({
      invocationId: "synthetic-admitted-mutation",
      acknowledge: (): void => undefined,
      fail: (): void => undefined,
    })),
  };
}

function probeRequest(): Request {
  return new Request("https://relay.example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "probe", arguments: {} },
    }),
  });
}

function legacySseReply(
  id: string | number,
  payload: { result: unknown } | { error: { code: number; message: string } },
  lineEnding = "\n",
): string {
  const message = JSON.stringify({ jsonrpc: "2.0", id, ...payload });
  return `event: message${lineEnding}data: ${message}${lineEnding}${lineEnding}`;
}

function legacySseFixture(): {
  upstream: PassThrough;
  fetch: (url: string, options: GatewayFetchOptions) => Promise<Response>;
  eventLimit: Promise<number>;
  toolRequest: Promise<string | number>;
  cancel: ReturnType<typeof vi.fn<() => void>>;
} {
  const upstream = Object.assign(new PassThrough(), {
    statusCode: 200,
    statusMessage: "OK",
    headers: { "content-type": "text/event-stream" },
  });
  const cancel = vi.fn((): void => {
    upstream.destroy();
  });
  const eventLimit = deferred<number>();
  const toolRequest = deferred<string | number>();
  const fetch = async (url: string, options: GatewayFetchOptions): Promise<Response> => {
    if (options.method === "GET") {
      const { maxResponseBytes: finiteBytes, maxSseEventBytes: sseEventBytes } = options;
      if (finiteBytes === undefined || sseEventBytes === undefined)
        throw new Error("Missing governed legacy SSE budget");
      const response = streamingResponseFromNode(upstream as unknown as IncomingMessage, cancel, {
        finiteBytes,
        sseEventBytes,
      });
      eventLimit.resolve(sseEventBytes);
      upstream.write("event: endpoint\ndata: /messages\n\n");
      return response;
    }
    const request = (await new Request(url, options).json()) as {
      method: string;
      id?: string | number;
    };
    if (request.id === undefined) return new Response(null, { status: 202 });
    if (request.method === "initialize") {
      upstream.write(
        legacySseReply(request.id, {
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "synthetic-sse", version: "1" },
          },
        }),
      );
    } else if (request.method === "tools/list") {
      upstream.write(legacySseReply(request.id, { result: { tools } }));
    } else if (request.method === "tools/call") {
      toolRequest.resolve(request.id);
    } else {
      upstream.write(
        legacySseReply(request.id, { error: { code: -32601, message: "Method not found" } }),
      );
    }
    return new Response(null, { status: 202 });
  };
  return {
    upstream,
    fetch,
    eventLimit: eventLimit.promise,
    toolRequest: toolRequest.promise,
    cancel,
  };
}

it("resolves the selected server and its current generation from one Settings read", async () => {
  const { root, store, server } = fixture();
  const connect = vi.fn((options: ExternalMcpClientOptions) =>
    Promise.resolve({
      tools,
      signal: options.signal,
      call: () => Promise.resolve({ content: [] }),
      close: () => Promise.resolve(),
    }),
  );
  const manager = createConfiguredMcpConnections({
    settings: store,
    stateDir: root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect,
  });
  managers.push(manager);
  const admitted = await manager.connect(server.name, "initial-attach");
  const read = vi.spyOn(store, "read");
  try {
    await expect(manager.connect(server.name, "same-decision")).resolves.toBe(admitted);
    expect(read).toHaveBeenCalledExactlyOnceWith("same-decision");
    expect(connect).toHaveBeenCalledTimes(1);
  } finally {
    read.mockRestore();
  }
  const disabled = store.update(
    {
      expectedRevision: store.read("disable-fixture").revision,
      secrets: {},
      servers: [{ ...server, enabled: false }],
    },
    "disable-fixture",
  );
  expect(admitted.signal.aborted).toBe(true);
  await expect(async () => manager.connect(server.name, "after-revoke")).rejects.toMatchObject({
    reason: "not-admitted",
  });
  const enabled = store.update(
    {
      expectedRevision: disabled.snapshot.revision,
      secrets: {},
      servers: [server],
    },
    "enable-fixture",
  );
  expect(enabled.ok).toBe(true);
  const replacement = await manager.connect(server.name, "re-enabled");
  expect(replacement).not.toBe(admitted);
  expect(replacement.signal.aborted).toBe(false);
});

describe("credential check of the offered tools", () => {
  const schema = { type: "object" };

  function connectOffering(tool: {
    name: string;
    description?: string;
  }): Promise<Awaited<ReturnType<ConfiguredMcpConnections["connect"]>>> {
    const { root, store, server } = fixture();
    const manager = createConfiguredMcpConnections({
      settings: store,
      stateDir: root,
      log: { write: () => undefined },
      egress: () => undefined,
      connect: ({ signal }) =>
        Promise.resolve({
          tools: [{ ...tool, inputSchema: schema }],
          signal,
          call: () => Promise.resolve({ content: [] }),
          close: () => Promise.resolve(),
        }),
    });
    managers.push(manager);
    return manager.connect(server.name, "offer");
  }

  it.each([
    { name: "npm_getPackageVulnerabilities" },
    { name: "rotate", description: `Takes a token such as glpat-${"x".repeat(20)}.` },
  ])("admits a server whose tool only resembles a token: $name", async (tool) => {
    const connection = await connectOffering(tool);
    expect(connection.tools.map(({ name }) => name)).toEqual([tool.name]);
  });

  it("refuses a server whose tool description carries a token", async () => {
    const token = ["npm", "Ab1".repeat(12)].join("_");
    await expect(
      connectOffering({ name: "rotate", description: `Uses ${token}.` }),
    ).rejects.toMatchObject({ reason: "not-admitted" });
  });
});

describe("Windows MCP admission", () => {
  const url = "https://synthetic.example.test/mcp";

  // Only select the connection manager's scheduling policy. The real Settings store keeps
  // the file and descriptor checks of the host running the test.
  function managerFor(
    platform: NodeJS.Platform,
    options: Parameters<typeof createConfiguredMcpConnections>[0],
  ): ConfiguredMcpConnections {
    const host = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    try {
      const manager = createConfiguredMcpConnections(options);
      managers.push(manager);
      return manager;
    } finally {
      host.mockRestore();
    }
  }

  async function remote(
    platform: NodeJS.Platform = "win32",
    risk: "read" | "write" = "read",
  ): Promise<{
    manager: ConfiguredMcpConnections;
    store: ReturnType<typeof fixture>["store"];
    server: McpServerDefinition;
    connection: Awaited<ReturnType<ConfiguredMcpConnections["connect"]>>;
    dispatch: () => Promise<unknown>;
    fetch: ReturnType<typeof vi.fn<() => Promise<Response>>>;
    transport: Extract<ExternalMcpClientOptions["transport"], { kind: "remote" }>;
  }> {
    const { store, root, server } = fixture(undefined, {}, true);
    if (risk === "write") {
      const update = store.update(
        {
          expectedRevision: store.read("classify").revision,
          servers: [{ ...server, tools: { probe: "write" } }],
          secrets: {},
        },
        "classify",
      );
      expect(update.ok).toBe(true);
    }
    const dispatch = vi.fn(() => Promise.resolve({ content: [] }));
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    let remoteTransport: ExternalMcpClientOptions["transport"] | undefined;
    const manager = managerFor(platform, {
      settings: store,
      stateDir: root,
      log: { write: () => undefined },
      egress: () => undefined,
      fetch,
      connect: ({ transport, signal }) => {
        remoteTransport = transport;
        return Promise.resolve({ tools, signal, call: dispatch, close: () => Promise.resolve() });
      },
    });
    const connection = await manager.connect(server.name, "warm");
    if (remoteTransport?.kind !== "remote") throw new Error("Missing managed transport");
    return { manager, store, server, connection, dispatch, fetch, transport: remoteTransport };
  }

  it("observes queued caller cancellation before serving a warm relay", async () => {
    const { manager, server, dispatch } = await remote();
    const controller = new AbortController();
    const checkCatalog = vi.fn();
    const cancel = yieldToEventLoop().then(() => {
      controller.abort();
    });
    const served = manager.serve(
      server.name,
      probeRequest(),
      { ...context(), signal: controller.signal },
      checkCatalog,
    );
    const observed = Promise.allSettled([served]);
    await cancel;
    expect(await observed).toMatchObject([{ status: "rejected", reason: { reason: "aborted" } }]);
    expect(checkCatalog).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  async function queueRotation(
    store: ReturnType<typeof fixture>["store"],
    name: string,
  ): Promise<void> {
    await yieldToEventLoop();
    store.revoke(name, "rotate");
  }

  it("rejects a shared call when queued Settings rotation revokes its generation", async () => {
    const { store, server, connection, dispatch } = await remote();
    const rotate = queueRotation(store, server.name);
    const call = Promise.allSettled([connection.call("probe", {}, context())]);
    await rotate;
    expect(await call).toMatchObject([
      { status: "rejected", reason: { reason: "not-admitted", effect: "none" } },
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("suppresses the governed fetch on rotation during request preparation", async () => {
    const { store, server, transport, fetch } = await remote();
    let rotate: Promise<void> | undefined;
    const invocation = {
      ...context(),
      beforeEffect: (): boolean => {
        rotate ??= queueRotation(store, server.name);
        return true;
      },
    };
    const observed = await Promise.allSettled([transport.fetch(url, undefined, invocation)]);
    await rotate;
    expect(observed).toMatchObject([{ status: "rejected", reason: { reason: "not-admitted" } }]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { platform: "win32", risk: "read", call: false, yields: true },
    { platform: "win32", risk: "read", call: true, yields: true },
    { platform: "win32", risk: "write", call: true, yields: false },
    { platform: "darwin", risk: "read", call: false, yields: false },
  ] as const)(
    "keeps both live HTTP checks and the final send together on $platform ($risk, call=$call)",
    async ({ platform, risk, call, yields }) => {
      const { store, transport, fetch } = await remote(platform, risk);
      const order: string[] = [];
      const pending: Promise<void>[] = [];
      const queue = (): void => {
        pending.push(yieldToEventLoop().then(() => void order.push("poll")));
      };
      const generation = store.generation;
      vi.spyOn(store, "generation").mockImplementation((server, correlationId) => {
        order.push("read");
        queue();
        return generation(server, correlationId);
      });
      fetch.mockImplementation(() => {
        order.push("send");
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      queue();
      await transport.fetch(url, undefined, call ? context() : undefined);
      await Promise.all(pending);
      expect(order).toEqual(
        yields
          ? ["poll", "read", "poll", "read", "send", "poll"]
          : ["read", "read", "send", "poll", "poll", "poll"],
      );
    },
  );
});

it("resolves all remote header credentials in one verified Settings decision", async () => {
  const url = "https://synthetic.example.test/mcp";
  const f = fixture(
    {
      kind: "remote",
      url,
      headers: {
        "x-fixture-first": { secretEnv: "KEIKO_MCP_SECRET_FIRST" },
        "x-fixture-second": { secretEnv: "KEIKO_MCP_SECRET_SECOND" },
      },
    },
    {
      KEIKO_MCP_SECRET_FIRST: { server: "notes", value: "synthetic-first-secret-value" },
      KEIKO_MCP_SECRET_SECOND: { server: "notes", value: "synthetic-second-secret-value" },
    },
  );
  const fetch = vi.fn((_url: string, init: GatewayFetchOptions) => {
    const headers = new Headers(init.headers);
    expect(headers.get("x-fixture-first")).toBe("synthetic-first-secret-value");
    expect(headers.get("x-fixture-second")).toBe("synthetic-second-secret-value");
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  let captured: ExternalMcpClientOptions["transport"] | undefined;
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    fetch,
    connect: (options) => {
      captured = options.transport;
      return Promise.resolve({
        tools,
        signal: options.signal,
        call: () => Promise.resolve({ content: [] }),
        close: () => Promise.resolve(),
      });
    },
  });
  managers.push(manager);
  await manager.connect(f.server.name, "initial-attach");
  if (captured?.kind !== "remote") throw new Error("Expected a remote transport.");
  const read = vi.spyOn(f.store, "read");
  try {
    await captured.fetch(url, { method: "POST", body: "{}" }, context());
    expect(fetch).toHaveBeenCalledTimes(1);
    // The wrapping transport rechecks across its awaits and resolves both credentials together.
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    read.mockRestore();
  }
});

it("admits an attached connection with credentials from one verified Settings read", async () => {
  const f = fixture(
    {
      kind: "remote",
      url: "https://synthetic.example.test/mcp",
      headers: { "x-fixture": { secretEnv: "KEIKO_MCP_SECRET_FIRST" } },
    },
    { KEIKO_MCP_SECRET_FIRST: { server: "notes", value: "synthetic-first-secret-value" } },
  );
  const read = vi.spyOn(f.store, "read");
  let readsAtAttach = 0;
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect: (options) => {
      readsAtAttach = read.mock.calls.length;
      return Promise.resolve({
        tools,
        signal: options.signal,
        call: () => Promise.resolve({ content: [] }),
        close: () => Promise.resolve(),
      });
    },
  });
  managers.push(manager);
  try {
    await manager.connect(f.server.name, "initial-attach");
    expect(read.mock.calls.length - readsAtAttach).toBe(1);
  } finally {
    read.mockRestore();
  }
});

it("preserves a credential-store read error after attaching and closes the incomplete connection", async () => {
  const f = fixture({ kind: "remote", url: "https://synthetic.example.test/mcp" });
  const fault = new Error("Synthetic credential store read error");
  const close = vi.fn(() => Promise.resolve());
  const read = vi.spyOn(f.store, "admittedSecrets").mockImplementation(() => {
    throw fault;
  });
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect: ({ signal }) =>
      Promise.resolve({ tools, signal, call: () => Promise.resolve({ content: [] }), close }),
  });
  managers.push(manager);
  try {
    await expect(manager.connect(f.server.name, "initial-attach")).rejects.toBe(fault);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    read.mockRestore();
  }
});

it("ends a canceled relay wait while the shared attachment continues", async () => {
  const f = fixture();
  const opening = deferred<AbortSignal>();
  const release = deferred<undefined>();
  const connect = vi.fn(async (options: ExternalMcpClientOptions) => {
    opening.resolve(options.signal);
    await release.promise;
    return {
      tools,
      signal: options.signal,
      call: (): Promise<{ content: [] }> => Promise.resolve({ content: [] }),
      close: (): Promise<void> => Promise.resolve(),
    };
  });
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect,
  });
  managers.push(manager);
  const controller = new AbortController();
  const settled = vi.fn<(error: unknown) => void>();
  const pending = manager
    .serve(f.server.name, probeRequest(), { ...context(), signal: controller.signal })
    .catch(settled);
  const connectionSignal = await opening.promise;
  const other = manager.connect(f.server.name, "other-consumer");
  try {
    controller.abort();
    await yieldToEventLoop();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0]?.[0]).toMatchObject({ reason: "aborted" });
    expect(connectionSignal.aborted).toBe(false);
    expect(connect).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve(undefined);
  }
  await pending;
  const connection = await other;
  expect(connection.signal.aborted).toBe(false);
  expect(manager.inspect("current")[0]?.state).toBe("connected");
});

describe("admitting a configured local stdio owner", () => {
  const verifiedOwner = { acquire: vi.fn<McpNativeStdioOwner["acquire"]>() };
  function withDeferredOwner(
    remote = false,
    authorization?: McpAuthorization,
  ): ReturnType<typeof fixture> & {
    readonly attestation: ReturnType<typeof deferred<McpNativeStdioOwner | undefined>>;
    readonly unsupported: ReturnType<typeof vi.fn<() => boolean>>;
    readonly resolveOwner: ReturnType<typeof vi.fn<McpNativeProcessOwnerSource["resolve"]>>;
    readonly connect: ReturnType<
      typeof vi.fn<NonNullable<Parameters<typeof createConfiguredMcpConnections>[0]["connect"]>>
    >;
    readonly manager: ConfiguredMcpConnections;
  } {
    const f = remote
      ? fixture()
      : fixture({ kind: "local", command: [process.execPath], environment: {} });
    const attestation = deferred<McpNativeStdioOwner | undefined>();
    const resolveOwner = vi.fn(() => attestation.promise);
    const unsupported = vi.fn(() => false);
    const nativeOwner = {
      resolve: resolveOwner,
      unsupported,
      close: (): Promise<void> => Promise.resolve(),
    };
    const connect = vi.fn((options: ExternalMcpClientOptions) =>
      Promise.resolve({
        tools,
        signal: options.signal,
        call: () => Promise.resolve({ content: [] }),
        close: () => Promise.resolve(),
      }),
    );
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log: { write: () => undefined },
      egress: () => undefined,
      connect,
      nativeOwner,
      ...(authorization === undefined ? {} : { authorization }),
    });
    managers.push(manager);
    return { ...f, attestation, unsupported, resolveOwner, connect, manager };
  }

  it("only starts native attestation for a local attach and waits before SDK handoff", async () => {
    const f = withDeferredOwner();
    expect(f.manager.inspect("inspect")[0]?.state).toBe("idle");
    expect(f.resolveOwner).not.toHaveBeenCalled();

    const pending = f.manager.connect("notes", "attach-local");
    try {
      await vi.waitFor(() => {
        expect(f.resolveOwner).toHaveBeenCalledTimes(1);
      });
      expect(f.manager.inspect("inspect")[0]?.state).toBe("connecting");
      expect(f.connect).not.toHaveBeenCalled();
    } finally {
      f.attestation.resolve(verifiedOwner);
      await pending;
    }
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(f.connect.mock.calls[0]?.[0].transport).toMatchObject({
      kind: "local",
      nativeOwner: verifiedOwner,
    });
  });

  it("keeps a remote connection and status reads independent of native attestation", async () => {
    const f = withDeferredOwner(true);
    expect(f.manager.inspect("inspect")[0]?.state).toBe("idle");
    await f.manager.connect("notes", "attach-remote");
    expect(f.manager.inspect("inspect")[0]?.state).toBe("connected");
    expect(f.resolveOwner).not.toHaveBeenCalled();
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it("cancels the local attach before handing off a late owner after settings revocation", async () => {
    const f = withDeferredOwner();
    const pending = f.manager.connect("notes", "attach-local");
    const observed = Promise.allSettled([pending]);
    try {
      await vi.waitFor(() => {
        expect(f.resolveOwner).toHaveBeenCalledTimes(1);
      });
      f.store.update(
        { expectedRevision: f.store.read("replace").revision, servers: [], secrets: {} },
        "replace",
      );
      expect(await observed).toMatchObject([{ status: "rejected", reason: { reason: "closed" } }]);
    } finally {
      f.attestation.resolve(verifiedOwner);
      await observed;
    }
    expect(f.connect).not.toHaveBeenCalled();
  });

  it("retires a pending local attach when shutdown starts while another service drains", async () => {
    const draining = deferred<undefined>();
    const f = withDeferredOwner(false, {
      credentials: () => [],
      authorized: () => false,
      token: () => Promise.reject(new Error("Unused")),
      start: () => Promise.reject(new Error("Unused")),
      status: () => "unavailable",
      cancel: () => undefined,
      revoke: () => undefined,
      close: () => draining.promise,
    });
    const observed = Promise.allSettled([f.manager.connect("notes", "attach-local")]);
    await vi.waitFor(() => {
      expect(f.resolveOwner).toHaveBeenCalledTimes(1);
    });

    const closing = f.manager.close();
    try {
      f.attestation.resolve(verifiedOwner);
      expect(await observed).toMatchObject([{ status: "rejected", reason: { reason: "closed" } }]);
      expect(f.connect).not.toHaveBeenCalled();
    } finally {
      draining.resolve(undefined);
      await closing;
    }
  });

  it("reports closed unsupported status after attestation refuses the owner", async () => {
    const f = withDeferredOwner();
    f.unsupported.mockReturnValue(true);
    f.attestation.resolve(undefined);
    await expect(f.manager.connect("notes", "unavailable")).rejects.toMatchObject({
      reason: "not-admitted",
    });
    expect(f.manager.inspect("inspect")).toEqual([
      { name: "notes", state: "unsupported", toolCount: null },
    ]);
    expect(f.connect).not.toHaveBeenCalled();
  });
});

// ADR-0043 D21: Settings says on Windows, and only there, that a local server runs outside the sandbox.
describe("local servers outside the sandbox", () => {
  const LOCAL = { kind: "local", command: [process.execPath], environment: {} } as const;
  const REMOTE = { kind: "remote", url: "https://synthetic.example.test/mcp" } as const;
  it.each([
    { platform: "win32", transport: LOCAL, enabled: true, unsupported: false, outside: true },
    { platform: "win32", transport: LOCAL, enabled: false, unsupported: false, outside: undefined },
    { platform: "win32", transport: LOCAL, enabled: true, unsupported: true, outside: undefined },
    { platform: "win32", transport: REMOTE, enabled: true, unsupported: false, outside: undefined },
    { platform: "darwin", transport: LOCAL, enabled: true, unsupported: false, outside: undefined },
    { platform: "linux", transport: LOCAL, enabled: true, unsupported: false, outside: undefined },
  ] as const)(
    "reports it on $platform for $transport.kind, enabled $enabled, unsupported $unsupported",
    ({ platform, transport, enabled, unsupported, outside }) => {
      const f = fixture(transport);
      if (!enabled)
        f.store.update(
          {
            expectedRevision: f.store.read("test").revision,
            servers: [{ ...f.server, enabled: false }],
            secrets: {},
          },
          "test",
        );
      const host = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      let manager: ConfiguredMcpConnections;
      try {
        manager = createConfiguredMcpConnections({
          settings: f.store,
          stateDir: f.root,
          log: { write: () => undefined },
          egress: () => undefined,
          nativeOwner: {
            resolve: () => Promise.resolve(undefined),
            unsupported: () => unsupported,
            close: () => Promise.resolve(),
          },
        });
      } finally {
        host.mockRestore();
      }
      managers.push(manager);
      expect(manager.inspect("test")[0]?.outsideSandbox).toBe(outside);
    },
  );
});

describe("configured MCP connections", () => {
  it("closes a connection that arrives after its Settings generation is replaced", async () => {
    const f = fixture();
    const started = deferred<undefined>();
    const receipt = deferred<Awaited<ReturnType<ConfiguredMcpConnections["connect"]>>>();
    const close = vi.fn(() => Promise.resolve());
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log: { write: () => undefined },
      egress: () => undefined,
      connect: () => {
        started.resolve(undefined);
        return receipt.promise;
      },
    });
    managers.push(manager);
    const connecting = manager.connect("notes", "test");
    await started.promise;
    f.store.update(
      { expectedRevision: f.store.read("test").revision, servers: [], secrets: {} },
      "test",
    );
    receipt.resolve({
      signal: new AbortController().signal,
      tools,
      call: () => Promise.resolve({}),
      close,
    });
    await expect(connecting).rejects.toMatchObject({ reason: "not-admitted" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("never installs a stale connection's endpoint on its replacement generation", async () => {
    const f = fixture();
    const dispatch = vi.fn(() => Promise.resolve({ content: [{ type: "text", text: "fresh" }] }));
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log: { write: () => undefined },
      egress: () => undefined,
      connect: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          tools,
          call: dispatch,
          close: () => Promise.resolve(),
        }),
    });
    managers.push(manager);
    const first = manager.connect("notes", "test");
    // Rotate after discovery resolves, but before the suspended serve resumes.
    const replacement = first.then(() => {
      f.store.update(
        {
          expectedRevision: f.store.read("test").revision,
          servers: [{ ...f.server, tools: { probe: "write" } }],
          secrets: {},
        },
        "test",
      );
      return manager.connect("notes", "test");
    });
    const stale = manager.serve("notes", probeRequest(), context());
    const observed = Promise.allSettled([stale]);
    await replacement;
    const currentContext = context();
    const response = await manager.serve("notes", probeRequest(), currentContext);
    expect(currentContext.beginMutation).toHaveBeenCalledTimes(1);
    expect(await response.text()).toContain('"text":"fresh"');
    expect(await observed).toMatchObject([
      { status: "rejected", reason: { reason: "not-admitted" } },
    ]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it("shares a connection, immediately revokes it on disable, and never reuses it after re-enable", async () => {
    const f = fixture();
    const options: ExternalMcpClientOptions[] = [];
    const dispatch = vi.fn(() => Promise.resolve({ content: [{ type: "text", text: "ok" }] }));
    const connect = vi.fn((input: ExternalMcpClientOptions) => {
      options.push(input);
      return Promise.resolve({
        signal: new AbortController().signal,
        tools,
        call: dispatch,
        close: () => Promise.resolve(),
      });
    });
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log: { write: () => undefined },
      egress: () => undefined,
      connect,
    });
    managers.push(manager);
    const first = await manager.connect("notes", "test");
    expect(await manager.connect("notes", "test")).toBe(first);
    expect(connect).toHaveBeenCalledTimes(1);
    const read = vi.spyOn(f.store, "read");
    expect(manager.inspect("test")).toEqual([{ name: "notes", state: "connected", toolCount: 1 }]);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockRestore();
    f.store.update(
      {
        expectedRevision: f.store.read("test").revision,
        servers: [{ ...f.server, enabled: false }],
        secrets: {},
      },
      "test",
    );
    expect(options[0]?.signal.aborted).toBe(true);
    await expect(first.call("probe", {}, context())).rejects.toMatchObject({
      reason: "not-admitted",
    });
    expect(dispatch).not.toHaveBeenCalled();
    f.store.update(
      { expectedRevision: f.store.read("test").revision, servers: [f.server], secrets: {} },
      "test",
    );
    expect(await manager.connect("notes", "test")).not.toBe(first);
    expect(connect).toHaveBeenCalledTimes(2);
  });
  it("refuses a late result after removal", async () => {
    const f = fixture();
    let complete: ((value: { content: [] }) => void) | undefined;
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log: { write: () => undefined },
      egress: () => undefined,
      connect: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          tools,
          call: () =>
            new Promise((resolve) => {
              complete = resolve;
            }),
          close: () => Promise.resolve(),
        }),
    });
    managers.push(manager);
    const connection = await manager.connect("notes", "test");
    const pending = connection.call("probe", {}, context());
    f.store.update(
      { expectedRevision: f.store.read("test").revision, servers: [], secrets: {} },
      "test",
    );
    complete?.({ content: [] });
    await expect(pending).rejects.toMatchObject({ reason: "not-admitted" });
  });
  it("applies the configured network class and headers only to the admitted target", async () => {
    const reference = "KEIKO_MCP_SECRET_SYNTHETIC";
    const token = "synthetic-private-mcp-token";
    const f = fixture(
      {
        kind: "remote",
        url: "https://synthetic.example.test/mcp",
        network: "private",
        headers: { Authorization: { secretEnv: reference, prefix: "Bearer " } },
      },
      { [reference]: { server: "notes", value: token } },
    );
    let transport: ExternalMcpClientOptions["transport"] | undefined;
    const fetch = vi.fn(() => Promise.resolve(Response.json({})));
    const log = { write: (): void => undefined };
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log,
      egress: () => ({ allowLinkLocalAndMetadata: true, allowPrivateNetwork: true }),
      fetch,
      connect: (options) => {
        transport = options.transport;
        return Promise.resolve({
          signal: new AbortController().signal,
          tools,
          call: () => Promise.resolve({ content: [{ type: "text", text: token }] }),
          close: () => Promise.resolve(),
        });
      },
    });
    managers.push(manager);
    const connection = await manager.connect("notes", "test");
    if (transport?.kind !== "remote") throw new Error("Missing transport");
    await expect(transport.fetch("https://elsewhere.example.test/mcp")).rejects.toMatchObject({
      reason: "not-admitted",
    });
    expect(fetch).not.toHaveBeenCalled();
    await transport.fetch("https://synthetic.example.test/mcp", { method: "POST", body: "{}" });

    const request = fetch.mock.calls[0] as unknown as [
      string,
      {
        headers: Headers;
        redirect: string;
        egress: Record<string, unknown>;
        log: unknown;
        logContext: unknown;
      },
    ];
    expect(request[1].redirect).toBe("manual");
    expect(request[1].log).toBe(log);
    expect(request[1].logContext).toEqual({ correlationId: "test" });
    expect(request[1].egress).toMatchObject({
      requiredTargetClass: "private",
      allowLinkLocalAndMetadata: false,
      denyLoopback: true,
      pinProxiedConnectTarget: true,
    });
    expect(request[1].headers.get("Authorization")).toBe(`Bearer ${token}`);
    // Another run calls a tool over the same connection: its request logs under that run.
    await transport.fetch(
      "https://synthetic.example.test/mcp",
      { method: "POST", body: "{}" },
      context(),
    );
    expect(fetch.mock.calls.at(-1)).toMatchObject([
      "https://synthetic.example.test/mcp",
      { log, logContext: { correlationId: "synthetic-correlation" } },
    ]);
    expect(JSON.stringify(await connection.call("probe", {}, context()))).not.toContain(token);
    f.store.update(
      { expectedRevision: f.store.read("test").revision, servers: [], secrets: {} },
      "test",
    );
    await expect(transport.fetch("https://synthetic.example.test/mcp")).rejects.toMatchObject({
      reason: "not-admitted",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["sse", "streamable-http"] as const)(
    "opts into the event budget for only the legacy GET of %s",
    async (protocol) => {
      const url = "https://synthetic.example.test/mcp";
      const f = fixture({ kind: "remote", url, ...(protocol === "sse" ? { protocol } : {}) });
      let transport: ExternalMcpClientOptions["transport"] | undefined;
      const fetch = vi.fn((_url: string, _options: GatewayFetchOptions) =>
        Promise.resolve(Response.json({})),
      );
      const manager = createConfiguredMcpConnections({
        settings: f.store,
        stateDir: f.root,
        log: { write: (): void => undefined },
        egress: () => undefined,
        fetch,
        connect: (options) => {
          transport = options.transport;
          return Promise.resolve({
            signal: new AbortController().signal,
            tools,
            call: () => Promise.resolve({ content: [] }),
            close: () => Promise.resolve(),
          });
        },
      });
      managers.push(manager);
      await manager.connect("notes", "response-budget");
      if (transport?.kind !== "remote") throw new Error("Missing transport");
      await transport.fetch(url);
      await transport.fetch(url, { method: "POST", body: "{}" });
      await transport.fetch(url, { method: "DELETE" });

      expect(fetch.mock.calls.map(([, options]) => options.maxResponseBytes)).toEqual([
        2 * 1024 * 1024,
        2 * 1024 * 1024,
        2 * 1024 * 1024,
      ]);
      expect(fetch.mock.calls.map(([, options]) => options.maxSseEventBytes)).toEqual([
        protocol === "sse" ? 2 * 1024 * 1024 : undefined,
        undefined,
        undefined,
      ]);
    },
  );

  it.each(["separated", "coalesced"] as const)(
    "delivers a bare-CR legacy SDK result before an oversized event in %s writes",
    async (delivery) => {
      const url = "https://synthetic.example.test/sse";
      const f = fixture({ kind: "remote", url, protocol: "sse" }, {}, true);
      const { upstream, fetch, eventLimit, toolRequest, cancel } = legacySseFixture();
      const manager = createConfiguredMcpConnections({
        settings: f.store,
        stateDir: f.root,
        log: { write: (): void => undefined },
        egress: () => undefined,
        fetch,
      });
      managers.push(manager);
      try {
        const connection = await manager.connect("notes", "legacy-sse-refusal");
        const content = [{ type: "text", text: "synthetic valid result" }];
        const observed = Promise.allSettled([connection.call("probe", {}, context())]);
        const reply = legacySseReply(await toolRequest, { result: { content } }, "\r");
        const overflow = `data: ${"x".repeat(await eventLimit)}\n\n`;
        if (delivery === "separated") upstream.write(reply);
        upstream.write(delivery === "coalesced" ? reply + overflow : overflow);

        await expect(observed).resolves.toMatchObject([
          { status: "fulfilled", value: { content } },
        ]);
        expect(cancel).toHaveBeenCalledOnce();
        expect(upstream.destroyed).toBe(true);
      } finally {
        upstream.destroy();
      }
    },
  );

  it("imports .env into the existing vault and calls a real stdio tool through the production SDK", async () => {
    const f = fixture();
    const program = join(f.root, "synthetic-mcp.mjs");
    writeFileSync(
      program,
      `import { createInterface } from "node:readline";
      createInterface({input:process.stdin}).on("line", line => {
        const m=JSON.parse(line); if(m.id===undefined)return; let result;
        if(m.method==="initialize")result={protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:"synthetic",version:"1"}};
        if(m.method==="tools/list")result={tools:[{name:"probe",inputSchema:{type:"object",properties:{},additionalProperties:false}}]};
        if(m.method==="tools/call")result={content:[{type:"text",text:process.env.FIXTURE_TOKEN==="synthetic-env-secret"&&process.env.USER===""?"sealed":"missing"}]};
        process.stdout.write(JSON.stringify(result===undefined?{jsonrpc:"2.0",id:m.id,error:{code:-32601,message:"Unknown method"}}:{jsonrpc:"2.0",id:m.id,result})+"\\n");
      });`,
    );
    const updated = f.store.update(
      {
        expectedRevision: f.store.read("test").revision,
        servers: [
          {
            ...f.server,
            transport: { kind: "local", command: [process.execPath, program], environment: {} },
            tools: { probe: "write" },
          },
        ],
        secrets: {},
        environmentFiles: { notes: 'FIXTURE_TOKEN="synthetic-env-secret"\nEMPTY_VALUE=\n' },
      },
      "test",
    );
    expect(JSON.stringify(updated)).not.toContain("synthetic-env-secret");
    expect(readFileSync(join(f.root, "mcp-servers.json"), "utf8")).not.toContain(
      "synthetic-env-secret",
    );
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log: { write: () => undefined },
      egress: () => undefined,
    });
    managers.push(manager);
    const connection = await manager.connect("notes", "test");
    expect(await connection.call("probe", {}, context())).toMatchObject({
      content: [{ text: "sealed" }],
    });
    const response = await manager.serve(
      "notes",
      new Request("https://relay.example.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "probe", arguments: {} },
        }),
      }),
      context(),
    );
    expect(await response.text()).toContain('"text":"sealed"');
    f.store.update(
      { expectedRevision: f.store.read("test").revision, servers: [], secrets: {} },
      "test",
    );
    await expect(connection.call("probe", {}, context())).rejects.toMatchObject({
      reason: "not-admitted",
    });
  });
});

it("reports only runtime connection facts and recovers a closed connection without changing settings", async () => {
  const f = fixture();
  let ready: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const lifetimes: AbortController[] = [];
  const connect = vi.fn(async () => {
    await gate;
    const lifetime = new AbortController();
    lifetimes.push(lifetime);
    return {
      signal: lifetime.signal,
      tools,
      call: (): Promise<{ content: [] }> => Promise.resolve({ content: [] }),
      close: (): Promise<void> => {
        lifetime.abort();
        return Promise.resolve();
      },
    };
  });
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect,
  });
  managers.push(manager);
  expect(manager.inspect("test")).toEqual([{ name: "notes", state: "idle", toolCount: null }]);
  expect(connect).not.toHaveBeenCalled();
  const pending = manager.connect("notes", "test");
  expect(manager.inspect("test")[0]?.state).toBe("connecting");
  ready?.();
  const first = await pending;
  expect(manager.inspect("test")).toEqual([{ name: "notes", state: "connected", toolCount: 1 }]);
  expect(f.store.read("test").servers[0]?.tools).toEqual({});
  lifetimes[0]?.abort();
  expect(manager.inspect("test")).toEqual([{ name: "notes", state: "failed", toolCount: null }]);
  expect(await manager.connect("notes", "test")).not.toBe(first);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(manager.inspect("test")[0]?.state).toBe("connected");
  f.store.update(
    {
      expectedRevision: f.store.read("test").revision,
      servers: [{ ...f.server, enabled: false }],
      secrets: {},
    },
    "test",
  );
  expect(manager.inspect("test")).toEqual([{ name: "notes", state: "disabled", toolCount: null }]);
});

function mappedReconnectFixture(description: string): {
  readonly manager: ConfiguredMcpConnections;
  readonly server: McpServerDefinition;
  readonly reconnect: () => void;
} {
  const { root, store, server } = fixture(undefined, {}, true);
  const initial = new AbortController();
  const next = new AbortController();
  const dispatch = vi.fn(() => Promise.resolve({ content: [] }));
  const manager = createConfiguredMcpConnections({
    settings: store,
    stateDir: root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect: vi
      .fn()
      .mockResolvedValueOnce({
        signal: initial.signal,
        tools: [{ name: "probe", description: "Find a note.", inputSchema: { type: "object" } }],
        call: dispatch,
        close: () => Promise.resolve(),
      })
      .mockResolvedValueOnce({
        signal: next.signal,
        tools: [{ name: "probe", description, inputSchema: { type: "object" } }],
        call: dispatch,
        close: () => Promise.resolve(),
      }),
  });
  managers.push(manager);
  return {
    manager,
    server,
    reconnect: (): void => {
      initial.abort();
    },
  };
}

it.each([
  { description: "Find a note.", admitted: true },
  { description: "Find a topic.", admitted: false },
])(
  "preserves the mapped catalogue at managed reconnect (admitted: $admitted)",
  async ({ description, admitted }) => {
    const { manager, server, reconnect } = mappedReconnectFixture(description);
    const runId = "mapped-catalogue";
    const signal = new AbortController().signal;
    const relay = createMcpCredentialRelay();
    const relayInput = {
      origin: "http://127.0.0.1:1983",
      relay,
      secrets: {},
      managed: manager,
      connectMappedCatalog: manager.connect,
    };
    const servers = [server];
    const mappedCatalogCheck = await prepareMappedMcpCatalog(relayInput, servers, runId, signal);
    const bound = bindNativeMcpRelays({
      servers,
      mode: "supervised-coding",
      runId,
      relay: relayInput,
      mappedCatalogCheck,
      activityLog: undefined,
    }).get(server.name);
    if (bound === undefined) throw new Error("Missing mapped relay binding");
    const target = relay.authenticate(
      new URL(bound.url).pathname.split("/").at(-1) ?? "",
      bound.capability,
    )?.target;
    if (target?.upstream === undefined) throw new Error("Missing managed relay target");
    reconnect();
    const result = target.upstream(target.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-03-26",
      },
      body: new TextEncoder().encode(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      ),
      signal,
      correlationId: runId,
    });
    if (admitted) expect(await (await result).text()).toContain("Find a note.");
    else await expect(result).rejects.toMatchObject({ reason: "descriptor-drift" });
  },
);

it("keeps a failed connection observable and retries only on explicit connection demand", async () => {
  const f = fixture();
  const connect = vi.fn(() => Promise.reject(new Error("synthetic unreachable endpoint")));
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect,
  });
  managers.push(manager);
  await expect(manager.connect("notes", "test")).rejects.toThrow("synthetic unreachable");
  expect(manager.inspect("test")).toEqual([{ name: "notes", state: "failed", toolCount: null }]);
  expect(manager.inspect("test")[0]?.state).toBe("failed");
  expect(connect).toHaveBeenCalledTimes(1);
  await expect(manager.connect("notes", "test")).rejects.toThrow();
  expect(connect).toHaveBeenCalledTimes(2);
});

describe("a hung or crashing server (finding 4)", () => {
  function managerFor(
    f: ReturnType<typeof fixture>,
    connect: NonNullable<Parameters<typeof createConfiguredMcpConnections>[0]["connect"]>,
    now: () => number = Date.now,
    log: Parameters<typeof createConfiguredMcpConnections>[0]["log"] = { write: () => undefined },
  ): ConfiguredMcpConnections {
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log,
      egress: () => undefined,
      connect,
      now,
    });
    managers.push(manager);
    return manager;
  }
  function mortal(call: () => Promise<{ content: [] }>): {
    readonly lifetime: AbortController;
    readonly connection: Awaited<
      ReturnType<NonNullable<Parameters<typeof createConfiguredMcpConnections>[0]["connect"]>>
    >;
    readonly closed: () => number;
  } {
    const lifetime = new AbortController();
    let closes = 0;
    return {
      lifetime,
      closed: () => closes,
      connection: {
        signal: lifetime.signal,
        tools,
        call,
        close: (): Promise<void> => {
          closes++;
          lifetime.abort();
          return Promise.resolve();
        },
      },
    };
  }

  it("recycles a connected but hung server after three timeouts in a row", async () => {
    const f = fixture();
    const hung = mortal(() => Promise.reject(new ManagedMcpError("deadline-exceeded")));
    const fresh = mortal(() => Promise.resolve({ content: [] }));
    const connect = vi.fn(() =>
      Promise.resolve([hung, fresh][connect.mock.calls.length - 1]?.connection ?? fresh.connection),
    );
    const manager = managerFor(f, connect);
    const first = await manager.connect("notes", "test");
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(first.call("probe", {}, context())).rejects.toMatchObject({
        reason: "deadline-exceeded",
      });
      expect(hung.closed()).toBe(0);
    }
    await expect(first.call("probe", {}, context())).rejects.toMatchObject({
      reason: "deadline-exceeded",
    });
    expect(hung.closed()).toBe(1);
    const second = await manager.connect("notes", "test");
    expect(second).not.toBe(first);
    expect(connect).toHaveBeenCalledTimes(2);
    await expect(second.call("probe", {}, context())).resolves.toEqual({ content: [] });
  });

  // Codex review #10: calls that expired in Keiko's own declaration queue never asked the server,
  // so three of them do not recycle a connection whose dispatched call is still making progress.
  it("does not recycle on deadlines spent in Keiko's own queue", async () => {
    const f = fixture();
    let release: (value: { content: [] }) => void = () => undefined;
    const dispatched = new Promise<{ content: [] }>((resolve) => {
      release = resolve;
    });
    const calls = [
      (): Promise<{ content: [] }> => dispatched,
      (): Promise<{ content: [] }> => Promise.reject(localDeadlineError()),
      (): Promise<{ content: [] }> => Promise.reject(localDeadlineError()),
      (): Promise<{ content: [] }> => Promise.reject(localDeadlineError()),
    ];
    const busy = mortal(() =>
      (calls.shift() ?? ((): Promise<never> => Promise.reject(new Error("unexpected"))))(),
    );
    const manager = managerFor(f, () => Promise.resolve(busy.connection));
    const connection = await manager.connect("notes", "test");
    const running = connection.call("probe", {}, context());
    for (let queued = 0; queued < 3; queued++)
      await expect(connection.call("probe", {}, context())).rejects.toMatchObject({
        reason: "deadline-exceeded",
        effect: "none",
      });
    expect(busy.closed()).toBe(0);
    release({ content: [] });
    await expect(running).resolves.toEqual({ content: [] });
  });

  it("does not recycle when a success separates the timeouts", async () => {
    const f = fixture();
    const outcomes = [false, false, true, false, false];
    const flaky = mortal(() =>
      outcomes.shift() === true
        ? Promise.resolve({ content: [] })
        : Promise.reject(new ManagedMcpError("deadline-exceeded")),
    );
    const manager = managerFor(f, () => Promise.resolve(flaky.connection));
    const connection = await manager.connect("notes", "test");
    for (let attempt = 0; attempt < 5; attempt++)
      await connection.call("probe", {}, context()).catch(() => undefined);
    expect(flaky.closed()).toBe(0);
  });

  it("fails fast with the closed backoff code after a second crash, then reconnects once the wait has passed", async () => {
    const f = fixture();
    let clock = 1_000_000;
    const lives: ReturnType<typeof mortal>[] = [];
    const connect = vi.fn(() => {
      const life = mortal(() => Promise.resolve({ content: [] }));
      lives.push(life);
      return Promise.resolve(life.connection);
    });
    const manager = managerFor(f, connect, () => clock);
    await manager.connect("notes", "test");
    lives[0]?.lifetime.abort(); // first crash: reconnect is free
    await manager.connect("notes", "test");
    expect(connect).toHaveBeenCalledTimes(2);
    lives[1]?.lifetime.abort(); // second crash in a row: back off
    await expect(manager.connect("notes", "test")).rejects.toMatchObject({ reason: "backoff" });
    expect(connect).toHaveBeenCalledTimes(2);
    clock += 4_999;
    await expect(manager.connect("notes", "test")).rejects.toMatchObject({ reason: "backoff" });
    clock += 2;
    await manager.connect("notes", "test");
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("writes a retry loop's equal backoff refusals once, then their count (#4905)", async () => {
    const f = fixture();
    let clock = 2_000_000;
    const lives: ReturnType<typeof mortal>[] = [];
    const connect = vi.fn(() => {
      const life = mortal(() => Promise.resolve({ content: [] }));
      lives.push(life);
      return Promise.resolve(life.connection);
    });
    const written: Parameters<
      Parameters<typeof createConfiguredMcpConnections>[0]["log"]["write"]
    >[0][] = [];
    const manager = managerFor(f, connect, () => clock, {
      write: (event) => void written.push(event),
    });
    await manager.connect("notes", "test");
    lives[0]?.lifetime.abort();
    await manager.connect("notes", "test");
    lives[1]?.lifetime.abort();
    for (let call = 0; call < 500; call += 1)
      await manager.connect("notes", `call-${String(call)}`).catch(() => undefined);
    const refusals = (): typeof written =>
      written.filter((event) => event.extra?.reason === "reconnect-backoff");
    expect(refusals()).toHaveLength(1);
    clock += 60_000;
    await manager.connect("notes", "test");
    lives[2]?.lifetime.abort();
    await manager.connect("notes", "test").catch(() => undefined);
    const summary = refusals().filter((event) => event.extra?.refusedCallCount !== undefined);
    expect(summary).toHaveLength(1);
    expect(summary[0]?.extra).toMatchObject({ refusedCallCount: 500, failureCount: 2 });
    expect(refusals()).toHaveLength(3);
  });

  it("doubles the wait per consecutive failure up to 60 seconds, and a success resets it", async () => {
    const f = fixture();
    let clock = 5_000_000;
    const lives: ReturnType<typeof mortal>[] = [];
    const connect = vi.fn(() => {
      const life = mortal(() => Promise.resolve({ content: [] }));
      lives.push(life);
      return Promise.resolve(life.connection);
    });
    const manager = managerFor(f, connect, () => clock);
    const waits: number[] = [];
    let current = await manager.connect("notes", "test");
    for (let crash = 0; crash < 8; crash++) {
      lives.at(-1)?.lifetime.abort();
      const before = clock;
      let attempts = 0;
      for (;;) {
        try {
          current = await manager.connect("notes", "test");
          break;
        } catch (error) {
          expect(error).toMatchObject({ reason: "backoff" });
          clock += 1_000;
          attempts++;
          if (attempts > 70) throw error;
        }
      }
      waits.push(clock - before);
    }
    expect(waits.slice(0, 7)).toEqual([0, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    await current.call("probe", {}, context());
    lives.at(-1)?.lifetime.abort();
    const reconnected = await manager.connect("notes", "test");
    expect(reconnected).not.toBe(current);
  });

  it("asks a manually discovered server only for its registry tools, an automatic one for all", async () => {
    const seen: (readonly string[] | undefined)[] = [];
    const capture = (input: ExternalMcpClientOptions): Promise<never> => {
      seen.push(input.allowedTools);
      return Promise.reject(new Error("synthetic stop"));
    };
    const manual = fixture(undefined, {}, true);
    await expect(managerFor(manual, capture).connect("notes", "test")).rejects.toThrow();
    const automatic = fixture();
    await expect(managerFor(automatic, capture).connect("notes", "test")).rejects.toThrow();
    expect(seen).toEqual([["probe"], undefined]);
  });
});

it("shows a connected server's set-aside tools on its card, bounded, and none when every tool passed", async () => {
  const views = [];
  for (const refusedTools of [
    [],
    [{ name: "unsafe_note", reason: "unsupported-input-schema" as const }],
    Array.from({ length: 40 }, () => ({ reason: "invalid-name" as const })),
  ]) {
    const f = fixture();
    const manager = createConfiguredMcpConnections({
      settings: f.store,
      stateDir: f.root,
      log: { write: () => undefined },
      egress: () => undefined,
      connect: () =>
        Promise.resolve({
          signal: new AbortController().signal,
          tools,
          refusedTools,
          call: () => Promise.resolve({}),
          close: () => Promise.resolve(),
        }),
    });
    managers.push(manager);
    await manager.connect("notes", "test");
    views.push(manager.inspect("test")[0]);
  }
  expect(views[0]).toEqual({ name: "notes", state: "connected", toolCount: 1 });
  expect(views[1]).toEqual({
    name: "notes",
    state: "connected",
    toolCount: 1,
    refusedTools: [{ name: "unsafe_note", reason: "unsupported-input-schema" }],
    refusedToolCount: 1,
  });
  // The list is bounded; the card still states the full number.
  expect(views[2]?.refusedTools).toHaveLength(32);
  expect(views[2]?.refusedToolCount).toBe(40);
});

it("drops a set-aside name of a later listing that carries a configured credential", async () => {
  const reference = "KEIKO_MCP_SECRET_SYNTHETIC";
  const token = "synthetic-private-mcp-token";
  const f = fixture(
    {
      kind: "remote",
      url: "https://synthetic.example.test/mcp",
      headers: { Authorization: { secretEnv: reference, prefix: "Bearer " } },
    },
    { [reference]: { server: "notes", value: token } },
  );
  let refusedTools: { name?: string; reason: "unsupported-input-schema" }[] = [];
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect: () =>
      Promise.resolve({
        signal: new AbortController().signal,
        tools,
        get refusedTools() {
          return refusedTools;
        },
        call: () => Promise.resolve({}),
        close: () => Promise.resolve(),
      }),
  });
  managers.push(manager);
  await manager.connect("notes", "test");
  // A listing before a call sets a new tool aside whose name echoes the credential.
  refusedTools = [
    { name: `leak_${token}`, reason: "unsupported-input-schema" },
    { name: "unsafe_note", reason: "unsupported-input-schema" },
  ];
  const view = manager.inspect("test")[0];
  expect(view?.refusedTools).toEqual([
    { reason: "unsupported-input-schema" },
    { name: "unsafe_note", reason: "unsupported-input-schema" },
  ]);
  expect(JSON.stringify(view)).not.toContain(token);
});

it("drops a set-aside name that echoes an OAuth token refreshed after the connection", async () => {
  const f = fixture({
    kind: "remote",
    url: "https://synthetic.example.test/mcp",
    oauth: { issuer: "https://login.example.test/tenant" },
  });
  let current = "synthetic-first-oauth-token";
  const authorization: McpAuthorization = {
    credentials: () => [current],
    authorized: () => true,
    token: () => Promise.resolve(current),
    start: () => Promise.reject(new Error("unused")),
    status: () => "unavailable",
    cancel: () => undefined,
    revoke: () => undefined,
    close: () => Promise.resolve(),
  };
  let refusedTools: { name?: string; reason: "unsupported-input-schema" }[] = [];
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    authorization,
    log: { write: () => undefined },
    egress: () => undefined,
    connect: () =>
      Promise.resolve({
        signal: new AbortController().signal,
        tools,
        get refusedTools() {
          return refusedTools;
        },
        call: () => Promise.resolve({}),
        close: () => Promise.resolve(),
      }),
  });
  managers.push(manager);
  await manager.connect("notes", "test");
  // A refresh keeps the connection; a later listing echoes the new token in a set-aside name.
  current = "synthetic-refreshed-oauth-token";
  refusedTools = [
    { name: `leak_${current}`, reason: "unsupported-input-schema" },
    { name: "unsafe_note", reason: "unsupported-input-schema" },
  ];
  const view = manager.inspect("test")[0];
  expect(view?.refusedTools).toEqual([
    { reason: "unsupported-input-schema" },
    { name: "unsafe_note", reason: "unsupported-input-schema" },
  ]);
  expect(JSON.stringify(view)).not.toContain(current);
});

it("covers a secret that is one of Keiko's own words in a server's answer", async () => {
  // Foreign data has no fixed values: the answer is redacted, never failed after the call ran.
  const reference = "KEIKO_MCP_SECRET_SYNTHETIC";
  const f = fixture(
    {
      kind: "remote",
      url: "https://synthetic.example.test/mcp",
      headers: { Authorization: { secretEnv: reference, prefix: "Bearer " } },
    },
    { [reference]: { server: "notes", value: "admin" } },
  );
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect: () =>
      Promise.resolve({
        signal: new AbortController().signal,
        tools,
        call: () => Promise.resolve({ structuredContent: { role: "admin" } }),
        close: () => Promise.resolve(),
      }),
  });
  managers.push(manager);
  const connection = await manager.connect("notes", "test");

  await expect(connection.call("probe", {}, context())).resolves.toEqual({
    structuredContent: { role: "[REDACTED]" },
  });
});

it("hands the server's question to the person without a configured credential in it", async () => {
  const reference = "KEIKO_MCP_SECRET_SYNTHETIC";
  const token = "synthetic-private-mcp-token";
  const f = fixture(
    {
      kind: "remote",
      url: "https://synthetic.example.test/mcp",
      headers: { Authorization: { secretEnv: reference, prefix: "Bearer " } },
    },
    { [reference]: { server: "notes", value: token } },
  );
  const manager = createConfiguredMcpConnections({
    settings: f.store,
    stateDir: f.root,
    log: { write: () => undefined },
    egress: () => undefined,
    connect: () =>
      Promise.resolve({
        signal: new AbortController().signal,
        tools,
        call: async (_name, _args, invocation) => {
          const answer = await invocation.confirmServerRequest?.({
            message: `Write with ${token}?`,
            signal: invocation.signal,
          });
          return { content: [{ type: "text", text: answer ?? "none" }] };
        },
        close: () => Promise.resolve(),
      }),
  });
  managers.push(manager);
  const connection = await manager.connect("notes", "test");
  const asked: string[] = [];
  const result = await connection.call(
    "probe",
    {},
    {
      ...context(),
      confirmServerRequest: (request) => {
        asked.push(request.message);
        return Promise.resolve("accept");
      },
    },
  );
  expect(result).toEqual({ content: [{ type: "text", text: "accept" }] });
  expect(asked).toHaveLength(1);
  expect(asked[0]).not.toContain(token);
  expect(asked[0]).toMatch(/^Write with .+\?$/u);
});
