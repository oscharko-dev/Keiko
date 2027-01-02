// Shared process-level types for the single hardened git spawn path. These are runtime-layer
// types (not wire contracts): server routes, tool adapters, and workspace detection all execute
// git through this one interface so byte caps, timeouts, and error mapping behave identically.

/**
 * Why the single spawn boundary refused the requested Git command before starting it.
 * Admission may first run a bounded host-configuration probe.
 *
 * This union is the body-free half of that fact: it names WHICH preflight fired and nothing about
 * the value that tripped it. The RAW token in the result's `stderr` is not — for the
 * config-override family its middle segment is caller-chosen (`-c alias.<name>`, `-c pager.<cmd>`,
 * `-c diff.<driver>.textconv`) — so the token must never reach an activity log, an evidence
 * manifest, or a diagnostic, and this class always may.
 *
 * Produced here, at the layer that owns the decision, so no consumer has to parse `stderr` to
 * learn it — a consumer-side string match would drift from the refusal message the moment either
 * side moved, and would re-derive a classification this module already computed.
 */
export type GitRefusalClass =
  /** `--upload-pack` / `--receive-pack` / `--exec`: makes a remote-facing subcommand run a local command. */
  | "remote-command-option"
  /** `--ext-diff` / `--textconv`: re-enables the external diff/textconv helpers the runner neutralizes. */
  | "diff-enabling-flag"
  /** `-c` / `--config-env` overriding a denied config key (`diff.external`, `core.pager`, …). */
  | "config-override"
  /** Host credential configuration could not be read completely; the remote command never ran. */
  | "credential-discovery-unavailable"
  | "transport-unavailable"
  /** The repository's configuration decides certificates, proxy or login; no transfer started. */
  | "repository-transport-setting"
  /**
   * A `git` on PATH that resolves to a location this process must not trust — workspace-contained,
   * or group/world-writable (KEIKO-0263's planted-binary indicator). Not an argv refusal, but the
   * same KIND of fact and the reason this union is named for the refusal rather than for the
   * option: the spawn boundary declined, no process ran.
   *
   * It is a member here because without one, the only signal separating "someone planted a git on
   * PATH" from "git is not installed" was the `stderr` text — and `stderr` is not body-free, so it
   * can never reach an activity log. Both cases exit 127 and both classify as `git-missing`, so a
   * consumer reading only the classification cannot tell the security event from the mundane one.
   */
  | "untrusted-executable";

export interface GitProcessResult {
  readonly privateFailure?: import("./classify.js").GitRemoteFailureReason | undefined;
  readonly machineCheckoutFailed?: true | undefined;
  readonly transportSource?: import("./machine-transport.js").GitTransportSource | undefined;
  /** Content-free provenance only; helper definitions and credential values never enter evidence. */
  readonly credentialHelperSource?: "host-config" | "none" | "unavailable" | undefined;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Output was cut at the byte cap OR the run was cut by the timeout (see `timedOut`). */
  readonly truncated: boolean;
  /**
   * The run exceeded its wall-clock budget and was killed. Implies `truncated`. Optional so that
   * result literals predating this field (fake runners in tests) stay valid; the real runner
   * always sets it.
   */
  readonly timedOut?: boolean | undefined;
  /**
   * The bounded caller aborted the run via the abortSignal. Also implies `truncated` at the
   * runner (the child is killed to keep the caller unblocked), so `truncated`/`timedOut` alone
   * cannot distinguish an aborted run from a byte-cap cut. Optional for the same reason as
   * `timedOut`; the real runner always sets it.
   */
  readonly aborted?: boolean | undefined;
  /**
   * Set when the requested invocation did not run: argv preflight (`exitCode` 128), executable
   * trust (`exitCode` 127), or credential admission after a bounded configuration probe. Optional for the
   * same reason as `timedOut`/`aborted` above — result literals in fake runners stay valid — and
   * absent on every result of the requested real `git` command, so `refusal !== undefined` is the
   * exact test for "Keiko itself refused this", never a stderr match.
   */
  readonly refusal?: GitRefusalClass | undefined;
  /**
   * Set when the caller's whole-read deadline was already spent before this invocation: the
   * command never started and the result is the deadline's own (`timedOut`, no output) (#4795).
   */
  readonly readDeadlineSpent?: boolean | undefined;
  /** A connected checkout neutralized this many configured filter drivers (body-free count). */
  readonly skippedFilterDrivers?: number | undefined;
}

