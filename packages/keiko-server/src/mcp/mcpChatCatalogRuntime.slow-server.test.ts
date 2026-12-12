// Owner decision 2026-12-12: one slow MCP server never holds back a Chat turn or the other servers.
// A turn admits the servers that answered within its discovery budget; the slow one keeps
// connecting and joins a later turn.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExternalMcpConnection } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  MCP_CHAT_DISCOVERY_TURN_BUDGET_MS,
  installMcpChatCatalogRuntime,
} from "./mcpChatCatalogRuntime.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const step of cleanup.splice(0)) await step();
});

function server(name: string): McpServerDefinition {
  return {
    name,
    description: `${name} fixture`,
    enabled: true,
    transport: { kind: "local", command: [process.execPath], environment: {} },
    tools: { [`${name}_status`]: "read" },
  };
}

function connection(name: string): ExternalMcpConnection {
  return {
    signal: new AbortController().signal,
    tools: [
      {
        name: `${name}_status`,
        inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      },
    ],
    call: () => Promise.resolve({ content: [{ type: "text", text: "ready" }] }),
    close: () => Promise.resolve(),
  };
}

function fixture(): { deps: UiHandlerDeps; arrive: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-mcp-slow-")));
  const base = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(root, "evidence"),
    uiDbPath: join(root, "ui.db"),
    env: { KEIKO_STATE_DIR: root },
  });
  const settings = base.mcpSettings;
  if (settings === undefined) throw new Error("Missing MCP settings owner");
  const snapshot = settings.read("slow-mcp-test");
  settings.update(
    { expectedRevision: snapshot.revision, servers: [server("fast"), server("slow")], secrets: {} },
    "slow-mcp-test",
  );
  let arrive: () => void = () => undefined;
  const slow = new Promise<ExternalMcpConnection>((resolve) => {
    arrive = (): void => {
      resolve(connection("slow"));
    };
  });
  const connections: NonNullable<UiHandlerDeps["mcpConnections"]> = {
    inspect: () => [],
    connect: (name) => (name === "slow" ? slow : Promise.resolve(connection("fast"))),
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
  return { deps, arrive };
}

// The servers whose tools a catalog offers, read off the provider tool names (`mcp_<server>_…`).
function servers(tools: readonly { readonly name: string }[] | undefined): readonly string[] {
  return (tools ?? []).map((tool) => /^mcp_([a-z]+)_/u.exec(tool.name)?.[1] ?? tool.name).sort();
}

it("admits the servers that answered and leaves a slow one for a later turn", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { deps, arrive } = fixture();
  const turn = deps.mcpChatCatalog?.get("slow-mcp-turn-1");
  await vi.advanceTimersByTimeAsync(MCP_CHAT_DISCOVERY_TURN_BUDGET_MS - 1);
  let settled = false;
  void turn?.then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  const first = await turn;
  expect(servers(first?.tools)).toEqual(["fast"]);

  arrive();
  const second = await deps.mcpChatCatalog?.get("slow-mcp-turn-2");
  expect(servers(second?.tools)).toEqual(["fast", "slow"]);
});

it("waits for every server that answers within the budget", async () => {
  const { deps, arrive } = fixture();
  arrive();
  const catalog = await deps.mcpChatCatalog?.get("slow-mcp-turn-3");
  expect(servers(catalog?.tools)).toEqual(["fast", "slow"]);
});
