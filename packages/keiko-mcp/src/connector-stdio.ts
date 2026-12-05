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
import {
  registerConnectorTemplates,
  type ConnectorTemplateFailure,
  type ConnectorTemplates,
} from "./connector-templates.js";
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

export interface ConnectorStdioTool<
  Context extends ConnectorMcpInvocation = ConnectorMcpInvocation,
> extends ManagedMcpTool<Context> {
  /** The fixed executor's strictly declared metadata is separate from the operation's byte budget. */
  readonly argumentPayload?: "arguments";
}

interface StdioInvocation extends ConnectorMcpInvocation {
  readonly toolDigest: () => string;
}

interface ConnectorStdioOptions {
  readonly server: { readonly name: string; readonly version: string };
  readonly instructions: string;
  readonly provider: ManagedMcpProvider<ConnectorMcpInvocation>;
  readonly writesEnabled: boolean;
  readonly log: ManagedMcpLogPort;
  readonly onProtocolError: () => void;
  readonly onTemplateFailure?: (
    correlationId: string,
    failure: ConnectorTemplateFailure,
    error: unknown,
  ) => void;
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
  readonly sessionId: string;
  readonly protect: (content: string) => void;
  readonly pendingProviderWork: Set<Promise<void>>;
  readonly templateShutdown: AbortController;
  closing: boolean;
}

function record(
  activity: Activity,
  context: StdioInvocation,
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
    {
      invocationId: context.invocationId,
      toolDigest: context.toolDigest(),
      ...(reason === "invalid-arguments" ? { effect: "none", dispatched: false } : {}),
    },
  );
}

function toolFailure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

async function validateConnectorMcpArguments(
  tool: Pick<ConnectorStdioTool, "descriptor" | "argumentPayload">,
  args: CatalogJsonObject,
): Promise<CatalogJsonObject> {
  const payload = tool.argumentPayload === "arguments" ? (args.arguments ?? null) : args;
  if (
    hasReservedArgument(args) ||
    Buffer.byteLength(JSON.stringify(payload)) > tool.descriptor.bounds.maxArgumentBytes
  )
    throw new ManagedMcpError("invalid-arguments");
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

function trackProviderWork(
  runtime: ConnectorRuntime,
  run: Promise<unknown>,
  deadline?: AbortSignal,
): void {
  const bounded = deadline === undefined ? run : waitForResult(run, deadline);
  const settled = bounded.then(
    (): void => undefined,
    (): void => undefined,
  );
  runtime.pendingProviderWork.add(settled);
  void settled.then(() => {
    runtime.pendingProviderWork.delete(settled);
  });
}

async function closeWithProviderWork(
  close: () => Promise<void>,
  pending: ConnectorRuntime["pendingProviderWork"],
): Promise<void> {
  try {
    await close();
  } finally {
    await Promise.all(pending);
  }
}

/** A discovered operation must retain the same contract and limits as a directly listed tool. */
export async function executeConnectorMcpOperation(
  tool: ManagedMcpTool<ConnectorMcpInvocation>,
  args: CatalogJsonObject,
  context: ConnectorMcpInvocation,
): Promise<ManagedMcpToolResult> {
  context.selectOperation?.(tool.descriptor.toolRef.canonicalId);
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
    const work = tool.execute(checked, scoped);
    context.trackProviderWork?.(work, deadline);
    const result = await waitForResult(work, signal);
    const data = await waitForResult(capturedResult(tool, result), signal);
    return { ...result, data };
  } catch (error) {
    if (deadline.aborted) throw new ManagedMcpError("deadline-exceeded");
    throw error;
  }
}

function describedInput(tool: ConnectorStdioTool): ReturnType<typeof validatorFor> {
  const validator = validatorFor(tool.descriptor.inputSchema);
  const envelope = validatorFor({ type: "object" });
  return {
    ...validator,
    "~standard": {
      ...validator["~standard"],
      // The exact advertised schema is enforced where the SDK's request identity is available.
      validate: envelope["~standard"].validate,
    },
  };
}

interface StdioCall {
  readonly sdk: ServerContext;
  readonly legacy: boolean;
  readonly supportsConfirmation: boolean | undefined;
}

function stdioCorrelation(runtime: ConnectorRuntime, sdk: ServerContext): string {
  return (
    confirmationCorrelation(sdk) ?? sha256Hex(JSON.stringify([runtime.sessionId, sdk.mcpReq.id]))
  );
}

