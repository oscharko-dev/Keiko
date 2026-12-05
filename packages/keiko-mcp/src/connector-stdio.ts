import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import {
  McpServer,
  type CallToolResult,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { deepFreeze } from "@oscharko-dev/keiko-contracts/runtime/deep-freeze";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpFailure,
  ManagedMcpInvocationContext,
  ManagedMcpLogPort,
  ManagedMcpProvider,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { MANAGED_MCP_PROTOCOL_VERSION } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { recordManagedMcp } from "./activity.js";
import {
  confirmationCorrelation,
  ConfirmationRequested,
  createConnectorConfirmations,
  modernConfirmationSupport,
  type ConnectorMcpInvocation,
  type ConnectorConfirmation,
} from "./connector-confirmation.js";
import { registerConnectorTemplates, type ConnectorTemplates } from "./connector-templates.js";
import { ConnectorStdioTransport } from "./connector-stdio-transport.js";
import {
  boundedDescription,
  ManagedMcpError,
  definitionIdentity,
  toolDefinition,
  toolsOf,
} from "./definitions.js";
import { capturedResult, hasReservedArgument, validatorFor } from "./tool-validation.js";

/** Revisions offered by @modelcontextprotocol/server 2.4.0, in handshake preference order. */
export const CONNECTOR_MCP_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  MANAGED_MCP_PROTOCOL_VERSION,
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
]);

interface ConnectorStdioOptions {
  readonly server: { readonly name: string; readonly version: string };
  readonly instructions: string;
  readonly provider: ManagedMcpProvider<ConnectorMcpInvocation>;
  readonly writesEnabled: boolean;
  readonly log: ManagedMcpLogPort;
  readonly onProtocolError: () => void;
  readonly assertNoCredential?: (content: string) => void;
  readonly templates?: ConnectorTemplates;
  readonly streams?: { readonly input: Readable; readonly output: Writable };
}

interface Activity {
  readonly log: ManagedMcpLogPort;
  readonly toolCount: number;
  readonly registrySha256: string;
}

interface ConnectorRuntime {
  readonly confirmations: ReturnType<typeof createConnectorConfirmations>;
  readonly activity: Activity;
  readonly writesEnabled: boolean;
  readonly protect: (content: string) => void;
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
  tool: Pick<ManagedMcpTool<ConnectorMcpInvocation>, "descriptor">,
  args: CatalogJsonObject,
): void {
  if (
    hasReservedArgument(args) ||
    Buffer.byteLength(JSON.stringify(args)) > tool.descriptor.bounds.maxArgumentBytes
  )
    throw new ManagedMcpError("invalid-arguments");
}

async function validateConnectorMcpArguments(
  tool: Pick<ManagedMcpTool<ConnectorMcpInvocation>, "descriptor">,
  args: CatalogJsonObject,
): Promise<CatalogJsonObject> {
  assertArguments(tool, args);
  const checked = await validatorFor(tool.descriptor.inputSchema)["~standard"].validate(args);
  if (checked.issues !== undefined) throw new ManagedMcpError("invalid-arguments");
  return checked.value;
}

function completedTool(
  accepted: boolean,
  structuredContent: CatalogJsonObject,
  legacy: boolean,
): CallToolResult {
  const json = JSON.stringify(structuredContent);
  const short = accepted
    ? "Connector operation completed. See the structured result."
    : "The connector refused or could not complete the operation. See the structured result.";
  const preview = legacy ? boundedDescription(json, 8192) : short;
  const text =
    legacy && preview.length !== json.length
      ? `${preview}\nResult preview truncated. Narrow the request or use structured content.`
      : preview;
  return { isError: !accepted, content: [{ type: "text", text }], structuredContent };
}

function waitForResult<T>(run: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      signal.removeEventListener("abort", cancel);
    };
    const cancel = (): void => {
      cleanup();
      reject(new ManagedMcpError("aborted"));
    };
    void run.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new ManagedMcpError("tool-error"));
      },
    );
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
}

/** A discovered operation must retain the same contract and limits as a directly listed tool. */
export async function executeConnectorMcpOperation(
  tool: ManagedMcpTool<ConnectorMcpInvocation>,
  args: CatalogJsonObject,
  context: ConnectorMcpInvocation,
): Promise<ManagedMcpToolResult> {
  const deadline = AbortSignal.timeout(tool.descriptor.bounds.maxDurationMs);
  const signal = AbortSignal.any([context.signal, deadline]);
  const scoped = {
    ...context,
    signal,
    beforeEffect: (): boolean => !signal.aborted && context.beforeEffect(),
  };
  try {
    const checked = await waitForResult(validateConnectorMcpArguments(tool, args), signal);
    signal.throwIfAborted();
    const result = await waitForResult(tool.execute(checked, scoped), signal);
    const data = await waitForResult(capturedResult(tool, result), signal);
    return { ...result, data };
  } catch (error) {
    if (deadline.aborted) throw new ManagedMcpError("deadline-exceeded");
    throw error;
  }
}

type Validation = Awaited<ReturnType<ReturnType<typeof validatorFor>["~standard"]["validate"]>>;

function trackedInput(
  tool: ManagedMcpTool<ConnectorMcpInvocation>,
  activity: Activity,
): ReturnType<typeof validatorFor> {
  const validator = validatorFor(tool.descriptor.inputSchema);
  const standard = validator["~standard"];
  return {
    ...validator,
    "~standard": {
      ...standard,
      validate: async (value): Promise<Validation> => {
        const checked = await standard.validate(value);
        if (checked.issues !== undefined)
          recordManagedMcp(
            activity.log,
            randomUUID(),
            "failed",
            activity.toolCount,
            activity.registrySha256,
            "invalid-arguments",
            { effect: "none", dispatched: false },
          );
        return checked;
      },
    },
  };
}

