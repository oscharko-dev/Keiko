// Activity-log evidence for the git process boundary (AGENTS.md §8 Rule 1).
//
// ORIGIN: the #3348 audit hardened `keiko-git`'s spawn-boundary preflight with new `--ext-diff`/
// `--textconv` and `-c <denied key>` rejections. Those reuse the same `GitProcessResult` shape as
// the pre-existing `--upload-pack`/`--receive-pack`/`--exec` refusal — which, it turned out, no
// consumer had ever logged. The preflight was doing its job and saying so to nobody. This module
// is the separately-scoped follow-up that closes the reporting half, for that refusal and for
// every other git outcome on the same boundary.
//
// WHAT WAS MISSING
//
// Every read-only git route (`/api/git/status`, `/diff`, `/diff/structured`, `/blame`,
// `/branches`, and the repository summary/remotes/history reads) answers a failed `git` run with a
// redacted, content-free HTTP body — by design, so a caller cannot use the route as an oracle. The
// consequence was that NOTHING about the failure reached `<stateDir>/logs/server.log`: not an
// ordinary "not a git repository", not `git` missing from PATH, and not the spawn-boundary
// SECURITY refusal (`refused git option: …`, exit 128) that `keiko-git`'s preflight raises when an
// invocation carries `--upload-pack`/`--receive-pack`/`--exec`, `--ext-diff`/`--textconv`, or a
// `-c`/`--config-env` override of a denied config key. An operator handed such a log could see the
// route was called and that it returned 200-with-unavailable, and could not tell which of those
// happened — so the defect could not be reconstructed from the log alone, which is exactly what
// ADR-0173 makes the log's contract.
//
// WHY THE OBSERVATION SITS ON THE RUNNER, NOT ON EACH ROUTE
//
// The routes reach the runner from several places — six direct `options.runner(...)` calls in
// `gitRoutes.ts`, one shared `runGit()` helper in `gitRepositoryReads.ts`, and the runner handed to
// `resolveGitMembership()` inside `keiko-git`. That last one decides "not a repository", the single
// most common failure of all, and it never passes through a route handler's own body: a per-route
// instrumentation would have missed it entirely. Wrapping the runner fixes the whole class at the
// layer that owns the process outcome (AGENTS.md §7) — a route added tomorrow that runs git through
// the normalized options is observed without its author doing anything, and no call site can
// forget.
//
// WHY ONLY FAILURES
//
// `server.ts` already writes one `http`/`request` line per request, carrying the same
// `correlationId`, so a SUCCESSFUL route read is already reconstructible: the request line names
// the route and its status, and the git commands a given route runs are fixed. What that line
// cannot carry is WHY a git read came back unavailable, because the route deliberately does not
// put it in the response. That is the gap these lines close, and emitting a line per successful
// `git` spawn on top of it would multiply the log volume of a UI that polls status without adding
// a fact an operator does not already have.

import {
  classifyGitFailure,
  classifyGitRemoteFailure,
  gitSubcommand,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
  type GitRefusalClass,
} from "@oscharko-dev/keiko-git";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
  type ActivityLogFieldContract,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import { correlationIdOrUnknown } from "./correlation.js";
import { startLogTimer, type ServerLogLevel, type ServerLogSink } from "./observability/index.js";

// `gitSubcommand` returns `undefined` for an argv with no subcommand token, and for a token whose
// shape is not a plausible subcommand name (its guard is what keeps this field body-free). Both
// are reported as this literal rather than omitted, so an operator grepping the field never has to
// tell "the key is missing" from "the command had no subcommand".
const UNNAMED_SUBCOMMAND = "unknown";

/**
 * `errorKind` per refusal class. Distinct from every `GitFailureReason` on purpose: a refused
 * invocation never reached its requested `git` command, so the shared failure classifier reports the argv
 * refusals as the generic `git-error` and the untrusted-executable refusal as the same
 * `git-missing` a machine without git produces — in both cases making Keiko's own security
 * decision indistinguishable from an ordinary environment problem.
 *
 * A `Record` over the union rather than a chain of `if`s, so a class added to `GitRefusalClass`
 * is a COMPILE error here and cannot silently inherit another class's kind.
 */
