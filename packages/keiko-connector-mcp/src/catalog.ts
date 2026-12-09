import {
  TOOL_CATALOG_LIMITS,
  type CatalogJsonObject,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  type ConnectorMcpInvocation,
  type ConnectorStdioTool,
  type ManagedMcpProvider,
  type ManagedMcpTool,
  type ManagedMcpToolResult,
  executeConnectorMcpOperation,
} from "@oscharko-dev/keiko-mcp";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import { operationNameKey } from "@oscharko-dev/keiko-connectors";

export interface StandaloneInvocation extends ConnectorMcpInvocation {
  readonly writeKey?: string;
}

type Tool = ManagedMcpTool<StandaloneInvocation>;
type Provider = ManagedMcpProvider<StandaloneInvocation>;
type Operations = ReadonlyMap<string, Tool>;
type Effect = Tool["risk"];

const IDENTITY = { type: "string", minLength: 1, maxLength: 128 };
const DIGEST = { type: "string", pattern: "^[a-f0-9]{64}$" };
const WRITE_KEY = { type: "string", pattern: "^[a-zA-Z0-9_-]{16,128}$" };
const STRUCTURED = { type: "object", properties: {}, required: [], additionalProperties: true };
const PAGE_SIZE = 20;
const MAX_DISPATCH_BYTES = TOOL_CATALOG_LIMITS.maxArgumentBytes;

export class StandaloneWriteRefusal extends Error {
  public constructor(
    public readonly refusal: CatalogJsonObject & {
      readonly reason: "earlier-effect-unsettled" | "confirmation-unavailable";
    },
  ) {
    super("The standalone connector refused a write");
  }
}

function object(
  properties: Readonly<Record<string, CatalogJsonObject>>,
  required: readonly string[] = [],
): CatalogJsonObject {
  return { type: "object", properties, additionalProperties: false, required };
}

function tool(
  name: string,
  risk: Effect,
  description: string,
  inputSchema: CatalogJsonObject,
  execute: Tool["execute"],
  dispatchesOperation = false,
): ConnectorStdioTool<StandaloneInvocation> {
  const toolRef = createToolRef(`keiko.${name.replaceAll("_", ".")}`, 1);
  const connectorAccess = dispatchesOperation || risk === "write";
  const effects = [connectorAccess ? "connector-access" : "workspace-read"];
  return {
    name,
    risk,
    ...(dispatchesOperation ? { argumentPayload: "arguments" } : {}),
    descriptor: createToolDescriptor({
      toolRef,
      description,
      inputSchema,
      resultSchema: STRUCTURED,
      effects,
      actionMapping: [{ action: toolRef.canonicalId, effects }],
      policyReferences: ["standalone-connector-profile"],
      handlerRequirement: { id: toolRef.canonicalId, contractVersion: 1 },
      bounds: {
        maxArgumentBytes: MAX_DISPATCH_BYTES,
        maxResultBytes: TOOL_CATALOG_LIMITS.maxResultBytes,
        maxResultCount: PAGE_SIZE,
        // The dispatcher enforces the validated operation's own deadline.
        maxDurationMs: dispatchesOperation ? TOOL_CATALOG_LIMITS.maxDurationMs : 120_000,
      },
      idempotency: connectorAccess ? "server-key-required" : "read-only",
      cancellation: "before-effect",
    }),
    execute,
  };
}

function identity(tool: Tool): CatalogJsonObject {
  return {
    operation: tool.descriptor.toolRef.canonicalId,
    contractDigest: tool.descriptor.descriptorDigest,
    tool: operationNameKey(tool.name),
    effect: tool.risk,
  };
}

function refused(message: string): ManagedMcpToolResult {
  return { isError: true, data: { outcome: "refused", message } };
}

function discover(operations: Operations, args: CatalogJsonObject): ManagedMcpToolResult {
  const search = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  const offset = typeof args.offset === "number" ? args.offset : 0;
  const matches = [...operations.values()].filter((entry) =>
    `${entry.name} ${entry.descriptor.description}`.toLowerCase().includes(search),
  );
  const next = offset + PAGE_SIZE;
  return {
    data: {
      outcome: "succeeded",
      operations: matches.slice(offset, next).map(identity),
      ...(next < matches.length ? { nextOffset: next } : {}),
    },
  };
}

function select(operations: Operations, args: CatalogJsonObject): Tool | undefined {
  return typeof args.operation === "string" ? operations.get(args.operation) : undefined;
}

function describe(operations: Operations, args: CatalogJsonObject): ManagedMcpToolResult {
  const entry = select(operations, args);
  if (entry === undefined) return refused("Discover an operation offered by this profile first.");
  return {
    data: {
      outcome: "succeeded",
      ...identity(entry),
      description: entry.descriptor.description,
      inputSchema: entry.descriptor.inputSchema,
      outputSchema: entry.descriptor.resultSchema,
    },
  };
}

const REVIEW_PUBLICATION = "keiko.github.submit.review";
const REVIEW_GUIDANCE =
  "This MCP client cannot ask the person to confirm the change, so nothing was published. Copy the staged review text and publish it directly in GitHub.";
