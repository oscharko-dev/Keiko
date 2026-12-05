import { fromJsonSchema } from "@modelcontextprotocol/server";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { canonicalise } from "@oscharko-dev/keiko-security/hashing";
import { ManagedMcpError } from "./definitions.js";

const RESERVED_ARGUMENTS = new Set([
  "authRef",
  "credentialRef",
  "baseUrl",
  "destination",
  "binding",
  "consumer",
  "authority",
  "context",
  "_meta",
]);

type SchemaValidator = ReturnType<typeof fromJsonSchema<CatalogJsonObject>>;
/** Compiled schemas are pure and immutable, so equal schema content shares one compilation. */
const VALIDATORS_MAX = 1024;
const validatorsByIdentity = new WeakMap<object, SchemaValidator>();
const validatorsByContent = new Map<string, SchemaValidator>();

/**
 * Compiling a JSON Schema is the dominant cost of building a host's SDK server, which the
 * stateless handler does for every request (initialize, list, each call), and every turn admits
 * its own host over the same descriptors. Reuse the validator by object identity, then by
 * canonical content; the content cache is bounded and evicts the oldest entry.
 */
export function validatorFor(schema: CatalogJsonObject): SchemaValidator {
  const known = validatorsByIdentity.get(schema);
  if (known !== undefined) return known;
  const key = canonicalise(schema);
  let validator = validatorsByContent.get(key);
  if (validator === undefined) {
    validator = fromJsonSchema<CatalogJsonObject>(schema);
    if (validatorsByContent.size >= VALIDATORS_MAX) {
      const oldest = validatorsByContent.keys().next();
      if (oldest.done !== true) validatorsByContent.delete(oldest.value);
    }
    validatorsByContent.set(key, validator);
  }
  validatorsByIdentity.set(schema, validator);
  return validator;
}

export function hasReservedArgument(args: CatalogJsonObject): boolean {
  return Object.keys(args).some((key) => RESERVED_ARGUMENTS.has(key));
}

export async function capturedResult<Context extends ManagedMcpInvocationContext>(
  tool: ManagedMcpTool<Context>,
  result: ManagedMcpToolResult,
): Promise<CatalogJsonObject> {
  const encoded = JSON.stringify(result.data);
  if (Buffer.byteLength(encoded) > tool.descriptor.bounds.maxResultBytes)
    throw new ManagedMcpError("protocol-error");
  // Capture before the asynchronous validator so a provider cannot mutate an admitted result.
  const captured: unknown = JSON.parse(encoded);
  const validated = await validatorFor(tool.descriptor.resultSchema)["~standard"].validate(
    captured,
  );
  if (validated.issues !== undefined) throw new ManagedMcpError("protocol-error");
  return validated.value;
}
