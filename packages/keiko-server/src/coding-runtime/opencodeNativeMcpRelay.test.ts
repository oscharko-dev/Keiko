import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { ServerLogEvent, ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

import { createMcpCredentialRelay } from "../mcp/mcpCredentialRelay.js";
import { CODING_MCP_RELAY_MAX_BINDINGS } from "./codingRunCeilings.js";
import { openCodeNativeMcpAdmission } from "./opencodeNativeMcp.js";
import {
  bindNativeMcpRelays,
  prepareMappedMcpCatalog,
  recoverNativeMcpRun,
} from "./opencodeNativeMcpRelay.js";
import { deferred } from "../_support.js";
import type { ExternalMcpConnection } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";

const SECRET = "wiki-secret-canary";
const ORIGIN = "http://127.0.0.1:1983";

function credentialed(name: string, secretEnv: string): McpServerDefinition {
  return {
    name,
    description: undefined,
    enabled: true,
    transport: {
      kind: "remote",
      url: `https://${name}.example.test/mcp`,
      headers: { Authorization: { secretEnv, prefix: "Bearer " } },
    },
    tools: { find: "read" },
  };
}

function sink(): { readonly sink: ServerLogSink; readonly records: ServerLogEvent[] } {
  const records: ServerLogEvent[] = [];
  return { sink: { write: (event) => void records.push(event) }, records };
}

function lines(records: readonly ServerLogEvent[]): readonly Readonly<Record<string, unknown>>[] {
  return records.map((record) =>
    expectActivityLogProof(
      "coding-runtime.mcp-relay.emitted-line",
      formatActivityLogProofLine(record),
    ),
  );
}

describe("a native run's MCP relay bindings (#3903 AC3)", () => {
  it("binds each credentialed server whose secret Keiko holds and leaves the others out", () => {
    const relay = createMcpCredentialRelay();
    const { sink: activityLog, records } = sink();
    const endpoints = bindNativeMcpRelays({
      servers: [
        credentialed("wiki", "KEIKO_MCP_SECRET_WIKI"),
        credentialed("crm", "KEIKO_MCP_SECRET_CRM"),
      ],
      mode: "autonomous-delivery",
      runId: "run-relay",
      relay: { relay, origin: ORIGIN, secrets: { KEIKO_MCP_SECRET_WIKI: SECRET } },
      activityLog,
    });
    expect([...endpoints.keys()]).toEqual(["wiki"]);
    const endpoint = endpoints.get("wiki");
    expect(endpoint?.url).toMatch(
      /^http:\/\/127\.0\.0\.1:1983\/api\/coding-sidecar\/mcp\/[\w-]{22}$/u,
    );
    const relayId = endpoint?.url.split("/").at(-1) ?? "";
    expect(relay.authenticate(relayId, endpoint?.capability)?.target).toEqual({
      runId: "run-relay",
      url: "https://wiki.example.test/mcp",
      headers: { Authorization: `Bearer ${SECRET}` },
      // The bare credential too, so a server that echoes it is answered without it (#3903 AC3).
      secrets: [SECRET],
    });
    expect(lines(records)).toEqual([
      expect.objectContaining({
        action: "bind",
        outcome: "bound",
        relayedServerCount: 1,
        refusedServerCount: 1,
        reason: "secret-unavailable",
        correlationId: "run-relay",
      }),
    ]);
    expect(JSON.stringify(records)).not.toContain(SECRET);
  });

  // #4698 review: a run's relays are reserved as one; a relay without room for all of them refuses
  // the launch as retryable instead of starting the run with part of its tools.
  it("refuses the launch, retryable and binding nothing, when the relay lacks room for every server", () => {
    const relay = createMcpCredentialRelay();
    for (let index = 0; index < CODING_MCP_RELAY_MAX_BINDINGS - 1; index += 1)
      expect(
        relay.bind({ runId: "run-other", url: "https://mcp.test/", headers: {}, secrets: [] }),
      ).toBeDefined();
    const { sink: activityLog, records } = sink();
    const bind = (): unknown =>
      bindNativeMcpRelays({
        servers: [
          credentialed("wiki", "KEIKO_MCP_SECRET_WIKI"),
          credentialed("crm", "KEIKO_MCP_SECRET_CRM"),
        ],
        mode: "autonomous-delivery",
        runId: "run-relay",
        relay: {
          relay,
          origin: ORIGIN,
          secrets: { KEIKO_MCP_SECRET_WIKI: SECRET, KEIKO_MCP_SECRET_CRM: SECRET },
        },
        activityLog,
      });
    expect(bind).toThrow(
      expect.objectContaining({
        failureCode: "host-unavailable",
        retryable: true,
        reason: "mcp-relay-capacity",
      }),
    );
    // Nothing of the run was bound: the one free place is still free.
    expect(
      relay.bind({ runId: "run-other", url: "https://mcp.test/", headers: {}, secrets: [] }),
    ).toBeDefined();
    expect(lines(records)).toEqual([
      expect.objectContaining({ outcome: "refused", refusedServerCount: 2, relayedServerCount: 0 }),
    ]);
  });

  it("binds nothing below Full access, and refuses every server without a relay", () => {
    const servers = [credentialed("wiki", "KEIKO_MCP_SECRET_WIKI")];
    const { sink: activityLog, records } = sink();
    expect(
      bindNativeMcpRelays({
        servers,
        mode: "supervised-coding",
        runId: "run-relay",
        relay: undefined,
        activityLog,
      }).size,
    ).toBe(0);
    expect(records).toEqual([]);
    expect(
      bindNativeMcpRelays({
        servers,
        mode: "autonomous-delivery",
        runId: "run-relay",
        relay: undefined,
        activityLog,
      }).size,
    ).toBe(0);
    expect(lines(records)).toEqual([
      expect.objectContaining({
        outcome: "refused",
        reason: "relay-unavailable",
        refusedServerCount: 1,
      }),
    ]);
  });
});

it("routes local and token-backed servers through the shared manager and revokes stale bindings", async () => {
  const relay = createMcpCredentialRelay();
  const generation = new AbortController();
  const local: McpServerDefinition = {
    ...credentialed("local", "KEIKO_MCP_SECRET_LOCAL"),
    transport: {
      kind: "local",
      command: ["/synthetic/executable"],
      environment: {},
      secretEnvironment: { TOKEN: { secretEnv: "KEIKO_MCP_SECRET_LOCAL" } },
    },
  };
  const remote = credentialed("remote", "KEIKO_MCP_SECRET_REMOTE");
  const serve = vi.fn(() => Promise.resolve(new Response("managed")));
  const endpoints = bindNativeMcpRelays({
    servers: [local, remote],
    mode: "autonomous-delivery",
    runId: "shared-run",
    relay: {
      relay,
      origin: ORIGIN,
      secrets: {},
      managed: { generation: () => generation.signal, serve },
    },
    activityLog: undefined,
  });
  expect([...endpoints.keys()]).toEqual(["local", "remote"]);
  for (const mode of ["governed-assist", "supervised-coding"]) {
    const grants = openCodeNativeMcpAdmission({
      servers: [local, remote],
      mode,
      home: "/synthetic/home",
      relays: endpoints,
      managed: true,
    });
    expect(Object.keys(grants.config.servers)).toEqual(["local", "remote"]);
    expect(grants.grants.actions.get("local_find")).toMatchObject({ remote: true, managed: true });
  }
  const admission = openCodeNativeMcpAdmission({
    servers: [local, remote],
    mode: "autonomous-delivery",
    home: "/synthetic/home",
    relays: endpoints,
    managed: true,
  });
  expect(JSON.stringify(admission.config)).not.toContain("KEIKO_MCP_SECRET");
  expect(JSON.stringify(admission.config)).not.toContain("/synthetic/executable");
  const endpoint = endpoints.get("local");
  if (endpoint === undefined) throw new Error("Missing relay");
  const relayId = new URL(endpoint.url).pathname.split("/").at(-1) ?? "";
  const bound = relay.authenticate(relayId, endpoint.capability);
  const request = {
    method: "POST" as const,
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode("{}"),
    signal: new AbortController().signal,
    correlationId: "shared-run",
  };
  await bound?.target.upstream?.(bound.target.url, request);
  expect(serve).toHaveBeenCalledOnce();
  expect(serve).toHaveBeenCalledWith(
    "local",
    expect.any(Request),
    expect.objectContaining({
      correlationId: "shared-run",
      invocationId: expect.any(String) as unknown,
    }),
    expect.any(Function),
  );
  generation.abort();
  expect(bound?.signal.aborted).toBe(true);
  expect(relay.authenticate(relayId, endpoint.capability)).toBeUndefined();
  const unavailable = openCodeNativeMcpAdmission({
    servers: [local, remote],
    mode: "autonomous-delivery",
    home: "/synthetic/home",
    relays: new Map(),
    managed: true,
  });
  expect(unavailable.config.servers).toEqual({});
});

it("withdraws all native relay capabilities once before requesting uncertain-write recovery", async () => {
  const relay = createMcpCredentialRelay();
  const generation = new AbortController();
  const { sink: activityLog, records } = sink();
  const other = relay.bind({
    runId: "other-run",
    url: "https://other.example.test",
    headers: {},
    secrets: [],
  });
  if (other === undefined) throw new TypeError("missing synthetic second run");
  const recover = vi.fn((): Promise<void> => {
    if (endpoint === undefined) throw new TypeError("missing synthetic endpoint");
    const id = new URL(endpoint.url).pathname.split("/").at(-1) ?? "";
    expect(relay.authenticate(id, endpoint.capability)).toBeUndefined();
    return Promise.resolve();
  });
  const bindings = bindNativeMcpRelays({
    servers: [credentialed("synthetic", "KEIKO_MCP_SECRET_SYNTHETIC")],
    mode: "autonomous-delivery",
    runId: "uncertain-run",
    activityLog,
    onUncertainMutation: recover,
    relay: {
      relay,
      origin: ORIGIN,
      secrets: {},
      managed: {
        generation: () => generation.signal,
        serve: async (_name, _request, context): Promise<Response> => {
          await Promise.all([context.onUncertainMutation?.(), context.onUncertainMutation?.()]);
          return new Response("synthetic failure", { status: 502 });
        },
      },
    },
  });
  const endpoint = bindings.get("synthetic");
  if (endpoint === undefined) throw new TypeError("missing synthetic binding");
  const id = new URL(endpoint.url).pathname.split("/").at(-1) ?? "";
  const bound = relay.authenticate(id, endpoint.capability);
  await bound?.target.upstream?.(bound.target.url, {
    method: "POST",
    headers: {},
    body: new TextEncoder().encode("{}"),
    signal: new AbortController().signal,
    correlationId: "shared-run",
  });
  expect(recover).toHaveBeenCalledOnce();
  expect(bound?.signal.aborted).toBe(true);
  expect(relay.authenticate(other.relayId, other.capability)).toBeDefined();
  expect(lines(records)).toContainEqual(
    expect.objectContaining({
      action: "request",
      outcome: "failed",
      reason: "mutation-outcome-unknown",
      correlationId: "uncertain-run",
    }),
  );
});

it("publishes recovery before authority revocation and retains revocation when publication fails", async () => {
  const order: string[] = [];
  const revoke = vi.fn(() => {
    order.push("revoke");
    return true;
  });
  const mark = vi.fn(() => {
    order.push("mark");
    return true;
  });
  const owner = {
    runId: "uncertain-run",
    authorityLifecycle: { revokeRuntime: revoke, markRuntimeRecoveryRequired: mark },
  };
  const event = vi.fn(() => {
    order.push("recovery");
  });
  await recoverNativeMcpRun({ ...owner, onRuntimeEvent: event });
  expect(order).toEqual(["recovery", "revoke", "mark"]);
  expect(event).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "failure-redacted",
      failureCode: "recovery-required",
      runId: "uncertain-run",
    }),
  );
  await expect(
    recoverNativeMcpRun({
      ...owner,
      onRuntimeEvent: () => {
        throw new Error("synthetic event owner unavailable");
      },
    }),
  ).rejects.toThrow("synthetic event owner unavailable");
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(mark).toHaveBeenCalledTimes(2);
});

