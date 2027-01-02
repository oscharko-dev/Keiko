import type {
  GitHubEverydayWriteOperation,
  GitHubReviewLanguage,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
  ManagedMcpTool,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { ToolCatalogError, validateToolArguments } from "@oscharko-dev/keiko-tool-catalog";
import { GitHubConnectionStorageError } from "../github-connection-custody.js";
import type { GitHubConnectionEndpoints } from "../github-connection-url.js";
import {
  githubResponseFailure,
  githubTargetFailure,
  type GitHubProbeResponse,
  type GitHubProbeResult,
} from "../github-connection-verification.js";
import {
  githubPullSnapshot,
  githubSnapshotExpected,
  sameGitHubSnapshot,
  type GitHubFileListBinding,
  type GitHubListSnapshot,
} from "./fileListSnapshot.js";
import { githubChangedFileRevisions, projectGitHubOperation } from "./projections.js";
import { withEitherNumberKind } from "./numberKind.js";
import { rememberGeneratedReleaseNotes } from "./releaseNotesLedger.js";
import { createGitHubSearchWindow } from "./searchWindow.js";
import { readGitHubCheckFailures } from "./checkFailures.js";
import { checkFailuresResult } from "./checkFailureResult.js";
import { pullTemplateResult, readGitHubPullRequestTemplate } from "./pullTemplate.js";
import { isGitHubBranchName } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { searchGitHubPod } from "./podSearch.js";
import { fitGitHubResult } from "./resultFit.js";
import {
  GITHUB_RELEASE_NOTES_PERMISSION_RULE,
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
  validGitHubSearch,
  githubSearchTool,
  githubRepositoryIdentityRequest,
  type GitHubOperationRequest,
} from "./requests.js";
import {
  resolveGitHubRepository,
  unresolvedGitHubRepositoryReason,
  type GitHubRepository,
  type GitHubRepositoryScope,
} from "./repositoryScope.js";
import {
  createGitHubReviewTemplateTool,
  type GitHubTemplateSourceOptions,
} from "./reviewTemplateTool.js";
import {
  createGitHubReviewAuditTool,
  type GitHubReviewAuditObservation,
} from "./reviewAuditTool.js";
import {
  createGitHubReviewSummaryTool,
  type GitHubReviewFactsObservation,
} from "./reviewSummaryTool.js";
import {
  gitHubJsonObject,
  gitHubRefusalTiming,
  type GitHubReviewRead,
  type GitHubReviewReadTool,
} from "./reviewPull.js";
import { createGitHubReviewWorkflowTools, type GitHubReviewToolSession } from "./reviewTools.js";
import {
  createConfirmedGitHubOperations,
  createGitHubWriteDispatcher,
  type GitHubEverydayWriteInput,
} from "./writeDispatcher.js";
import { createGitHubReviewTurnState } from "./reviewTurnState.js";

export type GitHubHttpReadResult = (
  | Exclude<GitHubProbeResult, GitHubProbeResponse>
  | { readonly kind: "stale-connection" }
  | GitHubReadResponse
) & { readonly notDispatched?: true; readonly timedOut?: true };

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
  /** Host identity of the Pod revision that owns saved review pages. */
  readonly reviewScope?: string;
}

