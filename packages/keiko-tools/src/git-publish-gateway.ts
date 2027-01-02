import { gitPushTrackingWitness } from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
// The governed remote publish gateway (Issue #476, Epic #470) — AC1–AC5.
//
// This is the SEPARATE remote execution authority the #472 kernel deferred: its command-union comment
// places remote kinds in "later slices (#476–#478) that extend this union and register their executors",
// and its local adapter allowlist excludes network verbs because "remote and provider execution is a
// later slice (#476–#478) behind a SEPARATE gateway, never this local adapter". This module is that
// gateway. It NEVER touches the local mutation adapter or its allowlist.
//
// Like the local kernel, the gateway is deterministic given its injected dependencies (snapshot, clock,
// id generator, remote adapter). It performs no IO of its own: the actual `git push` lives behind the
// injected GitRemotePublishAdapter (implemented by git-publish-node.ts on the Node subpath), so the
// orchestrator is unit-testable with a fake adapter and never opens a parallel child_process path.
//
// Pure module except for awaiting the injected adapter. Reuses the kernel's pure machinery unchanged:
// evaluateGitPreflight (push case), evaluateGitPolicy, the GitMutationLifecycleResult shape (so the
// #474 evidence builder consumes a push lifecycle with no change), and the failure taxonomy.