interface StdioCall {
  readonly sdk: ServerContext;
  readonly legacy: boolean;
  readonly supportsConfirmation: boolean | undefined;
}

function invocationFor(
  tool: ManagedMcpTool<ConnectorMcpInvocation>,
  args: CatalogJsonObject,
  call: StdioCall,
  runtime: ConnectorRuntime,
  deadline: AbortSignal,
): ConnectorMcpInvocation {
  const id = randomUUID();
  const signal = AbortSignal.any([call.sdk.mcpReq.signal, deadline]);
  const scope = {
    signal,
    invocationId: id,
    correlationId: confirmationCorrelation(call.sdk) ?? id,
    beforeEffect: (): boolean => !signal.aborted && (runtime.writesEnabled || tool.risk === "read"),
  };
  return {
    ...scope,
    confirm: (request): Promise<ConnectorConfirmation> => {
      runtime.protect(request.message);
      return runtime.confirmations.confirm(
        { ...call, tool: tool.name, args, invocation: scope },
        request,
      );
    },
  };
}

function recordInvocationExit(
  error: unknown,
  context: ConnectorMcpInvocation,
  activity: Activity,
  deadline: AbortSignal,
): CallToolResult | InputRequiredResult {
  if (error instanceof ConfirmationRequested && !context.signal.aborted) {
    record(activity, context, "completed");
    return error.result;
  }
  const failure = error instanceof ManagedMcpError ? error.reason : "tool-error";
  const reason = deadline.aborted ? "deadline-exceeded" : failure;
  record(activity, context, "failed", reason);
  return toolFailure(
    reason === "deadline-exceeded"
      ? "The connector reached its deadline. Check the current provider state before repeating a write."
      : "The connector could not complete the operation. Check the Activity Log before retrying.",
  );
}

async function execute(
  tool: ManagedMcpTool<ConnectorMcpInvocation>,
  args: CatalogJsonObject,
  call: StdioCall,
  runtime: ConnectorRuntime,
): Promise<CallToolResult | InputRequiredResult> {
  const { activity, writesEnabled, protect } = runtime;
  const deadline = AbortSignal.timeout(tool.descriptor.bounds.maxDurationMs);
  const context = invocationFor(tool, args, call, runtime, deadline);
  const { signal } = context;
  try {
    record(activity, context, "started");
    if (tool.risk === "write" && !writesEnabled) {
      record(activity, context, "failed", "not-admitted");
      return toolFailure(
        "Writes are disabled. Enable the connector write profile to allow this operation.",
      );
    }
    signal.throwIfAborted();
    assertArguments(tool, args);
    protect(JSON.stringify(args));
    const result = await waitForResult(tool.execute(args, context), signal);
    const structuredContent = await waitForResult(capturedResult(tool, result), signal);
    signal.throwIfAborted();
    protect(JSON.stringify(structuredContent));
    const accepted = result.isError !== true;
    if (accepted) record(activity, context, "completed");
    else record(activity, context, "failed", "tool-error");
    return completedTool(accepted, structuredContent, call.legacy);
  } catch (error) {
    return recordInvocationExit(error, context, activity, deadline);
  }
}

function snapshot(
  provider: ConnectorStdioOptions["provider"],
): readonly ManagedMcpTool<ConnectorMcpInvocation>[] {
  return deepFreeze(
    toolsOf([provider]).map(({ execute, ...tool }) => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) throw new ManagedMcpError("invalid-arguments");
      return { ...structuredClone(tool), execute };
    }),
  );
}

function registerTools(
  server: McpServer,
  tools: readonly ManagedMcpTool<ConnectorMcpInvocation>[],
  runtime: ConnectorRuntime,
  legacy: boolean,
  transport: ConnectorStdioTransport,
): void {
  for (const tool of tools) {
    const definition = toolDefinition(tool);
    server.registerTool(
      tool.name,
      {
        title: definition.title ?? tool.name,
        description: tool.descriptor.description,
        inputSchema: trackedInput(tool, runtime.activity),
        outputSchema: validatorFor(tool.descriptor.resultSchema),
        annotations: { ...definition.annotations },
      },
      (args, sdk) =>
        execute(
          tool,
          args,
          {
            sdk,
            legacy,
            supportsConfirmation: legacy ? transport.legacyForms : modernConfirmationSupport(sdk),
          },
          runtime,
        ),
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
  const confirmations = createConnectorConfirmations();
  const transport = new ConnectorStdioTransport(options.streams?.input, options.streams?.output);
  const runtime = {
    activity,
    confirmations,
    writesEnabled: options.writesEnabled,
    protect: options.assertNoCredential ?? ((): undefined => undefined),
  };
  return serveStdio(
    ({ era }): McpServer => {
      const server = new McpServer(options.server, {
        instructions: options.instructions,
        supportedProtocolVersions: [...CONNECTOR_MCP_PROTOCOL_VERSIONS],
        maxToolInputElements: 10_000,
        requestState: { verify: confirmations.verify },
        inputRequired: { maxRounds: 1 },
      });
      registerTools(server, tools, runtime, era === "legacy", transport);
      if (options.templates !== undefined)
        registerConnectorTemplates(
          server,
          options.templates,
          runtime.protect,
          options.onProtocolError,
        );
      return server;
    },
    {
      legacy: "serve",
      transport,
      onerror: options.onProtocolError,
    },
  );
}