const REFUSAL_ERROR_KIND: Readonly<Record<GitRefusalClass, string>> = {
  "remote-command-option": "git-option-refused",
  "diff-enabling-flag": "git-option-refused",
  "config-override": "git-option-refused",
  "untrusted-executable": "git-executable-untrusted",
  "credential-discovery-unavailable": "credential-discovery-unavailable",
  "transport-unavailable": "transport-unavailable",
  "repository-transport-setting": "repository-transport-setting",
};

/** `errorKind` for a run the bounded caller cancelled — also not a git failure. */
const CANCELLED_ERROR_KIND = "git-cancelled";

/** `errorKind` for a run Keiko's wall-clock budget stopped. */
const TIMEOUT_ERROR_KIND = "timeout";

/** `errorKind` for a run Keiko's byte cap cut. Not a git failure either — Keiko stopped reading. */
const TRUNCATED_ERROR_KIND = "output-truncated";

const GIT_PROCESS_OUTCOME_FIELD_CONTRACTS = {
  subcommand: {
    type: "string",
    dataClass: "safe-platform-class",
    required: true,
    maxLength: 64,
  },
  endedBy: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: ["not-started", "exit", "signal", "unknown"],
  },
  exitCode: { type: "integer", dataClass: "count", required: false },
  signal: { type: "string", dataClass: "safe-platform-class", required: false, maxLength: 16 },
  truncated: { type: "boolean", dataClass: "closed-enum", required: true },
  timedOut: { type: "boolean", dataClass: "closed-enum", required: true },
  aborted: { type: "boolean", dataClass: "closed-enum", required: true },
  // The read's whole deadline was spent before this command; it never started (#4795).
  readDeadlineSpent: { type: "boolean", dataClass: "closed-enum", required: false },
  credentialHelperSource: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["host-config", "none", "unavailable"],
  },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const GIT_PROCESS_FAILURE_FIELD_CONTRACTS = {
  failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  completeness: { type: "string", dataClass: "completeness-state", required: true },
  loss: { type: "string", dataClass: "loss-state", required: true },
} as const satisfies Readonly<Record<string, ActivityLogFieldContract>>;

const GIT_PROCESS_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.process.refused",
  category: "security",
  owner: "keiko-server",
  emitter: "gitProcessActivity.logGitProcessOutcome.refused",
  fields: {
    ...GIT_PROCESS_OUTCOME_FIELD_CONTRACTS,
    refusal: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "remote-command-option",
        "diff-enabling-flag",
        "config-override",
        "untrusted-executable",
        "credential-discovery-unavailable",
        "transport-unavailable",
        "repository-transport-setting",
      ],
    },
    ...GIT_PROCESS_FAILURE_FIELD_CONTRACTS,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-process-refusal"],
  proofIds: ["git.process.refused.line"],
  releaseImpact: "patch",
});

const GIT_PROCESS_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.process.failed",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitProcessActivity.logGitProcessOutcome.failed",
  fields: {
    ...GIT_PROCESS_OUTCOME_FIELD_CONTRACTS,
    ...GIT_PROCESS_FAILURE_FIELD_CONTRACTS,
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-process-failure"],
  proofIds: ["git.process.failed.line"],
  releaseImpact: "patch",
});

// Subcommands that talk to a remote. Their failures belong to a taxonomy `classifyGitFailure`
// cannot express — authentication, permission, untrusted host key, missing repository, unreachable
// host — and it would fold every one of them into the generic `git-error`. Since the raw output is
// deliberately absent from the log, that would leave an operator with no way to tell a wrong
// credential from a down network on the one surface where the difference decides what to do next.
const REMOTE_FACING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "clone",
  "fetch",
  "pull",
  "push",
  "ls-remote",
]);

