import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  catalogJsonBytes,
  ToolCatalogError,
  validateToolArguments,
} from "@oscharko-dev/keiko-tool-catalog";
import { GitHubConnectionStorageError } from "../github-connection-custody.js";
import type { GitHubConnectionEndpoints } from "../github-connection-url.js";
import {
  githubResponseFailure,
  type GitHubProbeResponse,
  type GitHubProbeResult,
} from "../github-connection-verification.js";
import { projectGitHubOperation } from "./projections.js";
import {
  GITHUB_READ_INCOMPLETE_RULE,
  githubReadRefusal as refusal,
  isGitHubReadRefusal,
  type GitHubReadRefusal,
} from "./refusals.js";
import {
  githubPodReadOperations,
  githubReadMaxPage,
  type GitHubReadOperation,
  type GitHubReadTool,
} from "./registry.js";
import {
  githubOperationRequest,
  githubPullVerificationRequest,
  GITHUB_READ_PAGE_SIZE,
  githubReadNeedsIdentityCheck,
  githubRepositoryIdentityRequest,
  type GitHubOperationRequest,
} from "./requests.js";
import {
  resolveGitHubRepository,
  type GitHubRepository,
  type GitHubRepositoryScope,
} from "./repositoryScope.js";

export type GitHubHttpReadResult =
  | Exclude<GitHubProbeResult, GitHubProbeResponse>
  | { readonly kind: "stale-connection" }
  | GitHubReadResponse;

/**
 * A read response. The transport keeps the credential; `exposesCredential` lets the projection ask
 * it whether a text it is about to hand on spells that credential, after decoding.
 */
type GitHubReadResponse = GitHubProbeResponse & {
  readonly more?: boolean;
  readonly truncated?: boolean;
  readonly exposesCredential?: (text: string) => boolean;
};

export interface GitHubReadBinding {
  readonly endpoints: GitHubConnectionEndpoints;
  readonly scope: GitHubRepositoryScope;
  readonly accountId: number;
}

export interface GitHubReadProviderOptions<Context extends ManagedMcpInvocationContext> {
  readonly binding: (context: Context) => GitHubReadBinding | undefined;
  readonly maxTextBytes: (context: Context) => number;
  /**
   * The composing host may replace the requested arguments, for example with the exact arguments
   * of the read a person continues. What it returns is validated like a request; `null` refuses
   * the read before any request, for a target the host cannot establish.
   */
  readonly selectArguments?: (
    requested: CatalogJsonObject,
    context: Context,
    operation: GitHubReadTool,
  ) => CatalogJsonObject | null;
  /**
   * The head commit the composing host expects a continued list to be at, from its own stored
   * continuation. A list at another head is refused. The caller cannot supply it.
   */
  readonly expectedRevision?: (context: Context, operation: GitHubReadTool) => string | undefined;
  /** A composing Chat may project an add button only for a link the person supplied. */
  readonly scopeAdd?: (repository: unknown, context: Context) => CatalogJsonObject | undefined;
  readonly request: (
    binding: GitHubReadBinding,
    request: GitHubOperationRequest,
    context: Context,
  ) => Promise<GitHubHttpReadResult>;
  readonly activity: GitHubReadActivity;
}

type GitHubReadFailure =
  GitHubReadRefusal | "aborted" | "internal" | "storage-unavailable" | "transport";

type GitHubRequestEffect = (
  send: () => Promise<GitHubHttpReadResult>,
) => Promise<GitHubHttpReadResult>;

interface GitHubReadFacts {
  readonly hiddenContentCount: number;
  readonly trimmed: boolean;
}

export type GitHubReadObservation = GitHubReadFacts &
  (
    | { readonly outcome: "completed" }
    | { readonly outcome: "refused"; readonly reason: GitHubReadFailure }
  );

export interface GitHubReadActivity {
  readonly recordRead: (
    correlationId: string,
    operation: GitHubReadTool,
    observation: GitHubReadObservation,
  ) => void;
}