export interface GitHubReadProviderOptions<Context extends ManagedMcpInvocationContext> {
  readonly binding: (context: Context) => GitHubReadBinding | undefined;
  readonly reserveSearch?: ReturnType<typeof createGitHubSearchWindow>;
  readonly maxTextBytes: (context: Context) => number;
  /**
   * The composing host may replace the requested arguments, for example with the exact arguments
   * of the read a person continues. What it returns is validated like a request; `null` refuses
   * the read before any request, for a target the host cannot establish.
   */
  readonly selectArguments?: (
    requested: CatalogJsonObject,
    context: Context,
    operation: GitHubReadTool | GitHubReviewReadTool,
  ) => CatalogJsonObject | null;
  /**
   * Set when the person linked a pull request that lives on another GitHub than the bound one:
   * every read is then refused before any request, naming the host the Pod is bound to.
   */
  readonly foreignTarget?: (
    context: Context,
  ) => { readonly podHost: string; readonly linkHost: string } | undefined;
  /** Binds the pages of one changed-file list to each other; see `GitHubFileListBinding`. */
  readonly fileList?: GitHubFileListBinding<Context>;
  /** A composing Chat may project an add button only for a link the person supplied. */
  readonly scopeAdd?: (repository: unknown, context: Context) => CatalogJsonObject | undefined;
  readonly request: (
    binding: GitHubReadBinding,
    request: GitHubOperationRequest,
    context: Context,
  ) => Promise<GitHubHttpReadResult>;
  readonly activity: GitHubReadActivity;
  readonly reviewTemplates?: (context: Context) => GitHubTemplateSourceOptions;
  /** Standalone calls identify the template directly against the current source, without a Chat turn. */
  readonly explicitReviewTemplates?: true;
  readonly reviewLanguage?: (context: Context) => GitHubReviewLanguage;
  /** Body-free counts of one review audit: the host writes them to its Activity Log. */
  readonly recordReviewAudit?: (
    correlationId: string,
    observation: GitHubReviewAuditObservation,
  ) => void;
  readonly recordReviewFacts?: (correlationId: string, facts: GitHubReviewFactsObservation) => void;
  readonly reviewSnapshotOwner?: (context: Context) => object | undefined;
  /** Resolved by the host from an earlier result card belonging to this chat. */
  readonly reviewPageReference?: (context: Context) => string | undefined;
  readonly writeSurface?: "resolve-thread" | "confirmed-operations";
  readonly everydayWrite?: (
    input: GitHubEverydayWriteInput,
    context: Context,
  ) => Promise<ManagedMcpToolResult>;
  readonly reviewSession?: (context: Context) => GitHubReviewToolSession | undefined;
}

type GitHubReadFailure =
  GitHubReadRefusal | "aborted" | "internal" | "storage-unavailable" | "transport";

type GitHubRequestEffect = (
  send: () => Promise<GitHubHttpReadResult>,
) => Promise<GitHubHttpReadResult>;

interface GitHubReadFacts {
  readonly scopeMismatchCount?: number;
  readonly hiddenContentCount: number;
  readonly trimmed: boolean;
}

export type GitHubReadObservation = GitHubReadFacts &
  (
    | { readonly outcome: "completed" }
    | { readonly outcome: "refused"; readonly reason: GitHubReadFailure }
  );

export interface GitHubReadActivity {
  readonly recordWrite?: (
    correlationId: string,
    operation: GitHubEverydayWriteOperation,
    outcome: "completed" | "refused" | "uncertain",
    reason?: string,
    /** The refusal was about a link to another GitHub; a closed marker, never a host. */
    otherGitHub?: true,
  ) => void;
  readonly recordRead: (
    correlationId: string,
    operation: GitHubReadTool,
    observation: GitHubReadObservation,
  ) => void;
}

export function argumentsFor(
  value: CatalogJsonObject,
  operation: Pick<GitHubReadOperation, "declaration">,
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
  const failure = githubTargetFailure(response);
  if (failure === undefined) return undefined;
  if (failure.reason === "primary-rate-limit" || failure.reason === "secondary-rate-limit") {
    const { status: _status, reason, ...hints } = failure;
    return refusal(reason, hints);
  }
  return permissionRule(tool, refusal(failure.reason));
}

/** Generating notes is a POST: GitHub's 403 asks for contents:write, not a read permission. */
function permissionRule(tool: GitHubReadTool, refused: ManagedMcpToolResult): ManagedMcpToolResult {
  const { reason } = refused.data;
  return tool === "github.release-notes" &&
    (reason === "missing-permission" || reason === "access-forbidden")
    ? { ...refused, data: { ...refused.data, rule: GITHUB_RELEASE_NOTES_PERMISSION_RULE } }
    : refused;
}

function budget(value: number): number {
  return Number.isSafeInteger(value) ? Math.min(48_000, Math.max(0, value)) : 0;
}

type ReadProjection = NonNullable<ReturnType<typeof projectGitHubOperation>>;