// Precedence, and it is load-bearing. `classifyGitRemoteFailure` (keiko-git's classify.ts) documents
// the same ordering and the incident behind it: `truncated` and the exit code are set
// INDEPENDENTLY, so a run the cap cut while git was already finishing closes with exit 0, and
// ranking success first reported it as a clean run over output that was never fully read (#2869).
// The deadline outranks the cap for the same reason it does there, and the caller's own
// cancellation outranks both because it is the first cause.
//
// The cap is checked on `truncated`, NOT on `exitCode === 0`: the ordinary byte-cap stop kills a
// still-running child, so it lands with `exitCode: null` and a signal, and only the rarer race
// closes with 0. Testing the exit code caught the race and let the common case fall through to
// `git-error` while `extra.truncated` said otherwise — the line contradicting itself.
function gitFailureErrorKind(
  result: GitProcessResult,
  subcommand: string,
  classifyFailure: ((result: GitProcessResult) => string | undefined) | undefined,
): string {
  if (result.refusal !== undefined) return REFUSAL_ERROR_KIND[result.refusal];
  // Exit 127 first, matching `classifyGitFailure` and `classifyGitRemoteFailure`, which both rank
  // it above every Keiko-side stop. The runner's `child.on("error")` handler builds its 127 result
  // from the LIVE abort/timeout flags, so a caller disconnecting while the OS fails to launch git
  // produces `{exitCode: 127, aborted: true}`. Ranking the abort first reported that as a routine
  // `info` cancellation while the very same request's HTTP body said `git-missing` — the log and
  // the response disagreeing about the same event.
  if (result.exitCode === 127) return classifyGitFailure(result);
  if (result.aborted === true) return CANCELLED_ERROR_KIND;
  if (result.timedOut === true) return TIMEOUT_ERROR_KIND;
  if (result.truncated) return TRUNCATED_ERROR_KIND;
  // A call site's own override, checked before the generic remote taxonomy: a caller that already
  // classifies its own stderr into a finer outcome (a non-fast-forward pull, a dirty worktree) has
  // exactly the knowledge `classifyGitRemoteFailure` cannot — those are Keiko-side vocabulary
  // decisions, not remote-facing phrases. Deferring to `undefined` keeps every existing call site,
  // which does not set this, on the shared classifier unchanged.
  const override = classifyFailure?.(result);
  if (override !== undefined) return override;
  return REMOTE_FACING_SUBCOMMANDS.has(subcommand)
    ? classifyGitRemoteFailure(result)
    : classifyGitFailure(result);
}

// A cancelled run is the caller hanging up (a UI that abandoned a diff it no longer needs), not a
// fault: recorded, but never at a level that makes routine navigation look like an incident. Every
// other non-zero outcome is a real read failure an operator may have to act on.
// Mirrors `gitFailureErrorKind`'s precedence exactly: exit 127 first. The runner's spawn-error
// branch copies the LIVE abort flag into a synthesised `{ exitCode: 127, aborted: true }`, so a
// caller disconnecting while the OS fails to launch git is a `git-missing` kind at `info` if this
// checked `aborted` first — dropped entirely under `KEIKO_LOG_LEVEL=warn`, the threshold an
// operator investigating a launch failure would actually run at. Kind and level must agree about
// which cause won, or the level can silence the very line the kind correctly named.
//
// Asking whether a folder is a repository is routine: a folder without Git is a supported workspace
// (#4271), so that answer is recorded at `info`. Any other command meeting no repository still warns.
function gitFailureLevel(
  result: GitProcessResult,
  subcommand: string,
  failureKind: string,
): ServerLogLevel {
  if (result.exitCode === 127) return "warn";
  if (subcommand === "rev-parse" && failureKind === "not-a-repository") return "info";
  return result.aborted === true ? "info" : "warn";
}

const CLOSED_GIT_ERROR_KINDS: Readonly<Record<string, ActivityLogErrorKind>> = {
  [TIMEOUT_ERROR_KIND]: "timeout",
  [CANCELLED_ERROR_KIND]: "cancelled",
  "auth-failed": "permission-denied",
  "permission-denied": "permission-denied",
  "unsafe-repository": "unsafe-target",
  "git-executable-untrusted": "unsafe-target",
  "git-option-refused": "authority-denied",
  "credential-discovery-unavailable": "unavailable",
  "transport-unavailable": "unavailable",
  [TRUNCATED_ERROR_KIND]: "unavailable",
  "git-missing": "unavailable",
  "not-a-repository": "unavailable",
  "remote-unavailable": "unavailable",
  "untrusted-host-key": "unavailable",
  "certificate-not-trusted": "unavailable",
  "repository-not-found": "unavailable",
};