export function argumentsFor(
  value: CatalogJsonObject,
  operation: GitHubReadOperation,
): CatalogJsonObject | undefined {
  try {
    const captured = validateToolArguments(value, operation.declaration.descriptor);
    if (typeof captured !== "object" || captured === null || Array.isArray(captured))
      return undefined;
    return captured as CatalogJsonObject;
  } catch (error) {
    if (error instanceof ToolCatalogError) return undefined;
    throw error;
  }
}

function observedRemoteFailure(
  tool: GitHubReadTool,
  response: Exclude<GitHubHttpReadResult, { kind: "stale-connection" }>,
): ManagedMcpToolResult | undefined {
  if (
    tool === "github.pull-request-diff" &&
    response.kind === "response" &&
    (response.status === 406 || response.status === 422)
  )
    return refusal("github-diff-unavailable", { nativeRefused: true });
  const failure = githubResponseFailure(response);
  if (failure === undefined) return undefined;
  if (failure.reason === "primary-rate-limit" && failure.resetAt !== undefined)
    return refusal(failure.reason, { resetAt: failure.resetAt });
  if (failure.reason === "secondary-rate-limit" && failure.retryAfterSeconds !== undefined)
    return refusal(failure.reason, { retryAfterSeconds: failure.retryAfterSeconds });
  return refusal(failure.reason);
}

function budget(value: number): number {
  return Number.isSafeInteger(value) ? Math.min(48_000, Math.max(0, value)) : 0;
}

interface Fitted {
  readonly items: readonly CatalogJsonObject[];
  readonly cut: boolean;
}

// A row that does not fit keeps what identifies it: its long text is left out, the row stays.
// A page that lost whole rows would skip them for good, because the next page starts after them.
function withoutLongText(item: CatalogJsonObject): CatalogJsonObject {
  const { patch, text, ...identity } = item;
  if (patch === undefined && text === undefined) return item;
  return {
    ...identity,
    trimmed: true,
    ...(item.patchState === undefined ? {} : { patchState: "left-out" }),
  };
}

function fitItems(
  base: CatalogJsonObject,
  items: readonly CatalogJsonObject[],
  maxBytes: number,
): Fitted {
  // The identities of every row are reserved first; long text takes what is left, in order.
  const lean = items.map(withoutLongText);
  let bytes = catalogJsonBytes({ ...base, items: [] });
  const leanBytes = lean.map((item) => catalogJsonBytes(item) + 1);
  let reserved = leanBytes.reduce((sum, size) => sum + size, 0);
  const fitted: CatalogJsonObject[] = [];
  let cut = false;
  for (const [index, item] of items.entries()) {
    const own = leanBytes[index] ?? 0;
    reserved -= own;
    const full = catalogJsonBytes(item) + 1;
    const choice = bytes + full + reserved <= maxBytes ? item : (lean[index] ?? item);
    const size = choice === item ? full : own;
    if (bytes + size > maxBytes) return { items: fitted, cut: true };
    cut ||= choice !== item;
    bytes += size;
    fitted.push(choice);
  }
  return { items: fitted, cut };
}

function fitProjection(
  data: CatalogJsonObject,
  items: readonly CatalogJsonObject[],
  maxBytes: number,
): CatalogJsonObject {
  const incomplete = { ...data, truncated: true, rule: GITHUB_READ_INCOMPLETE_RULE };
  if (data.truncated !== true) {
    // A complete result is measured as it is sent: the rule costs it nothing.
    const whole = fitItems(data, items, maxBytes);
    if (!whole.cut) return { ...data, items: whole.items };
  }
  // Measured with the rule an incomplete result carries, so a cut made here still fits.
  return { ...incomplete, items: fitItems(incomplete, items, maxBytes).items };
}

type ReadProjection = NonNullable<ReturnType<typeof projectGitHubOperation>>;

/** Where the read continues and why it is not everything, as far as either applies. */
function continuation(
  projection: ReadProjection,
  nextPage: number | undefined,
): Record<string, string | number> {
  return {
    ...(nextPage === undefined ? {} : { nextPage }),
    ...(projection.nextCursor === undefined ? {} : { nextCursor: projection.nextCursor }),
    ...(projection.incompleteReason === undefined
      ? {}
      : { incompleteReason: projection.incompleteReason }),
    ...(projection.revision === undefined ? {} : { revision: projection.revision }),
  };
}