describe("Windows MCP admission", () => {
  async function queueAbort(controller: AbortController): Promise<void> {
    await yieldToEventLoop();
    controller.abort();
  }

  it.each(["run", "settings", "client"] as const)(
    "services queued %s cancellation before accepting a warm catalogue",
    async (owner) => {
      const run = new AbortController();
      const generation = new AbortController();
      const client = new AbortController();
      const current = vi.fn(() => generation.signal);
      let queued = owner === "run" ? queueAbort(run) : undefined;
      const connect = vi.fn((): Promise<ExternalMcpConnection> => {
        if (owner !== "run") {
          const retired = owner === "settings" ? generation : client;
          queued = queueAbort(retired);
        }
        return Promise.resolve({
          signal: client.signal,
          tools: [{ name: "find", description: "Find a note.", inputSchema: { type: "object" } }],
          call: () => Promise.resolve({ content: [] }),
          close: () => Promise.resolve(),
        });
      });
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      try {
        const prepared = prepareMappedMcpCatalog(
          {
            relay: createMcpCredentialRelay(),
            origin: ORIGIN,
            secrets: {},
            managed: { generation: current, serve: vi.fn() },
            connectMappedCatalog: connect,
          },
          [credentialed("notes", "KEIKO_MCP_SECRET_NOTES")],
          "mapped-warm-catalogue",
          run.signal,
        );
        await expect(prepared).rejects.toMatchObject({
          failureCode: "mcp-server-unavailable",
          reason: "mapped-mcp-catalog-unavailable",
        });
        expect(current).toHaveBeenCalledTimes(owner === "run" ? 0 : 1);
        expect(connect).toHaveBeenCalledTimes(owner === "run" ? 0 : 1);
      } finally {
        platform.mockRestore();
        await queued;
      }
    },
  );
});