function closedGitErrorKind(errorKind: string): ActivityLogErrorKind {
  return CLOSED_GIT_ERROR_KINDS[errorKind] ?? "internal";
}

const GIT_FAILURE_KIND = /^[A-Za-z0-9._-]{1,64}$/u;

function boundedGitFailureKind(errorKind: string): string {
  return GIT_FAILURE_KIND.test(errorKind) ? errorKind : "unknown";
}

// How the child process ended. A child either exits with a code or is killed by a signal, so
// `exitCode` and `signal` are mutually exclusive and one of them is ALWAYS null — which matters
// here because `redactLogFields` drops a null field outright (`redactLogValue` in
// `log-redaction.ts`). Emitting the raw pair therefore loses one of the two on every single line,
// and a missing key cannot be told apart from a producer that never writes one. This discriminator
// is always present, so each value field can be omitted when it is not the one carrying the answer
// and its absence still means something exact. `unknown` is unreachable through the real runner
// (every settle path sets one or the other) and exists so a fake that sets neither is reported
// honestly rather than mislabelled as a clean exit.
function gitTermination(result: GitProcessResult): "not-started" | "exit" | "signal" | "unknown" {
  // A refused invocation never launched a child: keiko-git synthesises exit 128 so existing
  // consumers keep the shape they always had, but reporting that as `endedBy: "exit"` would state
  // that a process ran and exited, which is the opposite of what happened.
  if (result.refusal !== undefined || result.readDeadlineSpent === true) return "not-started";
  if (result.exitCode !== null) return "exit";
  return result.signal === null ? "unknown" : "signal";
}

// Every field here is a count, a flag, a closed-vocabulary token or an exit status. `stdout` and
// `stderr` are deliberately absent and must stay absent: git writes repository paths, config
// values, branch names and remote URLs to both, and `refusal`'s own raw token carries a
// caller-chosen segment for the config-override family (see `GitRefusalClass` in keiko-git). The
// CLASS is the body-free half of that fact, which is why keiko-git reports it structurally.
interface GitOutcomeFields {
  readonly subcommand: string;
  readonly endedBy: "not-started" | "exit" | "signal" | "unknown";
  readonly exitCode?: number;
  readonly signal?: NodeJS.Signals;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly readDeadlineSpent?: true;
  readonly credentialHelperSource?: NonNullable<GitProcessResult["credentialHelperSource"]>;
}

function gitOutcomeFields(subcommand: string, result: GitProcessResult): GitOutcomeFields {
  return {
    subcommand,
    endedBy: gitTermination(result),
    ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
    // Which signal ended the child, when one did. Separates the runner's own SIGTERM timeout kill
    // from the SIGKILL escalation that follows an unresponsive git, and both from a crash — three
    // outcomes `timedOut`/`aborted` alone cannot tell apart.
    ...(result.signal === null ? {} : { signal: result.signal }),
    truncated: result.truncated,
    timedOut: result.timedOut === true,
    aborted: result.aborted === true,
    ...(result.readDeadlineSpent === true ? { readDeadlineSpent: true } : {}),
    ...(result.credentialHelperSource === undefined
      ? {}
      : {
          credentialHelperSource: result.credentialHelperSource,
        }),
  };
}

