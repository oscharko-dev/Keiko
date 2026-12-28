// What a new pull request from the Git window would do, derived on the server for the person to read
// and derived again when they confirm and right before it is created. Everything they typed is part
// of the digest, so the pull request that is created is the one they read.
import type { GitDeliveryRepoPolicyPack } from "@oscharko-dev/keiko-contracts";
import type {
  GitPersonPullRequestReview,
  GitPersonSendRefusal,
} from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import { evaluateGitPolicy } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import { sameGitHubOwnerAndRepo } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  evaluateGitPullRequestEffectivePolicy,
  readGitDefaultBranch,
  type GitPrCreateCommand,
  type GitWorktreeSnapshot,
} from "@oscharko-dev/keiko-tools";
import {
  readGitRemoteAliases,
  readGitFetchRemoteUrl,
  readGitRemoteUrl,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { githubOriginDigest } from "../github/repositoryOrigin.js";
import type { GitHubWorkspaceBinding } from "../github/workspaceBinding.js";
import type { GitDeliveryTrustedPolicyPacks } from "./actionSheetProjection.js";
import { basePinnedPrPolicyPacks } from "./basePinnedPrPolicy.js";
import {
  connectionIdentity,
  matchesTarget,
  reviewGitHubPushDestination,
} from "./githubPushPreparation.js";
import {
  followsEveryBranch,
  sharesItsRefs,
  gitRead,
  gitReadDeps,
  githubRefusal,
  shownName,
  shownRepository,
  shownText,
  type GitRead,
  type PersonReviewContext,
} from "./personPushReview.js";
import { defaultMintableRepoPack } from "./policyPackMintability.js";
import { fetchedBranchHeads } from "./fetchedBranchHeads.js";
import { withGitSendingSwitch } from "./sendingSwitch.js";

/** A pull request is opened where the checkout came from, as every GitHub step in Keiko. */
const PULL_REQUEST_REMOTE = "origin";

export interface PersonPullRequestFacts {
  readonly review: GitPersonPullRequestReview;
  /** The rules this pull request was read under; the creation is judged by the same ones. */
  readonly packs: GitDeliveryTrustedPolicyPacks;
  /** The connected repository, absent when the review refuses for want of one. */
  readonly repositoryDigest?: string | undefined;
  /** The connection the person confirmed (`connectionIdentity`). */
  readonly connection: string;
}

export interface PersonPullRequestRules {
  readonly configured?: GitDeliveryTrustedPolicyPacks | undefined;
  readonly fallback: GitDeliveryRepoPolicyPack;
}

interface Repository {
  readonly binding?: GitHubWorkspaceBinding;
  readonly refusal?: GitPersonSendRefusal | undefined;
}

async function readRepository(
  context: PersonReviewContext,
  ownerAndRepo: string,
): Promise<Repository> {
  const deps = gitReadDeps(context);
  if (!(await readGitRemoteAliases(deps)).includes(PULL_REQUEST_REMOTE))
    return { refusal: "no-remote" };
  // Read as the creation reads it: the address this checkout records, without account rewrites.
  const url = await readGitRemoteUrl(deps, PULL_REQUEST_REMOTE);
  const target = reviewGitHubPushDestination(context.deps, url, context.correlationId);
  if (target.kind === "unconnected") return { refusal: "not-github" };
  if (target.kind === "refused") return { refusal: githubRefusal(target) };
  const { owner, name } = target.binding.repository;
  // The window names what it showed; a checkout re-pointed since then is another repository.
  return sameGitHubOwnerAndRepo(`${owner}/${name}`, ownerAndRepo)
    ? { binding: target.binding }
    : { binding: target.binding, refusal: "changed" };
}

/**
 * The repository's own default branch is always a valid base. Without a recorded one the person's
 * choice stands: the server refuses a base it does not have.
 */
function rulesFor(
  context: PersonReviewContext,
  rules: PersonPullRequestRules,
  base: string,
  defaultBranch: string | undefined,
): GitDeliveryTrustedPolicyPacks {
  const own = defaultBranch === undefined || defaultBranch === base;
  const packs =
    rules.configured ??
    (own ? basePinnedPrPolicyPacks("pr-create", base) : defaultMintableRepoPack(rules.fallback));
  return withGitSendingSwitch(context.deps, packs);
}

function baseAllowed(packs: GitDeliveryTrustedPolicyPacks, base: string): boolean {
  const decision = evaluateGitPolicy(packs.orgPack, packs.repoPack, {
    actionKind: "pr-create",
    targetBranchName: base,
    activeProviderCapabilities: [],
  });
  const { outcome } = evaluateGitPullRequestEffectivePolicy(decision, base, [], "pr-create");
  // The person's confirmation is the approval an approval-gated rule asks for.
  return outcome !== "blocked";
}

/**
 * Whether the server has exactly this commit on the branch, as far as this checkout knows. One that
 * does not follow the branch, or keeps another remote's branches in the same place, knows nothing
 * about it: the live check before the creation decides.
 */
async function branchRefusal(
  context: PersonReviewContext,
  command: GitPrCreateCommand,
  binding: GitHubWorkspaceBinding,
): Promise<GitPersonSendRefusal | undefined> {
  const read = gitRead(context);
  if (await sharesItsRefs(read, PULL_REQUEST_REMOTE)) return undefined;
  const address = await readGitFetchRemoteUrl(gitReadDeps(context), PULL_REQUEST_REMOTE);
  if (!matchesTarget(binding, address)) return undefined;
  const fetched = await fetchedBranchHeads(read, {
    context,
    alias: PULL_REQUEST_REMOTE,
    binding,
  });
  if (fetched === undefined) return undefined;
  const seen = fetched.heads.get(command.headBranchName);
  if (seen === command.verifiedCommitSha) return undefined;
  if (seen === undefined)
    return fetched.complete && (await followsEveryBranch(read, PULL_REQUEST_REMOTE))
      ? "branch-not-sent"
      : undefined;
  return differentPublishedHead(read, seen, command.verifiedCommitSha);
}

async function differentPublishedHead(
  read: GitRead,
  observedHead: string,
  localHead: string,
): Promise<GitPersonSendRefusal | undefined> {
  const ancestor = await read(["merge-base", "--is-ancestor", observedHead, localHead], [0, 1]);
  if (ancestor.truncated) return undefined;
  if (ancestor.exitCode === 0) return "branch-not-sent";
  return ancestor.exitCode === 1 ? "server-ahead" : undefined;
}

function checkoutMismatch(
  command: GitPrCreateCommand,
  snapshot: GitWorktreeSnapshot,
): GitPersonSendRefusal | undefined {
  if (snapshot.headSha === undefined || snapshot.currentBranchName === undefined)
    return "no-branch";
  return snapshot.headSha === command.verifiedCommitSha &&
    snapshot.currentBranchName === command.headBranchName
    ? undefined
    : "changed";
}

async function pullRequestRefusal(
  context: PersonReviewContext,
  command: GitPrCreateCommand,
  snapshot: GitWorktreeSnapshot,
  packs: GitDeliveryTrustedPolicyPacks,
  binding: GitHubWorkspaceBinding | undefined,
): Promise<GitPersonSendRefusal | undefined> {
  const mismatch = checkoutMismatch(command, snapshot);
  if (mismatch !== undefined) return mismatch;
  if (command.headBranchName === command.baseBranchName) return "base-not-allowed";
  if (!baseAllowed(packs, command.baseBranchName)) return "base-not-allowed";
  return binding === undefined ? undefined : branchRefusal(context, command, binding);
}

/** Every fact of the confirmation, as it is now. Throws only when the repository cannot be read. */
export async function readPersonPullRequestFacts(
  context: PersonReviewContext,
  command: GitPrCreateCommand,
  snapshot: GitWorktreeSnapshot,
  rules: PersonPullRequestRules,
): Promise<PersonPullRequestFacts> {
  const { binding, refusal: missing } = await readRepository(context, command.ownerAndRepo);
  const defaultBranch =
    missing === "no-remote"
      ? undefined
      : await readGitDefaultBranch(gitReadDeps(context), PULL_REQUEST_REMOTE);
  const packs = rulesFor(context, rules, command.baseBranchName, defaultBranch);
  const refusal = missing ?? (await pullRequestRefusal(context, command, snapshot, packs, binding));
  const facts = {
    ...shownRepository(context, binding),
    title: shownText(context, command.title),
    headBranch: shownName(context, command.headBranchName),
    baseBranch: shownName(context, command.baseBranchName),
    ...(defaultBranch === undefined ? {} : { defaultBranch: shownName(context, defaultBranch) }),
  };
  const connection = connectionIdentity(binding);
  const digest = sha256Hex(
    canonicalise({
      kind: "person-pull-request",
      root: context.workspace.root,
      command,
      connection,
      facts,
    }),
  );
  return {
    review: { digest, ...facts, ...(refusal === undefined ? {} : { refusal }) },
    packs,
    connection,
    ...(binding === undefined
      ? {}
      : {
          repositoryDigest: githubOriginDigest({
            webUrl: binding.endpoints.webUrl,
            ownerAndRepo: `${binding.repository.owner}/${binding.repository.name}`,
          }),
        }),
  };
}
