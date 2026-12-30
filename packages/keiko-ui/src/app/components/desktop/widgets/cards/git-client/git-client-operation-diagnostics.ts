// Shared Git-client operation settlement diagnostic (PR #3625 review).
//
// A Git-client operation can settle after the surface that asked for it is already gone: the
// Add-repository dialog can be closed while its clone/register request is still in flight, and a
// manual retry of a Git read can recover or fail after its own panel
// unmounted. Reporting only a generic failure-shaped message collapsed every one of these into one
// indistinguishable warn-level digest — it could not show that a repository was created but
// deliberately not activated, tell a discarded clone from a discarded register, or tell a recovered
// retry from one that failed again.
//
// AddRepositoryDialog.tsx and the manual Retry controls of the Git window, Files, the Editor and the
// Workbench's Changes view settle through this one helper, so the closed `operation`/`outcome` vocabulary (packages/keiko-contracts/src/
// diagnostics.ts) and the correlation id / error kind plumbing stay in exactly one place instead of
// being hand-built at each call site.

import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind, newClientCorrelationId } from "@/lib/http";
import type {
  ClientDiagnosticGitClientOperation,
  ClientErrorEvidence,
  ClientGitRetryOperation,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  isGitWireUnavailableReason,
  type GitWireUnavailableReason,
} from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";

export interface GitClientOperationDiagnosticOptions {
  // The originating request's correlation id, when the caller has one (`correlationIdOf(error)` for
  // a failed request). A succeeded request rarely carries one — `ProjectResponse`
  // (keiko-contracts/bff-wire.ts) has no general-purpose correlation id on success — so callers
  // reporting a discarded success typically omit this.
  readonly correlationId?: string | undefined;
  // The closed class of the failure, when the settlement is a failure outcome (`bffRequestErrorKind`).
  readonly errorKind?: ActivityLogErrorKind | undefined;
  // Body-free error evidence (`clientErrorEvidence(error)`) for a failed settlement raised by a
  // thrown error: the error's class, its dist-anchored frames and cause chain — never its message
  // (PR #3625 review). Omitted for a settlement with no thrown error (a resolved unavailable
  // response, a discarded success, a recovered or superseded retry).
  readonly errorEvidence?: ClientErrorEvidence | undefined;
}

/**
 * Reports a Git-client operation's attempt or settlement, including a response discarded after
 * its surface closed: which operation and outcome, never the repository, path or URL. `message`
 * is the already-redacted, body-free console text `reportClientDiagnostic` requires; only the
 * closed `gitClientOperation` fields, `correlationId`, `errorKind` and `errorEvidence` reach the
 * activity log.
 */
export function reportGitClientOperationDiagnostic(
  message: string,
  gitClientOperation: ClientDiagnosticGitClientOperation,
  options?: GitClientOperationDiagnosticOptions,
): void {
  reportClientDiagnostic(message, {
    kind: "other",
    gitClientOperation,
    ...(options?.correlationId === undefined ? {} : { correlationId: options.correlationId }),
    ...(options?.errorKind === undefined ? {} : { errorKind: options.errorKind }),
    ...(options?.errorEvidence === undefined ? {} : { errorEvidence: options.errorEvidence }),
  });
}

/**
 * Reports a manual retry's attempt the moment it starts, minting no evidence beyond which read and
 * a correlation id the caller has already minted (`newClientCorrelationId()`). Its settlement —
 * recovered, failed or superseded — reuses the SAME id, so the pair joins on one timeline even when
 * a newer automatic read supersedes the retry before it settles (PR #3625 review).
 */
export function reportGitClientRetryAttempt(
  message: string,
  operation: ClientGitRetryOperation,
  correlationId: string,
): void {
  reportClientDiagnostic(message, { gitRetryAttemptReport: { operation, correlationId } });
}

/** How one manual retry of a read ended: an answer, no usable answer, or replaced by a newer read. */
export interface GitReadRetryReport {
  readonly correlationId: string;
  readonly recovered: () => void;
  /** `error` is the rejection; an answer that only says "unavailable" passes its `reason`. */
  readonly failed: (error?: unknown, reason?: string) => void;
  readonly superseded: () => void;
}

function readFailure(
  error: unknown,
): Pick<GitClientOperationDiagnosticOptions, "errorKind" | "errorEvidence"> {
  if (error === undefined) return { errorKind: "unavailable" };
  return { errorKind: bffRequestErrorKind(error), errorEvidence: clientErrorEvidence(error) };
}

// The closed reason an unavailable answer carries, never trusted onto the wire unchecked. A
// timeout keeps the coarse process class: the correlated git.process.failed line has the deadline.
function closedReason(reason: string | undefined): GitWireUnavailableReason | undefined {
  if (reason === "timeout") return "git-error";
  return isGitWireUnavailableReason(reason) ? reason : undefined;
}

/** Automatic reads have no retry lifecycle. Report only the failed request, with no repository data. */
export function reportAutomaticReadFailure(
  operation: ClientGitRetryOperation,
  correlationId: string | undefined,
  error?: unknown,
): void {
  reportClientDiagnostic(`git-client: automatic ${operation} failed`, {
    kind: "other",
    correlationId,
    ...readFailure(error),
  });
}

/** Records a manual retry as it starts and hands back how to record its one end. */
export function beginGitReadRetry(operation: ClientGitRetryOperation): GitReadRetryReport {
  const correlationId = newClientCorrelationId();
  reportGitClientRetryAttempt(
    `git-client: manual ${operation} retry-attempt`,
    operation,
    correlationId,
  );
  const settle = (
    outcome: "retry-recovered" | "retry-failed" | "retry-superseded",
    error?: unknown,
    reason?: GitWireUnavailableReason,
  ): void => {
    reportGitClientOperationDiagnostic(
      `git-client: manual ${operation} ${outcome}`,
      { operation, outcome, ...(reason === undefined ? {} : { reason }) },
      {
        correlationId,
        ...(outcome === "retry-failed" ? readFailure(error) : {}),
      },
    );
  };
  return {
    correlationId,
    recovered: () => settle("retry-recovered"),
    failed: (error, reason) => settle("retry-failed", error, closedReason(reason)),
    superseded: () => settle("retry-superseded"),
  };
}

/** Ends a retry, if there was one, with what its read answered. */
export function settleGitReadRetry(
  retried: GitReadRetryReport | null | undefined,
  answer: { readonly available?: boolean; readonly reason?: string | undefined } | null,
  error?: unknown,
): void {
  if (answer?.available === false) retried?.failed(undefined, answer.reason);
  else if (answer === null) retried?.failed(error);
  else retried?.recovered();
}