function projected(
  operation: GitHubReadOperation,
  response: GitHubReadResponse,
  options: Parameters<typeof projectGitHubOperation>[2],
): ReadProjection | undefined {
  const { exposesCredential } = response;
  return projectGitHubOperation(operation.tool, response.body, {
    ...options,
    ...(exposesCredential === undefined ? {} : { exposesCredential }),
  });
}

// A changed-file list continued from an earlier page must still be the list that page showed.
// The head to compare with comes from the composing host's own continuation context, never from
// the caller's arguments.
function listMoved(result: ManagedMcpToolResult, expected: string | undefined): boolean {
  const { revision } = result.data;
  return (
    result.isError !== true &&
    expected !== undefined &&
    typeof revision === "string" &&
    revision !== expected.toLowerCase()
  );
}

function succeeded(
  operation: GitHubReadOperation,
  response: GitHubReadResponse,
  options: Parameters<typeof projectGitHubOperation>[2],
): ManagedMcpToolResult {
  const projection = projected(operation, response, options);
  if (projection === undefined) {
    return refusal("github-response-unavailable", {
      ...(response.truncated === true ? { truncated: true } : {}),
    });
  }
  const page = typeof options.arguments.page === "number" ? options.arguments.page : 1;
  const hasNext = response.more === true && page < githubReadMaxPage(operation.tool);
  // Every field of the final result is present before it is measured against the byte bound.
  const data = {
    outcome: "succeeded",
    operation: operation.tool,
    repository: `${options.repository.owner}/${options.repository.name}`,
    hiddenContentCount: projection.hiddenContentCount,
    nativeRefused: projection.nativeRefused,
    truncated:
      response.truncated === true ||
      projection.truncated ||
      response.more === true ||
      projection.nextCursor !== undefined,
    ...continuation(projection, hasNext ? page + 1 : undefined),
  };
  return {
    data: fitProjection(
      data,
      projection.items,
      operation.declaration.descriptor.bounds.maxResultBytes,
    ),
  };
}

function operationResult(
  operation: GitHubReadOperation,
  response: GitHubHttpReadResult,
  options: Parameters<typeof projectGitHubOperation>[2],
): ManagedMcpToolResult {
  if (response.kind === "stale-connection") return refusal("connection-changed");
  const failure = observedRemoteFailure(operation.tool, response);
  if (failure !== undefined) return failure;
  return response.kind === "response"
    ? succeeded(operation, response, options)
    : refusal("github-response-unavailable");
}

function outsideScope<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  requested: unknown,
  context: Context,
): ManagedMcpToolResult {
  const scopeAdd = options.scopeAdd?.(requested, context);
  return refusal("repository-outside-scope", scopeAdd === undefined ? {} : { scopeAdd });
}

/** The node ID of a live repository whose ID and name match the approved ones, if it has one. */
function liveIdentity(
  body: unknown,
  repository: GitHubRepository,
): { readonly nodeId: string | undefined } | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const {
    id,
    full_name: fullName,
    node_id: nodeId,
  } = body as { id?: unknown; full_name?: unknown; node_id?: unknown };
  if (
    id !== repository.id ||
    typeof fullName !== "string" ||
    fullName.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase()
  )
    return undefined;
  return { nodeId: typeof nodeId === "string" && nodeId !== "" ? nodeId : undefined };
}

interface GitHubSlugRead<Context extends ManagedMcpInvocationContext> {
  readonly options: GitHubReadProviderOptions<Context>;
  readonly binding: GitHubReadBinding;
  readonly repository: GitHubRepository;
  readonly context: Context;
  readonly requestEffect: GitHubRequestEffect;
}

type GitHubIdentityOutcome =
  { readonly refused: ManagedMcpToolResult } | { readonly nodeId: string | undefined };

/**
 * A route that cannot be addressed by ID is read only after the live ID matches the approved one.
 * Review threads are then looked up by the node ID this check returns, so a missing one refuses.
 */
