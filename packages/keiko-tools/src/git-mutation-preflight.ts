// Deterministic preflight evaluation for governed Git writes (Issue #472, Epic #470).
//
// Preflight is a PURE function over a content-free repository snapshot. Same (resolvedInputs,
// snapshot) pair always yields the same report, so preflight reruns are idempotent by construction
// (the issue's "safe retry and idempotency for preflight reruns" requirement). Each finding carries
// a typed `code`, a contextual `severity` (blocking vs advisory), and an intrinsic `remediation`
// (user-actionable vs internal). That remediation split is the AC2 distinction: callers can tell an
// actionable user fix ("stage a file", "configure an upstream") from an internal construction fault
// without parsing any message string.
//
// The snapshot is produced by a read-only inspection port (the Node reader reuses the existing
// read-only git inspection allowlist — `git status / rev-parse / branch / remote`). Preflight never
// runs git itself; it only reasons over the snapshot. No IO, no clock, no randomness.

import type {
  GitDeliveryAbortableOperation,
  GitDeliveryActionKind,
  GitDeliveryResolvedInputs,
} from "@oscharko-dev/keiko-contracts";

// ─── Repository snapshot ─────────────────────────────────────────────────────────────────
// Content-free: counts, flags, and branch/remote NAMES only (names are required to evaluate branch
// existence and remote aliases). No raw paths, diffs, or command output, so the snapshot is safe to
// serialize into preview/evidence and cannot leak file contents.

export interface GitWorktreeSnapshot {
  /** Absent only for unborn HEAD or a legacy injected snapshot. */
  readonly headSha?: string | undefined;
  /** Canonical identity of every staged mode, blob and path; no raw index data leaves the reader. */
  readonly stagedTreeDigest?: string | undefined;
  readonly headDetached: boolean;
  // Present iff !headDetached. The branch HEAD currently points at.
  readonly currentBranchName?: string | undefined;
  readonly stagedFileCount: number;
  readonly unstagedFileCount: number;
  readonly untrackedFileCount: number;
  // Paths the workspace deny list keeps outside the governed content surface (`.idea/**`, `.env`,
  // ...): excluded from the three counts above and never read. Present only from the raw reader
  // (git-raw-worktree-node.ts), whose consumers record the count body-free.
  readonly deniedPathCount?: number | undefined;
  // True when the current branch tracks a remote-tracking branch.
  readonly hasUpstream: boolean;
  // Commits the current branch is ahead of / behind its upstream. 0 when there is no upstream or the
  // distance is unknown.
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly existingLocalBranchNames: readonly string[];
  readonly remoteAliases: readonly string[];
  // undefined = reachability was not probed (preflight then emits no reachability finding); a probed
  // value of false yields a blocking remote-unreachable finding for network actions.
  readonly remoteReachable?: boolean | undefined;
  // A sequencing operation (merge/rebase/cherry-pick/revert/bisect) currently in progress, if any.
  readonly operationInProgress?: GitDeliveryAbortableOperation | undefined;
}

// ─── Finding taxonomy ─────────────────────────────────────────────────────────────────────

export {
  GIT_PREFLIGHT_FINDING_CODES,
  isGitPreflightFindingCode,
} from "@oscharko-dev/keiko-contracts/runtime/git-preflight";
export type {
  GitPreflightFindingCode,
  GitPreflightSeverity,
  GitPreflightRemediation,
  GitPreflightFinding,
} from "@oscharko-dev/keiko-contracts/runtime/git-preflight";
import type {
  GitPreflightFindingCode,
  GitPreflightRemediation,
  GitPreflightFinding,
} from "@oscharko-dev/keiko-contracts/runtime/git-preflight";