/** Where the read continues and why it is not everything, as far as either applies. */
function continuation(
  projection: ReadProjection,
  nextPage: number | undefined,
  snapshot: GitHubListSnapshot | undefined,
): Record<string, string | number> {
  return {
    ...(nextPage === undefined ? {} : { nextPage }),
    ...(projection.nextCursor === undefined ? {} : { nextCursor: projection.nextCursor }),
    ...(projection.incompleteReason === undefined
      ? {}
      : { incompleteReason: projection.incompleteReason }),
    ...(snapshot === undefined ? {} : { revision: snapshot.head, baseRevision: snapshot.base }),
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

function succeeded(
  operation: GitHubReadOperation,
  response: GitHubReadResponse,
  options: Parameters<typeof projectGitHubOperation>[2],
  snapshot?: GitHubListSnapshot,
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
    ...continuation(projection, hasNext ? page + 1 : undefined, snapshot),
  };
  const fitted = fitGitHubResult(
    data,
    projection.items,
    operation.declaration.descriptor.bounds.maxResultBytes,
  );
  // A page whose rows do not fit even without their long text cannot be returned in part: the
  // next page would start after rows nobody saw.
  return fitted === undefined
    ? refusal("github-response-unavailable", { truncated: true })
    : { data: fitted };
}

/** GitHub's issue endpoint answers a pull request's number with the pull request. */
function answersWithPullRequest(response: GitHubHttpReadResult, args: CatalogJsonObject): boolean {
  if (response.kind !== "response") return false;
  const row = gitHubJsonObject(response.body);
  return row?.pull_request !== undefined && row.number === args.number;
}

function operationResult(
  operation: GitHubReadOperation,
  response: GitHubHttpReadResult,
  options: Parameters<typeof projectGitHubOperation>[2],
  snapshot?: GitHubListSnapshot,
): ManagedMcpToolResult {
  if (response.kind === "stale-connection") return refusal("connection-changed");
  const failure = observedRemoteFailure(operation.tool, response);
  if (failure !== undefined) return failure;
  if (operation.tool === "github.issue" && answersWithPullRequest(response, options.arguments))
    return refusal("github-response-unavailable", { numberIs: "pull-request" });
  return response.kind === "response"
    ? succeeded(operation, response, options, snapshot)
    : refusal("github-response-unavailable");
}

function outsideScope<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  requested: unknown,
  context: Context,
): ManagedMcpToolResult {
  if (unresolvedGitHubRepositoryReason(requested) === "invalid-arguments")
    return refusal("invalid-arguments");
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
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    typeof nodeId === "string" &&
    nodeId.length > 0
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
  tool: GitHubReadTool,
): Promise<ManagedMcpToolResult | undefined> {
  const { options, binding, repository, context, requestEffect } = read;
  const claim = queueItemClaim(item);
  if (claim === undefined) return refusal("repository-unavailable", { scopeMismatchCount: 1 });
  context.signal.throwIfAborted();
  if (!context.beforeEffect()) return refusal("authorization-changed");
  const check = githubPullVerificationRequest(
    repository,
    claim.number,
    tool === "github.search-issues" ? "issues" : "pulls",
  );
  const response = await requestEffect(() => options.request(binding, check, context));
  if (response.kind === "stale-connection") return refusal("connection-changed");
  const failure = observedRemoteFailure(tool, response);
  if (failure !== undefined) return failure;
  return confirmedSearchItem(response, claim.nodeId, tool)
    ? undefined
    : refusal("repository-unavailable", { scopeMismatchCount: 1 });
}

/**
 * A search matches a repository by name. Every item it returned must be confirmed as the approved
 * repository's own pull request, or the whole read is refused with no content.
 */
/** Verification reads of one search page run a few at a time, never as one burst. */
const QUEUE_VERIFICATION_CONCURRENCY = 4;

function confirmedSearchItem(
  response: GitHubHttpReadResult,
  nodeId: string,
  tool: GitHubReadTool,
): boolean {
  if (response.kind !== "response" || bodyNodeId(response) !== nodeId) return false;
  return (
    tool !== "github.search-issues" || gitHubJsonObject(response.body)?.pull_request === undefined
  );
}

function codePageRefusal(
  items: readonly unknown[],
  repository: GitHubRepository,
): ManagedMcpToolResult | undefined {
  const rows = items.map(gitHubJsonObject);
  const scopeMismatchCount = rows.filter(
    (row) => gitHubJsonObject(row?.repository)?.id !== repository.id,
  ).length;
  if (scopeMismatchCount > 0) return refusal("repository-unavailable", { scopeMismatchCount });
  return rows.some((row) => typeof row?.path !== "string" || row.path.length === 0)
    ? refusal("github-response-unavailable")
    : undefined;
}