import type {
  GitDeliveryActionEnvelope,
  GitDeliveryActionPreview,
  GitDeliveryApprovalRequirement,
  GitDeliveryBlockReason,
  GitDeliveryExecutionErrorCode,
  GitDeliveryExecutionResult,
  GitDeliveryEffectivePolicy,
  GitDeliveryOrgPolicyPack,
  GitDeliveryPolicyContext,
  GitDeliveryPolicyDecision,
  GitDeliveryProviderCapability,
  GitDeliveryPushInputs,
  GitDeliveryRecoveryActionHint,
  GitDeliveryRecoveryDisposition,
  GitDeliveryRepoPolicyPack,
} from "@oscharko-dev/keiko-contracts";
import {
  isGitObjectId,
  isSafeGitRefName,
} from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { gitDeliveryRefArgumentError } from "./git-delivery-ref.js";
import {
  evaluateGitDeliveryEffectivePolicy,
  evaluateGitPolicy,
  gitDeliveryPolicyTargetBranchName,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import {
  GIT_DELIVERY_SCHEMA_VERSION,
  gitDeliveryRiskClassForInputs,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import { classifyGitRemoteFailure, HOST_CREDENTIAL_CONFIG_QUERY } from "@oscharko-dev/keiko-git";
import type { GitWorktreeSnapshot } from "./git-mutation-preflight.js";
import { evaluateGitPreflight } from "./git-mutation-preflight.js";
import type {
  GitMutationLifecycleResult,
  GitMutationOutcome,
} from "./git-mutation-orchestrator.js";
import type { GitMutationFailureCategory } from "./git-mutation-taxonomy.js";
import { gitMutationCategoryForExecutionResult } from "./git-mutation-taxonomy.js";
import { resolveGitDeliveryApprovalGate } from "./git-approval-gate.js";
import type { CommandRule } from "./types.js";

// ─── Push command + remote adapter port (no generic exec) ───────────────────────────────────
// GitPushCommand carries the concrete operands the content-free contract inputs deliberately omit.
// The narrow GitRemotePublishAdapter has exactly one typed method: there is intentionally no
// run(args) escape hatch, mirroring the local adapter's AC3 guarantee for the remote authority.

export interface GitPushCommand {
  readonly kind: "push";
  /**
   * Server-approved immutable source, mandatory (#3394 review, finding 1). Every governed push is
   * now pinned to the exact commit its preview/approval was minted against — there is no more
   * unpinned, branch-name-only push. Tracking updates are a separate, best-effort local action (see
   * `applyUpstreamTracking` in git-publish-node.ts) run only after a successful pinned
   * push, never folded into the push argv itself.
   */
  readonly verifiedCommitSha: string;
  readonly sourceBranchName: string;
  readonly remoteAlias: string;
  readonly remoteBranchName: string;
  // Force-relevant pushes are blocked by default (AC4): the policy ceiling denies them and the argv
  // builder refuses to emit a force flag. The field exists so a force attempt is a first-class,
  // testable BLOCKED outcome rather than an unrepresentable state.
  readonly forcePush: boolean;
  readonly setUpstreamTracking: boolean;
}

// The operands handed to the executor. forcePush is intentionally ABSENT: the adapter can never force
// push because no force operand reaches it.
export interface GitPublishExecRequest {
  readonly verifiedCommitSha: string;
  readonly sourceBranchName: string;
  readonly remoteAlias: string;
  readonly remoteBranchName: string;
  readonly setUpstreamTracking: boolean;
}

// The executor's structured result: the content-free contract execution result, plus the typed
// publish-rejection reason classified from git's own status phrases inside the trusted executor.
export interface GitPublishExecResult extends GitDeliveryExecutionResult {
  readonly rejectionReason?: GitPublishRejectionReason | undefined;
}

export interface GitRemotePublishAdapter {
  publish(req: GitPublishExecRequest): Promise<GitPublishExecResult>;
}

// ─── Publish-rejection taxonomy (AC3 / Deliverable 3) ───────────────────────────────────────
// A richer reason set than the six content-free execution error codes, so the user reads a precise
// cause and recovers without guessing. Derived in the trusted layer from git's English status phrases
// (classifyGitPublishRejection); raw stderr never crosses the boundary, only this typed token.

export type GitPublishRejectionReason =
  | "non-fast-forward"
  | "fetch-first"
  | "no-upstream"
  | "auth-failed"
  | "github-connection-required"
  // The push addresses Git read at dispatch differ from the ones the person reviewed (#4615).
  | "destination-changed"
  | "permission-denied"
  | "protected-ref"
  // The SSH host key is unknown or changed: the person must verify it, retrying cannot help.
  | "untrusted-host-key"
  // Git did not trust the server's certificate (a company proxy inspecting traffic, a missing CA):
  // the trust root must be configured, retrying cannot help.
  | "certificate-not-trusted"
  // The address names no repository (or one the account cannot see): a wrong address, not an outage.
  | "repository-not-found"
  | "remote-unavailable"
  // The proxy or certificate settings for this address could not be used: nothing was started.
  | "transport-unavailable"
  // The push ran out of time while Git was still waiting for the account's sign-in: the server asked
  // for it and none had been sent, so a credential helper (a system window) had not answered.
  | "sign-in-waiting"
  // The connection was there and ended before the server's answer: the push may have arrived, so it
  // is neither a refusal nor an outage, and nobody may be told that nothing was sent.
  | "no-answer"
  | "unknown";

export const GIT_PUBLISH_REJECTION_REASONS: readonly GitPublishRejectionReason[] = [
  "non-fast-forward",
  "fetch-first",
  "no-upstream",
  "auth-failed",
  "github-connection-required",
  "destination-changed",
  "permission-denied",
  "protected-ref",
  "untrusted-host-key",
  "certificate-not-trusted",
  "repository-not-found",
  "remote-unavailable",
  "transport-unavailable",
  "sign-in-waiting",
  "no-answer",
  "unknown",
] as const;

export function isGitPublishRejectionReason(value: unknown): value is GitPublishRejectionReason {
  return (
    typeof value === "string" &&
    (GIT_PUBLISH_REJECTION_REASONS as readonly string[]).includes(value)
  );
}

// Publish-only phrase table. Ordered by specificity: the first reason whose any-phrase appears in
// the (lower-cased, secret-redacted) git output wins. Phrases are SPECIFIC: the generic
// "failed to push some refs" / "could not read from remote repository" lines git prints for many
// failures are deliberately NOT used as discriminators — only the cause-bearing hint lines are.
//
// KEIKO-0215: the remote-unavailable / auth-failed / permission-denied / repository-not-found /
// untrusted-host-key / unsafe-repository phrases used to live here too, in a 5-phrase local copy
// that had drifted out of sync with keiko-git's authoritative 10-phrase table (network is
// unreachable, no route to host, temporary failure in name resolution were missing). The remote
// classifier is now delegated to classifyGitRemoteFailure below so one phrase set governs both
// clone/fetch/pull and push; the reasons the git classifier owns must not be duplicated here.
const PUBLISH_LOCAL_PHRASES: readonly (readonly [GitPublishRejectionReason, readonly string[]])[] =
  [
    ["non-fast-forward", ["non-fast-forward", "tip of your current branch is behind"]],
    ["fetch-first", ["fetch first", "remote contains work that you do"]],
    [
      "protected-ref",
      ["protected branch", "pre-receive hook declined", "refusing to update", "gh006"],
    ],
    ["no-upstream", ["has no upstream branch", "no upstream configured", "set-upstream"]],
  ] as const;

// Mapping from the keiko-git shared classifier's reasons onto the publish reason vocabulary.
// Publish deliberately carries fewer members (no timeout/output-truncated/git-missing here —
// those are process-level failures the publish executor either never surfaces or handles
// differently). A shared reason that has no publish member falls through to "unknown", not to
// a silently mismatched publish reason. Total Record: a new remote reason is a compile error.
import type { GitRemoteFailureReason } from "@oscharko-dev/keiko-git";
const REMOTE_TO_PUBLISH_REASON: Readonly<
  Record<GitRemoteFailureReason, GitPublishRejectionReason | undefined>
> = {
  none: undefined,
  "git-missing": undefined,
  timeout: undefined,
  cancelled: undefined,
  "output-truncated": undefined,
  "credential-discovery-unavailable": undefined,
  "transport-unavailable": "transport-unavailable",
  "unsafe-repository": undefined,
  "certificate-not-trusted": "certificate-not-trusted",
  "untrusted-host-key": "untrusted-host-key",
  "auth-failed": "auth-failed",
  "permission-denied": "permission-denied",
  "repository-not-found": "repository-not-found",
  "remote-unavailable": "remote-unavailable",
  "not-a-repository": undefined,
  "git-error": undefined,
};

// What Git prints when the sending itself breaks off: the server had been reached, and the same lines
// appear whether it stored the commits or not, so they never mean "refused" or "not reached".
const SENDING_BROKE_OFF: readonly string[] = [
  "unexpected disconnect while reading sideband packet",
  "error in sideband demultiplexer",
  "send disconnect: broken pipe",
  "read from remote host",
  "remote failed to report status",
  "rpc failed",
];
// Older Git prints this for a host it never reached as well, so a named outage goes first.
const REMOTE_HUNG_UP = "the remote end hung up unexpectedly";
// The server did answer: a per-branch refusal, or an HTTP request it turned down (413 and the like).
const SERVER_ANSWERED =
  /\[(?:remote )?rejected\]|rpc failed; (?:http|result=\d+, http code =) 4\d\d/u;

const UNREACHED_SERVER = [
  "failed to connect to",
  "couldn't connect to server",
  "connection refused",
  "could not resolve proxy",
  "could not resolve host",
  "connect tunnel failed",
  "network is unreachable",
  "no route to host",
  "proxy connect aborted",
  "resolving timed out",
  "connection timed out before",
  "connection timeout after",
  "ssl connection timeout",
  "failed to connect via proxy",
];

function connectionFailed(output: string): boolean {
  return UNREACHED_SERVER.some((phrase) => output.includes(phrase));
}

function lostTheAnswer(haystack: string, reason: GitPublishRejectionReason | undefined): boolean {
  if (SERVER_ANSWERED.test(haystack)) return false;
  // A failed CONNECT can share the generic RPC and hang-up trailer with a lost reply.
  if (connectionFailed(haystack)) return false;
  if (SENDING_BROKE_OFF.some((phrase) => haystack.includes(phrase)))
    return reason === undefined || reason === "remote-unavailable";
  return reason === undefined && haystack.includes(REMOTE_HUNG_UP);
}

// Pure classifier. Deterministic: same output text always yields the same reason. Matches
// lower-cased so capitalisation differences across git versions do not change the classification.
// Publish-specific phrases (non-fast-forward/fetch-first/protected-ref/no-upstream) are checked
// FIRST — the remote-vocabulary phrases from keiko-git are broader and would otherwise steal a
// publish-specific verdict (e.g. a "permission denied" clause on a protected-branch pre-receive
// hook must stay classified as protected-ref).
// A lost answer is read last, after every reason that is a definite answer of its own.
export function classifyGitPublishRejection(output: string): GitPublishRejectionReason {
  const haystack = output.toLowerCase();

  for (const [reason, phrases] of PUBLISH_LOCAL_PHRASES) {
    if (phrases.some((phrase) => haystack.includes(phrase))) {
      return reason;
    }
  }
  if (connectionFailed(haystack)) {
    return haystack.includes("writing objects:") ? "no-answer" : "remote-unavailable";
  }
  // Delegate remote-shape phrases (unreachable host / auth / permission / repo-not-found / SSH
  // host-key trust) to the single shared phrase table in keiko-git. Synthesize a minimal
  // GitProcessResult: only stderr is examined by the classifier, and the exit code is set to a
  // non-zero non-127 so the git-missing early-out does not fire.
  const remote = classifyGitRemoteFailure({
    exitCode: 1,
    signal: null,
    stdout: "",
    stderr: output,
    truncated: false,
    timedOut: false,
  });
  const reason = REMOTE_TO_PUBLISH_REASON[remote];
  return lostTheAnswer(haystack, reason) ? "no-answer" : (reason ?? "unknown");
}

// ─── Reason → contract error code + recovery (reuses #471/#473/#474 vocabularies) ───────────
// The error code is the content-free token recorded in evidence; the recovery composes the reused
// three-way disposition with an action hint where one fits the existing vocabulary cleanly.

const REJECTION_ERROR_CODE: Readonly<
  Record<GitPublishRejectionReason, GitDeliveryExecutionErrorCode>
> = {
  "non-fast-forward": "precondition-failed",
  "fetch-first": "precondition-failed",
  "no-upstream": "precondition-failed",
  "auth-failed": "provider-rejected",
  "github-connection-required": "precondition-failed",
  "destination-changed": "precondition-failed",
  "permission-denied": "provider-rejected",
  "protected-ref": "provider-rejected",
  "untrusted-host-key": "provider-rejected",
  "certificate-not-trusted": "provider-rejected",
  "repository-not-found": "provider-rejected",
  "remote-unavailable": "network-failure",
  "transport-unavailable": "precondition-failed",
  "sign-in-waiting": "timeout",
  "no-answer": "network-failure",
  unknown: "provider-rejected",
} as const;

export function gitPublishRejectionToErrorCode(
  reason: GitPublishRejectionReason,
): GitDeliveryExecutionErrorCode {
  return REJECTION_ERROR_CODE[reason];
}

const REJECTION_DISPOSITION: Readonly<
  Record<GitPublishRejectionReason, GitDeliveryRecoveryDisposition>
> = {
  "non-fast-forward": "user-fixable",
  "fetch-first": "user-fixable",
  "no-upstream": "user-fixable",
  "auth-failed": "user-fixable",
  "github-connection-required": "user-fixable",
  "destination-changed": "user-fixable",
  "permission-denied": "user-fixable",
  "protected-ref": "user-fixable",
  "untrusted-host-key": "user-fixable",
  "certificate-not-trusted": "user-fixable",
  "repository-not-found": "user-fixable",
  "remote-unavailable": "retryable",
  "transport-unavailable": "user-fixable",
  "sign-in-waiting": "user-fixable",
  // Sending again before looking is the one wrong step: the person fetches first.
  "no-answer": "user-fixable",
  unknown: "user-fixable",
} as const;

// Action hint only where the #473 vocabulary fits cleanly; auth/permission/unknown intentionally carry
// NO hint (the precise rejectionReason is the user-facing signal) rather than a misleading one.
const REJECTION_ACTION_HINT: Readonly<
  Record<GitPublishRejectionReason, GitDeliveryRecoveryActionHint | undefined>
> = {
  "non-fast-forward": "resolve-conflicts",
  "fetch-first": "resolve-conflicts",
  "no-upstream": "configure-upstream",
  "auth-failed": undefined,
  "github-connection-required": undefined,
  "destination-changed": undefined,
  "permission-denied": undefined,
  "protected-ref": "adjust-policy-target",
  "untrusted-host-key": undefined,
  "certificate-not-trusted": undefined,
  "repository-not-found": undefined,
  "remote-unavailable": "retry",
  "transport-unavailable": undefined,
  "sign-in-waiting": undefined,
  "no-answer": undefined,
  unknown: undefined,
} as const;

// The live recovery descriptor surfaced for a rejected publish. Composes the precise tools-level reason
// with the reused contract disposition + (optional) action hint.
export interface GitPublishRejection {
  readonly reason: GitPublishRejectionReason;
  readonly disposition: GitDeliveryRecoveryDisposition;
  readonly actionHint?: GitDeliveryRecoveryActionHint | undefined;
}

export function gitPublishRejectionFor(reason: GitPublishRejectionReason): GitPublishRejection {
  const actionHint = REJECTION_ACTION_HINT[reason];
  return {
    reason,
    disposition: REJECTION_DISPOSITION[reason],
    ...(actionHint !== undefined ? { actionHint } : {}),
  };
}

// ─── Dedicated push allowlist + pure argv builder (force refused) ────────────────────────────
// A closed allowlist permitting `push` and, as of #3394, the single local-only `branch
// --set-upstream-to=…` bookkeeping step the pinned-push follow-up runs (Decision Point A): it is a
// config-only, no-object-write, no-network invocation, run through this SAME sandboxed executor
// immediately after a successful pinned push, so it belongs to this allowlist rather than either the
// read-only inspection rules or the local mutation rules (a push must never flow through the local
// write adapter — Force 1, ADR-0085 — but this is not a push). Structurally separate from both those
// rule sets. Mirrors their defence-in-depth flag denials so a smuggled global flag is rejected before
// spawn even though argv is built only from typed operands; `-d`/`--delete` stays denied so `branch`
// can never be used for anything but the one `--set-upstream-to` shape this file builds.

export const GIT_PUBLISH_ALLOWED_SUBCOMMANDS: readonly string[] = Object.freeze(["push", "branch"]);

export const GIT_PUBLISH_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "git",
    allowedSubcommands: GIT_PUBLISH_ALLOWED_SUBCOMMANDS,
    valueFlags: Object.freeze([
      "-C",
      "-c",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--exec-path",
    ]),
    denyFlags: Object.freeze([
      "-C",
      "--config-env",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--exec-path",
      "--ext-diff",
      "--textconv",
      "--no-index",
      "--contents",
      "--output",
      // Force / history-rewrite flags are denied at the boundary as well as refused by the builder.
      "--force",
      "-f",
      "--force-with-lease",
      "--force-if-includes",
      "--mirror",
      "--delete",
      "-d",
    ]),
  },
]);

