import type {
  GitHubDeployment,
  GitHubEverydayWriteOperation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { resolveNamedOperation } from "../catalogOperationNames.js";
import {
  argumentsFor,
  type GitHubReadBinding,
  type GitHubReadProviderOptions,
} from "./provider.js";
import {
  GITHUB_WRITE_FIELDS,
  gitHubWriteDeclaration,
  githubWriteOperations,
  type GitHubWriteOperation,
} from "./registry.js";
import { unsupportedGitHubOperation } from "./accountingAnswer.js";
import { GITHUB_NOT_SUPPORTED_RULE } from "./refusals.js";
import {
  resolveGitHubRepository,
  unresolvedGitHubRepositoryReason,
  type GitHubRepository,
} from "./repositoryScope.js";

export interface GitHubEverydayWriteInput {
  readonly operation: GitHubEverydayWriteOperation;
  readonly arguments: CatalogJsonObject;
  readonly argumentsDigest: string;
  readonly repository: GitHubRepository;
  readonly binding: GitHubReadBinding;
  /** Report entry into native dispatch, or definitive proof the provider did not apply it. */
  readonly onDispatch?: (possible: boolean) => void;
  /** The person's abort of the turn, for waits a write makes after its request. */
  readonly signal?: AbortSignal;
}

export const GITHUB_WRITE = gitHubWriteDeclaration(
  "github.write",
  "Request one GitHub change under the current authority. Use github_describe for its fields, and pass them alongside operation.",
  {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { operation: { type: "string", maxLength: 100 }, ...GITHUB_WRITE_FIELDS },
    required: ["operation"],
    additionalProperties: false,
  },
);

function refused(operation: string, reason: string): ManagedMcpToolResult {
  return { isError: true, data: { outcome: "refused", operation, reason } };
}

/** An unlisted write: the ledger's "not supported yet" when it knows the route, else unknown. */
function unlistedWrite(
  wire: CatalogJsonObject,
  deployment: GitHubDeployment | undefined,
): ManagedMcpToolResult {
  const known =
    typeof wire.operation === "string"
      ? unsupportedGitHubOperation(wire.operation, deployment ?? "github-com")
      : undefined;
  if (known === undefined) return refused(GITHUB_WRITE.name, "unknown-operation");
  return {
    isError: true,
    data: {
      outcome: "refused",
      operation: GITHUB_WRITE.name,
      reason: "operation-not-supported",
      rule: GITHUB_NOT_SUPPORTED_RULE,
      route: known.route,
      grade: known.grade,
      why: known.why,
    },
  };
}

function prepare<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  entry: GitHubWriteOperation,
  wire: CatalogJsonObject,
  context: Context,
): GitHubEverydayWriteInput | ManagedMcpToolResult {
  const { operation: _operation, ...requested } = wire;
  const args = argumentsFor(requested, entry);
  if (args === undefined) return refused(entry.tool, "invalid-arguments");
  const binding = options.binding(context);
  if (binding === undefined) return refused(entry.tool, "connector-scope-missing");
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined)
    return refused(entry.tool, unresolvedGitHubRepositoryReason(args.repository));
  if (!context.beforeEffect()) return refused(entry.tool, "authorization-changed");
  return {
    operation: entry.tool,
    arguments: args,
    argumentsDigest: sha256Hex(canonicalise(wire)),
    repository,
    binding,
    signal: context.signal,
  };
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  entry: GitHubWriteOperation,
  args: CatalogJsonObject,
  context: Context,
  onDispatch: (possible: boolean) => void,
): Promise<ManagedMcpToolResult> {
  const input = prepare(options, entry, args, context);
  if ("data" in input) return input;
  if (options.everydayWrite === undefined) return refused(entry.tool, "confirmation-unavailable");
  const result = await options.everydayWrite({ ...input, onDispatch }, context);
  return { ...result, data: { ...result.data, operation: entry.tool } };
}

const THREAD_INDEX = githubWriteOperations.find(({ tool }) => tool === "github.resolve-thread");
if (THREAD_INDEX === undefined) throw new Error("Missing GitHub thread resolution operation");
export const GITHUB_RESOLVE_THREAD = THREAD_INDEX.declaration;

/** Standalone discovery wraps these same governed operations in its compact stdio catalog.
 * Its client has no independently verified human-authored merge command. */
export function createConfirmedGitHubOperations<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
): readonly ManagedMcpTool<Context>[] {
  return githubWriteOperations
    .filter(({ tool }) => tool !== "github.merge-pull-request")
    .map((entry) => ({
      ...entry.declaration,
      execute: (args, context) =>
        observeWrite(options, entry, { ...args, operation: entry.tool }, context),
    }));
}

export function createGitHubWriteDispatcher<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
): ManagedMcpTool<Context> {
  const threadOnly = options.writeSurface === "resolve-thread";
  return {
    ...(threadOnly ? GITHUB_RESOLVE_THREAD : GITHUB_WRITE),
    execute(args, context): Promise<ManagedMcpToolResult> {
      const wire = threadOnly ? { ...args, operation: "github.resolve-thread" } : args;
      const entry =
        typeof wire.operation === "string"
          ? resolveNamedOperation(githubWriteOperations, wire.operation)
          : undefined;
      if (entry === undefined)
        return Promise.resolve(unlistedWrite(wire, options.binding(context)?.endpoints.deployment));
      return observeWrite(options, entry, wire, context);
    },
  };
}

function failureReason(error: unknown, signal: AbortSignal, possible: boolean): string {
  if (possible) return "outcome-unknown";
  return signal.aborted || (error instanceof Error && error.name === "AbortError")
    ? "aborted"
    : "internal";
}

async function observeWrite<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  entry: GitHubWriteOperation,
  args: CatalogJsonObject,
  context: Context,
): Promise<ManagedMcpToolResult> {
  let reason: string | undefined = "internal";
  let otherGitHub = false;
  const dispatch = { possible: false };
  try {
    context.signal.throwIfAborted();
    const result = await execute(options, entry, args, context, (next) => {
      dispatch.possible = next;
    });
    otherGitHub = result.data.podHost !== undefined;
    if (result.data.outcome === "completed") reason = undefined;
    else if (typeof result.data.reason === "string") reason = result.data.reason;
    else {
      reason = dispatch.possible ? "outcome-unknown" : "internal";
      return refused(entry.tool, reason);
    }
    return result;
  } catch (error) {
    reason = failureReason(error, context.signal, dispatch.possible);
    throw error;
  } finally {
    let outcome: "completed" | "uncertain" | "refused" = "refused";
    if (reason === undefined) outcome = "completed";
    else if (reason === "outcome-unknown") outcome = "uncertain";
    if (otherGitHub)
      options.activity.recordWrite?.(context.correlationId, entry.tool, outcome, reason, true);
    else options.activity.recordWrite?.(context.correlationId, entry.tool, outcome, reason);
  }
}
