// Codex review #7 (2026-12-12): one MCP server's tool list moving must not cancel a call in flight
// on another, healthy server. The moved server only stops new calls (its connection drains the call
// it already sent); an explicit Stop, the turn's expiry and a settings change still end every call.
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExternalMcpConnection,
  ManagedMcpInvocationContext,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import type { CatalogHandlerContext } from "../tool-catalog/catalogToolPorts.js";
import { deferred } from "../_support.js";
import type { McpChatCatalogConsumer } from "./mcpChatCatalogConsumer.js";
import {
  holdMcpChatCatalog,
  installMcpChatCatalogRuntime,
  type McpChatCatalog,
} from "./mcpChatCatalogRuntime.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
});

function server(name: string, description = `${name} fixture`): McpServerDefinition {
  return {
    name,
    description,
    enabled: true,
    transport: { kind: "local", command: [process.execPath], environment: {} },
    tools: { [`${name}_status`]: "read" },
  };
}

interface FakeServer {
  readonly connection: ExternalMcpConnection;
  /** The tool list moved: the connection retires, as `notifications/tools/list_changed` does. */
  readonly retire: () => void;
  /** Resolves the call in flight. */
  readonly answer: () => void;
  readonly started: Promise<AbortSignal>;
}

function fakeServer(name: string): FakeServer {
  const retirement = new AbortController();
  const started = deferred<AbortSignal>();
  const answer = deferred<undefined>();
  const connection: ExternalMcpConnection = {
    signal: retirement.signal,
    tools: [
      {
        name: `${name}_status`,
        inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      },
    ],
    call: async (_tool: string, _args: CatalogJsonObject, context: ManagedMcpInvocationContext) => {
      started.resolve(context.signal);
      await answer.promise;
      return { content: [{ type: "text", text: `${name} ready` }] };
    },
    close: () => Promise.resolve(),
  };
  return {
    connection,
    retire: (): void => {
      retirement.abort();
    },
    answer: (): void => {
      answer.resolve(undefined);
    },
    started: started.promise,
  };
}

function fixture(): {
  readonly deps: UiHandlerDeps;
  readonly alpha: FakeServer;
  readonly beta: FakeServer;
  readonly changeSettings: () => void;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-drift-")));
  const base = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(root, "evidence"),
    uiDbPath: join(root, "ui.db"),
    env: { KEIKO_STATE_DIR: root },
  });
  const settings = base.mcpSettings;
  if (settings === undefined) throw new Error("Missing MCP settings owner");
  const save = (servers: readonly McpServerDefinition[]): void => {
    const snapshot = settings.read("mcp-drift-test");
    settings.update(
      { expectedRevision: snapshot.revision, servers: [...servers], secrets: {} },
      "mcp-drift-test",
    );
  };
  save([server("alpha"), server("beta")]);
  const alpha = fakeServer("alpha");
  const beta = fakeServer("beta");
  const connections: NonNullable<UiHandlerDeps["mcpConnections"]> = {
    inspect: () => [],
    connect: (name) => Promise.resolve(name === "alpha" ? alpha.connection : beta.connection),
    generation: (definition, correlation) => settings.generation(definition, correlation),
    serve: () => Promise.resolve(new Response(null, { status: 404 })),
    close: () => Promise.resolve(),
  };
  const deps = installMcpChatCatalogRuntime(Object.assign(base, { mcpConnections: connections }), {
    primary: createBufferedServerLogSink(),
    diagnostics: { record: (): void => undefined },
  });
  cleanup.push(async () => {
    await deps.dispose?.();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    deps,
    alpha,
    beta,
    changeSettings: (): void => {
      save([server("alpha", "alpha changed"), server("beta")]);
    },
  };
}

function invocation(
  signal: AbortSignal,
  id: string,
): CatalogHandlerContext<McpChatCatalogConsumer> {
  return {
    actionId: id,
    invocationId: id,
    correlationId: "mcp-drift-test",
    signal,
    beforeEffect: () => !signal.aborted,
    mutationGuard: {},
    pageSequence: 0,
    createCursor: () => "cursor",
  } as unknown as CatalogHandlerContext<McpChatCatalogConsumer>;
}

function call(
  catalog: McpChatCatalog,
  serverName: string,
  signal: AbortSignal,
): Promise<{ readonly data: unknown }> {
  // A provider tool name ends with the first hex digits of its canonical tool id.
  const digest = catalog.tools
    .find((tool) => tool.serverName === serverName)
    ?.name.split("_")
    .pop();
  const binding =
    digest === undefined
      ? undefined
      : catalog.handlerBindings.find((entry) => entry.toolRef.canonicalId.includes(`.t${digest}`));
  if (binding === undefined) throw new Error(`Missing ${serverName} binding`);
  return binding.execute({}, invocation(signal, `${serverName}-call`));
}