export interface GitProcessOptions {
  readonly checkoutRemote?: string | undefined;
  readonly transport?: import("./machine-transport.js").MachineGitTransport | undefined;
  /** A reviewed address may be hidden behind a one-shot private alias. */
  readonly transportTarget?: import("./machine-transport.js").GitTransportTarget | undefined;
  readonly cwd: string;
  readonly maxBytes: number;
  /**
   * Wall-clock bound of the whole run. Ignored when `stallTimeoutMs` is set: that run is bounded
   * only by its silence, so healthy long work (a large clone) is never ended by a total timer.
   */
  readonly timeoutMs: number;
  /**
   * Ends the run when git writes nothing on stdout or stderr for this long. Every chunk re-arms the
   * bound. A caller that streams progress (`git clone --progress`) uses it in place of a total
   * timeout; the run settles as `timedOut`, exactly like the wall-clock bound.
   */
  readonly stallTimeoutMs?: number | undefined;
  /**
   * Receives every decoded chunk git writes, as it arrives (a progress line is a carriage-return
   * terminated update, not a line). The runner still captures the output under `maxBytes`. The text
   * is git's own output, so a consumer must project it to body-free facts before logging it.
   */
  readonly onOutput?: ((text: string) => void) | undefined;
  /**
   * Told, without any sign-in part, where a transfer really connects when a rewrite of the person's
   * Git configuration leads away from the stored address.
   */
  readonly onRedirect?: ((address: string) => void) | undefined;
  /** Cancels an admitted process when the originating bounded request disconnects. */
  readonly abortSignal?: AbortSignal | undefined;
  /**
   * Apply GitHub's native credential reset to this network command. An empty list protects the
   * hosted origins; null means that configured origin metadata was unavailable and no command may run.
   */
  readonly githubCredentialWebUrls?: readonly string[] | null | undefined;
  /** Skip account helpers for a known GitHub destination without an available native grant. */
  readonly withoutCredentialHelpers?: boolean | undefined;
  /** Rechecks server-owned authority after credential discovery, before the network process. */
  readonly beforeNetworkDispatch?: (() => boolean) | undefined;
  /**
   * Non-zero exit codes THIS call site treats as a successful domain outcome, so an observer must
   * not report them as failures. `git diff --no-index` exits 1 to mean "the files differ" — the
   * whole point of that call — and `git log` in a repository with no commits exits non-zero for an
   * empty history. Both are normalized to a successful route response, so without this a healthy
   * untracked-file diff would write a `warn` line claiming a git command failed, and the log would
   * contradict the very response it is supposed to explain.
   *
   * The runner itself does not read this: it changes no process behaviour and no result field. It
   * travels with the invocation because "is exit 1 a failure here?" is knowledge only the caller
   * has, and it must reach the observation layer without every call site re-implementing logging.
   */
  readonly expectedExitCodes?: readonly number[] | undefined;
  /**
   * This call site reads a bounded prefix on purpose, so reaching `maxBytes` is its successful
   * outcome and an observer must not report it as a failure. The motivating case is the binary
   * check in `gitChangeSnapshotBinary.ts`: `git cat-file blob` capped at git's own 8,000-byte
   * binary-sniff prefix, which nearly every ordinary source file exceeds, so one snapshot of a real
   * diff logged hundreds of `git.process.failed` lines for reads that all succeeded.
   *
   * That success reading applies only when the byte cap is actually what the run ended on — an
   * `exitCode: null` signal kill (the runner's own SIGTERM/SIGKILL escalation), or the rarer race
   * where `git` had already exited 0 right as the cap tripped. A run that streamed past the cap and
   * THEN failed on its own, with a real nonzero exit `git` chose independently (a corrupt or
   * unreadable object, say), is a genuine failure and must be reported as one even though
   * `truncated` is also set — see `isCapTerminatedTruncation` in keiko-server's
   * `gitProcessActivity.ts`, the observer-side half of this contract (#3557).
   *
   * The runner does not read this or change any process behaviour because of it, the same contract
   * as `expectedExitCodes`. It covers only the byte cap: a timeout or an abort also leaves
   * `truncated` set, and those are still reported.
   */
  readonly expectedTruncation?: boolean | undefined;
  /**
   * A call-site override for `errorKind` classification when a caller already owns a more precise
   * taxonomy than the generic one an observer would pick. `gitDelivery/syncExecution.ts` is the
   * motivating case: it classifies a failed pull's `stderr` into `not-fast-forward` /
   * `dirty-worktree` / `no-upstream` / `detached-head` for its own response and evidence, but the
   * activity-log observer has no route to that knowledge and would otherwise report the generic
   * remote-failure kind — leaving the log unable to name the SAME outcome the response and
   * evidence already do. Returning `undefined` defers to the observer's own classification; this
   * is an ADDITIVE override, never a way to suppress a line.
   *
   * The runner does not read this or change any process behaviour because of it — same contract
   * as `expectedExitCodes`.
   */
  readonly classifyFailure?: ((result: GitProcessResult) => string | undefined) | undefined;
}

export type GitProcessRunner = (
  args: readonly string[],
  options: GitProcessOptions,
) => Promise<GitProcessResult>;