// True when a TRUNCATED result's termination is fully explained by Keiko's own byte cap — the
// ordinary case (the runner's SIGTERM/SIGKILL escalation actually ended the process, so it closes
// via a signal with `exitCode: null`) or the rarer race where `git` had already finished writing
// everything and exited 0 right as the cap tripped (see the comment on `isSuccessfulGitOutcome`
// below). `timedOut`/`aborted` are excluded here even though the runner sets `truncated` for both
// of those too, because those are Keiko's OTHER two stops, not the byte cap; every caller of this
// predicate ranks them itself.
//
// `exitCode` and `signal` are mutually exclusive on every real result (Node's `child_process`
// contract: a process either calls `exit()` itself or is torn down by a signal, never both), and
// the only thing that ever signals this runner's child is its own cap/timeout/abort escalation in
// `terminateWithEscalation` (keiko-git's `runner.ts`) — so a NON-null, non-zero `exitCode` can only
// mean `git` chose that exit status itself. A `cat-file` that streams past the byte cap and THEN
// fails on its own (a corrupt or unreadable object closing at exit 128, say) must never be read as
// the cap's own successful stop merely because the run also crossed the cap on the way there — the
// P1 this predicate exists to close: `isSuccessfulGitOutcome` used to return `true` from `truncated`
// alone, so a genuine git failure produced no `git.process.failed` line and a caller reading a
// bounded prefix on purpose (`gitChangeSnapshotReader.ts`'s `allowTruncation`) could consume the
// failed partial output as if it were a deliberate prefix (#3557).
export function isCapTerminatedTruncation(result: GitProcessResult): boolean {
  if (!result.truncated || result.timedOut === true || result.aborted === true) return false;
  return result.exitCode === null || result.exitCode === 0;
}

/**
 * Whether git's error output holds nothing but notices that do not change its answer. Git writes
 * those with the `warning: ` prefix (a directory it could not open; a line ending it will convert,
 * where the read did not turn that notice off) and still exits 0, and Keiko's Git runs pin
 * `LC_ALL=C`, so the prefix is always English. A run the byte cap ended is a bounded read only then:
 * an `error:` or `fatal:` line, a hint or anything unprefixed is a failure git was reporting when the
 * cap cut it.
 */
export function stderrHoldsOnlyGitWarnings(stderr: string): boolean {
  return stderr.split(/\r?\n/u).every((line) => line.length === 0 || line.startsWith("warning: "));
}

// NOT a bare `exitCode === 0`. Two things make that wrong:
//
//   * Keiko's byte cap sets `truncated` and terminates the child independently of the exit status,
//     so a read cut off while git was already finishing closes with 0 — a DEGRADED read the route
//     reports to its caller as `truncated: true`. `classifyGitRemoteFailure` was hardened against
//     that exact shape after it made the sync executor call such a run "succeeded" (#2869).
//   * Some call sites treat a non-zero status as their normal successful outcome. `git diff
//     --no-index` exits 1 to mean "the files differ" and the route normalizes it to 0; `git log`
//     on a repository with no commits exits non-zero for an empty history. Reporting those as
//     failures would put a `warn` line under every healthy untracked-file diff and make the log
//     contradict the response it exists to explain. Only the call site knows this, so it says so
//     through `expectedExitCodes` rather than the observer guessing.
//
// A call site that reads a bounded prefix on purpose says so through `expectedTruncation`: for it,
// hitting the byte cap is the success — PROVIDED the byte cap is actually what the run ended on
// (`isCapTerminatedTruncation` above). A timeout or an abort also sets `truncated` and stays a
// failure there too, and so does `git` failing on its own after streaming past the cap: that is a
// real git failure, not a degraded-but-successful bounded read, however much output it produced.
function isSuccessfulGitOutcome(
  result: GitProcessResult,
  expectations: GitOutcomeExpectations,
): boolean {
  if (result.truncated) {
    return expectations.expectedTruncation === true && isCapTerminatedTruncation(result);
  }
  if (result.exitCode === 0) return true;
  return (
    result.exitCode !== null && (expectations.expectedExitCodes?.includes(result.exitCode) ?? false)
  );
}

/** What only the call site knows about its own outcomes; see `GitProcessOptions`. */
export type GitOutcomeExpectations = Pick<
  GitProcessOptions,
  "expectedExitCodes" | "expectedTruncation" | "classifyFailure"
>;