async function verifiedIdentity<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  tool: GitHubReadTool,
): Promise<GitHubIdentityOutcome> {
  if (!githubReadNeedsIdentityCheck(tool)) return { nodeId: undefined };
  const { options, binding, repository, context, requestEffect } = read;
  context.signal.throwIfAborted();
  if (!context.beforeEffect()) return { refused: refusal("authorization-changed") };
  const check = githubRepositoryIdentityRequest(repository);
  const response = await requestEffect(() => options.request(binding, check, context));
  if (response.kind === "stale-connection") return { refused: refusal("connection-changed") };
  const failure = observedRemoteFailure(tool, response);
  if (failure !== undefined) return { refused: failure };
  const live = response.kind === "response" ? liveIdentity(response.body, repository) : undefined;
  if (live === undefined || (tool === "github.review-threads" && live.nodeId === undefined))
    return { refused: refusal("repository-unavailable") };
  return { nodeId: live.nodeId };
}

function queueItems(body: unknown): readonly unknown[] | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { items } = body as { items?: unknown };
  return Array.isArray(items) ? (items as readonly unknown[]) : undefined;
}

/** The pull number and node ID a search item claims, or undefined when it names neither. */
function queueItemClaim(item: unknown): { number: number; nodeId: string } | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const { number, node_id: nodeId } = item as { number?: unknown; node_id?: unknown };
  return typeof number === "number" && Number.isSafeInteger(number) && typeof nodeId === "string"
    ? { number, nodeId }
    : undefined;
}

function bodyNodeId(response: GitHubReadResponse): unknown {
  const { body } = response;
  return typeof body === "object" && body !== null
    ? (body as { node_id?: unknown }).node_id
    : undefined;
}

/** One search item is the approved repository's pull request when an ID-addressed read agrees. */
async function queueItemRefusal<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  item: unknown,
): Promise<ManagedMcpToolResult | undefined> {
  const { options, binding, repository, context, requestEffect } = read;
  const claim = queueItemClaim(item);
  if (claim === undefined) return refusal("repository-unavailable");
  context.signal.throwIfAborted();
  if (!context.beforeEffect()) return refusal("authorization-changed");
  const check = githubPullVerificationRequest(repository, claim.number);
  const response = await requestEffect(() => options.request(binding, check, context));
  if (response.kind === "stale-connection") return refusal("connection-changed");
  const failure = observedRemoteFailure("github.review-queue", response);
  if (failure !== undefined) return failure;
  return response.kind === "response" && bodyNodeId(response) === claim.nodeId
    ? undefined
    : refusal("repository-unavailable");
}

/**
 * A search matches a repository by name. Every item it returned must be confirmed as the approved
 * repository's own pull request, or the whole read is refused with no content.
 */
/** Verification reads of one search page run a few at a time, never as one burst. */
const QUEUE_VERIFICATION_CONCURRENCY = 4;

async function queueRefusal<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  response: GitHubHttpReadResult,
): Promise<ManagedMcpToolResult | undefined> {
  if (response.kind !== "response" || githubResponseFailure(response) !== undefined)
    return undefined;
  const items = queueItems(response.body);
  if (items === undefined) return undefined;
  // A page larger than the one asked for is not an answer to this request: nothing is dispatched.
  if (items.length > GITHUB_READ_PAGE_SIZE) return refusal("github-response-unavailable");
  const state: { next: number; refused: ManagedMcpToolResult | undefined } = {
    next: 0,
    refused: undefined,
  };
  // The first refusal is terminal: no further verification read is scheduled after it.
  const work = async (): Promise<void> => {
    if (state.refused !== undefined || state.next >= items.length) return;
    const item = items[state.next];
    state.next += 1;
    const refused = await queueItemRefusal(read, item);
    state.refused ??= refused;
    return work();
  };
  const width = Math.min(QUEUE_VERIFICATION_CONCURRENCY, items.length);
  await Promise.all(Array.from({ length: width }, work));
  return state.refused;
}

function selectedArguments<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  operation: GitHubReadOperation,
  input: CatalogJsonObject,
  context: Context,
): CatalogJsonObject | undefined {
  const verified = argumentsFor(input, operation);
  if (verified === undefined) return undefined;
  const selected = options.selectArguments?.(verified, context, operation.tool);
  if (selected === null) return undefined;
  return selected === undefined || selected === verified
    ? verified
    : argumentsFor(selected, operation);
}

