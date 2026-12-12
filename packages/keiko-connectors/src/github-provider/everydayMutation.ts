import type { GitHubCreationReceipt } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { githubResponseFailure } from "../github-connection-verification.js";
import type { GitHubEverydayWriteInput } from "./writeDispatcher.js";
import type { GitHubReadBinding } from "./provider.js";
import {
  resolveGitHubRepository,
  unresolvedGitHubRepositoryReason,
  type GitHubRepository,
} from "./repositoryScope.js";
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
import { previewGitHubRelease, type GitHubReleasePin } from "./release.js";
import { readScopedThread } from "./everydayThread.js";
import { verifiedMutation } from "./everydayReadback.js";
import { repositoryRead } from "./requests.js";
import {
  readGitHubRerunPin,
  type GitHubRerunPause,
  type GitHubRerunPin,
  type GitHubRerunRefusal,
} from "./rerunFailedJobs.js";

export type { GitHubMutationTool } from "./everydayWire.js";

type Ports = Pick<GitHubReviewSubmitPorts, "current" | "write" | "read"> & {
  readonly requireThreadReply?: boolean;
  readonly approvedBranch?: GitHubBranchDeletionPin | undefined;
  readonly approvedRelease?: GitHubReleasePin | undefined;
  /** The run the person saw on the card; a run that moved on since is not re-run. */
  readonly approvedRerun?: GitHubRerunPin | undefined;
  readonly pause?: GitHubRerunPause | undefined;
  /** The person's abort of the turn; it ends the re-run readback. */
  readonly signal?: AbortSignal | undefined;
};
interface Refusal {
  readonly outcome: "refused";
  readonly reason:
    GitHubReviewSubmitFailure | GitHubBranchDeletionRefusal | GitHubRerunRefusal | "page-limit";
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
  approvedRerun?: GitHubRerunPin,
): Promise<GitHubEverydayWrite | Refusal> {
  const request = { kind: "everyday" as const, tool, args, repositoryId: repository.id };
  if (tool === "github.rerun-failed-jobs") return rerunRequest(request, read, approvedRerun);
  return graphRequest(request, repository, read, requireThreadReply);
}

async function graphRequest(
  request: GitHubEverydayWrite,
  repository: GitHubRepository,
  read: Ports["read"],
  requireThreadReply: boolean,
): Promise<GitHubEverydayWrite | Refusal> {
  const { tool, args } = request;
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

async function rerunRequest(
  request: GitHubEverydayWrite,
  read: Ports["read"],
  approved: GitHubRerunPin | undefined,
): Promise<GitHubEverydayWrite | Refusal> {
  const pin = await readGitHubRerunPin(read, request.repositoryId, request.args);
  if ("reason" in pin) return refused(pin.reason);
  if (approved !== undefined && (approved.head !== pin.head || approved.attempt !== pin.attempt))
    return refused("approval-stale");
  return { ...request, rerun: pin };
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
  const status = nativeRefusalStatus(result);
  if (status !== undefined)
    return refused(
      status === 409 || status === 422
        ? "review-rejected"
        : (githubResponseFailure(result)?.reason ?? "review-rejected"),
    );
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
  if (repository === undefined) return refused(unresolvedGitHubRepositoryReason(args.repository));
  const read: Ports["read"] = (query) =>
    ports.current() ? ports.read(query) : Promise.resolve({ kind: "stale-connection" });
  if (!ports.current()) return refused("approval-stale");
  const request = await mutationRequest(
    tool,
    args,
    repository,
    read,
    ports.requireThreadReply === true,
    ports.approvedRerun,
  );
  if ("outcome" in request) return request;
  const pinned = pinnedRelease(request, ports.approvedRelease);
  if (everydayWriteWire(pinned) === undefined) return refused(unencodable(tool, ports));
  const stale = await approvedTargetRefusal(tool, args, binding, ports, read);
  if (stale !== undefined) return stale;
  if (!ports.current()) return refused("approval-stale");
  return dispatch(pinned, binding, repository, ports.write, read, ports.pause, ports.signal);
}

/** A publication is encoded only with its approval: without one it was never confirmed. */
function unencodable(tool: GitHubMutationTool, ports: Ports): Refusal["reason"] {
  return tool === "github.publish-release" && ports.approvedRelease === undefined
    ? "confirmation-required"
    : "invalid-arguments";
}

/**
 * A publication carries what the person approved: the write sets that content and creates a new
 * tag at the approved commit, and the readback requires both, for a new and an existing tag.
 */
function pinnedRelease(
  request: GitHubEverydayWrite,
  approved: GitHubReleasePin | undefined,
): GitHubEverydayWrite {
  if (request.tool !== "github.publish-release" || approved === undefined) return request;
  const { tag, title, body, prerelease, commit, tagExists } = approved;
  const assets = approved.assets.map(({ id }) => ({ id }));
  return {
    ...request,
    approvedRelease: { tag, title, body, prerelease, commit, tagExists, assets },
  };
}

/** A change the person approved against a read target dispatches only if that target is unchanged. */
async function approvedTargetRefusal(
  tool: GitHubMutationTool,
  args: CatalogJsonObject,
  binding: GitHubReadBinding,
  ports: Ports,
  read: Ports["read"],
): Promise<Refusal | undefined> {
  if (tool === "github.delete-branch") {
    if (!ports.approvedBranch) return refused("confirmation-required");
    const fresh = await previewGitHubBranchDeletion(binding, args, read);
    if ("reason" in fresh) return refused(fresh.reason);
    return fresh.impactDigest === ports.approvedBranch.impactDigest
      ? undefined
      : refused("branch-changed");
  }
  if (tool !== "github.publish-release") return undefined;
  if (!ports.approvedRelease) return refused("confirmation-required");
  const fresh = await previewGitHubRelease(binding, args, read);
  if ("reason" in fresh) return refused(fresh.reason);
  return fresh.digest === ports.approvedRelease.digest ? undefined : refused("approval-stale");
}

function expectedStatus(tool: GitHubMutationTool): number {
  if (tool === "github.delete-branch") return 204;
  if (
    tool === "github.rerun-failed-jobs" ||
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
    tool === "github.comment-issue" ||
    tool === "github.create-release"
  );
}

/** A release has no number, so its id stands in for it; an issue comment belongs to its issue. */
function receiptNumber(
  request: GitHubEverydayWrite,
  row: Readonly<Record<string, unknown>>,
): unknown {
  if (request.tool === "github.comment-issue") return request.args.number;
  return request.tool === "github.create-release" ? row.id : row.number;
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
  const number = receiptNumber(request, row);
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
  pause: GitHubRerunPause | undefined,
  signal: AbortSignal | undefined,
): Promise<Result> {
  const result = await write(request);
  const failure = writeFailure(result);
  if (failure) return failure;
  if (!acceptedReceipt(request, result)) return refused("outcome-unknown");
  const receipt = result.kind === "response" ? gitHubJsonObject(result.body) : undefined;
  if (!(await verifiedMutation({ request, repository, binding, read, receipt, pause, signal })))
    return refused("outcome-unknown");
  const number = request.args.number ?? receipt?.number;
  return {
    outcome: "completed",
    ...(nativeNumber(number) ? { number } : {}),
    ...(nativeNumber(receipt?.id) ? { id: receipt.id } : {}),
  };
}