export class GitPublishArgvError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GitPublishArgvError";
  }
}

function assertRef(value: string, label: string): string {
  const error = gitDeliveryRefArgumentError(value, label, " (refspec-injection guard)");
  if (error !== undefined) throw new GitPublishArgvError(error);
  return value;
}

// Builds the single governed push argv. `verifiedCommitSha` is mandatory (#3394 review, finding 1),
// so every push now pins an explicit `<sha>:refs/heads/<target>` refspec — the plain branch-name
// `src:dst` shape is unreachable by construction and no longer built here. AC4: a force push is
// REFUSED here — there is no branch in this builder that can emit a force flag.
type GitPushArgv = readonly ["push", string, string];

export function buildPushArgv(command: GitPushCommand): GitPushArgv {
  if (command.forcePush) {
    throw new GitPublishArgvError("force push is not permitted (AC4 — blocked by default)");
  }
  const remote = assertRef(command.remoteAlias, "remoteAlias");
  const target = assertRef(command.remoteBranchName, "remoteBranchName");
  return verifiedPushArgv(command, remote, target);
}

// `setUpstreamTracking` is no longer refused here: `-u` silently no-ops on a raw-SHA source (a raw
// commit is not "a branch" from `--set-upstream`'s point of view), so the refusal used to exist only
// to stop a combination that would otherwise silently fail to track. The Node adapter now runs the
// local-only `git branch --set-upstream-to=…` follow-up explicitly after a successful pinned push
// (see `applyUpstreamTracking`, git-publish-node.ts), so the combination is handled rather
// than refused.
function verifiedPushArgv(command: GitPushCommand, remote: string, target: string): GitPushArgv {
  if (
    !isGitObjectId(command.verifiedCommitSha) ||
    !isSafeGitRefName(target) ||
    target.startsWith("refs/")
  ) {
    throw new GitPublishArgvError("verified push requires an immutable commit and a branch target");
  }
  return ["push", remote, `${command.verifiedCommitSha}:refs/heads/${target}`];
}