it.each(["run", "settings"] as const)(
  "ends mapped catalogue discovery on %s cancellation",
  async (owner) => {
    const started = deferred<undefined>();
    const pending = deferred<ExternalMcpConnection>();
    const run = new AbortController();
    const generation = new AbortController();
    const result = prepareMappedMcpCatalog(
      {
        relay: createMcpCredentialRelay(),
        origin: ORIGIN,
        secrets: {},
        managed: {
          generation: () => generation.signal,
          serve: () => Promise.reject(new Error("No tool request before discovery")),
        },
        connectMappedCatalog: () => {
          started.resolve(undefined);
          return pending.promise;
        },
      },
      [credentialed("notes", "KEIKO_MCP_SECRET_NOTES")],
      "catalog-cancellation",
      run.signal,
    );
    await started.promise;
    (owner === "run" ? run : generation).abort();
    await expect(result).rejects.toMatchObject({
      failureCode: "mcp-server-unavailable",
      reason: "mapped-mcp-catalog-unavailable",
    });
    pending.resolve({
      signal: new AbortController().signal,
      tools: [{ name: "find", inputSchema: { type: "object" } }],
      call: () => Promise.resolve({ content: [] }),
      close: () => Promise.resolve(),
    });
  },
);

describe("pre-warming the shared connection at bind (finding 12)", () => {
  function bindWith(connect: (name: string, correlationId: string) => Promise<never>): {
    readonly records: ServerLogEvent[];
    readonly connect: typeof connect;
  } {
    const { sink: activityLog, records } = sink();
    const generation = new AbortController();
    bindNativeMcpRelays({
      servers: [credentialed("warm", "KEIKO_MCP_SECRET_WARM")],
      mode: "autonomous-delivery",
      runId: "warm-run",
      activityLog,
      relay: {
        relay: createMcpCredentialRelay(),
        origin: ORIGIN,
        secrets: {},
        managed: {
          generation: () => generation.signal,
          serve: () => Promise.resolve(new Response("managed")),
          connect,
        },
      },
    });
    return { records, connect };
  }

  it("starts the server's shared connection for the run before the runtime asks for its tools", () => {
    const connect = vi.fn(() => new Promise<never>(() => undefined));
    bindWith(connect);
    expect(connect).toHaveBeenCalledExactlyOnceWith("warm", "warm-run");
  });

  it("records a failed pre-warm on the log and leaves the binding in place", async () => {
    const { records } = bindWith(() => Promise.reject(new Error("synthetic spawn failure")));
    await vi.waitFor(() => {
      expect(lines(records)).toContainEqual(
        expect.objectContaining({ action: "bind", outcome: "failed", reason: "upstream-failed" }),
      );
    });
    expect(lines(records)).toContainEqual(
      expect.objectContaining({ action: "bind", outcome: "bound", relayedServerCount: 1 }),
    );
    expect(JSON.stringify(records)).not.toContain("synthetic spawn failure");
  });
});