const CHANGE_GUIDANCE =
  "This MCP client cannot ask the person to confirm the change, so nothing was changed. Use a client that can display and relay the confirmation, or make the change directly in the connected service.";

/** Names the cause and the fallback that fits the refused operation, not only a staged review. */
function explainMissingConfirmation(
  entry: Tool,
  result: ManagedMcpToolResult,
): ManagedMcpToolResult {
  const { data } = result;
  if (typeof data !== "object" || Array.isArray(data)) return result;
  if (data.reason !== "confirmation-unavailable" || data.guidance !== undefined) return result;
  const guidance =
    entry.descriptor.toolRef.canonicalId === REVIEW_PUBLICATION ? REVIEW_GUIDANCE : CHANGE_GUIDANCE;
  return { ...result, data: { ...data, guidance } };
}

function dispatch(
  operations: Operations,
  effect: Effect,
  args: CatalogJsonObject,
  context: StandaloneInvocation,
): Promise<ManagedMcpToolResult> {
  const entry = select(operations, args);
  if (entry?.risk !== effect || entry.descriptor.descriptorDigest !== args.contractDigest)
    return Promise.resolve(refused("Discover and describe a current operation for this executor."));
  const value = args.arguments;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return Promise.resolve(refused("Supply the operation arguments as an object."));
  if (!context.beforeEffect())
    return Promise.resolve(refused("The operation is no longer authorized."));
  const writeKey = args.writeKey;
  const scoped = typeof writeKey === "string" ? { ...context, writeKey } : context;
  return executeConnectorMcpOperation(entry, value as CatalogJsonObject, scoped)
    .then((result) => explainMissingConfirmation(entry, result))
    .catch((error: unknown) => {
      if (!(error instanceof StandaloneWriteRefusal)) throw error;
      return {
        isError: true,
        data: { outcome: "not-dispatched", ...error.refusal },
      };
    });
}

function execTool(
  name: string,
  effect: Effect,
  operations: Operations,
  keyed = false,
): ConnectorStdioTool<StandaloneInvocation> {
  const executor = tool(
    name,
    effect,
    `Execute one described ${effect} by operation identity, contract digest and arguments.`,
    object(
      {
        operation: IDENTITY,
        contractDigest: DIGEST,
        arguments: STRUCTURED,
        ...(keyed ? { writeKey: WRITE_KEY } : {}),
      },
      ["operation", "contractDigest", "arguments", ...(keyed ? ["writeKey"] : [])],
    ),
    (args, context) => dispatch(operations, effect, args, context),
    true,
  );
  const delegatedDurationMs = [...operations.values()]
    .filter(({ risk }) => risk === effect)
    .reduce((max, entry) => Math.max(max, entry.descriptor.bounds.maxDurationMs), 0);
  // The read executor can stage drafts. Its remote write admission still uses the operation risk.
  return {
    ...executor,
    delegatedDurationMs,
    ...(effect === "read" ? { annotations: { readOnlyHint: false, idempotentHint: false } } : {}),
  };
}

function registered(provider: Provider, writesEnabled: boolean): Operations {
  const operations = new Map<string, Tool>();
  const aliases = new Set<string>();
  for (const entry of provider.tools()) {
    if (entry.risk === "write" && !writesEnabled) continue;
    const id = entry.descriptor.toolRef.canonicalId;
    const alias = operationNameKey(entry.name);
    if (operations.has(id) || aliases.has(alias))
      throw new TypeError("Ambiguous operation catalog");
    operations.set(id, entry);
    aliases.add(alias);
  }
  return operations;
}

export function standaloneCatalog(
  provider: Provider,
  direct: readonly string[],
  writesEnabled: boolean,
  requiresWriteKey = false,
): Provider {
  const operations = registered(provider, writesEnabled);
  // A direct operation lists the compact envelope the executors list; its full result contract
  // stays with `connector_describe` and still validates every result before it is returned.
  const tools: ConnectorStdioTool<StandaloneInvocation>[] = [...operations.values()]
    .filter(({ name }) => direct.includes(name))
    .map((entry) => ({
      ...entry,
      name: operationNameKey(entry.name),
      listedResultSchema: STRUCTURED,
    }));
  tools.push(
    tool(
      "connector_discover",
      "read",
      "Find operations available in this connector profile.",
      object({
        query: { type: "string", maxLength: 120 },
        offset: { type: "integer", minimum: 0 },
      }),
      (args) => Promise.resolve(discover(operations, args)),
    ),
    tool(
      "connector_describe",
      "read",
      "Get an operation's exact argument schema and contract digest.",
      object({ operation: IDENTITY }, ["operation"]),
      (args) => Promise.resolve(describe(operations, args)),
    ),
    execTool("connector_execute_read", "read", operations),
  );
  if (writesEnabled)
    tools.push(execTool("connector_execute_write", "write", operations, requiresWriteKey));
  return { id: provider.id, tools: () => tools };
}
