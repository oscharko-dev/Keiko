import { fromJsonSchema, type Transport } from "@modelcontextprotocol/client";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  isBoundedExternalJsonSchema,
  type ExternalMcpRefusedTool,
  type ExternalMcpRefusedToolReason,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { ManagedMcpError } from "./definitions.js";

type JsonObject = Record<string, unknown>;
/** The MCP tool-name grammar: the only names Keiko admits, sets aside by name or shows on a card. */
const MCP_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_BYTES = 1024 * 1024;
interface ListLimits {
  readonly tools: number;
  readonly bytes: number;
  readonly nodes: number;
}
/** The strict bound for one admitted listing; a direct caller gets exactly this. */
const STRICT_LIMITS: ListLimits = { tools: 64, bytes: MAX_BYTES, nodes: 8192 };
/**
 * What one `tools/list` reply may carry on the wire. The client then keeps only the tools the
 * registry allows, so a large server is narrowed instead of refused. Every tool, kept or not, still
 * passes the per-tool schema admission below before the SDK parses it.
 */
const LIST_LIMITS: ListLimits = { tools: 512, bytes: 4 * MAX_BYTES, nodes: 65_536 };
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~A-Za-z0-9]+$/u;
const HEADER_TYPES: ReadonlySet<unknown> = new Set(["string", "integer", "boolean"]);
const SCHEMA_MAPS = new Set(["patternProperties", "dependentSchemas", "$defs", "definitions"]);
const OTHER_SCHEMAS = new Set([
  ...SCHEMA_MAPS,
  "items",
  "prefixItems",
  "contains",
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "propertyNames",
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
]);
function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function jsonScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.length <= MAX_BYTES) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}
interface Position {
  readonly value: unknown;
  readonly depth: number;
}
function plainJsonObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    prototype === null || prototype === (Array.isArray(value) ? Array.prototype : Object.prototype)
  );
}
function appendChildren(
  value: object,
  depth: number,
  pending: Position[],
  seen: Set<object>,
  maxNodes: number,
): boolean {
  if (!plainJsonObject(value) || seen.has(value)) return false;
  seen.add(value);
  const entries = Object.getOwnPropertyDescriptors(value);
  const values: unknown[] = [];
  for (const [key, descriptor] of Object.entries(entries)) {
    if (Array.isArray(value) && key === "length") continue;
    if (descriptor.get !== undefined || descriptor.set !== undefined) return false;
    values.push(descriptor.value);
  }
  if (values.length + pending.length > maxNodes) return false;
  for (const child of values) pending.push({ value: child, depth: depth + 1 });
  return true;
}
/** Bound the whole document before JSON serialization or any SDK recursive schema walk. */
function boundedMetadata(value: unknown, limits: ListLimits): boolean {
  const pending: Position[] = [{ value, depth: 0 }];
  const seen = new Set<object>();
  let count = 0;
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === undefined || ++count > limits.nodes || item.depth > 32) return false;
    if (item.value === null || typeof item.value !== "object") {
      if (!jsonScalar(item.value)) return false;
    } else if (!appendChildren(item.value, item.depth, pending, seen, limits.nodes)) return false;
  }
  return Buffer.byteLength(JSON.stringify(value), "utf8") <= limits.bytes;
}
interface SchemaPosition {
  readonly value: unknown;
  readonly reachable: boolean;
  readonly root: boolean;
}
function headerAdmitted(node: JsonObject, position: SchemaPosition, names: Set<string>): boolean {
  if (!Object.hasOwn(node, "x-mcp-header")) return true;
  const header = node["x-mcp-header"];
  if (
    !position.reachable ||
    position.root ||
    typeof header !== "string" ||
    !HEADER_TOKEN.test(header) ||
    !HEADER_TYPES.has(node.type)
  )
    return false;
  const name = header.toLowerCase();
  if (names.has(name)) return false;
  names.add(name);
  return true;
}
function schemaValues(key: string, child: unknown): readonly unknown[] {
  if (Array.isArray(child)) return child;
  return SCHEMA_MAPS.has(key) && object(child) ? Object.values(child) : [child];
}
function schemaChildren(node: JsonObject, position: SchemaPosition): SchemaPosition[] {
  const result: SchemaPosition[] = [];
  if (object(node.properties))
    for (const value of Object.values(node.properties))
      result.push({ value, reachable: position.reachable, root: false });
  for (const key of OTHER_SCHEMAS) {
    const child = node[key];
    if (child === undefined) continue;
    const children = schemaValues(key, child);
    for (const value of children) result.push({ value, reachable: false, root: false });
  }
  return result;
}
/** SEP-2243 admission only. Valid schemas are preserved exactly; no SDK-private scanner is called. */
function headersAdmitted(schema: JsonObject): boolean {
  const pending: SchemaPosition[] = [{ value: schema, reachable: true, root: true }];
  const names = new Set<string>();
  while (pending.length > 0) {
    const position = pending.pop();
    if (position === undefined || !object(position.value)) continue;
    if (position.value.properties !== undefined && !object(position.value.properties)) return false;
    if (!headerAdmitted(position.value, position, names)) return false;
    pending.push(...schemaChildren(position.value, position));
  }
  return true;
}
function validToolName(tool: JsonObject): tool is JsonObject & { name: string } {
  return typeof tool.name === "string" && MCP_TOOL_NAME.test(tool.name);
}
/** Why one validly named tool is not admitted, or undefined when it is. */
function schemaRefusal(tool: JsonObject): ExternalMcpRefusedToolReason | undefined {
  if (!isBoundedExternalJsonSchema(tool.inputSchema) || !headersAdmitted(tool.inputSchema))
    return "unsupported-input-schema";
  if (tool.outputSchema !== undefined && !isBoundedExternalJsonSchema(tool.outputSchema))
    return "unsupported-output-schema";
  return undefined;
}
interface ToolListPartition {
  readonly tools: readonly (JsonObject & { name: string })[];
  readonly refused: readonly ExternalMcpRefusedTool[];
  /** Every string name the page declares, admitted or set aside, for the duplicate check. */
  readonly declared: readonly string[];
  /** Every tool the page declares, for the listing's total bound. */
  readonly count: number;
}
/**
 * Splits one `tools/list` reply into the tools Keiko admits and the ones it sets aside. A reply that
 * is not a bounded listing, or that names a tool twice, is refused whole (undefined).
 */
