import type { ReserveCodingCheckout } from "../coding-runtime/codingRunAdmission.js";
import type { OpenFailedChecks, VerificationCheckScope } from "./openFailedChecks.js";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type {
  VerificationReport,
  GitDeliveryApprovalClaim,
  GitCommitMessageValidation,
} from "@oscharko-dev/keiko-contracts";
import type {
  VerifiedCommitBinding,
  VerifiedCommitResult,
} from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import type { GitDeliveryExecutionSeams, GitDeliveryMutationDeps } from "./execution.js";
import type { CodingRuntimeSnapshotStore } from "../coding-runtime/codingRuntimeSnapshotStore.js";
import type { GitCommitCommand } from "@oscharko-dev/keiko-tools";
import type { GitHeadState, GitReadSession } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { GitDeliveryIssuedApproval } from "./approvalStore.js";
import type { CodingWorkbenchCodeTaskDeliveryAction } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

/** Entirely server-resolved accepted authority. Browser/model inputs cannot provide these facts. */
export interface VerifiedCommitRunContext {
  readonly runId: string;
  readonly envelopeDigest: string;
  readonly runtimeAuthorityDigest: string;
  readonly workspaceDigest: string;
  readonly repositoryDigest: string;
  /** How the repository identity was admitted; `local` has no `origin` to deliver to. */
  readonly repositoryKind?: "github-origin" | "foreign-origin" | "local";
  readonly workspace: WorkspaceInfo;
  readonly baseRef: string;
  readonly headRef: string;
  /**
   * Keiko's own record that the base branch had no commit when the task branch was cut from it
   * (#4491). Only then may a base ref that resolves to nothing be read as never born under a born
   * HEAD; without it a missing base is a deleted branch or a typo and the read fails closed.
   */
  readonly baseNeverBorn?: true;
  readonly issueBindingDigest?: string;
  readonly correlationId: string;
  readonly signal?: AbortSignal;
  readonly buffersClean: () => boolean;
  readonly stillAuthorized: () => boolean;
  /**
   * The scope of the ONE logical operation this context serves (a runtime Git action, a commit
   * execution): the operation's Git processes are counted in it and its reads share one promisor
   * verdict. A service opens a fresh one per operation and never lets a stored context carry the
   * previous operation's, so an earlier verdict cannot authorize a later, riskier one.
   */
  readonly readSession?: GitReadSession | undefined;
}

export interface VerifiedCommitFacts {
  readonly checkout: string;
  /** The commit HEAD names, or the unborn branch whose first commit is a root commit (#4491). */
  readonly head: GitHeadState;
  /** The base the candidate is compared with; an unborn branch is its own base. */
  readonly base: GitHeadState;
  readonly stagedTreeDigest: string;
  readonly repositoryDigest: string;
  readonly clean: boolean;
  /** An unclean candidate's blocking paths, from the same raw read as every other fact here. */
  readonly blocking?: VerifiedCommitBlockingPaths | undefined;
}

export interface VerifiedCommitProposal {
  readonly binding: VerifiedCommitBinding;
  readonly command: GitCommitCommand;
  readonly context: VerifiedCommitRunContext;
  readonly expiresAtMs: number;
  /** The state whose red checks the commit is judged on, up to the ref update. */
  readonly checked: {
    readonly checkout: string;
    readonly runId: string;
    readonly candidate: VerifiedCommitFacts;
    readonly editRevision: number | undefined;
  };
  /** The red checks the bound evidence names as failed. */
  readonly namedTargets: readonly string[];
  /** The verification the proposal rests on did not itself pass. */
  readonly ownRunFailed?: true;
  /** Full access admitted this candidate although its verification ran and failed (#3907). */
  readonly verificationFailed?: true;
  readonly review: import("@oscharko-dev/keiko-contracts").CodingWorkbenchRuntimePendingApprovalReview;
}

/** A validation plus the closed facts of the policy it was judged against (for the log only). */
export type VerifiedCommitMessageVerdict = GitCommitMessageValidation & {
  readonly policyMode?: "keiko-conventional" | "repository-native";
  readonly policySource?: "setting" | "repository" | "fallback";
};

export interface VerifiedCommitServiceOptions {
  /** The red checks every run of this server still owes; absent, only this service's own. */
  readonly openFailures?: OpenFailedChecks | undefined;
  readonly context: () => VerifiedCommitRunContext | undefined;
  /** Holds this run's physical checkout until its HEAD effect and receipt have settled. */
  readonly reserveCheckoutMutation?: ReserveCodingCheckout | undefined;
  /**
   * Trusted live mode decision. This is necessary but never sufficient: callers must also supply
   * the exact coding-tool mutation guard, which revalidates the complete Authority Envelope.
   */
  readonly policyAllowsWithoutApproval?:
    ((action: CodingWorkbenchCodeTaskDeliveryAction) => boolean) | undefined;
  readonly snapshots: Pick<
    CodingRuntimeSnapshotStore,
    "get" | "recordVerifiedCommit" | "getLastSuccessfulVerifiedCommit" | "nativeVerification"
  >;
  readonly mutationDeps: GitDeliveryMutationDeps;
  readonly execution?: GitDeliveryExecutionSeams;
  // A plain `boolean` stays accepted (existing wiring keeps compiling unchanged), but a caller
  // SHOULD return the full `GitCommitMessageValidation` so a "blocked"/"message-policy" result can
  // carry the closed violation codes the pure validator already computed (#3390) instead of only
  // the boolean the kernel gate needs — see VerifiedCommitResult["violations"].
  readonly messageAllowed: (
    message: string,
    workspace: WorkspaceInfo,
    correlationId?: string,
  ) => Promise<boolean | VerifiedCommitMessageVerdict>;
}