// Frozen, exhaustive code → remediation table. Keyed on every code so a new code forces an explicit
// classification here (the Record is not Partial).
const FINDING_REMEDIATION: Readonly<Record<GitPreflightFindingCode, GitPreflightRemediation>> = {
  "detached-head": "user-actionable",
  "branch-already-exists": "user-actionable",
  "base-branch-missing": "user-actionable",
  "switch-target-missing": "user-actionable",
  "no-changes-to-stage": "user-actionable",
  "nothing-staged-to-unstage": "user-actionable",
  "nothing-staged-to-commit": "user-actionable",
  "untracked-files-impacted": "user-actionable",
  "no-upstream-configured": "user-actionable",
  "nothing-to-push": "user-actionable",
  "non-fast-forward": "user-actionable",
  "remote-alias-missing": "user-actionable",
  "remote-unreachable": "user-actionable",
  "operation-in-progress": "user-actionable",
  "no-operation-to-abort": "user-actionable",
  "recovery-target-unset": "internal",
  "dirty-worktree-impacts-recovery": "user-actionable",
  // The user just needs to re-preview/re-approve against the branch's current head.
  "verified-commit-drifted": "user-actionable",
  // The user re-targets the push to the checked-out branch (or checks the named branch out).
  "source-branch-not-checked-out": "user-actionable",
} as const;

export function gitPreflightRemediationFor(code: GitPreflightFindingCode): GitPreflightRemediation {
  return FINDING_REMEDIATION[code];
}

export interface GitPreflightReport {
  // True when there are no blocking findings — the lifecycle may proceed to preview/policy/execute.
  readonly ok: boolean;
  readonly findings: readonly GitPreflightFinding[];
  readonly blocking: readonly GitPreflightFinding[];
  readonly advisory: readonly GitPreflightFinding[];
}

// ─── Finding builders ───────────────────────────────────────────────────────────────────────

function blocking(code: GitPreflightFindingCode): GitPreflightFinding {
  return {
    code,
    severity: "blocking",
    remediation: gitPreflightRemediationFor(code),
    phase: "preflight",
  };
}

function advisory(code: GitPreflightFindingCode): GitPreflightFinding {
  return {
    code,
    severity: "advisory",
    remediation: gitPreflightRemediationFor(code),
    phase: "preflight",
  };
}

function report(findings: readonly GitPreflightFinding[]): GitPreflightReport {
  const blockingFindings = findings.filter((f) => f.severity === "blocking");
  const advisoryFindings = findings.filter((f) => f.severity === "advisory");
  return {
    ok: blockingFindings.length === 0,
    findings,
    blocking: blockingFindings,
    advisory: advisoryFindings,
  };
}

function branchExists(snapshot: GitWorktreeSnapshot, name: string): boolean {
  return snapshot.existingLocalBranchNames.includes(name) || snapshot.currentBranchName === name;
}

// ─── Per-kind evaluators ──────────────────────────────────────────────────────────────────
// Each evaluator is a pure function of (typed inputs, snapshot). Findings are emitted in a stable,
// deterministic order so repeated runs produce byte-identical reports.

function preflightBranchCreate(
  inputs: Extract<GitDeliveryResolvedInputs, { kind: "branch-create" }>,
  snapshot: GitWorktreeSnapshot,
): readonly GitPreflightFinding[] {
  const findings: GitPreflightFinding[] = [];
  if (branchExists(snapshot, inputs.branchName)) {
    findings.push(blocking("branch-already-exists"));
  }
  // A start at a commit, a remote-tracking branch or a detached HEAD names no local base branch.
  if (inputs.startPointKind !== "revision" && !branchExists(snapshot, inputs.baseBranchName)) {
    findings.push(blocking("base-branch-missing"));
  }
  if (snapshot.headDetached) {
    findings.push(advisory("detached-head"));
  }
  return findings;
}

function preflightBranchSwitch(
  inputs: Extract<GitDeliveryResolvedInputs, { kind: "branch-switch" }>,
  snapshot: GitWorktreeSnapshot,
): readonly GitPreflightFinding[] {
  const findings: GitPreflightFinding[] = [];
  // The switch target must be an existing local branch (the governed flow switches between known
  // branches; creating-then-switching is a branch-create followed by a branch-switch). The branch the
  // worktree is already on is trivially "existing", so a redundant switch is not blocked.
  if (!branchExists(snapshot, inputs.branchName)) {
    findings.push(blocking("switch-target-missing"));
  }
  if (snapshot.operationInProgress !== undefined) {
    // Switching mid-merge/rebase abandons the sequencing operation's context; surface without halting.
    findings.push(advisory("operation-in-progress"));
  }
  return findings;
}