// The local-only, no-network follow-up that establishes upstream tracking after a pinned-SHA push
// (§0.1 / Decision Point A): a raw commit source cannot be tracked via `push --set-upstream`, so
// tracking is configured as a separate, ordinary `git branch --set-upstream-to=<remote>/<target>
// <source>` once the pinned push has already succeeded. Pure argv builder — the Node adapter runs it
// through the SAME sandboxed publish executor as the push itself, best-effort (a failure here never
// undoes or fails the push, which already succeeded).
export function buildSetUpstreamToArgv(
  remoteAlias: string,
  remoteBranchName: string,
  sourceBranchName: string,
  exactTrackingRef = false,
): readonly string[] {
  const remote = assertRef(remoteAlias, "remoteAlias");
  const target = assertRef(remoteBranchName, "remoteBranchName");
  const source = assertRef(sourceBranchName, "sourceBranchName");
  const qualifier = exactTrackingRef ? "refs/remotes/" : "";
  return ["branch", `--set-upstream-to=${qualifier}${remote}/${target}`, source];
}

// The one read below runs under its own rule set, structurally separate from the push allowlist so
// it widens nothing a push may invoke (as `git-worktree-snapshot-node.ts`'s guard probes). Every
// scope and write flag is denied, but `git config <key> <value>` is a positional write no flag rule
// can deny, so the set is never exported on its own: it is handed out only with the fixed `--get`
// argv `buildUpstreamRead` builds. `-c` stays a value flag for the executor's own hardening prefix.
const GIT_UPSTREAM_READ_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "git",
    allowedSubcommands: Object.freeze(["config"]),
    valueFlags: Object.freeze(["-c"]),
    denyFlags: Object.freeze([
      "-C",
      "--config-env",
      "--file",
      "-f",
      "--blob",
      "--system",
      "--global",
      "--worktree",
      "--add",
      "--replace-all",
      "--unset",
      "--unset-all",
      "--rename-section",
      "--remove-section",
      "--edit",
      "-e",
    ]),
  },
]);

