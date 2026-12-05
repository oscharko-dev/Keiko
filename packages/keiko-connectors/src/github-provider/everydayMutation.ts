import type { GitHubCreationReceipt } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { githubResponseFailure } from "../github-connection-verification.js";
import type { GitHubEverydayWriteInput } from "./writeDispatcher.js";
import type { GitHubReadBinding } from "./provider.js";
import { resolveGitHubRepository, type GitHubRepository } from "./repositoryScope.js";
import { gitHubJsonObject, gitHubReviewReadReply } from "./reviewPull.js";
import {
  nativeRefusalStatus,
  type GitHubReviewSubmitFailure,
  type GitHubReviewSubmitPorts,
  type GitHubReviewWriteResult,
} from "./reviewPublication.js";
import {
  everydayWriteWire,
  graphMutationName,
  gitHubGraphMutation,
  gitHubNodeId,
  nativeNumber,
  type GitHubEverydayWrite,
  type GitHubMutationTool,
} from "./everydayWire.js";
import {
  previewGitHubBranchDeletion,
  type GitHubBranchDeletionPin,
  type GitHubBranchDeletionRefusal,
} from "./branchDeletion.js";
import { readScopedThread } from "./everydayThread.js";
import { verifiedMutation, repositoryRead } from "./everydayReadback.js";

export type { GitHubMutationTool } from "./everydayWire.js";

type Ports = Pick<GitHubReviewSubmitPorts, "current" | "write" | "read"> & {
  readonly requireThreadReply?: boolean;
  readonly approvedBranch?: GitHubBranchDeletionPin | undefined;
};
interface Refusal {
  readonly outcome: "refused";
  readonly reason: GitHubReviewSubmitFailure | GitHubBranchDeletionRefusal | "page-limit";
}
type Result =
  Refusal | { readonly outcome: "completed"; readonly number?: number; readonly id?: number };

function refused(reason: Refusal["reason"]): Refusal {
  return { outcome: "refused", reason };
}

async function mutationRequest(
  tool: GitHubMutationTool,
  args: CatalogJsonObject,
  repository: GitHubRepository,
  read: Ports["read"],
  requireThreadReply: boolean,
): Promise<GitHubEverydayWrite | Refusal> {
  const request = { kind: "everyday" as const, tool, args, repositoryId: repository.id };
  if (!gitHubGraphMutation(tool)) return request;
  if (!nativeNumber(args.number)) return refused("invalid-arguments");
  if (tool === "github.mark-ready") return readyRequest(request, args.number, read);
  if (!gitHubNodeId(args.threadId)) return refused("invalid-arguments");
  const thread = await readScopedThread(read, repository, args.number, args.threadId);
  if ("reason" in thread) return refused(thread.reason);
  const resolving = tool === "github.resolve-thread";
  if (thread.resolved === resolving || (resolving && requireThreadReply && !thread.hasReply))
    return refused("invalid-arguments");
  return { ...request, nodeId: thread.id };
}

async function readyRequest(
  request: GitHubEverydayWrite,
  number: number,
  read: Ports["read"],
): Promise<GitHubEverydayWrite | Refusal> {
  const reply = gitHubReviewReadReply(
    await read(repositoryRead(request.repositoryId, "pulls/" + String(number))),
  );
  if ("reason" in reply) return refused(reply.reason);
  const row = gitHubJsonObject(reply.body);
  if (row?.number !== number || !gitHubNodeId(row.node_id) || row.draft !== true)
    return refused("invalid-arguments");
  return { ...request, nodeId: row.node_id };
}

function writeFailure(result: GitHubReviewWriteResult): Refusal | undefined {
  if (result.kind === "storage-unavailable") return refused("storage-unavailable");
  if (result.kind === "cancelled" || result.kind === "stale-connection")
    return refused(result.notDispatched === true ? "approval-stale" : "outcome-unknown");
  if (result.notDispatched === true)
    return refused(githubResponseFailure(result)?.reason ?? "approval-stale");
  if (result.kind !== "response") return refused("outcome-unknown");
  return responseFailure(result);
}

function responseFailure(
  result: Extract<GitHubReviewWriteResult, { kind: "response" }>,
): Refusal | undefined {
  if (nativeRefusalStatus(result) !== undefined)
    return refused(githubResponseFailure(result)?.reason ?? "review-rejected");
  if (
    result.truncated === true ||
    githubResponseFailure(result) !== undefined ||
    gitHubJsonObject(result.body)?.errors !== undefined
  )
    return refused("outcome-unknown");
  return undefined;
}

/** The host has captured a person's decision on these exact arguments. It supplies its live scope
 * and its one-use write custody port. No uncertain effect is repeated by this adapter. */
