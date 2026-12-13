// Owner decision 2026-12-12: one slow MCP server never holds back a Chat turn or the other servers.
// A turn admits the servers that answered within its discovery budget; the slow one keeps
// connecting and joins a later turn.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExternalMcpConnection } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import type { ChatMessage } from "../store/index.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import { createChatToolTurn } from "../chat-tool-runtime.js";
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

// A Stop ends the turn's wait for a server still connecting at once (Codex review on #4681): the
// same-Chat lane is released promptly, and the shared connection keeps warming for later turns.
it("ends a stopped turn's discovery wait at once and keeps the slow connection for a later turn", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { deps, arrive } = fixture();
  const stop = new AbortController();
  const turn = deps.mcpChatCatalog?.get("slow-mcp-stopped", undefined, stop.signal);
  await vi.advanceTimersByTimeAsync(1_000);
  stop.abort();
  await vi.advanceTimersByTimeAsync(0);
  let settled = false;
  void turn?.then(() => {
    settled = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(true);
  expect(await turn).toBeUndefined();

  arrive();
  const later = await deps.mcpChatCatalog?.get("slow-mcp-after-stop");
  expect(servers(later?.tools)).toEqual(["fast", "slow"]);
});

it("takes no catalog for a turn already stopped", async () => {
  const { deps } = fixture();
  const stop = new AbortController();
  stop.abort();
  expect(await deps.mcpChatCatalog?.get("slow-mcp-prestopped", undefined, stop.signal)).toBe(
    undefined,
  );
});

function chatMessage(chatId: string): ChatMessage {
  return {
    id: `message-${chatId}`,
    chatId,
    role: "user",
    content: "Status?",
    timestamp: Date.now(),
  } as ChatMessage;
}

it.each([
  ["a Chat without other sources", false],
  ["a Chat that also reads its knowledge", true],
])("hands a Stop into the discovery wait of %s", async (_name, knowledge) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { deps } = fixture();
  const project = deps.store.createProject(process.cwd());
  const created = deps.store.createChat(project.path, "Stop fixture", "synthetic");
  const chat = knowledge
    ? deps.store.updateChat(created.id, {
        localKnowledgeScope: {
          kind: "capsule",
          capsuleId: "pod-stop" as KnowledgeCapsuleId,
          connectedAtMs: 1,
        },
      })
    : created;
  const catalog = deps.mcpChatCatalog;
  if (catalog === undefined) throw new Error("Missing MCP Chat catalog");
  const get = vi.spyOn(catalog, "get");
  const stop = new AbortController();
  const turn = createChatToolTurn(deps, "synthetic", chatMessage(chat.id), stop.signal, "stop");
  await vi.advanceTimersByTimeAsync(1_000);
  stop.abort();
  let settled = false;
  void turn.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(get).toHaveBeenCalledWith(expect.any(String), undefined, stop.signal);
  expect(settled).toBe(true);
});