function preflightStage(
  inputs: Extract<GitDeliveryResolvedInputs, { kind: "stage" }>,
  snapshot: GitWorktreeSnapshot,
): readonly GitPreflightFinding[] {
  const findings: GitPreflightFinding[] = [];
  if (inputs.pathCount === 0) {
    findings.push(blocking("no-changes-to-stage"));
  }
  if (inputs.includesUntracked && snapshot.untrackedFileCount > 0) {
    findings.push(advisory("untracked-files-impacted"));
  }
  if (snapshot.operationInProgress !== undefined) {
    findings.push(advisory("operation-in-progress"));
  }
  return findings;
}

function preflightUnstage(
  inputs: Extract<GitDeliveryResolvedInputs, { kind: "unstage" }>,
  snapshot: GitWorktreeSnapshot,
): readonly GitPreflightFinding[] {
  if (inputs.pathCount === 0 || snapshot.stagedFileCount === 0) {
    return [blocking("nothing-staged-to-unstage")];
  }
  return [];
}

function preflightCommit(
  inputs: Extract<GitDeliveryResolvedInputs, { kind: "commit" }>,
  snapshot: GitWorktreeSnapshot,
): readonly GitPreflightFinding[] {
  const findings: GitPreflightFinding[] = [];
  if (snapshot.stagedFileCount === 0 && !inputs.allowEmptyCommit) {
    findings.push(blocking("nothing-staged-to-commit"));
  }
  if (snapshot.headDetached) {
    // A commit on a detached HEAD produces an unreferenced commit; the governed flow requires a
    // branch so the result is reachable and auditable.
    findings.push(blocking("detached-head"));
  }
  if (snapshot.operationInProgress !== undefined) {
    // Concluding a merge/rebase via commit is legitimate; surface it without halting.
    findings.push(advisory("operation-in-progress"));
  }
  return findings;
}

function preflightPush(
  inputs: Extract<GitDeliveryResolvedInputs, { kind: "push" }>,
  snapshot: GitWorktreeSnapshot,
): readonly GitPreflightFinding[] {
  const findings: GitPreflightFinding[] = [];
  if (!snapshot.remoteAliases.includes(inputs.remoteAlias)) {
    findings.push(blocking("remote-alias-missing"));
  }
  // #3394 review, finding 1: `verifiedCommitSha` is now mandatory and validated at the request
  // boundary (a valid Git object id, by construction) — so the "no local tracking relation and no
  // pinned commit" gap `pushNeedsUpstream` used to close can no longer occur; a caller that omitted
  // both used to fall through to an un-pinned, un-tracked push, which is now unreachable by
  // construction (AGENTS.md §7: delete dead code rather than leave an always-false guard in place).
  // This is the actual anti-drift gate the finding is about: it runs on the FRESHLY re-read snapshot
  // (never the one a stale preview cached), so it catches "the branch moved since I approved this"
  // before any adapter call happens at all.
  // ...and it only speaks for `sourceBranchName` when that branch IS the checkout: `snapshot.headSha`
  // is the checked-out branch's head, so a push naming any other branch (or issued from a detached
  // head, where `currentBranchName` is absent) is refused outright rather than judged by a head the
  // snapshot never read for it.
  // One root cause, one finding: once the named branch is not the checkout, the drift comparison
  // has no valid signal (it would compare against another branch's head) and its "retry" hint would
  // contradict the "re-target" hint of the finding that actually explains the refusal.
  if (snapshot.currentBranchName !== inputs.sourceBranchName) {
    findings.push(blocking("source-branch-not-checked-out"));
  } else if (inputs.verifiedCommitSha !== snapshot.headSha) {
    findings.push(blocking("verified-commit-drifted"));
  }
  if (snapshot.remoteReachable === false) {
    findings.push(blocking("remote-unreachable"));
  }
  if (snapshot.behindCount > 0 && !inputs.forcePush) {
    // The local branch is behind its upstream: a normal (non-force) push cannot fast-forward and the
    // remote will reject it. Detected here from the tracking-ref distance (best-effort, no network
    // probe); the authoritative signal is the execution-time rejection classification in the publish
    // gateway. Blocking so an obviously-doomed push is stopped before it reaches the remote.
    findings.push(blocking("non-fast-forward"));
  }
  if (snapshot.aheadCount === 0 && snapshot.behindCount === 0 && !inputs.forcePush) {
    findings.push(advisory("nothing-to-push"));
  }
  return findings;
}