export async function executeGitHubMutation(
  tool: GitHubMutationTool,
  args: CatalogJsonObject,
  binding: GitHubReadBinding,
  ports: Ports,
): Promise<Result> {
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (repository === undefined) return refused("repository-outside-scope");
  const read: Ports["read"] = (query) =>
    ports.current() ? ports.read(query) : Promise.resolve({ kind: "stale-connection" });
  if (!ports.current()) return refused("approval-stale");
  const request = await mutationRequest(
    tool,
    args,
    repository,
    read,
    ports.requireThreadReply === true,
  );
  if ("outcome" in request) return request;
  if (everydayWriteWire(request) === undefined) return refused("invalid-arguments");
  if (tool === "github.delete-branch") {
    if (!ports.approvedBranch) return refused("confirmation-required");
    const fresh = await previewGitHubBranchDeletion(binding, args, read);
    if ("reason" in fresh) return refused(fresh.reason);
    if (fresh.impactDigest !== ports.approvedBranch.impactDigest) return refused("branch-changed");
  }
  if (!ports.current()) return refused("approval-stale");
  return dispatch(request, binding, repository, ports.write, read);
}

function expectedStatus(tool: GitHubMutationTool): number {
  if (tool === "github.delete-branch") return 204;
  if (
    tool.startsWith("github.create-") ||
    tool === "github.comment-issue" ||
    tool === "github.request-reviewers"
  )
    return 201;
  return 200;
}

function graphMutationReceipt(request: GitHubEverydayWrite, body: unknown): boolean {
  const name = graphMutationName(request.tool);
  if (name === undefined) return true;
  const result = gitHubJsonObject(gitHubJsonObject(gitHubJsonObject(body)?.data)?.[name]);
  if (result === undefined) return false;
  const ready = request.tool === "github.mark-ready";
  const node = gitHubJsonObject(result[ready ? "pullRequest" : "thread"]);
  if (node === undefined || node.id !== request.nodeId) return false;
  return ready
    ? node.isDraft === false
    : node.isResolved === (request.tool === "github.resolve-thread");
}

function acceptedReceipt(request: GitHubEverydayWrite, result: GitHubReviewWriteResult): boolean {
  return (
    result.kind === "response" &&
    result.status === expectedStatus(request.tool) &&
    graphMutationReceipt(request, result.body)
  );
}

function isCreatedEntity(tool: GitHubMutationTool): boolean {
  return (
    tool === "github.create-issue" ||
    tool === "github.create-pull-request" ||
    tool === "github.comment-issue"
  );
}

/** Retain only native numeric identities from a documented successful creation response. */
export function gitHubCreationReceipt(
  request: Parameters<GitHubReviewSubmitPorts["write"]>[0],
  response: GitHubReviewWriteResult,
): GitHubCreationReceipt | undefined {
  if (request.kind !== "everyday" || !isCreatedEntity(request.tool)) return undefined;
  if (response.kind !== "response" || response.status !== 201 || writeFailure(response))
    return undefined;
  const row = gitHubJsonObject(response.body);
  if (!row || !nativeNumber(row.id)) return undefined;
  const number = request.tool === "github.comment-issue" ? request.args.number : row.number;
  return nativeNumber(number) ? { id: row.id, number } : undefined;
}

export async function verifyGitHubCreationReceipt(
  input: GitHubEverydayWriteInput,
  receipt: GitHubCreationReceipt,
  read: Ports["read"],
): Promise<boolean> {
  const { operation: tool, arguments: args, repository, binding } = input;
  if (tool === "github.merge-pull-request" || !isCreatedEntity(tool)) return false;
  return await verifiedMutation({
    request: { kind: "everyday", repositoryId: repository.id, tool, args },
    repository,
    binding,
    read,
    receipt: { id: receipt.id, number: receipt.number },
  });
}

async function dispatch(
  request: GitHubEverydayWrite,
  binding: GitHubReadBinding,
  repository: GitHubRepository,
  write: Ports["write"],
  read: Ports["read"],
): Promise<Result> {
  const result = await write(request);
  const failure = writeFailure(result);
  if (failure) return failure;
  if (!acceptedReceipt(request, result)) return refused("outcome-unknown");
  const receipt = result.kind === "response" ? gitHubJsonObject(result.body) : undefined;
  if (!(await verifiedMutation({ request, repository, binding, read, receipt })))
    return refused("outcome-unknown");
  const number = request.args.number ?? receipt?.number;
  return {
    outcome: "completed",
    ...(nativeNumber(number) ? { number } : {}),
    ...(nativeNumber(receipt?.id) ? { id: receipt.id } : {}),
  };
}