async function queueRefusal<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  response: GitHubHttpReadResult,
  tool: GitHubReadTool,
): Promise<ManagedMcpToolResult | undefined> {
  if (response.kind !== "response" || githubResponseFailure(response) !== undefined)
    return undefined;
  const items = queueItems(response.body);
  if (items === undefined) return refusal("github-response-unavailable");
  // A page larger than the one asked for is not an answer to this request: nothing is dispatched.
  if (items.length > GITHUB_READ_PAGE_SIZE) return refusal("github-response-unavailable");
  if (tool === "github.search-code") return codePageRefusal(items, read.repository);
  const state: { next: number; refused: ManagedMcpToolResult | undefined } = {
    next: 0,
    refused: undefined,
  };
  // The first refusal is terminal: no further verification read is scheduled after it.
  const work = async (): Promise<void> => {
    if (state.refused !== undefined || state.next >= items.length) return;
    const item = items[state.next];
    state.next += 1;
    const refused = await queueItemRefusal(read, item, tool);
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
  // Chat may restore the exact arguments of a continued result from its trusted transcript.
  // Validate the effective arguments before resolving scope or making any provider request.
  const selected = options.selectArguments?.(input, context, operation.tool);
  return selected === null ? undefined : argumentsFor(selected ?? input, operation);
}

type SnapshotOutcome = GitHubListSnapshot | { readonly refused: ManagedMcpToolResult };

const FILE_LIST: GitHubReadTool = "github.pull-request-files";

/** Reads the pull request itself, by repository ID, for the head and base its file list is at. */
async function snapshotRead<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  number: number,
): Promise<SnapshotOutcome> {
  const { options, binding, repository, context, requestEffect } = read;
  context.signal.throwIfAborted();
  if (!context.beforeEffect()) return { refused: refusal("authorization-changed") };
  const request = githubPullVerificationRequest(repository, number);
  const response = await requestEffect(() => options.request(binding, request, context));
  if (response.kind === "stale-connection") return { refused: refusal("connection-changed") };
  const failure = observedRemoteFailure(FILE_LIST, response);
  if (failure !== undefined) return { refused: failure };
  const snapshot = response.kind === "response" ? githubPullSnapshot(response.body) : undefined;
  return snapshot ?? { refused: refusal("github-response-unavailable") };
}

/** Only the changed-file list is bound to a snapshot; every other read has none. */
async function listSnapshot<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  tool: GitHubReadTool,
  number: unknown,
): Promise<SnapshotOutcome | undefined> {
  return tool === FILE_LIST && typeof number === "number" ? snapshotRead(read, number) : undefined;
}

// The page itself says which head it is at: every added or changed row links it.
function pageHeads(response: GitHubHttpReadResult): readonly string[] {
  return response.kind === "response" ? githubChangedFileRevisions(response.body) : [];
}

/**
 * A page of changed files is returned only as a page of the list the snapshot names. The list the
 * host expects, from a continued card or from an earlier page of the same turn, must be that
 * list. The page itself must be at the snapshot's head, as its added and changed rows say. And
 * the pull request must still stand at the same head and base after the page was read: only then
 * was the page listed between two reads of one unchanged list. Anything else is a list that moved.
 */
async function boundPage<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  page: { readonly result: ManagedMcpToolResult; readonly response: GitHubHttpReadResult },
  snapshot: GitHubListSnapshot,
  number: number,
): Promise<ManagedMcpToolResult> {
  const moved = refusal("pull-request-changed");
  const binding = read.options.fileList;
  const target = { repositoryId: read.repository.id, number };
  if (!githubSnapshotExpected(binding?.expected(read.context, target), snapshot)) return moved;
  if (pageHeads(page.response).some((head) => head !== snapshot.head)) return moved;
  const after = await snapshotRead(read, number);
  if ("refused" in after) return after.refused;
  if (!sameGitHubSnapshot(after, snapshot)) return moved;
  binding?.returned?.(read.context, target, snapshot);
  return page.result;
}

// A read that is bound to no snapshot, and a refusal, pass as they are.
function verifiedList<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  page: { readonly result: ManagedMcpToolResult; readonly response: GitHubHttpReadResult },
  snapshot: GitHubListSnapshot | undefined,
  number: unknown,
): ManagedMcpToolResult | Promise<ManagedMcpToolResult> {
  if (snapshot === undefined || typeof number !== "number") return page.result;
  return page.result.isError === true ? page.result : boundPage(read, page, snapshot, number);
}

