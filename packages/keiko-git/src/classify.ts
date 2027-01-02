// Failure classification for git process results. One phrase table, one precedence order —
// consumed by the server routes and any other surface that must turn a failed git invocation into
// a typed, content-free reason. Git messages are guaranteed English because both process
// environments pin LC_ALL=C (see env.ts); a localized message must never defeat this table.

import type { GitProcessResult } from "./types.js";

export type GitFailureReason =
  "git-missing" | "timeout" | "unsafe-repository" | "not-a-repository" | "git-error";

// The second phrase is a newer Git's own word (seen with 2.56) for a `.git` file whose Git data is
// gone; an older one (2.43) says "not a git repository" there too.
const NO_REPOSITORY_PHRASES = [
  "not a git repository",
  "gitfile does not point to a valid repository",
] as const;

export function classifyGitFailure(result: GitProcessResult): GitFailureReason {
  if (result.exitCode === 127) return "git-missing";
  if (result.timedOut) return "timeout";
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (text.includes("dubious ownership") || text.includes("safe.directory")) {
    return "unsafe-repository";
  }
  if (NO_REPOSITORY_PHRASES.some((phrase) => text.includes(phrase))) {
    return "not-a-repository";
  }
  return "git-error";
}

// ─── Remote-facing classification (clone / fetch / pull / push) ──────────────────────────────
//
// A remote-facing git run can stop for reasons a local run cannot: the host is unreachable, the
// credentials are refused, the repository does not exist, the host key is untrusted. It can ALSO be
// stopped by Keiko itself, in two ways the runner reports through two different flags:
//
//   * `timedOut` — the wall-clock budget fired. Keiko stopped waiting.
//   * `truncated` — set for the timeout AND for the byte cap (see GitProcessResult). On its own it
//     means the output cap was hit and the child was killed; it does NOT mean the run timed out.
//
// Reading `truncated` alone therefore reports every over-cap run as a timeout, which is the exact
// defect this single classifier exists to prevent: the two stops are distinct members here, so no
// consumer can conflate them and no new stop can silently inherit an existing one.

export type GitRemoteFailureReason =
  // No Keiko stop and no recognized remote failure: the run completed (exit 0).
  | "none"
  | "git-missing"
  // Keiko's own wall-clock budget fired.
  | "timeout"
  // The bounded caller aborted the run through the abortSignal. Distinct from the wall-clock
  // timeout AND from the byte cap: an aborted run means the caller disconnected, not that the
  // server ran out of time or that git produced too much output. Ranked before timeout/truncated
  // in the classifier because the runner sets `truncated` on abort too — a classifier that
  // read `truncated` alone would report every aborted run as `output-truncated`.
  | "cancelled"
  // Keiko's own byte cap cut the output and killed the child. NOT a timeout, NOT a cancellation.
  | "output-truncated"
  | "credential-discovery-unavailable"
  | "transport-unavailable"
  | "unsafe-repository"
  | "untrusted-host-key"
  // TLS verification of the remote failed: the CA that signed its certificate is not trusted.
  | "certificate-not-trusted"
  // Authentication: the remote did not accept (or could not obtain) an identity.
  | "auth-failed"
  // Authorization: the identity is known but not permitted.
  | "permission-denied"
  | "repository-not-found"
  // The remote could not be reached at all (DNS, refused connection, network down, host timeout).
  | "remote-unavailable"
  | "not-a-repository"
  | "git-error";

export const GIT_REMOTE_FAILURE_REASONS: readonly GitRemoteFailureReason[] = [
  "none",
  "git-missing",
  "timeout",
  "cancelled",
  "output-truncated",
  "credential-discovery-unavailable",
  "transport-unavailable",
  "unsafe-repository",
  "untrusted-host-key",
  "certificate-not-trusted",
  "auth-failed",
  "permission-denied",
  "repository-not-found",
  "remote-unavailable",
  "not-a-repository",
  "git-error",
] as const;