/**
 * Writes at most one body-free line for one finished git invocation. A successful run emits
 * nothing (see the header). Two distinct `op`s rather than one with an outcome field, because the
 * refusal is a different KIND of event — a Keiko policy decision on the `security` category, not a
 * repository read that failed on `diagnostic` — and an operator greps one without the other.
 */
export function logGitProcessOutcome(
  log: ServerLogSink,
  correlationId: string | undefined,
  args: readonly string[],
  result: GitProcessResult,
  durationMs: number,
  expectations: GitOutcomeExpectations = {},
): void {
  if (isSuccessfulGitOutcome(result, expectations)) return;
  const id = correlationIdOrUnknown(correlationId);
  const subcommand = gitSubcommand(args) ?? UNNAMED_SUBCOMMAND;
  const fields = gitOutcomeFields(subcommand, result);
  const failureKind = boundedGitFailureKind(
    gitFailureErrorKind(result, subcommand, expectations.classifyFailure),
  );
  if (result.refusal !== undefined) {
    writeGitRefusal(log, id, durationMs, fields, failureKind, result.refusal);
    return;
  }
  writeGitFailure(log, id, durationMs, fields, failureKind, result);
}

function writeGitRefusal(
  log: ServerLogSink,
  correlationId: string,
  durationMs: number,
  fields: ReturnType<typeof gitOutcomeFields>,
  failureKind: string,
  refusal: NonNullable<GitProcessResult["refusal"]>,
): void {
  log.write(
    activityLogEvent(
      GIT_PROCESS_REFUSED_OPERATION,
      {
        level: "error",
        correlationId,
        errorKind: closedGitErrorKind(failureKind),
        durationMs,
      },
      {
        ...fields,
        refusal,
        failureKind,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

function writeGitFailure(
  log: ServerLogSink,
  correlationId: string,
  durationMs: number,
  fields: ReturnType<typeof gitOutcomeFields>,
  failureKind: string,
  result: GitProcessResult,
): void {
  log.write(
    activityLogEvent(
      GIT_PROCESS_FAILED_OPERATION,
      {
        level: gitFailureLevel(result, fields.subcommand, failureKind),
        correlationId,
        errorKind: closedGitErrorKind(failureKind),
        durationMs,
      },
      { ...fields, failureKind, completeness: "complete", loss: "none" },
    ),
  );
}

/**
 * Wraps a {@link GitProcessRunner} so every invocation through it reports its own failure. The
 * wrapper is transparent for the RESULT: it returns exactly what the underlying runner resolved.
 *
 * It does NOT catch around `log.write`, and that is deliberate. The production sink
 * (`processServerLogSink()`) routes into `getServerLogger().log`, which already catches a sink
 * failure, a throwing thunk and a hostile field getter, keeps the request alive, and reports the
 * breakage on stderr through `reportServerLogFailure` — an independent channel, because a logging
 * failure recorded only through the broken log is a failure nobody ever sees. A second catch here
 * could not reach that channel, so it would convert a diagnosable broken sink into a silent one
 * (AGENTS.md §7). What this function relies on is therefore the sink CONTRACT — `write` does not
 * throw — upheld by the only implementation production ever passes it.
 *
 * A THROWN error is re-thrown untouched and NOT logged here: the runner's contract is to resolve
 * with a `GitProcessResult` for every process outcome (spawn failure included, as exit 127), so a
 * throw is a defect in the runner itself rather than a git outcome, and it surfaces through the
 * route's existing `emitServerDiagnostic` path with the same correlation id.
 */
export function observedGitRunner(
  runner: GitProcessRunner,
  log: ServerLogSink,
  correlationId: string | undefined,
): GitProcessRunner {
  return async (args, options: GitProcessOptions): Promise<GitProcessResult> => {
    // `startLogTimer` reads `performance.now()`. Subtracting two `Date.now()` samples across a
    // system-clock adjustment can emit a negative or wildly inflated `durationMs` and corrupt the
    // very reconstruction evidence this line exists to provide.
    const elapsed = startLogTimer();
    const result = await runner(args, options);
    logGitProcessOutcome(log, correlationId, args, result, elapsed(), options);
    return result;
  };
}
