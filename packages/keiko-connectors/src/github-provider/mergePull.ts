import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { GitMergeReadinessSummary } from "@oscharko-dev/keiko-contracts/runtime/git-merge";
import { githubPullVerificationRequest, repositoryRead } from "./requests.js";
import { readMergePreview } from "./mergeReadiness.js";
import type { MergeStrategy } from "./mergePolicy.js";
import type { GitHubReadBinding } from "./provider.js";
import type { GitHubReadRefusal } from "./refusals.js";
import {
  resolveGitHubRepository,
  unresolvedGitHubRepositoryReason,
  type GitHubRepository,
} from "./repositoryScope.js";
import {
  gitHubJsonObject as object,
  gitHubReviewReadReply,
  type GitHubReviewRead,
} from "./reviewPull.js";
import {
  nativeRefusalStatus,
  type GitHubReviewSubmitPorts,
  type GitHubReviewWriteResult,
} from "./reviewPublication.js";

export interface GitHubMergePin {
  readonly repositoryId: number;
  readonly number: number;
  readonly head: string;
  readonly base: string;
  readonly baseRef: string;
  readonly strategy: MergeStrategy;
}
export interface GitHubMergePreview {
  readonly pin: GitHubMergePin;
  readonly readiness: GitMergeReadinessSummary;
}
type Refusal =
  | GitHubReadRefusal
  | "page-limit"
  | "approval-stale"
  | "merge-blocked"
  | "merge-rejected"
  | "storage-unavailable";
export type GitHubMergeExecution =
  | { readonly outcome: "merged"; readonly mergeCommit: string }
  | {
      readonly outcome: "refused";
      readonly reason: Refusal;
      readonly readiness?: GitMergeReadinessSummary;
    }
  | { readonly outcome: "unknown"; readonly reason: "outcome-unknown" };

type MergePorts = Pick<GitHubReviewSubmitPorts, "current" | "read" | "write" | "failureLog">;
const UNKNOWN = { outcome: "unknown", reason: "outcome-unknown" } as const;
const FIELDS = new Set(["repository", "number", "head", "strategy"]);

function strategy(raw: unknown): raw is MergeStrategy {
  return raw === "squash" || raw === "rebase" || raw === "merge-commit";
}
function headSha(raw: unknown): raw is string {
  return typeof raw === "string" && /^[a-f0-9]{40}$/iu.test(raw);
}
function targetNumber(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 && raw <= 2147483647;
}
export async function previewGitHubMerge(
  binding: GitHubReadBinding,
  args: CatalogJsonObject,
  read: GitHubReviewRead,
): Promise<GitHubMergePreview | { readonly reason: GitHubReadRefusal | "page-limit" }> {
  if (!Object.keys(args).every((key) => FIELDS.has(key))) return { reason: "invalid-arguments" };
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (!repository) return { reason: unresolvedGitHubRepositoryReason(args.repository) };
  if (!targetNumber(args.number) || !headSha(args.head) || !strategy(args.strategy))
    return { reason: "invalid-arguments" };
  return await readMergePreview(
    { repository, number: args.number, head: args.head.toLowerCase(), strategy: args.strategy },
    read,
  );
}

function sameTarget(left: GitHubMergePin, right: GitHubMergePin): boolean {
  return (
    left.repositoryId === right.repositoryId &&
    left.number === right.number &&
    left.head === right.head &&
    left.base === right.base &&
    left.baseRef === right.baseRef &&
    left.strategy === right.strategy
  );
}

function targetBaseMatches(pin: GitHubMergePin, base: ReturnType<typeof object>): boolean {
  return base?.ref === pin.baseRef && object(base.repo)?.id === pin.repositoryId;
}

function targetHeadMatches(pin: GitHubMergePin, pull: ReturnType<typeof object>): boolean {
  return pull?.number === pin.number && object(pull.head)?.sha === pin.head;
}

function matchesOpenPull(pin: GitHubMergePin, body: unknown): boolean {
  const pull = object(body);
  return (
    targetHeadMatches(pin, pull) &&
    targetBaseMatches(pin, object(pull?.base)) &&
    pull?.state === "open" &&
    pull.merged === false
  );
}