/** The upstream read: its fixed argv and the only rule set it runs under. */
export interface GitUpstreamRead {
  readonly argv: readonly string[];
  readonly commandRules: readonly CommandRule[];
}

/**
 * Reads the branch's configured upstream (empty when it has none) before tracking is set. It reads
 * the configuration itself, not the tracking ref it resolves to: an upstream whose remote has no
 * fetch mapping resolves to nothing, yet it is still the operator's choice (review 2026-11-29).
 */
export function buildUpstreamRead(sourceBranchName: string): GitUpstreamRead {
  const source = assertRef(sourceBranchName, "sourceBranchName");
  return {
    argv: Object.freeze(["config", "--default", "", "--get", `branch.${source}.merge`]),
    commandRules: GIT_UPSTREAM_READ_COMMAND_RULES,
  };
}

export function buildReadPublishHostCredentials(): GitUpstreamRead {
  return { argv: HOST_CREDENTIAL_CONFIG_QUERY, commandRules: GIT_UPSTREAM_READ_COMMAND_RULES };
}

const REWRITTEN_ADDRESS_READ_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "git",
    allowedSubcommands: Object.freeze(["ls-remote"]),
    valueFlags: Object.freeze(["-c"]),
    denyFlags: Object.freeze(["-C", "--upload-pack", "--exec", "--config-env"]),
  },
]);

/** Where Git would go for an address under the configuration in force; contacts no server. */
export function buildReadRewrittenAddress(address: string): GitUpstreamRead {
  return {
    argv: ["ls-remote", "--get-url", "--", address],
    commandRules: REWRITTEN_ADDRESS_READ_RULES,
  };
}

const TRACKING_REF_UPDATE_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "git",
    allowedSubcommands: Object.freeze(["update-ref"]),
    valueFlags: Object.freeze(["-c", "-m"]),
    denyFlags: Object.freeze(["--stdin", "--delete", "-d"]),
  },
]);

const TRACKING_REF_READ_RULES: readonly CommandRule[] = Object.freeze([
  { executable: "git", allowedSubcommands: ["for-each-ref"], valueFlags: ["-c"] },
]);

export interface GitTrackingRefPreparation {
  readonly ref: string;
  readonly mapping: GitUpstreamRead;
  readonly read: GitUpstreamRead;
  readonly update: (previous: string, addressDigest?: string) => GitUpstreamRead;
}

