import {
  ASK_HUMAN_STATUS_TOOL_NAME,
  ASK_HUMAN_TOOL_NAME,
  ASK_HUMAN_WORKBENCH_SERVER_NAME,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  createMcpRelayEndpoint,
  createRelayedAskHumanConnection,
  noEffectError,
  type RelayedAskHumanOptions,
} from "@oscharko-dev/keiko-mcp";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { keepBasePrewarm, type CodingJiraConnections } from "../coding-runtime/codingJiraPodMcp.js";
import {
  codingRunToolServerDefinition,
  type CodingRunToolAuthority,
} from "../coding-runtime/codingRunToolRelay.js";
import {
  bindPodRelayLifetime,
  createPodRelayDisposer,
} from "../coding-runtime/connector-pod-relay.js";

const TOOLS = { [ASK_HUMAN_TOOL_NAME]: "read", [ASK_HUMAN_STATUS_TOOL_NAME]: "read" } as const;
const NAME = ASK_HUMAN_WORKBENCH_SERVER_NAME;

export interface WorkbenchAskHumanMcp {
  readonly definition: McpServerDefinition;
  readonly wrap: (base: CodingJiraConnections | undefined) => CodingJiraConnections;
  readonly close: () => Promise<void>;
}

type RunTools = Pick<RelayedAskHumanOptions, "ask" | "status">;

function admitted(
  authority: CodingRunToolAuthority,
  signal: AbortSignal,
  runId: string,
  phase: "discovery" | "effect",
): boolean {
  return (
    runId === authority.runId && !signal.aborted && authority.currentScopes(phase) !== undefined
  );
}

function relayedRequests(
  base: CodingJiraConnections | undefined,
  endpoint: ReturnType<typeof createMcpRelayEndpoint>,
  connection: ReturnType<typeof createRelayedAskHumanConnection>,
  current: (runId: string, phase: "discovery" | "effect") => boolean,
  turnSignal: (() => AbortSignal) | undefined,
): CodingJiraConnections["serve"] {
  return (name, request, context, checkCatalog) => {
    if (name !== NAME)
      return (
        base?.serve(name, request, context, checkCatalog) ??
        Promise.reject(noEffectError("not-admitted"))
      );
    if (!current(context.correlationId, "discovery"))
      return Promise.reject(noEffectError("not-admitted"));
    const turn = turnSignal?.();
    checkCatalog?.(connection);
    return endpoint.fetch(request, {
      ...context,
      beforeEffect: () =>
        !context.signal.aborted &&
        turn?.aborted !== true &&
        context.beforeEffect() &&
        current(context.correlationId, "discovery"),
    });
  };
}

/** A built-in server of this run. Every other MCP server still uses its existing connection. */
export function bindWorkbenchAskHumanMcp(
  authority: CodingRunToolAuthority,
  tools: RunTools,
  turnSignal?: () => AbortSignal,
): WorkbenchAskHumanMcp {
  const lifetime = bindPodRelayLifetime(authority.signal);
  const { signal } = lifetime;
  const current = (runId: string, phase: "discovery" | "effect"): boolean =>
    admitted(authority, signal, runId, phase);
  const connection = createRelayedAskHumanConnection({
    signal,
    ...tools,
    admitsCall: (context) => current(context.correlationId, "effect"),
  });
  const endpoint = createMcpRelayEndpoint(connection, TOOLS);
  const dispose = createPodRelayDisposer(async (): Promise<void> => {
    lifetime.abort();
    try {
      await endpoint.close();
    } finally {
      await connection.close();
    }
  });
  return {
    definition: codingRunToolServerDefinition(NAME, TOOLS, { digest: sha256Hex(authority.runId) }),
    wrap: (base) =>
      keepBasePrewarm(base, NAME, {
        generation: (server, id) => {
          if (server.name !== NAME) return base?.generation(server, id) ?? AbortSignal.abort();
          return current(id, "discovery") ? signal : AbortSignal.abort();
        },
        serve: relayedRequests(base, endpoint, connection, current, turnSignal),
      }),
    close: () => dispose(endpoint),
  };
}