// Everything after the target is established: the identity and snapshot reads a route needs, the
// read itself and what its answer is checked against.
/** The notes the person and the model were shown, so a draft carrying them can say so. */
function rememberShownNotes(repositoryId: number, result: ManagedMcpToolResult): void {
  const first: unknown = Array.isArray(result.data.items) ? result.data.items[0] : undefined;
  const text = (first as { readonly text?: unknown } | undefined)?.text;
  // Notes cut to the text budget are not the notes GitHub generated: a draft carrying the cut text
  // must not be called generated.
  if (result.isError !== true && result.data.truncated !== true && typeof text === "string")
    rememberGeneratedReleaseNotes(repositoryId, text);
}

async function dispatch<Context extends ManagedMcpInvocationContext>(
  read: GitHubSlugRead<Context>,
  operation: GitHubReadOperation,
  args: CatalogJsonObject,
): Promise<ManagedMcpToolResult> {
  const { options, binding, repository, context, requestEffect } = read;
  const identity = await verifiedIdentity(read, operation.tool);
  if ("refused" in identity) return identity.refused;
  const request = githubOperationRequest(operation, repository, args, identity.nodeId);
  if (request === undefined) return refusal("invalid-arguments");
  const snapshot = await listSnapshot(read, operation.tool, args.number);
  if (snapshot !== undefined && "refused" in snapshot) return snapshot.refused;
  context.signal.throwIfAborted();
  if (!context.beforeEffect()) return refusal("authorization-changed");
  const response = await requestEffect(() => options.request(binding, request, context));
  const unverified = githubSearchTool(operation.tool)
    ? await queueRefusal(read, response, operation.tool)
    : undefined;
  if (unverified !== undefined) return unverified;
  const projection = {
    repository,
    accountId: binding.accountId,
    baseURL: binding.endpoints.webUrl,
    arguments: args,
    maxTextBytes: budget(options.maxTextBytes(context)),
  };
  const result = operationResult(operation, response, projection, snapshot);
  if (operation.tool === "github.release-notes") rememberShownNotes(repository.id, result);
  return verifiedList(read, { result, response }, snapshot, args.number);
}

async function execute<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  operation: GitHubReadOperation,
  input: CatalogJsonObject,
  context: Context,
  requestEffect: GitHubRequestEffect,
  quota: ReturnType<typeof createGitHubSearchWindow>,
): Promise<ManagedMcpToolResult> {
  const args = selectedArguments(options, operation, input, context);
  if (args === undefined || !validGitHubSearch(operation.tool, args.query))
    return refusal("invalid-arguments");
  const binding = options.binding(context);
  if (binding === undefined) return refusal("connector-scope-missing");
  const read = (
    repository: GitHubRepository,
    parameters: CatalogJsonObject,
  ): Promise<ManagedMcpToolResult> => {
    const wait = operation.tool.startsWith("github.search-") ? quota(binding) : undefined;
    if (wait !== undefined)
      return Promise.resolve(refusal("search-window-limit", { retryAfterSeconds: wait }));
    return dispatch(
      { options, binding, repository, context, requestEffect },
      operation,
      parameters,
    );
  };
  if (
    operation.tool.startsWith("github.search-") &&
    (args.cursor !== undefined ||
      (args.repository === undefined && binding.scope.repositories.length > 1))
  ) {
    return searchGitHubPod(binding, operation, args, read);
  }
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  return repository === undefined
    ? outsideScope(options, args.repository, context)
    : read(repository, args);
}

/**
 * The repository a multi-read operation addresses and a read bound to this call's connection, or
 * the refusal: every read checks the turn's signal and the connection before it is sent.
 */
function scopedRead<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  args: CatalogJsonObject,
  context: Context,
  requestEffect: GitHubRequestEffect,
):
  | { readonly read: GitHubReviewRead; readonly repository: GitHubRepository }
  | { readonly result: ManagedMcpToolResult } {
  const binding = options.binding(context);
  if (binding === undefined) return { result: refusal("connector-scope-missing") };
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined) return { result: outsideScope(options, args.repository, context) };
  const read: GitHubReviewRead = (request) => {
    context.signal.throwIfAborted();
    if (!context.beforeEffect()) return Promise.resolve({ kind: "stale-connection" });
    return requestEffect(() => options.request(binding, request, context));
  };
  return { read, repository };
}