/** Git does not update the checkout's tracking ref for a push from private Git metadata. */
export function buildTrackingRefPreparation(
  request: GitPublishExecRequest,
): GitTrackingRefPreparation | undefined {
  const { remoteAlias, remoteBranchName, verifiedCommitSha } = request;
  const ref = `refs/remotes/${remoteAlias}/${remoteBranchName}`;
  if (
    !isSafeGitRefName(remoteAlias) ||
    !isSafeGitRefName(remoteBranchName) ||
    !isGitObjectId(verifiedCommitSha)
  ) {
    return undefined;
  }
  return {
    ref,
    mapping: {
      argv: ["config", "--null", "--get-all", `remote.${remoteAlias}.fetch`],
      commandRules: GIT_UPSTREAM_READ_COMMAND_RULES,
    },
    read: {
      argv: ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", ref],
      commandRules: TRACKING_REF_READ_RULES,
    },
    update: (previous, addressDigest): GitUpstreamRead => ({
      argv: [
        "update-ref",
        "--no-deref",
        ...(addressDigest === undefined
          ? []
          : ["--create-reflog", "-m", gitPushTrackingWitness(addressDigest)]),
        ref,
        verifiedCommitSha,
        previous,
      ],
      commandRules: TRACKING_REF_UPDATE_RULES,
    }),
  };
}

/** An empty value is Git's compare-and-swap value for a reference that does not exist. */
export function previousTrackingObjectId(listing: string, ref: string): string | undefined {
  const entry = listing.split("\n").find((line) => line.startsWith(`${ref}\0`));
  if (entry === undefined) return "";
  const [, objectId, symref] = entry.split("\0");
  return symref === "" && isGitObjectId(objectId) ? objectId : undefined;
}

interface FetchRefspecMapping {
  readonly source: string;
  readonly destination: string;
}

function hasRepeatedWildcard(ref: string): boolean {
  return ref.indexOf("*") !== ref.lastIndexOf("*");
}

function parseFetchRefspecMapping(value: string): FetchRefspecMapping | null | undefined {
  const [source, destination, extra] = value.replace(/^\+/u, "").split(":");
  if (!source || !destination || extra !== undefined) return undefined;
  if (
    hasRepeatedWildcard(source) ||
    hasRepeatedWildcard(destination) ||
    source.includes("*") !== destination.includes("*")
  )
    return null;
  return { source, destination };
}

function matchingRefspecSegment(pattern: string, ref: string): string | undefined {
  const wildcard = pattern.indexOf("*");
  if (wildcard < 0) return pattern === ref ? "" : undefined;
  const prefix = pattern.slice(0, wildcard);
  const suffix = pattern.slice(wildcard + 1);
  if (ref.length < prefix.length + suffix.length) return undefined;
  if (!ref.startsWith(prefix) || !ref.endsWith(suffix)) return undefined;
  return ref.slice(prefix.length, ref.length - suffix.length);
}

function mappedFetchRef(pattern: string, destination: string, ref: string): string | undefined {
  const segment = matchingRefspecSegment(pattern, ref);
  if (segment === undefined) return undefined;
  const wildcard = destination.indexOf("*");
  if (wildcard < 0) return destination;
  return destination.slice(0, wildcard) + segment + destination.slice(wildcard + 1);
}

function excludesSource(spec: string, source: string): boolean {
  if (!spec.startsWith("^")) return false;
  const pattern = spec.slice(1);
  return hasRepeatedWildcard(pattern) || matchingRefspecSegment(pattern, source) !== undefined;
}

/** Git chooses the first forward mapping for the upstream and applies exclusions to the source. */
export function fetchMapsTrackingRef(listing: string, source: string, tracking: string): boolean {
  const specs = listing.split("\0");
  if (specs.pop() !== "") return false;
  if (specs.some((spec) => excludesSource(spec, source))) return false;
  const parsed = specs.map(parseFetchRefspecMapping);
  if (parsed.includes(null)) return false;
  const mappings = parsed.filter((mapping): mapping is FetchRefspecMapping => mapping != null);
  const firstDestination = mappings
    .map((mapping) => mappedFetchRef(mapping.source, mapping.destination, source))
    .find((destination) => destination !== undefined);
  return (
    firstDestination === tracking &&
    mappings.every((mapping) => {
      const reverse = mappedFetchRef(mapping.destination, mapping.source, tracking);
      return reverse === undefined || reverse === source;
    })
  );
}

// ─── Lifecycle orchestration ─────────────────────────────────────────────────────────────────

export interface GitPublishRequest {
  readonly command: GitPushCommand;
  readonly approval: GitDeliveryApprovalRequirement;
}

export interface GitPublishOrchestratorDeps {
  readonly adapter: GitRemotePublishAdapter;
  readonly snapshot: GitWorktreeSnapshot;
  readonly orgPolicyPack?: GitDeliveryOrgPolicyPack | undefined;
  readonly repoPolicyPack?: GitDeliveryRepoPolicyPack | undefined;
  readonly activeProviderCapabilities?: readonly GitDeliveryProviderCapability[] | undefined;
  readonly now: () => number;
  readonly newActionId: () => string;
}

// The publish lifecycle result: the kernel-shaped lifecycle (consumed unchanged by the #474 evidence
// builder) plus the live publish-rejection descriptor, present only when the push executed and the
// remote rejected it.
export interface GitPublishLifecycleResult {
  readonly lifecycle: GitMutationLifecycleResult;
  readonly rejection?: GitPublishRejection | undefined;
}

