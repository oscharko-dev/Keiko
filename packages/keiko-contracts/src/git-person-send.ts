// What a person confirms before their own commits or a new pull request leave through the Git
// window, and why Keiko refuses it. The server derives every fact; the window only shows them.

/** Why a person's own push or new pull request does not go out. The window has words for each. */
export const GIT_PERSON_SEND_REFUSALS = [
  "switched-off",
  "session-ended",
  "task-workspace",
  "checkout-busy",
  "changed",
  "confirmation-required",
  "no-branch",
  "no-remote",
  "several-addresses",
  "address-unclear",
  "fetch-elsewhere",
  "branch-name",
  "protected-branch",
  "default-branch",
  "not-allowed",
  "server-ahead",
  "nothing-to-send",
  "github-not-connected",
  "github-not-in-pod",
  "github-unavailable",
  "send-unavailable",
  "not-github",
  "branch-not-sent",
  "base-not-allowed",
] as const;
export type GitPersonSendRefusal = (typeof GIT_PERSON_SEND_REFUSALS)[number];

export function isGitPersonSendRefusal(value: unknown): value is GitPersonSendRefusal {
  return (GIT_PERSON_SEND_REFUSALS as readonly unknown[]).includes(value);
}

/** The answer to an approval or a send that Keiko refuses: nothing left the computer. */
export interface GitPersonSendRefused {
  readonly schemaVersion: "1";
  readonly status: "refused";
  readonly refusal: GitPersonSendRefusal;
}

/** Commits listed in the confirmation; more than these are counted, not listed. */
export const GIT_PERSON_SEND_MAX_COMMITS = 50;

export interface GitPersonSendCommit {
  readonly id: string;
  readonly subject: string;
}

/** Every text here is ready to show: hidden characters are marked, credentials are gone. */
export interface GitPersonPushReview {
  /** Binds the confirmation to every fact here but the uncommitted changes, which stay. */
  readonly digest: string;
  /** Host and path of the one address the commits go to. */
  readonly destination: string;
  /** `owner/name` and server when a connected GitHub Pod holds the repository. */
  readonly repository?: string | undefined;
  readonly server?: string | undefined;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  /** What Keiko last saw of the branch on the server; "unknown" when it cannot tell. */
  readonly targetState: "known" | "new" | "unknown";
  /** Absent when Keiko cannot tell which commits the server already has. */
  readonly commitCount?: number | undefined;
  readonly commits: readonly GitPersonSendCommit[];
  readonly uncommittedCount: number;
  /** A pre-push hook or Git LFS is set up for this checkout. Keiko's push runs neither. */
  readonly localPushStepsSkipped: boolean;
  readonly refusal?: GitPersonSendRefusal | undefined;
}

export interface GitPersonPullRequestReview {
  readonly digest: string;
  readonly repository?: string | undefined;
  readonly server?: string | undefined;
  readonly title: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  /** The repository's own default branch as the checkout records it. */
  readonly defaultBranch?: string | undefined;
  readonly refusal?: GitPersonSendRefusal | undefined;
}

/** The body-free reflog message for a tracking ref updated by a confirmed push. */
export function gitPushTrackingWitness(addressDigest: string): string {
  return `keiko push ${addressDigest}`;
}