async function checkApprovedTarget(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  pin: GitHubMergePin,
): Promise<GitHubReadRefusal | undefined> {
  const result = gitHubReviewReadReply(
    await read(githubPullVerificationRequest(repository, pin.number)),
  );
  if ("reason" in result) return result.reason;
  if (!matchesOpenPull(pin, result.body)) return "pull-request-changed";
  const detail = gitHubReviewReadReply(
    await read(repositoryRead(repository.id, "branches/" + encodeURIComponent(pin.baseRef))),
  );
  if ("reason" in detail) return detail.reason;
  const branch = object(detail.body);
  return branch?.name === pin.baseRef && object(branch.commit)?.sha === pin.base
    ? undefined
    : "pull-request-changed";
}

function readbackMatches(pin: GitHubMergePin, commit: string, body: unknown): boolean {
  const pull = object(body);
  if (!pull) return false;
  const base = object(pull.base);
  return (
    targetHeadMatches(pin, pull) &&
    targetBaseMatches(pin, base) &&
    pull.merged === true &&
    pull.merge_commit_sha === commit
  );
}

function acceptance(result: GitHubReviewWriteResult): GitHubMergeExecution | string {
  if (result.notDispatched === true) {
    if (result.kind === "cancelled") return { outcome: "refused", reason: "approval-stale" };
    if (result.kind === "storage-unavailable") return { outcome: "refused", reason: result.kind };
    return { outcome: "refused", reason: "connection-changed" };
  }
  return result.kind === "response" ? nativeAcceptance(result) : UNKNOWN;
}

function nativeAcceptance(
  result: Extract<GitHubReviewWriteResult, { kind: "response" }>,
): GitHubMergeExecution | string {
  if (result.truncated === true) return UNKNOWN;
  const row = object(result.body);
  if (result.status === 200 && row?.merged === true && headSha(row.sha))
    return row.sha.toLowerCase();
  // Only an explicit native rejection settles a dispatched write. A proxy error, malformed
  // acknowledgement or unreadable receipt leaves the attempt uncertain and must never be replayed.
  if (nativeRefusalStatus(result) !== undefined)
    return { outcome: "refused", reason: "merge-rejected" };
  return UNKNOWN;
}

async function submit(
  ports: MergePorts,
  pin: GitHubMergePin,
  repository: GitHubRepository,
): Promise<GitHubMergeExecution> {
  try {
    const ack = await ports.write({
      kind: "merge-pull",
      repositoryId: pin.repositoryId,
      number: pin.number,
      head: pin.head,
      strategy: pin.strategy === "merge-commit" ? "merge" : pin.strategy,
    });
    const commit = acceptance(ack);
    if (typeof commit !== "string") return commit;
    const observed = gitHubReviewReadReply(
      await ports.read(githubPullVerificationRequest(repository, pin.number)),
    );
    return !("reason" in observed) && readbackMatches(pin, commit, observed.body)
      ? { outcome: "merged", mergeCommit: commit }
      : UNKNOWN;
  } catch (error) {
    ports.failureLog.record(error);
    return UNKNOWN;
  }
}

/** The host consumes the exact person-approved action at the transport's last dispatch guard. */
export async function executeGitHubMerge(
  binding: GitHubReadBinding,
  args: CatalogJsonObject,
  pin: GitHubMergePin,
  ports: MergePorts,
): Promise<GitHubMergeExecution> {
  if (!ports.current()) return { outcome: "refused", reason: "approval-stale" };
  const preview = await previewGitHubMerge(binding, args, ports.read);
  if ("reason" in preview) return { outcome: "refused", reason: preview.reason };
  if (!sameTarget(pin, preview.pin)) return { outcome: "refused", reason: "pull-request-changed" };
  if (!preview.readiness.mergeable)
    return { outcome: "refused", reason: "merge-blocked", readiness: preview.readiness };
  const repository = resolveGitHubRepository(binding.scope, args.repository);
  if (!repository || !ports.current()) return { outcome: "refused", reason: "approval-stale" };
  const changed = await checkApprovedTarget(ports.read, repository, pin);
  if (changed !== undefined) return { outcome: "refused", reason: changed };
  if (!ports.current()) return { outcome: "refused", reason: "approval-stale" };
  return submit(ports, pin, repository);
}