function pushResolvedInputs(command: GitPushCommand): GitDeliveryPushInputs {
  return {
    kind: "push",
    verifiedCommitSha: command.verifiedCommitSha,
    sourceBranchName: command.sourceBranchName,
    remoteAlias: command.remoteAlias,
    remoteBranchName: command.remoteBranchName,
    forcePush: command.forcePush,
    setUpstreamTracking: command.setUpstreamTracking,
  };
}

// The remote target a branch-pattern policy constraint is evaluated against: the published-to branch,
// so a protected/shared REMOTE target is judged by policy, not the local source name.
function buildPushPreview(
  command: GitPushCommand,
  snapshot: GitWorktreeSnapshot,
): GitDeliveryActionPreview {
  return {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    affectedBranchName: command.remoteBranchName,
    wouldCreateRemoteBranch: command.setUpstreamTracking && !snapshot.hasUpstream,
    wouldTriggerChecks: true,
  };
}

function assemblePushEnvelope(
  actionId: string,
  inputs: GitDeliveryPushInputs,
  policyDecision: GitDeliveryPolicyDecision,
  approval: GitDeliveryApprovalRequirement,
  preview: GitDeliveryActionPreview,
  executionResult: GitDeliveryExecutionResult | undefined,
): GitDeliveryActionEnvelope {
  return {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    actionId,
    kind: "push",
    resolvedInputs: inputs,
    policyDecision,
    approvalRequirement: approval,
    preview,
    ...(executionResult !== undefined ? { executionResult } : {}),
  };
}

// ─── Policy gate (mirrors the kernel's, over the same contract primitives) ───────────────────

type PublishGate =
  | { readonly proceed: true }
  | {
      readonly proceed: false;
      readonly status: "approval-required";
      readonly approvers: readonly string[];
    }
  | {
      readonly proceed: false;
      readonly status: "policy-block";
      readonly reason: GitDeliveryBlockReason;
    };

// The EFFECTIVE policy outcome for a specific push target, evaluating a `constrained` decision's
// constraints against the target (which `evaluateGitPolicy` deliberately leaves to the caller). The
// read-only preview reuses this so it predicts the execute outcome exactly: a constrained-but-passing
// target reads as "allowed", a failing one as "blocked" with the precise reason. Approval state is not
// considered (the preview has no approval), so an approval-gated decision reads as "approval-gated".
export type GitPublishEffectivePolicy = GitDeliveryEffectivePolicy;

export function evaluateGitPublishEffectivePolicy(
  decision: GitDeliveryPolicyDecision,
  target: string | undefined,
  capabilities: readonly GitDeliveryProviderCapability[],
  pushInputs: GitDeliveryPushInputs,
): GitPublishEffectivePolicy {
  return evaluateGitDeliveryEffectivePolicy(decision, {
    riskClass: gitDeliveryRiskClassForInputs(pushInputs),
    targetBranchName: target,
    activeProviderCapabilities: capabilities,
  });
}

// KEIKO-0535: delegates the approval-gated branch to the one shared resolver
// (git-approval-gate.ts) instead of re-deriving valid/expired/absent + KEIKO-0147's identity check
// locally, then maps the canonical result onto this file's own PublishGate shape — the same shape
// every existing caller already consumes, so behavior is unchanged.
function resolvePublishGate(
  decision: GitDeliveryPolicyDecision,
  approval: GitDeliveryApprovalRequirement,
  target: string | undefined,
  capabilities: readonly GitDeliveryProviderCapability[],
  pushInputs: GitDeliveryPushInputs,
  now: number,
): PublishGate {
  const effective = evaluateGitPublishEffectivePolicy(decision, target, capabilities, pushInputs);
  if (effective.outcome === "allowed") {
    return { proceed: true };
  }
  if (effective.outcome === "blocked") {
    return { proceed: false, status: "policy-block", reason: effective.blockReason };
  }
  const gate = resolveGitDeliveryApprovalGate(decision, approval, now);
  if (gate.proceed) {
    return { proceed: true };
  }
  if (gate.status === "approval-required") {
    return { proceed: false, status: "approval-required", approvers: gate.approvers };
  }
  return { proceed: false, status: "policy-block", reason: gate.blockReason };
}

// ─── Execution outcome mapping (reuses the taxonomy) ─────────────────────────────────────────

function publishOutcomeFor(result: GitDeliveryExecutionResult): GitMutationOutcome {
  if (result.outcome === "succeeded") {
    return { status: "succeeded", executionResult: result };
  }
  const category: GitMutationFailureCategory =
    gitMutationCategoryForExecutionResult(result) ?? "execution-failure";
  if (category === "recovery-required") {
    return { status: "recovery-required", category, executionResult: result };
  }
  if (category === "provider-failure") {
    return { status: "failed", category, executionResult: result };
  }
  return { status: "failed", category: "execution-failure", executionResult: result };
}

interface PublishPrep {
  readonly inputs: GitDeliveryPushInputs;
  readonly preflight: ReturnType<typeof evaluateGitPreflight>;
  readonly preview: GitDeliveryActionPreview;
  readonly policyDecision: GitDeliveryPolicyDecision;
  readonly actionId: string;
}