function atExpectedRevision<Context extends ManagedMcpInvocationContext>(
  result: ManagedMcpToolResult,
  options: GitHubReadProviderOptions<Context>,
  context: Context,
  tool: GitHubReadTool,
): ManagedMcpToolResult {
  const expected = options.expectedRevision?.(context, tool);
  return listMoved(result, expected) ? refusal("pull-request-changed") : result;
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  operation: GitHubReadOperation,
  input: CatalogJsonObject,
  context: Context,
  requestEffect: GitHubRequestEffect,
): Promise<ManagedMcpToolResult> {
  const args = selectedArguments(options, operation, input, context);
  if (args === undefined) return refusal("invalid-arguments");
  const binding = options.binding(context);
  if (binding === undefined) return refusal("connector-scope-missing");
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined) return outsideScope(options, args.repository, context);
  const read = { options, binding, repository, context, requestEffect };
  const identity = await verifiedIdentity(read, operation.tool);
  if ("refused" in identity) return identity.refused;
  const request = githubOperationRequest(operation, repository, args, identity.nodeId);
  if (request === undefined) return refusal("invalid-arguments");
  context.signal.throwIfAborted();
  if (!context.beforeEffect()) return refusal("authorization-changed");
  const response = await requestEffect(() => options.request(binding, request, context));
  const unverified =
    operation.tool === "github.review-queue" ? await queueRefusal(read, response) : undefined;
  if (unverified !== undefined) return unverified;
  const result = operationResult(operation, response, {
    repository,
    accountId: binding.accountId,
    baseURL: binding.endpoints.webUrl,
    arguments: args,
    maxTextBytes: budget(options.maxTextBytes(context)),
  });
  return atExpectedRevision(result, options, context, operation.tool);
}

function observeResult(result: ManagedMcpToolResult): GitHubReadObservation {
  const { hiddenContentCount, truncated, reason } = result.data;
  const facts = {
    hiddenContentCount: typeof hiddenContentCount === "number" ? hiddenContentCount : 0,
    trimmed: truncated === true,
  };
  return result.isError === true
    ? { ...facts, outcome: "refused", reason: isGitHubReadRefusal(reason) ? reason : "internal" }
    : { ...facts, outcome: "completed" };
}

export async function observeRead<Result extends ManagedMcpToolResult>(
  activity: GitHubReadActivity,
  operation: GitHubReadTool,
  context: ManagedMcpInvocationContext,
  run: (requestEffect: GitHubRequestEffect) => Promise<Result>,
): Promise<Result> {
  let observation: GitHubReadObservation | undefined;
  let thrownReason: GitHubReadFailure = "internal";
  const requestEffect: GitHubRequestEffect = async (send) => {
    try {
      return await send();
    } catch (error) {
      thrownReason = "transport";
      throw error;
    }
  };
  try {
    const result = await run(requestEffect);
    observation = observeResult(result);
    return { ...result, data: { ...result.data, operation } };
  } catch (error) {
    if (error instanceof GitHubConnectionStorageError) thrownReason = "storage-unavailable";
    throw error;
  } finally {
    activity.recordRead(
      context.correlationId,
      operation,
      observation ?? {
        outcome: "refused",
        reason: context.signal.aborted ? "aborted" : thrownReason,
        hiddenContentCount: 0,
        trimmed: false,
      },
    );
  }
}

/** Stable managed declarations without a server or a configured connection at startup. */
export function createGitHubReadProvider<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
): ManagedMcpProvider<Context> {
  const tools = Object.freeze(
    githubPodReadOperations().map((operation) =>
      Object.freeze({
        ...operation.declaration,
        execute(args: CatalogJsonObject, context: Context): Promise<ManagedMcpToolResult> {
          return observeRead(options.activity, operation.tool, context, (requestEffect) =>
            execute(options, operation, args, context, requestEffect),
          );
        },
      }),
    ),
  );
  return Object.freeze({ id: "github", tools: () => tools });
}