function preflightAbort(
  inputs: Extract<GitDeliveryResolvedInputs, { kind: "abort" }>,
  snapshot: GitWorktreeSnapshot,
): readonly GitPreflightFinding[] {
  if (snapshot.operationInProgress !== inputs.operationToAbort) {
    // Either nothing is in progress, or a different operation is — both mean the requested abort has
    // no matching operation to act on.
    return [blocking("no-operation-to-abort")];
  }
  return [];
}

function preflightRecovery(
  inputs: Extract<GitDeliveryResolvedInputs, { kind: "recovery" }>,
  snapshot: GitWorktreeSnapshot,
): readonly GitPreflightFinding[] {
  const findings: GitPreflightFinding[] = [];
  if (inputs.targetRefHash.length === 0) {
    findings.push(blocking("recovery-target-unset"));
  }
  const dirty = snapshot.unstagedFileCount > 0 || snapshot.untrackedFileCount > 0;
  const discardsWorktree =
    inputs.recoveryStrategyHint === "mixed-reset" || inputs.recoveryStrategyHint === "soft-reset";
  if (dirty && discardsWorktree) {
    // A reset that does not stash first leaves (soft) or touches (mixed) local changes; surface the
    // interaction so the operator can choose stash-and-reset instead.
    findings.push(advisory("dirty-worktree-impacts-recovery"));
  }
  return findings;
}

// Provider actions (pr-create / pr-update / merge) have no snapshot-derivable local precondition:
// their readiness (merge readiness, required checks, approvals) lives in the provider-neutral
// contract and is evaluated by the provider gateway in later slices (#477/#478), not by local
// worktree preflight. They return a uniform empty (ok) report so the lifecycle shape is identical.
function preflightNoLocalPrecondition(): readonly GitPreflightFinding[] {
  return [];
}

// ─── Public entry point ───────────────────────────────────────────────────────────────────

// Per-kind dispatch. The mapped type forces an entry for EVERY GitDeliveryActionKind, so a new kind
// is a compile error here rather than a silent skip — the same exhaustiveness an assertNever switch
// gives, with a single-step lookup instead of a long branch.
type PreflightEvaluator<K extends GitDeliveryActionKind> = (
  inputs: Extract<GitDeliveryResolvedInputs, { kind: K }>,
  snapshot: GitWorktreeSnapshot,
) => readonly GitPreflightFinding[];

type PreflightDispatch = { readonly [K in GitDeliveryActionKind]: PreflightEvaluator<K> };

const PREFLIGHT_DISPATCH: PreflightDispatch = {
  "branch-create": preflightBranchCreate,
  "branch-switch": preflightBranchSwitch,
  stage: preflightStage,
  unstage: preflightUnstage,
  commit: preflightCommit,
  push: preflightPush,
  abort: preflightAbort,
  recovery: preflightRecovery,
  "pr-create": preflightNoLocalPrecondition,
  "pr-update": preflightNoLocalPrecondition,
  // #3399: pre-existing gap closed in passing — "pr-description-apply" joined
  // GitDeliveryActionKind without a PREFLIGHT_DISPATCH entry, which is a compile error against
  // this mapped type's exhaustiveness guarantee, not a runtime one (evaluateGitPreflight is never
  // called with it; the description-apply execute path has its own approval/preparation checks).
  "pr-description-apply": preflightNoLocalPrecondition,
  // #3389: same shape — the mark-ready transition has no snapshot-derivable local precondition of
  // its own; its readiness (draft state, base/head SHA drift) is re-verified live by the governed
  // execute path (prMarkReadyExecution.ts) immediately before and after the mutation.
  "pr-mark-ready": preflightNoLocalPrecondition,
  merge: preflightNoLocalPrecondition,
};

export function evaluateGitPreflight(
  inputs: GitDeliveryResolvedInputs,
  snapshot: GitWorktreeSnapshot,
): GitPreflightReport {
  // The lookup is keyed by inputs.kind, so the selected evaluator's parameter type matches inputs by
  // construction; the cast bridges the union-to-member variance the indexed access cannot prove.
  const evaluate = PREFLIGHT_DISPATCH[inputs.kind] as PreflightEvaluator<GitDeliveryActionKind>;
  return report(evaluate(inputs, snapshot));
}

// ─── Guards ─────────────────────────────────────────────────────────────────────────────────