export function partitionExternalToolList(
  value: unknown,
  limits: ListLimits = STRICT_LIMITS,
): ToolListPartition | undefined {
  const listed = boundedToolArray(value, limits);
  if (listed === undefined) return undefined;
  const tools: (JsonObject & { name: string })[] = [];
  const refused: ExternalMcpRefusedTool[] = [];
  const declared: string[] = [];
  for (const tool of listed) {
    if (!object(tool)) return undefined;
    if (typeof tool.name === "string") declared.push(tool.name);
    // A name outside the MCP grammar is set aside whatever its schemas, and never shown.
    if (!validToolName(tool)) {
      refused.push({ reason: "invalid-name" });
      continue;
    }
    const reason = schemaRefusal(tool);
    if (reason === undefined) tools.push(tool);
    else refused.push({ name: tool.name, reason });
  }
  return new Set(declared).size === declared.length
    ? { tools, refused, declared, count: listed.length }
    : undefined;
}
function boundedToolArray(value: unknown, limits: ListLimits): readonly unknown[] | undefined {
  return object(value) &&
    boundedMetadata(value, limits) &&
    Array.isArray(value.tools) &&
    value.tools.length <= limits.tools
    ? value.tools
    : undefined;
}
/** What the pages of one listing declared so far, admitted or set aside. */
interface ListingSoFar {
  readonly names: Set<string>;
  count: number;
}
/**
 * Whether one page keeps the whole listing in bounds: every declaration counts toward the tool
 * limit, and a name declared on an earlier page, admitted or set aside, is a duplicate.
 */