function preparePublish(request: GitPublishRequest, deps: GitPublishOrchestratorDeps): PublishPrep {
  const inputs = pushResolvedInputs(request.command);
  const capabilities = deps.activeProviderCapabilities ?? [];
  const context: GitDeliveryPolicyContext = {
    actionKind: "push",
    // ONE derivation, shared with every preview surface (contracts): a push targets its REMOTE branch.
    targetBranchName: gitDeliveryPolicyTargetBranchName(inputs),
    activeProviderCapabilities: capabilities,
  };
  return {
    inputs,
    preflight: evaluateGitPreflight(inputs, deps.snapshot),
    preview: buildPushPreview(request.command, deps.snapshot),
    policyDecision: evaluateGitPolicy(deps.orgPolicyPack, deps.repoPolicyPack, context),
    actionId: deps.newActionId(),
  };
}

function lifecycleFor(
  prep: PublishPrep,
  approval: GitDeliveryApprovalRequirement,
  outcome: GitMutationOutcome,
  phaseReached: GitMutationLifecycleResult["phaseReached"],
  executionResult: GitDeliveryExecutionResult | undefined,
): GitMutationLifecycleResult {
  return {
    envelope: assemblePushEnvelope(
      prep.actionId,
      prep.inputs,
      prep.policyDecision,
      approval,
      prep.preview,
      executionResult,
    ),
    outcome,
    phaseReached,
    preflight: prep.preflight,
  };
}

// Isolates the adapter call so a thrown/rejected adapter becomes a structured internal-error result
// (an argv-builder refusal of a force push lands here too) rather than escaping the gateway.
async function runPublishAdapter(
  command: GitPushCommand,
  adapter: GitRemotePublishAdapter,
): Promise<GitPublishExecResult> {
  try {
    // Build the argv eagerly so a force-push refusal (AC4) is a structured failure, never a spawn.
    buildPushArgv(command);
    return await adapter.publish({
      verifiedCommitSha: command.verifiedCommitSha,
      sourceBranchName: command.sourceBranchName,
      remoteAlias: command.remoteAlias,
      remoteBranchName: command.remoteBranchName,
      setUpstreamTracking: command.setUpstreamTracking,
    });
  } catch {
    return {
      schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
      outcome: "failed",
      durationMs: 0,
      errorCode: "internal-error",
    };
  }
}

/**
 * Runs ONE governed publish end-to-end: derive push inputs → preflight (push case) → preview → policy →
 * (only when preflight passes, policy permits, approval satisfied) execute through the narrow remote
 * adapter. Returns a kernel-shaped lifecycle result (so the #474 evidence builder records it unchanged)
 * plus the live publish-rejection descriptor when the remote rejected an executed push.
 */
export async function runGitPublish(
  request: GitPublishRequest,
  deps: GitPublishOrchestratorDeps,
): Promise<GitPublishLifecycleResult> {
  const prep = preparePublish(request, deps);

  // Gate 1: a blocking preflight finding halts before policy and execution.
  if (!prep.preflight.ok) {
    const outcome: GitMutationOutcome = {
      status: "blocked",
      category: "preflight-block",
      findings: prep.preflight.blocking,
    };
    return { lifecycle: lifecycleFor(prep, request.approval, outcome, "preflight", undefined) };
  }

  // Gate 2: policy must permit (and any required approval must be satisfied).
  const gate = resolvePublishGate(
    prep.policyDecision,
    request.approval,
    request.command.remoteBranchName,
    deps.activeProviderCapabilities ?? [],
    prep.inputs,
    deps.now(),
  );
  if (!gate.proceed) {
    const outcome: GitMutationOutcome =
      gate.status === "approval-required"
        ? { status: "approval-required", requiredApprovers: gate.approvers }
        : { status: "blocked", category: "policy-block", blockReason: gate.reason };
    return { lifecycle: lifecycleFor(prep, request.approval, outcome, "policy", undefined) };
  }

  // Execute through the narrow remote adapter and classify any rejection.
  const result = await runPublishAdapter(request.command, deps.adapter);
  const outcome = publishOutcomeFor(result);
  const lifecycle = lifecycleFor(prep, request.approval, outcome, "result", result);
  // Attach a publish-rejection descriptor only for a genuine remote/precondition rejection. An ABORTED
  // outcome (the run was cancelled) is not a remote rejection, so it carries no "user-fixable" recovery
  // hint — surfacing one would mislead the operator into thinking the remote refused the push.
  if (result.outcome !== "succeeded" && result.outcome !== "aborted") {
    const rejection = gitPublishRejectionFor(result.rejectionReason ?? "unknown");
    // The record keeps the recovery the person was told, not one read from the coarser error code.
    const { disposition, actionHint } = rejection;
    return { lifecycle: { ...lifecycle, recovery: { disposition, actionHint } }, rejection };
  }
  return { lifecycle };
}

// True iff the argv begins with the single allowed publish subcommand. Lets tests prove the
// no-generic-fallback property structurally for the remote authority.
export function gitPublishArgvIsGoverned(argv: readonly string[]): boolean {
  return argv.length > 0 && GIT_PUBLISH_ALLOWED_SUBCOMMANDS.includes(argv[0] ?? "");
}
