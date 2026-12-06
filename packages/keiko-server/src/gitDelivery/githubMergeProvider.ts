import type { CommandResult, GitDeliveryMergeStrategyHint } from "@oscharko-dev/keiko-contracts";
import {
  githubDeliveryHeadRequest,
  githubDeliveryMergeReadRequest,
  githubPullVerificationRequest,
  projectGitHubDeliveryMergeRead,
  type GitHubDeliveryMergeRead,
  type GitHubRepository,
  type GitHubReviewWriteRequest,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type {
  GitMergeProvider,
  GitMergeProviderCall,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  createGitHubDeliveryScope,
  gitHubDeliveryCallResult,
  gitHubDeliveryObject,
  gitHubDeliveryPullNumber,
  type GitHubDeliveryProviderOptions,
  type GitHubDeliveryScope,
  type GitHubDeliveryTransportDeps,
} from "./githubDeliveryTransport.js";

type Read = Exclude<GitMergeProviderCall, { kind: "merge" | "delete-branch" }>;
type Write = Extract<GitMergeProviderCall, { kind: "merge" | "delete-branch" }>;
type Connections = NonNullable<GitHubDeliveryTransportDeps["githubConnections"]>;

function mergeRead(call: Read): GitHubDeliveryMergeRead | undefined {
  switch (call.kind) {
    case "merge-settings":
      return { kind: call.kind };
    case "merge-protection":
    case "merge-branch-facts":
      return { kind: call.kind, branch: call.target.baseBranchName };
    case "merge-pull-facts":
    case "merge-review-facts": {
      const number = gitHubDeliveryPullNumber(call.target.prExternalId);
      return number === undefined ? undefined : { kind: call.kind, number };
    }
    case "merge-check-facts":
      return { kind: call.kind, head: call.target.head };
  }
}

async function observe(
  connections: Connections,
  scope: GitHubDeliveryScope,
  call: Read,
  started: number,
): Promise<CommandResult> {
  const operation = mergeRead(call);
  if (operation === undefined) return gitHubDeliveryCallResult(400, started);
  const request = githubDeliveryMergeReadRequest(scope.binding.repository, operation);
  if (request === undefined) return gitHubDeliveryCallResult(400, started);
  const result = await connections.request(scope.binding.connection, request, scope.context);
  return gitHubDeliveryCallResult(result, started, (body) =>
    projectGitHubDeliveryMergeRead(operation, body),
  );
}

const STRATEGIES = {
  squash: "squash",
  rebase: "rebase",
  "merge-commit": "merge",
  "provider-default": "provider-default",
} as const satisfies Readonly<Record<GitDeliveryMergeStrategyHint, string>>;

function mergeOperation(
  call: Write,
  repository: GitHubRepository,
): Extract<GitHubReviewWriteRequest, { kind: "merge-pull" }> | undefined {
  const number = gitHubDeliveryPullNumber(call.target.prExternalId);
  const head = call.target.expectedHeadRefHash?.toLowerCase();
  if (number === undefined || head === undefined || !/^[a-f0-9]{40}$/u.test(head)) return undefined;
  return {
    kind: "merge-pull",
    repositoryId: repository.id,
    number,
    head,
    strategy: STRATEGIES[call.target.mergeStrategy],
  };
}

interface MergedPull {
  readonly number: number;
  readonly head: string;
  readonly branch: string;
  readonly branchInRepository: boolean;
}

function readBackMerge(
  result: GitHubReviewWriteResult,
  operation: NonNullable<ReturnType<typeof mergeOperation>>,
): MergedPull | undefined {
  if (result.kind !== "response" || result.status !== 200 || result.truncated === true)
    return undefined;
  const pull = gitHubDeliveryObject(result.body);
  if (
    pull?.merged !== true ||
    pull.number !== operation.number ||
    sourceRepositoryId(pull.base) !== operation.repositoryId
  )
    return undefined;
  return mergedPullHead(pull, operation);
}

function sourceRepositoryId(value: unknown): unknown {
  return gitHubDeliveryObject(gitHubDeliveryObject(value)?.repo)?.id;
}

function mergedPullHead(
  pull: Readonly<Record<string, unknown>>,
  operation: NonNullable<ReturnType<typeof mergeOperation>>,
): MergedPull | undefined {
  const head = gitHubDeliveryObject(pull.head);
  const branch = head?.ref;
  if (head?.sha !== operation.head || typeof branch !== "string") return undefined;
  return {
    number: operation.number,
    head: operation.head,
    branch,
    branchInRepository: sourceRepositoryId(head) === operation.repositoryId,
  };
}

async function performMerge(
  connections: Connections,
  scope: GitHubDeliveryScope,
  call: Write,
  started: number,
): Promise<{ readonly result: CommandResult; readonly merged?: MergedPull }> {
  const { connection, repository } = scope.binding;
  const operation = mergeOperation(call, repository);
  if (operation === undefined || connections.write === undefined)
    return { result: gitHubDeliveryCallResult(403, started) };
  const write = await connections.write(connection, operation, scope.context);
  if (write.kind !== "response" || write.truncated === true || write.status !== 200)
    return { result: gitHubDeliveryCallResult(write, started) };
  if (gitHubDeliveryObject(write.body)?.merged !== true)
    return { result: gitHubDeliveryCallResult(405, started) };
  const read = await connections.request(
    connection,
    githubPullVerificationRequest(repository, operation.number),
    scope.context,
  );
  const merged = readBackMerge(read, operation);
  return merged === undefined
    ? { result: gitHubDeliveryCallResult(503, started) }
    : { merged, result: gitHubDeliveryCallResult(200, started, () => true) };
}

async function removeMergedBranch(
  connections: Connections,
  scope: GitHubDeliveryScope,
  call: Write,
  merged: MergedPull | undefined,
  started: number,
): Promise<CommandResult> {
  if (
    merged === undefined ||
    !merged.branchInRepository ||
    merged.number !== gitHubDeliveryPullNumber(call.target.prExternalId) ||
    merged.head !== call.target.expectedHeadRefHash?.toLowerCase() ||
    merged.branch !== call.target.headBranchName ||
    connections.write === undefined
  )
    return gitHubDeliveryCallResult(403, started);
  const ref = githubDeliveryHeadRequest(scope.binding.repository, merged.branch, "commit");
  if (ref === undefined) return gitHubDeliveryCallResult(400, started);
  const head = await connections.request(scope.binding.connection, ref, scope.context);
  if (!isMergedBranchHead(head, merged)) return gitHubDeliveryCallResult(409, started);
  const write = await connections.write(
    scope.binding.connection,
    {
      kind: "everyday",
      repositoryId: scope.binding.repository.id,
      tool: "github.delete-branch",
      args: { branch: merged.branch },
    },
    scope.context,
  );
  return gitHubDeliveryCallResult(write, started);
}

function isMergedBranchHead(result: GitHubReviewWriteResult, merged: MergedPull): boolean {
  if (result.kind !== "response" || result.status !== 200 || result.truncated === true)
    return false;
  const ref = gitHubDeliveryObject(result.body);
  const object = gitHubDeliveryObject(ref?.object);
  return (
    ref?.ref === `refs/heads/${merged.branch}` &&
    object?.type === "commit" &&
    object.sha === merged.head
  );
}

/** Keep Git Delivery's approval and readiness gate, and dispatch on its verified connector binding. */
export function createGitHubMergeProvider(
  deps: GitHubDeliveryTransportDeps,
  options: GitHubDeliveryProviderOptions,
): GitMergeProvider {
  const acquire = createGitHubDeliveryScope(deps, options);
  let merged: MergedPull | undefined;
  return async (call, signal): Promise<CommandResult> => {
    const started = performance.now();
    const scope = await acquire(call.target.ownerAndRepo, signal);
    const connections = deps.githubConnections;
    if (scope === undefined || connections === undefined)
      return gitHubDeliveryCallResult(403, started);
    if (call.kind === "delete-branch") {
      const proof = merged;
      merged = undefined;
      return removeMergedBranch(connections, scope, call, proof, started);
    }
    if (call.kind === "merge") {
      merged = undefined;
      const outcome = await performMerge(connections, scope, call, started);
      merged = outcome.merged;
      return outcome.result;
    }
    return observe(connections, scope, call, started);
  };
}