function pageFits(partition: ToolListPartition, soFar: ListingSoFar): boolean {
  return (
    soFar.count + partition.count <= LIST_LIMITS.tools &&
    partition.declared.every((name) => !soFar.names.has(name))
  );
}
/** The validator Keiko's host compiles for an external tool schema. */
export function externalToolValidator(schema: CatalogJsonObject): ExternalToolValidator {
  return fromJsonSchema<CatalogJsonObject>(schema)["~standard"];
}
export type ExternalToolValidator = ReturnType<
  typeof fromJsonSchema<CatalogJsonObject>
>["~standard"];
/** The names of a listing whose every tool Keiko admits; undefined when any tool is set aside. */
export function admitExternalToolList(
  value: unknown,
  limits: ListLimits = STRICT_LIMITS,
): readonly string[] | undefined {
  const partition = partitionExternalToolList(value, limits);
  return partition === undefined || partition.refused.length > 0
    ? undefined
    : partition.tools.map(({ name }) => name);
}
/**
 * The tool names Keiko's host admits from one `tools/list` reply, the way it connects: the hook's
 * listing bounds, then one compiled validator per input and output schema. Undefined when any tool
 * would be set aside or the listing refused. Servers use it to prove their complete lists.
 */
export async function admitExternalToolsLikeHost(
  value: unknown,
): Promise<readonly string[] | undefined> {
  const partition = partitionExternalToolList(value, LIST_LIMITS);
  if (partition === undefined || partition.refused.length > 0) return undefined;
  const schemas = partition.tools.flatMap((tool) =>
    [tool.inputSchema, tool.outputSchema].filter((schema) => schema !== undefined),
  );
  await Promise.all(
    schemas.map(async (schema): Promise<void> => {
      await externalToolValidator(schema as CatalogJsonObject).validate({});
    }),
  );
  return partition.tools.map(({ name }) => name);
}
/**
 * Protocol.connect chains this public hook synchronously before its own response parser/cache. A
 * tool Keiko does not admit is removed from the reply before the SDK parses it and reported through
 * `refuse`; the server's other tools stay usable. A malformed listing still refuses the connection.
 */
export function installExternalMetadataAdmission(
  transport: Transport,
  reject: (error: ManagedMcpError) => void,
  refuse: (refused: readonly ExternalMcpRefusedTool[]) => void = () => undefined,
): void {
  const lists = new Set<string | number>();
  let refused = false;
  const soFar: ListingSoFar = { names: new Set<string>(), count: 0 };
  const setAside: ExternalMcpRefusedTool[] = [];
  const send = transport.send.bind(transport);
  transport.send = (message, options): ReturnType<Transport["send"]> => {
    if ("method" in message && message.method === "tools/list" && "id" in message) {
      if (!object(message.params) || message.params.cursor === undefined) {
        soFar.names.clear();
        soFar.count = 0;
        setAside.length = 0;
      }
      lists.add(message.id);
    }
    return send(message, options);
  };
  transport.onmessage = (message): void => {
    if (refused) throw new ManagedMcpError("protocol-error");
    if (
      !("id" in message) ||
      message.id === undefined ||
      !lists.delete(message.id) ||
      !("result" in message)
    )
      return;
    const partition = partitionExternalToolList(message.result, LIST_LIMITS);
    if (partition !== undefined && pageFits(partition, soFar) && object(message.result)) {
      for (const name of partition.declared) soFar.names.add(name);
      soFar.count += partition.count;
      message.result.tools = [...partition.tools];
      setAside.push(...partition.refused);
      refuse([...setAside]);
      return;
    }
    refused = true;
    const failure = new ManagedMcpError("protocol-error");
    reject(failure);
    throw failure;
  };
}