/** The repository's pull request template on one branch, found through the same connection. */
async function executePullTemplate<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  operation: GitHubReadOperation,
  input: CatalogJsonObject,
  context: Context,
  requestEffect: GitHubRequestEffect,
): Promise<ManagedMcpToolResult> {
  const args = selectedArguments(options, operation, input, context);
  if (args === undefined || !isGitHubBranchName(args.branch)) return refusal("invalid-arguments");
  const scoped = scopedRead(options, args, context, requestEffect);
  if ("result" in scoped) return scoped.result;
  const { read, repository } = scoped;
  const template = await readGitHubPullRequestTemplate(read, repository, args.branch);
  return pullTemplateResult(repository, args.branch, template, {
    maxTextBytes: budget(options.maxTextBytes(context)),
    maxResultBytes: operation.declaration.descriptor.bounds.maxResultBytes,
  });
}

/** Several bounded reads of one pull request's checks, assembled by the shared failure-context rules. */
async function executeCheckFailures<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  operation: GitHubReadOperation,
  input: CatalogJsonObject,
  context: Context,
  requestEffect: GitHubRequestEffect,
): Promise<ManagedMcpToolResult> {
  const args = selectedArguments(options, operation, input, context);
  if (args === undefined || typeof args.number !== "number") return refusal("invalid-arguments");
  const scoped = scopedRead(options, args, context, requestEffect);
  if ("result" in scoped) return scoped.result;
  const { read, repository } = scoped;
  const failures = await readGitHubCheckFailures(read, repository, args.number);
  if ("reason" in failures) return refusal(failures.reason, gitHubRefusalTiming(failures));
  return checkFailuresResult(failures, {
    maxTextBytes: budget(options.maxTextBytes(context)),
    maxResultBytes: operation.declaration.descriptor.bounds.maxResultBytes,
  });
}

function observeResult(result: ManagedMcpToolResult): GitHubReadObservation {
  const { hiddenContentCount, truncated, reason, scopeMismatchCount } = result.data;
  const facts = {
    ...(typeof scopeMismatchCount === "number" ? { scopeMismatchCount } : {}),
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
    const { scopeMismatchCount: _observed, ...data } = result.data;
    return { ...result, data: { ...data, operation } };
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

function readExecutor<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  operation: GitHubReadOperation,
  args: CatalogJsonObject,
  context: Context,
  requestEffect: GitHubRequestEffect,
  quota: ReturnType<typeof createGitHubSearchWindow>,
): Promise<ManagedMcpToolResult> {
  if (operation.tool === "github.check-failures")
    return executeCheckFailures(options, operation, args, context, requestEffect);
  if (operation.tool === "github.pull-request-template")
    return executePullTemplate(options, operation, args, context, requestEffect);
  return execute(options, operation, args, context, requestEffect, quota);
}

/** Stable managed declarations without a server or a configured connection at startup. */
export function createGitHubReadProvider<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
): ManagedMcpProvider<Context> {
  const quota = options.reserveSearch ?? createGitHubSearchWindow();
  const reads = githubPodReadOperations().map((operation) =>
    Object.freeze({
      ...operation.declaration,
      execute(args: CatalogJsonObject, context: Context): Promise<ManagedMcpToolResult> {
        return observeRead(options.activity, operation.tool, context, (requestEffect) => {
          const foreign = options.foreignTarget?.(context);
          if (foreign !== undefined)
            return Promise.resolve(refusal("repository-outside-scope", foreign));
          return readExecutor(options, operation, args, context, requestEffect, quota);
        });
      },
    }),
  );
  const turn = createGitHubReviewTurnState();
  const review =
    options.reviewTemplates === undefined ? [] : [createGitHubReviewTemplateTool(options, turn)];
  const { recordReviewAudit } = options;
  const audit =
    options.reviewTemplates === undefined
      ? []
      : [
          createGitHubReviewAuditTool({
            ...options,
            ...(recordReviewAudit === undefined ? {} : { observe: recordReviewAudit }),
          }),
        ];
  const summary =
    options.recordReviewFacts === undefined ? [] : [createGitHubReviewSummaryTool(options, turn)];
  const workflows =
    options.reviewSession === undefined ? [] : createGitHubReviewWorkflowTools(options, turn);
  let writes: readonly ManagedMcpTool<Context>[] = [];
  if (options.everydayWrite !== undefined) {
    writes =
      options.writeSurface === "confirmed-operations"
        ? createConfirmedGitHubOperations(options)
        : [createGitHubWriteDispatcher(options)];
  }
  const tools = Object.freeze(
    withEitherNumberKind([...reads, ...review, ...audit, ...summary, ...workflows, ...writes]),
  );
  return Object.freeze({ id: "github", tools: () => tools });
}
