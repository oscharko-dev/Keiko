import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { deepFreeze } from "@oscharko-dev/keiko-contracts/runtime/deep-freeze";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpFailure,
  ManagedMcpInvocationContext,
  ManagedMcpLogPort,
  ManagedMcpProvider,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { recordManagedMcp } from "./activity.js";
import {
  CONNECTOR_MCP_PROTOCOL_VERSIONS,
  ConnectorStdioTransport,
} from "./connector-stdio-transport.js";
import { ManagedMcpError, definitionIdentity, toolDefinition, toolsOf } from "./definitions.js";
import { capturedResult, hasReservedArgument, validatorFor } from "./tool-validation.js";

interface ConnectorStdioOptions {
  readonly server: { readonly name: string; readonly version: string };
  readonly instructions: string;
  readonly provider: ManagedMcpProvider<ManagedMcpInvocationContext>;
  readonly writesEnabled: boolean;
  readonly log: ManagedMcpLogPort;
  readonly onProtocolError: () => void;
  readonly streams?: { readonly input: Readable; readonly output: Writable };
}

interface Activity {
  readonly log: ManagedMcpLogPort;
  readonly toolCount: number;
  readonly registrySha256: string;
}

function record(
  activity: Activity,
  context: ManagedMcpInvocationContext,
  phase: "started" | "completed" | "failed",
  reason?: ManagedMcpFailure,
): void {
  recordManagedMcp(
    activity.log,
    context.correlationId,
    phase,
    activity.toolCount,
    activity.registrySha256,
    reason,
    { invocationId: context.invocationId },
  );
}

function toolFailure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function assertArguments(
  tool: ManagedMcpTool<ManagedMcpInvocationContext>,
  args: CatalogJsonObject,
): void {
  if (
    hasReservedArgument(args) ||
    Buffer.byteLength(JSON.stringify(args)) > tool.descriptor.bounds.maxArgumentBytes
  )
    throw new ManagedMcpError("invalid-arguments");
}

function completedTool(accepted: boolean, structuredContent: CatalogJsonObject): CallToolResult {
  const text = accepted
    ? "Connector operation completed. See the structured result."
    : "The connector refused or could not complete the operation. See the structured result.";
  return { isError: !accepted, content: [{ type: "text", text }], structuredContent };
}

async function execute(
  tool: ManagedMcpTool<ManagedMcpInvocationContext>,
  args: CatalogJsonObject,
  signal: AbortSignal,
  writesEnabled: boolean,
  activity: Activity,
): Promise<CallToolResult> {
  const id = randomUUID();
  const deadline = AbortSignal.timeout(tool.descriptor.bounds.maxDurationMs);
  const invocation = AbortSignal.any([signal, deadline]);
  const context = {
    signal: invocation,
    invocationId: id,
    correlationId: id,
    beforeEffect: (): boolean => !invocation.aborted && (writesEnabled || tool.risk === "read"),
  };
  try {
    record(activity, context, "started");
    if (tool.risk === "write" && !writesEnabled) {
      record(activity, context, "failed", "not-admitted");
      return toolFailure(
        "Writes are disabled. Enable the connector write profile to allow this operation.",
      );
    }
    if (invocation.aborted) throw new ManagedMcpError("aborted");
    assertArguments(tool, args);
    const result = await tool.execute(args, context);
    const structuredContent = await capturedResult(tool, result);
    const accepted = result.isError !== true;
    if (accepted) record(activity, context, "completed");
    else record(activity, context, "failed", "tool-error");
    return completedTool(accepted, structuredContent);
  } catch (error) {
    const reason = error instanceof ManagedMcpError ? error.reason : "tool-error";
    record(activity, context, "failed", reason);
    return toolFailure(
      "The connector could not complete the operation. Check the Activity Log before retrying.",
    );
  }
}

function snapshot(
  provider: ConnectorStdioOptions["provider"],
): readonly ManagedMcpTool<ManagedMcpInvocationContext>[] {
  return deepFreeze(
    toolsOf([provider]).map(({ execute, ...tool }) => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) throw new ManagedMcpError("invalid-arguments");
      return { ...structuredClone(tool), execute };
    }),
  );
}

function registerTools(
  server: McpServer,
  tools: readonly ManagedMcpTool<ManagedMcpInvocationContext>[],
  activity: Activity,
  writesEnabled: boolean,
): void {
  for (const tool of tools) {
    const definition = toolDefinition(tool);
    server.registerTool(
      tool.name,
      {
        title: definition.title ?? tool.name,
        description: tool.descriptor.description,
        inputSchema: validatorFor(tool.descriptor.inputSchema),
        outputSchema: validatorFor(tool.descriptor.resultSchema),
        annotations: { ...definition.annotations },
      },
      (args, { mcpReq }) => execute(tool, args, mcpReq.signal, writesEnabled, activity),
    );
  }
}

/** A local connector edge over the same validated declarations as the managed host. */
export function serveConnectorStdio(options: ConnectorStdioOptions): {
  close: () => Promise<void>;
} {
  const tools = snapshot(options.provider);
  const activity = {
    log: options.log,
    toolCount: tools.length,
    registrySha256: sha256Hex(definitionIdentity(tools.map(toolDefinition))),
  };
  return serveStdio(
    () => {
      const server = new McpServer(options.server, {
        instructions: options.instructions,
        supportedProtocolVersions: [...CONNECTOR_MCP_PROTOCOL_VERSIONS],
        maxToolInputElements: 10_000,
      });
      registerTools(server, tools, activity, options.writesEnabled);
      return server;
    },
    {
      legacy: "serve",
      transport: new ConnectorStdioTransport(options.streams?.input, options.streams?.output),
      onerror: options.onProtocolError,
    },
  );
}