// #4698 review: a managed server's receipts commit only once the native response finished sending,
// so the relay hands that signal through to the managed call's context.
it("hands the response-sent signal of a relayed request to the managed call", async () => {
  const relay = createMcpCredentialRelay();
  const generation = new AbortController();
  let seen: ((listener: (sent: boolean) => void) => void) | undefined;
  let seenBeforeSend: ((check: () => boolean) => void) | undefined;
  const bindings = bindNativeMcpRelays({
    servers: [credentialed("synthetic", "KEIKO_MCP_SECRET_SYNTHETIC")],
    mode: "autonomous-delivery",
    runId: "settle-run",
    activityLog: sink().sink,
    relay: {
      relay,
      origin: ORIGIN,
      secrets: {},
      managed: {
        generation: () => generation.signal,
        serve: (_name, _request, context): Promise<Response> => {
          seen = context.onResponseSettled;
          seenBeforeSend = context.onBeforeSend;
          return Promise.resolve(new Response("{}"));
        },
      },
    },
  });
  const endpoint = bindings.get("synthetic");
  if (endpoint === undefined) throw new TypeError("missing synthetic binding");
  const id = new URL(endpoint.url).pathname.split("/").at(-1) ?? "";
  const bound = relay.authenticate(id, endpoint.capability);
  const told: boolean[] = [];
  const onResponseSettled = (listener: (sent: boolean) => void): void => {
    listener(true);
  };
  const onBeforeSend = (): void => undefined;
  await bound?.target.upstream?.(bound.target.url, {
    method: "POST",
    headers: {},
    body: new TextEncoder().encode("{}"),
    signal: new AbortController().signal,
    correlationId: "settle-run",
    onResponseSettled,
    onBeforeSend,
  });
  expect(seen).toBe(onResponseSettled);
  // The final-send hold reaches the managed call too, so a recall can hold its answer to it.
  expect(seenBeforeSend).toBe(onBeforeSend);
  seen?.((sent) => told.push(sent));
  expect(told).toEqual([true]);
});