// Ordered phrase table: the FIRST reason whose any-phrase appears in the lower-cased output wins, so
// specific causes are matched before generic ones. The generic epilogue git prints for most remote
// failures ("could not read from remote repository", "unable to access") is deliberately ranked LAST,
// under remote-unavailable — it is not a discriminator, and treating it as an authentication marker
// is what made an unreachable host look like a rejected credential.
const REMOTE_FAILURE_PHRASES: readonly (readonly [GitRemoteFailureReason, readonly string[]])[] = [
  ["unsafe-repository", ["dubious ownership", "safe.directory"]],
  [
    "untrusted-host-key",
    [
      "host key verification failed",
      "remote host identification has changed",
      "strict host key checking",
      "offending key",
    ],
  ],
  [
    "certificate-not-trusted",
    [
      "ssl certificate problem",
      "server certificate verification failed",
      "certificate verify failed",
      "unable to get local issuer certificate",
      "self-signed certificate",
      "self signed certificate",
      "schannel: sec_e_untrusted_root",
      "certificate is not trusted",
      // Git built on GnuTLS (Debian, Ubuntu): "SSL certificate verification failed: certificate
      // signer not trusted" and "server verification failed: certificate signer not trusted".
      "certificate verification failed",
      "certificate signer not trusted",
    ],
  ],
  // Authentication markers precede the generic "permission denied": an SSH
  // "Permission denied (publickey)" is an AUTHENTICATION failure, whereas
  // "remote: Permission to repo denied to user" is the authorization failure matched just below.
  [
    "auth-failed",
    [
      "authentication failed",
      "could not read username",
      "could not read password",
      "publickey",
      "invalid username",
      "terminal prompts disabled",
      "error: 401",
    ],
  ],
  // Missing-repository markers precede the authorization phrases: hosts that refuse to confirm a
  // private repository's existence answer with a combined "could not be found or you don't have
  // permission" line, and "the repository is not there" is the actionable half for the user.
  [
    "repository-not-found",
    [
      "repository not found",
      "project you were looking for could not be found",
      "does not appear to be a git repository",
      "no such remote",
    ],
  ],
  [
    "permission-denied",
    ["permission denied", "permission to", "error: 403", "403 forbidden", "access denied"],
  ],
  [
    "remote-unavailable",
    [
      "could not resolve host",
      "could not resolve hostname",
      "connection refused",
      "connection timed out",
      "operation timed out",
      "network is unreachable",
      "no route to host",
      "temporary failure in name resolution",
      "unable to access",
      "could not read from remote",
    ],
  ],
  ["not-a-repository", NO_REPOSITORY_PHRASES],
] as const;

function remoteFailurePhraseMatch(text: string): GitRemoteFailureReason | undefined {
  return REMOTE_FAILURE_PHRASES.find(([, phrases]) =>
    phrases.some((phrase) => text.includes(phrase)),
  )?.[0];
}

// A repository setting answers outwardly like any transport that cannot be used; the process
// evidence keeps the refusal's own name.
const REFUSED_BEFORE_TRANSFER: ReadonlyMap<string | undefined, GitRemoteFailureReason> = new Map([
  ["credential-discovery-unavailable", "credential-discovery-unavailable"],
  ["transport-unavailable", "transport-unavailable"],
  ["repository-transport-setting", "transport-unavailable"],
] as const);

/**
 * Classifies ONE remote-facing git run. Deterministic: the same result always yields the same reason.
 * Precedence: spawn failure, Keiko's wall-clock stop, the recognized cause phrases, Keiko's byte-cap
 * stop, success, then the unrecognized-failure fallback.
 *
 * The byte cap outranks success on purpose. `truncated` and the exit code are set independently:
 * the runner flips `truncated` and terminates when the cap trips, while `runResult` passes the
 * OS-reported exit code straight through, so a run cut off while git was already finishing can
 * close with 0. Ranking success first made that report as a clean run, and the sync executor then
 * called it "succeeded" over output it never fully read (Qodo review on #2869).
 */
export function classifyGitRemoteFailure(result: GitProcessResult): GitRemoteFailureReason {
  if (result.exitCode === 127) return "git-missing";
  // Abort outranks the deadline, the phrase match AND the truncated cap.
  //
  // Against `timedOut` this is a real race, not a theoretical one: `onAbort` sets `aborted` and
  // starts the KILL_GRACE_MS escalation, but it does NOT clear the timeout timer — only `settle`
  // does, and that runs when the child finally closes. A caller who aborts shortly before the
  // deadline therefore lands with BOTH flags set, and ranking `timedOut` first reported that
  // caller-initiated cancellation as a `timeout`, erasing the very distinction KEIKO-0184 added
  // this reason for. The caller's cancellation is the first cause, so it wins.
  //
  // Against the phrase match and the cap: an aborted run typically has no discriminating remote
  // output (the caller disconnected before git finished), and the runner also sets `truncated` on
  // abort, so a bare truncated check would masquerade the cancellation as an output-cap event.
  // See GitRemoteFailureReason above.
  if (result.aborted === true) return "cancelled";
  if (result.timedOut === true) return "timeout";
  const refused = REFUSED_BEFORE_TRANSFER.get(result.refusal);
  if (refused !== undefined) return refused;
  if (result.privateFailure !== undefined) return result.privateFailure;
  const matched = remoteFailurePhraseMatch(`${result.stdout}\n${result.stderr}`.toLowerCase());
  if (matched !== undefined) return matched;
  if (result.truncated) return "output-truncated";
  return result.exitCode === 0 ? "none" : "git-error";
}