function invocationFor(
  tool: ConnectorStdioTool,
  args: CatalogJsonObject,
  call: StdioCall,
  runtime: ConnectorRuntime,
  deadline: AbortSignal,
): StdioInvocation {
  const id = randomUUID();
  let digest = sha256Hex(tool.descriptor.toolRef.canonicalId);
  const signal = AbortSignal.any([call.sdk.mcpReq.signal, deadline]);
  const scope = {
    signal,
    invocationId: id,
    correlationId: stdioCorrelation(runtime, call.sdk),
    beforeEffect: (): boolean =>
      !signal.aborted && !runtime.closing && (runtime.writesEnabled || tool.risk === "read"),
  };
  return {
    ...scope,
    supportsConfirmation: call.supportsConfirmation === true,
    trackProviderWork: (work, limit): void => {
      trackProviderWork(runtime, work, limit);
    },
    toolDigest: () => digest,
    selectOperation: (canonicalId): void => {
      digest = sha256Hex(canonicalId);
    },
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
  context: StdioInvocation,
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
  tool: ConnectorStdioTool,
  args: CatalogJsonObject,
  call: StdioCall,
  runtime: ConnectorRuntime,
): Promise<CallToolResult | InputRequiredResult> {
  const { activity, writesEnabled, protect } = runtime;
  const deadline = AbortSignal.timeout(tool.descriptor.bounds.maxDurationMs);
  const context = invocationFor(tool, args, call, runtime, deadline);
  const { signal } = context;
  try {
    if (tool.risk === "write" && !writesEnabled) {
      record(activity, context, "started");
      record(activity, context, "failed", "not-admitted");
      return toolFailure(
        "Writes are disabled. Enable the connector write profile to allow this operation.",
      );
    }
    signal.throwIfAborted();
    const checked = await waitForResult(validateConnectorMcpArguments(tool, args), signal);
    protect(JSON.stringify(checked));
    record(activity, context, "started");
    if (runtime.closing) throw new ManagedMcpError("aborted");
    const work = tool.execute(checked, context);
    trackProviderWork(runtime, work, deadline);
    const result = await waitForResult(work, signal);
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

function snapshot(provider: ConnectorStdioOptions["provider"]): readonly ConnectorStdioTool[] {
  return deepFreeze(
    toolsOf([provider]).map(({ execute, ...tool }) => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) throw new ManagedMcpError("invalid-arguments");
      return { ...structuredClone(tool), execute };
    }),
  );
}

function registerTools(
  server: McpServer,
  tools: readonly ConnectorStdioTool[],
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
        inputSchema: describedInput(tool),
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

function registerTemplates(
  server: McpServer,
  options: ConnectorStdioOptions,
  runtime: ConnectorRuntime,
): void {
  const { templates } = options;
  if (templates === undefined) return;
  const shutdown = runtime.templateShutdown.signal;
  const tracked: ConnectorTemplates = (signal): ReturnType<ConnectorTemplates> => {
    shutdown.throwIfAborted();
    const work = templates(signal, shutdown);
    trackProviderWork(runtime, work);
    return work;
  };
  registerConnectorTemplates(
    server,
    tracked,
    runtime.protect,
    options.onProtocolError,
    (ctx, failure, error): void => {
      if (options.onTemplateFailure === undefined) options.onProtocolError();
      else
        options.onTemplateFailure(
          stdioCorrelation(runtime, ctx),
          shutdown.aborted ? "aborted" : failure,
          error,
        );
    },
  );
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
  const runtime: ConnectorRuntime = {
    activity,
    confirmations,
    sessionId: randomUUID(),
    writesEnabled: options.writesEnabled,
    protect: options.assertNoCredential ?? ((): undefined => undefined),
    pendingProviderWork: new Set(),
    templateShutdown: new AbortController(),
    closing: false,
  };
  const transport = new ConnectorStdioTransport(runtime.protect, options.streams);
  const handler = serveStdio(
    ({ era }): McpServer => {
      const server = new McpServer(options.server, {
        instructions: options.instructions,
        supportedProtocolVersions: [...CONNECTOR_MCP_PROTOCOL_VERSIONS],
        maxToolInputElements: 10_000,
        requestState: { verify: confirmations.verify },
        inputRequired: { maxRounds: 1 },
      });
      registerTools(server, tools, runtime, era === "legacy", transport);
      registerTemplates(server, options, runtime);
      return server;
    },
    {
      legacy: "serve",
      transport,
      onerror: options.onProtocolError,
    },
  );
  let closed: Promise<void> | undefined;
  return {
    close: (): Promise<void> => {
      runtime.closing = true;
      runtime.templateShutdown.abort();
      closed ??= closeWithProviderWork(() => handler.close(), runtime.pendingProviderWork);
      return closed;
    },
  };
}