describe("a native run's launch catalogue (#3903 AC3)", () => {
  function connection(...names: readonly string[]): ExternalMcpConnection {
    return {
      tools: names.map((name) => ({ name, inputSchema: { type: "object" } })),
    } as unknown as ExternalMcpConnection;
  }

  // Serves one run's servers from whatever connection each currently has.
  function nativeRun(servers: readonly McpServerDefinition[]): {
    readonly connections: Map<string, ExternalMcpConnection>;
    readonly request: (name: string) => Promise<Response | undefined>;
  } {
    const relay = createMcpCredentialRelay();
    const connections = new Map<string, ExternalMcpConnection>();
    const endpoints = bindNativeMcpRelays({
      servers,
      mode: "autonomous-delivery",
      runId: "pinned-run",
      activityLog: undefined,
      relay: {
        relay,
        origin: ORIGIN,
        secrets: {},
        managed: {
          generation: () => new AbortController().signal,
          serve: (name, _request, _context, checkCatalog): Promise<Response> => {
            const current = connections.get(name);
            if (current !== undefined) checkCatalog?.(current);
            return Promise.resolve(new Response("served"));
          },
        },
      },
    });
    const request = async (name: string): Promise<Response | undefined> => {
      const endpoint = endpoints.get(name);
      const bound = relay.authenticate(endpoint?.url.split("/").at(-1) ?? "", endpoint?.capability);
      return bound?.target.upstream?.(bound.target.url, {
        method: "POST",
        headers: {},
        body: new TextEncoder().encode("{}"),
        signal: new AbortController().signal,
        correlationId: "pinned-run",
      });
    };
    return { connections, request };
  }

  function server(name: string, tools: readonly string[]): McpServerDefinition {
    return {
      ...credentialed(name, "KEIKO_MCP_SECRET_PIN"),
      tools: Object.fromEntries(tools.map((tool) => [tool, "read" as const])),
    };
  }

  it("refuses a later connection that offers other tools than the run first saw", async () => {
    const run = nativeRun([server("wiki", ["find"])]);
    run.connections.set("wiki", connection("find"));
    await expect(run.request("wiki")).resolves.toBeDefined();
    // A new connection with the same granted tools is the same catalogue.
    run.connections.set("wiki", connection("find", "ungranted"));
    await expect(run.request("wiki")).resolves.toBeDefined();
    const changed = {
      tools: [{ name: "find", description: "changed", inputSchema: { type: "object" } }],
    } as unknown as ExternalMcpConnection;
    run.connections.set("wiki", changed);
    await expect(run.request("wiki")).rejects.toMatchObject({ reason: "descriptor-drift" });
  });
});