/**
 * What keeps a commit proof from forming: the candidate must equal the working tree, so every
 * unstaged and every untracked file blocks it. The paths are workspace-relative and bounded; they
 * exist for the actor that has to stage them (the coding model, Coding Workbench run 16,
 * 2026-09-10: the dependency install had created package-lock.json, the model had staged every
 * file it knew and read seven "candidate-not-staged" answers without a path to act on). Counts go
 * to the activity log; the paths never do.
 */
export interface VerifiedCommitBlockingPaths {
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly unstaged: readonly string[];
  readonly untracked: readonly string[];
}

export const VERIFIED_COMMIT_BLOCKING_PATHS_MAX = 8;

export type VerificationTicketOutcome =
  | { readonly kind: "busy" }
  /** The server-held identity; it cannot be reconstructed from serialized values. */
  | { readonly kind: "ticket"; readonly ticket: object }
  | {
      readonly kind: "refused";
      /** `buffers-dirty`: nothing unstaged or untracked, but unsaved editor buffers (#3612). */
      readonly reason: "candidate-not-staged" | "buffers-dirty";
      readonly blocking: VerifiedCommitBlockingPaths;
    }
  /** No live run context (authority revoked or run gone); the liveness check names it. */
  | { readonly kind: "unavailable" };

/** Brackets the command even when its Git facts cannot become a ticket. */
export interface VerificationAttemptLease {
  readonly begin: () => Promise<VerificationTicketOutcome>;
  readonly release: () => void;
}

/**
 * `busy`: another holder has the checkout. `check-unconfirmed`: nobody has, but the host could not
 * name the run's own process just now; the same check can be asked for again at once.
 */
export type VerificationReserveRefusal = "busy" | "check-unconfirmed";

export interface VerifiedCommitService {
  /** Acquire before dispatch, release after reporting or proven termination. */
  reserveVerification?(
    root: string,
    origin?: "native",
  ): VerificationAttemptLease | VerificationReserveRefusal;
  beginVerification(): Promise<VerificationTicketOutcome>;
  completeVerification(
    ticket: object,
    report: VerificationReport,
    guard?: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined },
    scope?: VerificationCheckScope,
  ): Promise<boolean>;
  /** Whether the latest passing verification proves nothing because an earlier check is red. */
  heldByEarlierFailure?(): boolean;
  /** Holds the red results of a check whose caller lost its authority before completing it. */
  recordRefusedRun?(
    ticket: object | undefined,
    report: VerificationReport,
    scope?: VerificationCheckScope,
  ): void;
  /**
   * Keeps a completed verification that could not become a commit proof (the work was not fully
   * staged) in the run's verification history, for the pull request's check list (F57).
   */
  observeVerification(report: VerificationReport, scope?: VerificationCheckScope): void;
  /**
   * In Full access, the untracked paths the latest verification ran beside: the staged candidate
   * may be committed without them, and the verification is recorded as not proving it (#3907).
   */
  unprovenAdmission?(): VerifiedCommitBlockingPaths | undefined;
  propose(message: string, signal?: AbortSignal): Promise<VerifiedCommitResult | undefined>;
  approve(proposalId: string): Promise<GitDeliveryApprovalClaim | undefined>;
  /** Synchronous human-decision surface; execution still rechecks every live candidate fact. */
  issueApproval(proposalId: string): GitDeliveryIssuedApproval | undefined;
  // #3384 F4: `approval` accepts `undefined` (a binding-matched, un-tokened redemption is a
  // legitimate call shape — see `consumeApproval`'s own optional `approval`) and `guard` mirrors
  // `executeApproved`'s optional revalidation seam, so a claim-based caller (the tool-authority
  // admission path) gets this method's already-correct preflightBlock -> consumeApproval ->
  // executeConsumed order without needing the lease pre-consumed at admission time.
  execute(
    proposalId: string,
    approval: GitDeliveryApprovalClaim | undefined,
    guard?: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined },
  ): Promise<VerifiedCommitResult | undefined>;
  matchesApproval(proposalId: string, approval?: GitDeliveryApprovalClaim): boolean;
  /** One-use, server-held execution lease. Its identity is not serializable authority. */
  consumeApproval(proposalId: string, approval?: GitDeliveryApprovalClaim): object | undefined;
  executeApproved(
    proposalId: string,
    lease: object,
    guard?: { readonly check: () => boolean; readonly signal?: AbortSignal | undefined },
  ): Promise<VerifiedCommitResult | undefined>;
  review(proposalId: string): VerifiedCommitProposal | undefined;
  invalidate(): void;
  reconcile(): Promise<VerifiedCommitResult | undefined>;
}