async function heldCatalog(deps: UiHandlerDeps): Promise<McpChatCatalog> {
  const catalog = await deps.mcpChatCatalog?.get("mcp-drift-turn");
  if (catalog === undefined) throw new Error("Missing MCP chat catalog");
  return catalog;
}

it("lets a call in flight on a healthy server settle while another server's tool list moves", async () => {
  const { deps, alpha, beta } = fixture();
  const catalog = await heldCatalog(deps);
  const release = catalog.retain();
  const turn = new AbortController();
  const pending = call(catalog, "beta", turn.signal);
  const callSignal = await beta.started;

  alpha.retire();

  expect(catalog.signal.aborted).toBe(true);
  expect(catalog.retired("alpha").aborted).toBe(true);
  expect(catalog.retired("beta").aborted).toBe(false);
  expect(catalog.revocation.aborted).toBe(false);
  expect(callSignal.aborted).toBe(false);
  beta.answer();
  await expect(pending).resolves.toMatchObject({ data: expect.anything() as unknown });
  // The moved server takes no new call; the healthy one keeps serving the turn that holds it.
  await expect(call(catalog, "alpha", turn.signal)).rejects.toThrow();
  await expect(call(catalog, "beta", turn.signal)).resolves.toMatchObject({
    data: expect.anything() as unknown,
  });
  // A new turn gets a fresh catalog; the retired one closes once its last turn released it.
  expect(await heldCatalog(deps)).not.toBe(catalog);
  release();
  await expect(call(catalog, "beta", turn.signal)).rejects.toThrow();
});

it("ends a call in flight at once when the settings change", async () => {
  const { deps, beta, changeSettings } = fixture();
  const catalog = await heldCatalog(deps);
  const release = catalog.retain();
  const pending = call(catalog, "beta", new AbortController().signal);
  void pending.catch(() => undefined);
  const callSignal = await beta.started;

  changeSettings();

  expect(catalog.revocation.aborted).toBe(true);
  expect(callSignal.aborted).toBe(true);
  await expect(pending).rejects.toThrow();
  release();
});

it("ends a call in flight at once on the turn's own Stop", async () => {
  const { deps, beta } = fixture();
  const catalog = await heldCatalog(deps);
  const release = catalog.retain();
  const turn = new AbortController();
  const pending = call(catalog, "beta", turn.signal);
  void pending.catch(() => undefined);
  const callSignal = await beta.started;

  turn.abort();

  expect(callSignal.aborted).toBe(true);
  await expect(pending).rejects.toThrow();
  release();
});

// A turn holds the catalog from the moment it takes it, not only once it is built.
function fakeTurn(signal: AbortSignal): {
  readonly signal: AbortSignal;
  readonly onFinished: (listener: () => void) => void;
  readonly finish: () => void;
} {
  const listeners: (() => void)[] = [];
  return {
    signal,
    onFinished: (listener): void => {
      listeners.push(listener);
    },
    finish: (): void => {
      for (const listener of listeners.splice(0)) listener();
    },
  };
}

it("keeps the catalog open for a turn whose other server moves while the turn is being built", async () => {
  const { deps, alpha, beta } = fixture();
  const catalog = await heldCatalog(deps);
  const built = deferred<undefined>();
  const turnSignal = new AbortController().signal;
  const opening = holdMcpChatCatalog(catalog, async () => {
    await built.promise;
    return fakeTurn(turnSignal);
  });
  alpha.retire();
  built.resolve(undefined);
  const turn = await opening;
  beta.answer();
  await expect(call(catalog, "beta", turnSignal)).resolves.toMatchObject({
    data: expect.anything() as unknown,
  });
  turn.finish();
  await expect(call(catalog, "beta", turnSignal)).rejects.toThrow();
});

it("releases the catalog when a turn fails to open or ends without finishing", async () => {
  const { deps, alpha, beta } = fixture();
  const catalog = await heldCatalog(deps);
  await expect(
    holdMcpChatCatalog(catalog, () => Promise.reject(new Error("turn refused"))),
  ).rejects.toThrow("turn refused");
  const stop = new AbortController();
  await holdMcpChatCatalog(catalog, () => fakeTurn(stop.signal));
  alpha.retire();
  beta.answer();
  // The second turn still holds the retired catalog; its Stop releases it without a finish.
  await expect(call(catalog, "beta", new AbortController().signal)).resolves.toMatchObject({
    data: expect.anything() as unknown,
  });
  stop.abort();
  await expect(call(catalog, "beta", new AbortController().signal)).rejects.toThrow();
});
