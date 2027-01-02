import {
  makeTempDirectory,
  lendTempDirectories,
  forgetTempDirectory,
  redact,
  redactCredentialShapes,
  environmentVariableValue,
  windowsCreationUnavailable,
  WindowsSystemBinaryMissingError,
  WindowsSystemDirectoryError,
} from "@oscharko-dev/keiko-security";
// Command execution — the spawn boundary. Deny-by-default allowlist is checked BEFORE any
// spawn; the child runs with a clean name-allowlisted env, no shell, and a resolved-in-workspace
// cwd. Timeout and abort both kill the process group (SIGTERM→SIGKILL after the grace period).
// stdout/stderr are byte-capped and redacted before they leave this layer (ADR-0006 D3/D5).
//
// node:child_process is imported ONLY for the default SpawnFn adapter; all decision logic lives
// in sandbox.ts (pure). Tests inject a fake SpawnFn for the allowlist/timeout/cancel paths and a
// real `node`-spawn for the env-isolation / no-shell / real-cancellation integration cases.

import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { accessSync, constants, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { delimiter, dirname, join, resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import { Readable, Writable } from "node:stream";
import type {
  CommandTerminationEvidence,
  CommandTerminationReason,
  WindowsStepDrive,
  SandboxBackend,
  WindowsStepSupervisor,
  PreparedWindowsStepSupervisorCopy,
  WindowsTreeKillDisposition,
  WindowsTreeKillResult,
} from "@oscharko-dev/keiko-contracts";
import {
  attestDarwinGitExecutable,
  executionRootSeatbeltEnvironment,
  planIsolatedRun,
  probeBackends,
  resolveLocalDockerEndpoint,
  LocalDockerEndpointUnavailableError,
  selectEnforcingBackend,
  type BackendAvailability,
  type DescendantSweep,
  type IsolatedRunPlan,
} from "@oscharko-dev/keiko-sandbox";
import {
  boundWorkspaceFs,
  containedRealPathInfo,
  isDenied,
  isWithinWorkspace,
  PathDeniedError,
  resolveWithinWorkspace,
  type WorkspaceFs,
  type WorkspaceInfo,
} from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  CommandCancelledError,
  CommandCapacityError,
  CommandDeniedError,
  CommandTimeoutError,
  ExecutableNotFoundError,
} from "./errors.js";
import {
  buildChildEnv,
  collectCredentialEnvValues,
  collectCredentialLikeEnvValues,
  collectSensitiveEnvValues,
  isCommandAllowed,
} from "./sandbox.js";
import type { CommandResult, CommandRule, SandboxAttestation, SandboxPolicy } from "./types.js";
import {
  feedPemScan,
  newPemScan,
  withholdOpenKeyHead,
  withholdOpenKeyTail,
  type PemScan,
} from "./pem-boundary-scan.js";
import {
  buildWindowsShellInvocation,
  planWindowsShellInvocation,
  resolveSystemBinaryPath,
} from "./windows-shell.js";
import {
  STEP_PROTECTION,
  STEP_UNAVAILABLE,
  windowsStepFrames,
  windowsStepLaunch,
  windowsStepRefusal,
  windowsStepTerminateFrame,
  WindowsStepResponses,
  type WindowsStepLaunch,
  WindowsStepToolchainError,
} from "./windows-step.js";
import {
  planWindowsStepNode,
  type WindowsStepNodeInput,
  type WindowsStepNodeProbe,
  type WindowsStepNpmCopy,
} from "./windows-step-node.js";
import {
  requiredNpmCopy,
  retryWithNpmCopy,
  WindowsStepNpmGrantError,
} from "./windows-step-npm-copy.js";
import {
  darwinStepStdio,
  takeDarwinStepCustody,
  unprovenEnd,
  type DarwinStepCustody,
  type DarwinStepDescendantPorts,
  type DescendantSweepEvidence,
} from "./darwin-step-custody.js";

export {
  closedWindowsStepIssue,
  closedWindowsNotice,
  STEP_SUPERVISOR_WAITING,
  WINDOWS_SCRIPT_REFUSAL,
  windowsScriptRefusal,
  windowsStepRefusal,
  windowsToolchainNotice,
  withoutToolchainNotice,
  WindowsStepToolchainError,
} from "./windows-step.js";

export interface SpawnOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly shell: false;
  readonly detached: boolean;
  // Always set: no command may open a console window of its own on Windows (#4597, #4621).
  readonly windowsHide: true;
  // Set only for a Windows `.cmd`/`.bat` executable routed through the hardened cmd.exe wrapper
  // (issue #3350 / Node CVE-2024-27980, windows-shell.ts). Absent on every other spawn — including
  // every POSIX spawn and the network:"none" sandbox-wrapper branch — so it never widens what a
  // plain shell:false spawn already does.
  readonly windowsVerbatimArguments?: boolean | undefined;
  // Descriptor 3 carries the private Git credential exchange for a governed HTTPS push.
  // For a Windows AppContainer step (#4496), descriptors 3 and 4 carry launch frames and answers.
  // For a macOS execution-root step (#4878), descriptor 3 is the step's sandbox member.
  readonly stdio?:
    ["pipe", "pipe", "pipe", "pipe"] | ["pipe", "pipe", "pipe", "pipe", "pipe"] | undefined;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface ExecutableResolverDeps {
  readonly workspace: WorkspaceInfo;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly fs?: WorkspaceFs | undefined;
}

export type ExecutableResolver = (command: string, deps: ExecutableResolverDeps) => string;

// DEFINED in keiko-contracts (see command-termination.ts for what each member means and why
// "blocked-untrusted-system-root" is kept apart from "failed"). Re-exported here so the existing
// importers of these names keep working unchanged.
export type {
  WindowsTreeKillDisposition,
  WindowsTreeKillResult,
} from "@oscharko-dev/keiko-contracts";

// Bounds the WHOLE Windows process tree rooted at `pid` (see killGroup below for why the immediate
// child alone is not enough) and reports the VERIFIED outcome. Implementations must complete the
// kill (or give up) before returning — killGroup signals the immediate child only afterwards, so
// taskkill must inspect the process table while cmd.exe is still alive. Injectable so tests can
// assert the tree-kill decision deterministically on a non-Windows host; defaults to
// nodeWindowsTreeKill. Implementations should return rather than throw; a throw is treated as
// "failed".
export type WindowsTreeKill = (pid: number, processEnv: NodeJS.ProcessEnv) => WindowsTreeKillResult;

export const nodeSpawnFn: SpawnFn = (command, args, options) => {
  const record = lendTempDirectories([options.cwd, ...args]);
  const child = nodeSpawn(command, [...args], options);
  record(child.pid);
  return child;
};

// Supplies the child's HOME/USERPROFILE as an EPHEMERAL, EMPTY per-run directory instead of the
// developer's real home (C5). `make` returns a fresh empty dir; `cleanup` removes it after the
// command settles (best-effort). Injectable so tests can use a recording/fake provider.
export interface HomeProvider {
  readonly make: () => string;
  readonly cleanup: (dir: string) => void;
}

export const nodeHomeProvider: HomeProvider = {
  make: (): string => makeTempDirectory("keiko-home-"),
  cleanup: (dir): void => {
    // Best-effort: a leftover temp dir is not worth failing or rejecting the command over.
    rmSync(dir, { recursive: true, force: true });
    forgetTempDirectory(dir);
  },
};

export interface RunCommandDeps {
  readonly workspace: WorkspaceInfo;
  readonly policy: SandboxPolicy;
  readonly commandRules: readonly CommandRule[];
  readonly spawn: SpawnFn;
  readonly resolveExecutable?: ExecutableResolver | undefined;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly now: () => number;
  // Read-only port used solely for the cwd symlink-containment check. Defaults to nodeWorkspaceFs.
  readonly fs?: WorkspaceFs | undefined;
  // Supplies the ephemeral empty HOME/USERPROFILE for the child (C5). Defaults to nodeHomeProvider.
  readonly home?: HomeProvider | undefined;
  // Egress enforcement (ADR-0043). When policy.network === "none", keiko-sandbox wraps the spawn in
  // an OS/container boundary so an outbound connection from the child fails; a host with no enforcing
  // backend fails the command closed (untrusted code is never run unprotected). These seams let tests
  // force a backend deterministically; they default to probing the real host.
  readonly sandboxAvailability?: BackendAvailability | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  // Bounds the Windows process tree on termination (taskkill /T /F) so a wrapped `.cmd` target's
  // grandchild — e.g. node.exe running npm under cmd.exe (issue #3350, ADR-0006 D5) — cannot
  // survive timeout/abort. Defaults to nodeWindowsTreeKill; never consulted on POSIX. Injectable
  // so tests can assert the tree-kill decision without a real Windows host.
  readonly killWindowsTree?: WindowsTreeKill | undefined;
  // Production Windows runs reserve enough synchronous tree-kill capacity BEFORE spawn, so a
  // command is never admitted when its eventual `.cmd` grandchild could not be bounded. Tests may
  // inject deterministic capacity; a custom killWindowsTree already owns its own containment.
  readonly windowsTerminationCapacity?: WindowsTerminationCapacity | undefined;
  // Longest a validated Windows command waits, unspawned, for a concurrency slot and its stall
  // budget before the pre-spawn refusal. Defaults to DEFAULT_WINDOWS_SLOT_WAIT_MS.
  readonly windowsSlotWaitMs?: number | undefined;
  // Deps-level default for the per-input `onTerminated` seam (RunCommandInput below). Production
  // composition boundaries that build ONE RunCommandDeps for a whole lane (the tool-host registry,
  // the governed git adapters, the verification orchestrator) wire the evidence port here once, so
  // no runCommand call on that lane can silently omit it; a per-input callback still wins when a
  // call site carries its own run-scoped correlation (review 5058544058 P1 3887021650).
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
  // #4496 (ADR-0043 D21): the pinned Windows runtime supervisor. Its presence is the
  // `windows-appcontainer` backend's availability; an execution-root step then runs in a per-run
  // AppContainer without network instead of being refused for a missing container runtime.
  readonly windowsStepSupervisor?: WindowsStepSupervisor | undefined;
  // Server-only Windows Workbench admission for an explicitly inherited host step. The server
  // checks live authority and package-script trust again immediately before this effect.
  readonly windowsWorkbenchHost?: (() => boolean) | undefined;
  // Live authority, asked again before a step Windows refused is started from Keiko's npm copy.
  readonly windowsStepRetry?: (() => boolean) | undefined;
  // Trusted fixed host probes may budget supervisor custody separately from the enclosed command.
  // Ordinary verification steps use one deadline across preparation and execution.
  readonly windowsStepPreparationTimeoutMs?: number | undefined;
  // Hermetic test seam: how the step Node.js plan reads an install's npm CLI script (#4492).
  readonly windowsStepNodeProbe?: WindowsStepNodeProbe | undefined;
  // #4878: receives each macOS execution-root step's descendant sweep (darwin-step-custody.ts), so
  // a composition that owns a log port records it. A callback that throws fails the step closed.
  readonly onDescendantsSwept?: DescendantSweepEvidence | undefined;
  // Hermetic test seam: the process table and settle time of that sweep.
  readonly darwinStepDescendants?: DarwinStepDescendantPorts | undefined;
}

// Body-free evidence of a termination decision, handed to the optional `onTerminated` seam below.
// keiko-tools has no injected log port of its own — and must not grow one; ADR-0019 keeps the
// dependency direction one-way, keiko-server -> keiko-tools, never the reverse — so this callback
// seam, not a new logging mechanism, is how a platform-dependent decision branch (in particular
// whether the win32 taskkill.exe tree-kill path below was engaged, and whether it completed
// without throwing) becomes observable to a caller that DOES own a log port. Mirrors the existing
// `onSpawn` seam immediately below: optional, never the command text/args/cwd/env/output.
// DEFINED in keiko-contracts, not here: keiko-server logs this shape and keiko-verification
// forwards it, so it is a cross-package contract and ADR-0019 puts those in the leaf. Re-exported
// so every existing importer keeps working unchanged (PR #3355 review).
export type {
  CommandTerminationEvidence,
  CommandTerminationReason,
} from "@oscharko-dev/keiko-contracts";

export interface RunCommandInput {
  /** Server-owned bounded input for fixed command plans; never part of a model or HTTP schema. */
  readonly stdin?: string | Uint8Array | undefined;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  readonly timeoutMs: number | undefined;
  readonly signal: AbortSignal;
  readonly onSpawn?: ((pid: number) => void) | undefined;
  // Fires once per termination trigger (never on a clean exit), with body-free evidence only.
  // Optional; a throwing callback must never break termination — see reportTermination below,
  // which holds the same swallow-and-continue contract killGroup already holds for a misbehaving
  // killWindowsTree.
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
  // The complete stdout of a settled run before the scrub, for a typed reader that must compare
  // content byte for byte (Git blobs against the index or the working tree): a scrubbed copy is
  // different content. Never called for a truncated or window-retained run. The receiver may only
  // compare or scrub the bytes, or hand the account's own Git configuration back to Git (a push's
  // credential helper lines); the CommandResult stays redacted (ADR-0006 D5).
  readonly onStdoutBytes?: ((bytes: Uint8Array) => void) | undefined;
}

const POSIX = process.platform !== "win32";

// The taskkill.exe command/args for bounding a Windows process tree rooted at `pid`. Pure (no
// spawn) so the validated path resolution is unit-testable without touching child_process.
// `resolveSystemBinaryPath` is the SAME validated, never-from-PATH resolution the cmd.exe wrapper
// uses (windows-shell.ts) — one implementation, so taskkill.exe cannot end up less trusted than the
// binary it is terminating. It THROWS on a hostile or malformed SystemRoot/WINDIR rather than
// silently substituting a default; `nodeWindowsTreeKill` below owns turning that into a best-effort
// no-op, because termination must stay idempotent.
export function windowsTaskkillInvocation(
  pid: number,
  processEnv: NodeJS.ProcessEnv,
): { readonly command: string; readonly args: readonly string[] } {
  return {
    command: resolveSystemBinaryPath("taskkill.exe", processEnv),
    args: ["/PID", String(pid), "/T", "/F"],
  };
}

// Bound on how long ONE taskkill invocation may hold the event loop. taskkill normally completes in
// tens of milliseconds; the bound only caps a pathological hang, and expiring it reports "unknown"
// rather than guessing.
//
// Read the scope precisely — it is per invocation, NOT per process, and the difference is the whole
// cost model. `spawnSync` blocks the entire Node event loop, not just the run being terminated, and
// `terminate()` executes on that loop. Terminations therefore SERIALISE: cancelling N Windows
// commands in one tick can stall the host for up to N x TASKKILL_WAIT_MS, and the SIGKILL escalation
// can spend the bound a second time for the same run. During that stall `keiko-server` serves no
// other request. `WINDOWS_TASKKILL_BUDGET_MS` below caps the AGGREGATE across concurrent
// terminations; this constant only ever bounds one call.
//
// It is synchronous on purpose: taskkill must finish enumerating the live tree while cmd.exe still
// anchors it, and an async spawn would let `child.kill()` race it so a grandchild survives. An
// awaited async spawn could give the same ordering without blocking, but that requires making
// `terminate()`/`killGroup` async and rippling through every caller — a design decision, not a
// drive-by change.
const TASKKILL_WAIT_MS = 5000;

// Bounds the AGGREGATE event-loop stall every concurrent Windows termination in the current window
// can impose — TASKKILL_WAIT_MS above only ever bounds ONE invocation (see the comment there for
// why cancelling N commands in one tick can otherwise serialise to N x TASKKILL_WAIT_MS). Node is
// single-threaded and this counter is reserved/refunded synchronously around the blocking
// `spawnSync` call it guards, so no two updates can interleave — no mutex needed. Six full-timeout
// waits (30s) per 60s window: enough concurrent terminations in one tick to matter, while
// guaranteeing at least half of any window stays free for `keiko-server` to serve other requests.
// Fast calls refund their unused reservation, so ordinary cancellation bursts retain containment.
// The WHOLE budget refills when the window elapses — never per call — so a burst early in a
// long-running server does not permanently disable tree-kill enumeration.
const WINDOWS_TASKKILL_BUDGET_WINDOW_MS = 60_000;
const WINDOWS_TASKKILL_BUDGET_MS = 6 * TASKKILL_WAIT_MS;

export interface WindowsTaskkillBudget {
  // Attempts to spend one TASKKILL_WAIT_MS unit of the current window's budget. Returns false, and
  // spends nothing, once the window's budget is exhausted; the caller must not spawn taskkill in
  // that case (see nodeWindowsTreeKillWith below, which reports "budget-exhausted" instead).
  readonly tryConsume: () => boolean;
  // Returns the unused part of the full timeout reservation after the guarded synchronous call.
  // The input is clamped so a faulty clock or injected test seam cannot mint more than one window.
  readonly refund: (unusedMs: number) => void;
}

interface WindowsTaskkillBudgetReservation extends WindowsTaskkillBudget {
  readonly release: () => void;
}

interface WindowsTaskkillBudgetPool extends WindowsTaskkillBudget {
  readonly reserve: (slots: number) => WindowsTaskkillBudgetReservation | undefined;
  /** How long until the current window ends and what was spent in it comes back. */
  readonly msUntilRefill: () => number;
}

interface WindowsTaskkillBudgetState {
  remainingMs: number;
  heldMs: number;
  directOutstanding: number;
  windowResetAt: number;
}

function refreshTaskkillBudgetWindow(state: WindowsTaskkillBudgetState, currentTime: number): void {
  if (currentTime < state.windowResetAt) return;
  const heldAndRunningMs = state.heldMs + state.directOutstanding * TASKKILL_WAIT_MS;
  state.remainingMs = Math.max(0, WINDOWS_TASKKILL_BUDGET_MS - heldAndRunningMs);
  state.windowResetAt = currentTime + WINDOWS_TASKKILL_BUDGET_WINDOW_MS;
}

function refundTaskkillBudgetToWindow(
  state: WindowsTaskkillBudgetState,
  currentTime: number,
  unusedMs: number,
): void {
  refreshTaskkillBudgetWindow(state, currentTime);
  const boundedRefund = Number.isFinite(unusedMs)
    ? Math.min(TASKKILL_WAIT_MS, Math.max(0, unusedMs))
    : 0;
  state.remainingMs = Math.min(
    WINDOWS_TASKKILL_BUDGET_MS - state.heldMs,
    state.remainingMs + boundedRefund,
  );
}

function reserveTaskkillBudget(
  state: WindowsTaskkillBudgetState,
  now: () => number,
  slots: number,
): WindowsTaskkillBudgetReservation | undefined {
  refreshTaskkillBudgetWindow(state, now());
  const reservedMs = slots * TASKKILL_WAIT_MS;
  if (!Number.isSafeInteger(slots) || slots <= 0 || state.remainingMs < reservedMs)
    return undefined;
  state.remainingMs -= reservedMs;
  state.heldMs += reservedMs;
  let availableSlots = slots;
  let inFlightSlots = 0;
  let released = false;
  return {
    tryConsume: (): boolean => {
      if (released || availableSlots <= 0) return false;
      availableSlots -= 1;
      inFlightSlots += 1;
      return true;
    },
    refund: (unusedMs): void => {
      if (inFlightSlots <= 0) return;
      refreshTaskkillBudgetWindow(state, now());
      inFlightSlots -= 1;
      state.heldMs -= TASKKILL_WAIT_MS;
      refundTaskkillBudgetToWindow(state, now(), unusedMs);
    },
    release: (): void => {
      if (released) return;
      released = true;
      while (availableSlots > 0) {
        refreshTaskkillBudgetWindow(state, now());
        availableSlots -= 1;
        state.heldMs -= TASKKILL_WAIT_MS;
        refundTaskkillBudgetToWindow(state, now(), TASKKILL_WAIT_MS);
      }
    },
  };
}

// `now` is injected — production uses the monotonic performance clock, tests move time without a
// real 60s wait — and
// each call to this factory returns a budget with its OWN private counter, never a shared module
// singleton. `nodeWindowsTreeKillWith` relies on exactly that: its own `budget` parameter defaults to
// a FRESH `createWindowsTaskkillBudget()` per factory call, so every test that calls
// `nodeWindowsTreeKillWith(...)` directly gets an isolated budget of its own — no shared mutable
// state bleeding between unrelated test cases (AGENTS.md §7). Production explicitly passes one
// process-lifetime instance to BOTH direct LSP kills and reserved runCommand kills below.
export function createWindowsTaskkillBudget(
  now: () => number = () => performance.now(),
): WindowsTaskkillBudgetPool {
  const state: WindowsTaskkillBudgetState = {
    remainingMs: WINDOWS_TASKKILL_BUDGET_MS,
    heldMs: 0,
    directOutstanding: 0,
    windowResetAt: now() + WINDOWS_TASKKILL_BUDGET_WINDOW_MS,
  };
  return {
    tryConsume: (): boolean => {
      refreshTaskkillBudgetWindow(state, now());
      if (state.remainingMs < TASKKILL_WAIT_MS) return false;
      state.remainingMs -= TASKKILL_WAIT_MS;
      state.directOutstanding += 1;
      return true;
    },
    refund: (unusedMs): void => {
      if (state.directOutstanding <= 0) return;
      refreshTaskkillBudgetWindow(state, now());
      state.directOutstanding -= 1;
      refundTaskkillBudgetToWindow(state, now(), unusedMs);
    },
    reserve: (slots) => reserveTaskkillBudget(state, now, slots),
    msUntilRefill: (): number => Math.max(1, state.windowResetAt - now()),
  };
}

// Bounds the WHOLE Windows process tree rooted at `pid`, not just the immediate child. Before
// issue #3350's cmd.exe hardening, a `.cmd` target never spawned on win32 (Node CVE-2024-27980
// raised EINVAL), so the immediate child WAS the resolved target. Now the immediate child is
// always `cmd.exe` and the real work — e.g. `node.exe` running npm — is a grandchild that
// `child.kill()` cannot reach (ADR-0006 D5). `taskkill.exe` is an OS binary, resolved the same
// validated, never-PATH way cmd.exe is, so no new dependency is needed.
//
// SYNCHRONOUS on purpose (`spawnSync`), for two reasons the async form cannot deliver:
//  1. COMPLETION ORDER. killGroup signals the immediate child only after this returns, so taskkill
//     must have finished enumerating the live tree while cmd.exe still anchors it. An async spawn
//     merely schedules taskkill — child.kill() would race it and the grandchild could survive.
//  2. A VERIFIED RESULT. The exit status is observed, so "succeeded" means taskkill reported
//     success, "failed" means it could not run or reported failure (taskkill.exe absent on a
//     stripped-down image included), and "unknown" is only the bounded wait expiring. Nothing is
//     reported as success merely because dispatch did not throw.
// The event-loop cost of ONE call is bounded by TASKKILL_WAIT_MS; the AGGREGATE cost across
// concurrent terminations in the same window is separately bounded by WINDOWS_TASKKILL_BUDGET_MS
// above, and it is paid only on the termination path either way.
// Never throws: a hostile SystemRoot (resolveSystemBinaryPath fails closed) or a spawn failure
// reports "failed", keeping termination idempotent.
// The one seam this function needs to be testable off Windows. `nodeSpawnSync` is imported
// directly rather than injected through RunCommandDeps (unlike `killWindowsTree`, which test
// doubles already replace wholesale), so the 0 / 128 / other status branching below — the part that
// decides what a customer's log SAYS about a termination — had no way to be exercised at all. A
// default parameter keeps every production call site unchanged.
type TaskkillRunner = (
  command: string,
  args: readonly string[],
) => { readonly status: number | null; readonly error?: Error | undefined };

type TaskkillCompletion = ReturnType<TaskkillRunner>;
export type WindowsTaskkillInvocationResolver = typeof windowsTaskkillInvocation;
type WindowsTaskkillInvocation = ReturnType<WindowsTaskkillInvocationResolver>;

const defaultTaskkillRunner: TaskkillRunner = (command, args) => {
  const completed = nodeSpawnSync(command, [...args], {
    stdio: "ignore",
    windowsHide: true,
    timeout: TASKKILL_WAIT_MS,
  });
  return {
    status: completed.status,
    ...(completed.error === undefined ? {} : { error: completed.error }),
  };
};

function taskkillCompletionDisposition(completed: TaskkillCompletion): WindowsTreeKillResult {
  if (completed.error !== undefined) {
    const code = (completed.error as NodeJS.ErrnoException).code;
    return code === "ETIMEDOUT" ? "unknown" : "failed";
  }
  if (completed.status === 0) return "succeeded";
  // Exit 128 proves only that the requested ROOT pid was absent. A descendant may already have
  // outlived it, so the evidence stays factual and deliberately makes no tree-wide claim.
  return completed.status === 128 ? "root-not-found" : "failed";
}

function taskkillThrownDisposition(error: unknown): WindowsTreeKillResult {
  // Missing taskkill.exe is an operational host-image failure. A malformed/hostile SystemRoot is
  // a separate security disposition. Typed discrimination avoids coupling this boundary to
  // human-facing message text; unrelated errors remain ordinary failures.
  if (error instanceof WindowsSystemBinaryMissingError) return "failed";
  return error instanceof WindowsSystemDirectoryError ? "blocked-untrusted-system-root" : "failed";
}

function refundTaskkillReservation(
  budget: WindowsTaskkillBudget,
  startedAt: number,
  elapsedNow: () => number,
): void {
  const elapsedMs = elapsedNow() - startedAt;
  const boundedElapsedMs = Number.isFinite(elapsedMs)
    ? Math.min(TASKKILL_WAIT_MS, Math.max(0, elapsedMs))
    : TASKKILL_WAIT_MS;
  budget.refund(TASKKILL_WAIT_MS - boundedElapsedMs);
}

function runWindowsTreeKillUnbudgeted(
  pid: number,
  processEnv: NodeJS.ProcessEnv,
  runTaskkill: TaskkillRunner,
  resolveInvocation: WindowsTaskkillInvocationResolver,
): WindowsTreeKillResult {
  try {
    const { command, args } = resolveInvocation(pid, processEnv);
    return taskkillCompletionDisposition(runTaskkill(command, args));
  } catch (error) {
    return taskkillThrownDisposition(error);
  }
}

function runWithinTaskkillBudget(
  pid: number,
  budget: WindowsTaskkillBudget,
  elapsedNow: () => number,
  kill: () => WindowsTreeKillResult,
): WindowsTreeKillResult {
  if (isSelfOrParentPid(pid)) return "refused-self-pid";
  if (!budget.tryConsume()) return "budget-exhausted";
  const startedAt = elapsedNow();
  try {
    return kill();
  } finally {
    refundTaskkillReservation(budget, startedAt, elapsedNow);
  }
}

export const nodeWindowsTreeKillWith =
  (
    runTaskkill: TaskkillRunner,
    budget: WindowsTaskkillBudget = createWindowsTaskkillBudget(),
    elapsedNow: () => number = () => performance.now(),
    resolveInvocation: WindowsTaskkillInvocationResolver = windowsTaskkillInvocation,
  ): WindowsTreeKill =>
  (pid, processEnv) =>
    // The AGGREGATE bound: once this window's budget is spent, report "budget-exhausted" — the
    // accurate evidence for "we chose not to pay another blocking wait", never a guessed
    // "succeeded"/"failed" or a false claim that a launched taskkill timed out
    // — WITHOUT spawning taskkill at all, so a burst of concurrent terminations cannot serialise the
    // event loop past the budgeted ceiling.
    runWithinTaskkillBudget(pid, budget, elapsedNow, () =>
      runWindowsTreeKillUnbudgeted(pid, processEnv, runTaskkill, resolveInvocation),
    );

const productionWindowsTaskkillBudget = createWindowsTaskkillBudget();
export const nodeWindowsTreeKill: WindowsTreeKill = nodeWindowsTreeKillWith(
  defaultTaskkillRunner,
  productionWindowsTaskkillBudget,
);

export interface WindowsTerminationReservation {
  readonly kill: WindowsTreeKill;
  readonly release: () => void;
}

export interface WindowsTerminationCapacity {
  readonly reserve: (processEnv: NodeJS.ProcessEnv) => WindowsTerminationReservation | undefined;
  /**
   * Waits, first come first served, until there is both a concurrency slot and the stall budget for
   * it, then admits with the same checks as `reserve`. Resolves undefined when the wait bound
   * expires or the signal aborts; never admits without both.
   */
  readonly acquire?: (
    processEnv: NodeJS.ProcessEnv,
    signal: AbortSignal,
    maxWaitMs: number,
  ) => Promise<WindowsTerminationReservation | undefined>;
}

const MAX_CONCURRENT_WINDOWS_COMMANDS = 3;
const DEFAULT_WINDOWS_SLOT_WAIT_MS = 30_000;

interface WindowsSlotWaiter {
  readonly processEnv: NodeJS.ProcessEnv;
  /** Settles the wait with what `reserve` gives; false, and still waiting, when it gives nothing. */
  readonly admit: (reserve: () => WindowsTerminationReservation | undefined) => boolean;
}

function admitWaiter(
  reserve: () => WindowsTerminationReservation | undefined,
  resolve: (reservation: WindowsTerminationReservation) => void,
  reject: Parameters<ConstructorParameters<PromiseConstructor>[0]>[1],
): boolean {
  // A throwing admission rejects this wait, never the release that is draining the queue.
  try {
    const reservation = reserve();
    if (reservation === undefined) return false;
    resolve(reservation);
  } catch (error) {
    if (error instanceof Error) reject(error);
    else reject(new Error("Windows termination capacity admission failed"));
  }
  return true;
}

function waitForWindowsSlot(
  waiters: WindowsSlotWaiter[],
  processEnv: NodeJS.ProcessEnv,
  signal: AbortSignal,
  maxWaitMs: number,
  drain: () => void,
): Promise<WindowsTerminationReservation | undefined> {
  return new Promise(
    (resolve, reject: Parameters<ConstructorParameters<PromiseConstructor>[0]>[1]) => {
      if (signal.aborted) {
        resolve(undefined);
        return;
      }
      const leave = (): void => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        clearTimeout(timer);
        signal.removeEventListener("abort", expire);
      };
      const expire = (): void => {
        leave();
        resolve(undefined);
        drain();
      };
      const waiter: WindowsSlotWaiter = {
        processEnv,
        admit: (reserve) => {
          return admitWaiter(
            reserve,
            (reservation) => {
              leave();
              resolve(reservation);
            },
            (error: Error) => {
              leave();
              reject(error);
            },
          );
        },
      };
      waiters.push(waiter);
      const timer = setTimeout(expire, maxWaitMs);
      timer.unref();
      signal.addEventListener("abort", expire, { once: true });
      queueMicrotask(drain);
    },
  );
}

// The head of the queue is admitted as soon as it can be. A finished tree kill can leave a free
// slot unfunded; then the queue also waits for the end of the stall window.
function windowsSlotQueue(
  slots: { readonly available: number },
  admit: (processEnv: NodeJS.ProcessEnv) => WindowsTerminationReservation | undefined,
  budget: WindowsTaskkillBudgetPool,
): { readonly waiters: WindowsSlotWaiter[]; readonly drain: () => void } {
  const waiters: WindowsSlotWaiter[] = [];
  let refill: NodeJS.Timeout | undefined;
  const drain = (): void => {
    clearTimeout(refill);
    while (slots.available > 0) {
      const waiter = waiters[0];
      if (waiter === undefined) return;
      if (!waiter.admit(() => admit(waiter.processEnv))) {
        refill = setTimeout(drain, budget.msUntilRefill());
        refill.unref();
        return;
      }
    }
  };
  return { waiters, drain };
}
const TREE_KILLS_PER_RUN = 2;

function createBoundReservationKill(
  validatedInvocation: WindowsTaskkillInvocation | undefined,
  killWindowsTree: WindowsTreeKill | undefined,
  boundSystemEnv: NodeJS.ProcessEnv,
  runTaskkill: TaskkillRunner,
  budget: WindowsTaskkillBudget,
  elapsedNow: () => number,
): WindowsTreeKill {
  return (pid) =>
    runWithinTaskkillBudget(pid, budget, elapsedNow, () => {
      if (killWindowsTree !== undefined) {
        try {
          return killWindowsTree(pid, { ...boundSystemEnv });
        } catch {
          return "failed";
        }
      }
      if (validatedInvocation === undefined) return "failed";
      return taskkillCompletionDisposition(
        runTaskkill(validatedInvocation.command, ["/PID", String(pid), "/T", "/F"]),
      );
    });
}

function createTerminationReservation(
  killWindowsTree: WindowsTreeKill,
  releaseSlot: () => void,
): WindowsTerminationReservation {
  let released = false;
  return {
    kill: (pid, processEnv): WindowsTreeKillResult => {
      if (released) return "budget-exhausted";
      return killWindowsTree(pid, processEnv);
    },
    release: (): void => {
      if (released) return;
      released = true;
      releaseSlot();
    },
  };
}

// One Windows command can need taskkill twice (SIGTERM, then SIGKILL). Holding one of three slots
// for the full child lifetime makes capacity a PRE-spawn decision. The separate process-wide
// rolling budget below is shared with LSP termination and bounds the actual synchronous stall.
// A command that finds every slot taken may wait, unspawned and bounded, for the next release;
// waiters are admitted in arrival order and `reserve` never overtakes them.
export function createWindowsTerminationCapacity(
  maxConcurrent: number = MAX_CONCURRENT_WINDOWS_COMMANDS,
  killWindowsTree?: WindowsTreeKill,
  resolveInvocation?: WindowsTaskkillInvocationResolver,
  runTaskkill: TaskkillRunner = defaultTaskkillRunner,
  budget: WindowsTaskkillBudgetPool = createWindowsTaskkillBudget(),
  elapsedNow: () => number = () => performance.now(),
): WindowsTerminationCapacity {
  const slots = { available: maxConcurrent };
  const release = (): void => {
    queue.drain();
  };
  const admit = admitWindowsCommand(slots, release, {
    killWindowsTree,
    resolveInvocation,
    runTaskkill,
    budget,
    elapsedNow,
  });
  const queue = windowsSlotQueue(slots, admit, budget);
  return {
    reserve: (processEnv) =>
      slots.available <= 0 || queue.waiters.length > 0 ? undefined : admit(processEnv),
    acquire: (processEnv, signal, maxWaitMs) =>
      waitForWindowsSlot(queue.waiters, processEnv, signal, maxWaitMs, queue.drain),
  };
}

interface WindowsAdmissionPorts {
  readonly killWindowsTree: WindowsTreeKill | undefined;
  readonly resolveInvocation: WindowsTaskkillInvocationResolver | undefined;
  readonly runTaskkill: TaskkillRunner;
  readonly budget: WindowsTaskkillBudgetPool;
  readonly elapsedNow: () => number;
}

function windowsTerminationEnvironment(processEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["SystemRoot", "WINDIR"]) {
    const value = environmentVariableValue(processEnv, name, "win32");
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function admitWindowsCommand(
  slots: { available: number },
  drain: () => void,
  ports: WindowsAdmissionPorts,
): (processEnv: NodeJS.ProcessEnv) => WindowsTerminationReservation | undefined {
  const { killWindowsTree, resolveInvocation, runTaskkill, budget, elapsedNow } = ports;
  return (processEnv) => {
    if (slots.available <= 0) return undefined;
    const boundSystemEnv = windowsTerminationEnvironment(processEnv);
    // Authenticate the root against GLOBALROOT and prove taskkill is a regular OS binary before
    // admitting a child. The resulting conventional CreateProcess-compatible path is bound to
    // this reservation. Only the resolver inputs are copied: later mutation of deps.env cannot
    // turn an admitted child's kill path into a hostile-root refusal. PID-specific args are
    // rebuilt only when the reservation is consumed.
    const validatedInvocation =
      resolveInvocation?.(1, boundSystemEnv) ??
      (killWindowsTree === undefined ? windowsTaskkillInvocation(1, boundSystemEnv) : undefined);
    const killBudget = budget.reserve(TREE_KILLS_PER_RUN);
    if (killBudget === undefined) return undefined;
    const boundKill = createBoundReservationKill(
      validatedInvocation,
      killWindowsTree,
      boundSystemEnv,
      runTaskkill,
      killBudget,
      elapsedNow,
    );
    slots.available -= 1;
    return createTerminationReservation(boundKill, () => {
      killBudget.release();
      slots.available += 1;
      drain();
    });
  };
}

const productionWindowsTerminationCapacity = createWindowsTerminationCapacity(
  MAX_CONCURRENT_WINDOWS_COMMANDS,
  undefined,
  undefined,
  defaultTaskkillRunner,
  productionWindowsTaskkillBudget,
);

interface KillGroupDeps {
  readonly platform: NodeJS.Platform;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly killWindowsTree: WindowsTreeKill;
}

// Kills the whole process group on POSIX (negative pid) so orphaned grandchildren die too. On
// Windows, `child.kill()` still reaches only the immediate child (cmd.exe for a wrapped `.cmd`
// target — issue #3350), so `killWindowsTree` additionally bounds the whole tree via taskkill.
// Both branches are best-effort and swallow their own failures: termination must stay idempotent
// and must never throw, including when an injected `killWindowsTree` misbehaves. Returns the
// verified tree-kill disposition for the evidence line.
// A pid this process must NEVER signal, whatever a caller believes it holds.
//
// Reported from a customer's Windows machine: the UI starts, prints "listening on 127.0.0.1:1983",
// dies with NO error in the log, and a fresh pid repeats the cycle. A silent death with the process
// guards installed is not an exception — it is an external kill, and this is the one place the
// product issues one. Windows recycles pids aggressively, so a `taskkill /PID <pid> /T /F` aimed at
// a child that has already exited can land on whatever now holds that number — and `/T` takes the
// whole TREE, which on a recycled pid can include this server or its launcher. The crash loop then
// looks exactly like the report: no stack, no errorKind, just a new pid listening again.
//
// The `childExited` guards above make that window much narrower; this makes the worst outcome
// impossible rather than unlikely. Cheap, and it can only ever reject a signal that would have been
// suicide: a legitimate child is never this process, and never its parent.
export function isSelfOrParentPid(pid: number): boolean {
  if (pid === process.pid) return true;
  // `process.ppid` exists on every supported platform; guarded anyway so a stripped runtime cannot
  // turn a missing field into `undefined === pid`.
  return typeof process.ppid === "number" && pid === process.ppid;
}

function killGroup(
  child: ChildProcess,
  sig: NodeJS.Signals,
  deps: KillGroupDeps,
): WindowsTreeKillDisposition {
  const pid = child.pid;
  if (pid === undefined) {
    return "not-attempted";
  }
  if (isSelfOrParentPid(pid)) {
    return "refused-self-pid";
  }
  const posix = deps.platform !== "win32";
  if (posix) {
    try {
      process.kill(-pid, sig);
    } catch {
      // The group already exited; nothing to signal. Swallowing keeps termination idempotent.
    }
    return "not-attempted";
  }
  // ORDER IS LOAD-BEARING on Windows: the tree kill runs — to COMPLETION, nodeWindowsTreeKill is
  // synchronous — BEFORE the immediate child is signalled. `child.kill()` is TerminateProcess and
  // takes effect at once, while `taskkill /PID <pid> /T` resolves the descendant set from the LIVE
  // process table when it runs. Signal cmd.exe first and taskkill finds no such pid, terminates
  // nothing, and — because Windows does not reparent orphans — the `node.exe` grandchild survives
  // exactly the timeout/abort path this exists to bound. `nodeGroupKill` in keiko-server's
  // lspNodeAdapter holds the same ordering for the same reason.
  const disposition = ((): WindowsTreeKillResult => {
    try {
      return deps.killWindowsTree(pid, deps.processEnv);
    } catch {
      // Implementations should return, not throw (see the WindowsTreeKill contract); an injected
      // one that throws anyway is a tree-kill that did not run.
      return "failed";
    }
  })();
  try {
    // Fallback for the descendants taskkill could not reach (and the no-op when it reached all of
    // them): the immediate child is signalled either way.
    child.kill(sig);
  } catch {
    // The child already exited; nothing to signal. Swallowing keeps termination idempotent.
  }
  return disposition;
}

interface Buffers {
  out: Buffer[];
  err: Buffer[];
  total: number;
  truncated: boolean;
  // Total bytes that arrived across stdout+stderr, counted BEFORE the cap is applied, so it
  // includes bytes dropped past maxOutputBytes (ADR-0054 D5). Advisory only: it undercounts when
  // the child is killed before emitting all remaining over-cap output — no further data events
  // fire after terminate(). Any positive omittedByteCount derived from it is a sufficient
  // truncation signal; the exact byte total is not claimed.
  attempted: number;
  // Present only under `outputOverflow: "retain-head-tail"`: the bounded windows that replace the
  // flood-guard sinks above, so output volume never ends a healthy command.
  window?: { readonly out: StreamWindow; readonly err: StreamWindow };
}

// One stream's retained output under "retain-head-tail": its first `budget` bytes, its last
// `budget` bytes, and a count of what lay between. Memory is bounded by 2 * budget per stream.
export interface StreamWindow {
  readonly budget: number;
  readonly head: Buffer[];
  headBytes: number;
  readonly tail: Buffer[];
  // Index of the first live chunk of `tail`: chunks before it were dropped and are compacted away in
  // bulk, so dropping the oldest chunk is O(1) instead of an O(n) Array.shift per chunk.
  tailFirst: number;
  tailBytes: number;
  dropped: number;
  // The last byte dropped from the tail's front: a newline there means the tail starts on a line.
  lastDropped: number | undefined;
  // Whether a private-key block is open across the head, the dropped middle and the tail start.
  readonly keyScan: PemScan;
}

export function newStreamWindow(budget: number): StreamWindow {
  return {
    budget,
    head: [],
    headBytes: 0,
    tail: [],
    tailFirst: 0,
    tailBytes: 0,
    dropped: 0,
    lastDropped: undefined,
    keyScan: newPemScan(),
  };
}

// Each stream keeps a quarter of `maxOutputBytes` as head and a quarter as tail, so the two
// streams together never retain more than `maxOutputBytes`.
function newWindows(maxOutputBytes: number): { out: StreamWindow; err: StreamWindow } {
  const budget = Math.max(1, Math.floor(maxOutputBytes / 4));
  return { out: newStreamWindow(budget), err: newStreamWindow(budget) };
}

export function appendWindow(window: StreamWindow, chunk: Buffer): void {
  let rest = chunk;
  if (window.headBytes < window.budget) {
    const take = Math.min(window.budget - window.headBytes, rest.length);
    window.head.push(rest.subarray(0, take));
    feedPemScan(window.keyScan, rest.subarray(0, take));
    window.headBytes += take;
    rest = rest.subarray(take);
  }
  if (rest.length === 0) return;
  window.tail.push(rest);
  window.tailBytes += rest.length;
  let excess = window.tailBytes - window.budget;
  while (excess > 0) {
    const first = window.tail[window.tailFirst];
    if (first === undefined) break;
    const cut = Math.min(excess, first.length);
    if (cut === first.length) {
      // Release the slot before leaving it: a consumed chunk must not stay referenced until the
      // next compaction, or up to TAIL_COMPACT_MIN dead chunks pin memory past the window bound.
      window.tail[window.tailFirst] = EMPTY_BUFFER;
      window.tailFirst += 1;
    } else {
      window.tail[window.tailFirst] = first.subarray(cut);
    }
    window.lastDropped = first[cut - 1];
    feedPemScan(window.keyScan, first.subarray(0, cut));
    window.tailBytes -= cut;
    window.dropped += cut;
    excess -= cut;
  }
  compactTail(window);
}

// Drops the consumed prefix of `tail` once it is both large and at least half the array, so the
// amortized cost of a dropped chunk stays constant and the array never holds more than twice the
// live chunks (plus the compaction threshold).
const TAIL_COMPACT_MIN = 1_024;
const EMPTY_BUFFER = Buffer.alloc(0);

function compactTail(window: StreamWindow): void {
  if (window.tailFirst < TAIL_COMPACT_MIN || window.tailFirst * 2 < window.tail.length) return;
  window.tail.splice(0, window.tailFirst);
  window.tailFirst = 0;
}

// A window that dropped its middle is cut on LINE boundaries: the head ends after its last newline and
// the tail starts after its first one. A single-line credential therefore lies wholly in the kept text
// or wholly in the dropped text. A MULTI-line secret (a configured env value such as a key) can still
// straddle the cut, leaving a prefix at the head's end or a suffix at the tail's start that the exact
// match redaction cannot recognize (ADR-0006 D5): `dropStraddlingSecret*` removes those lines (fail
// closed). A cut side with no newline is dropped whole.
function windowParts(
  window: StreamWindow,
  secrets: readonly string[],
): { readonly head: Buffer; readonly tail: Buffer } {
  const head = Buffer.concat(window.head);
  const tail = Buffer.concat(window.tail.slice(window.tailFirst));
  if (window.dropped === 0) return { head, tail };
  const headEnd = head.lastIndexOf(0x0a) + 1;
  // A tail whose preceding dropped byte is a newline already starts on a line.
  const tailStart = window.lastDropped === 0x0a ? 0 : tail.indexOf(0x0a) + 1;
  const keepsTail = window.lastDropped === 0x0a || tailStart > 0;
  const multiLine = secrets
    .filter((secret) => secret.includes("\n"))
    .map((secret) => secret.split("\n").map(stripCarriageReturn));
  const keptHead = withholdOpenKeyHead(head.subarray(0, headEnd));
  const keptTail = keepsTail ? withheldTail(window, tail, tailStart) : Buffer.alloc(0);
  if (multiLine.length === 0) return { head: keptHead, tail: keptTail };
  const needles = secretLineNeedles(multiLine);
  return {
    head: dropSecretLines(dropStraddlingSecretHead(keptHead, multiLine), needles, false),
    tail: dropSecretLines(dropStraddlingSecretTail(keptTail, multiLine), needles, true),
  };
}

// An UNCONFIGURED private key whose BEGIN line was dropped (or lies in the head) must not leave its
// body at the start of the tail: the redactor needs the boundary it can no longer see. The scan
// state at the tail's first line decides; the body is withheld up to its END line, or whole.
function withheldTail(window: StreamWindow, tail: Buffer, tailStart: number): Buffer {
  const scan: PemScan = { ...window.keyScan };
  feedPemScan(scan, tail.subarray(0, tailStart));
  const kept = tail.subarray(tailStart);
  return scan.open ? withholdOpenKeyTail(kept) : kept;
}

const MIN_SECRET_LINE_CHARS = 8;
// The shortest secret line still matched (the short last line of a PEM body, `Zg==`), and the
// shortest overlap of a cut line's end with the start of a secret line that counts as a fragment.
const MIN_NEEDLE_CHARS = 2;
const MIN_FRAGMENT_OVERLAP_CHARS = 4;

// Every non-trivial line of a multi-line secret, trimmed: a retained line that carries one is part
// of the secret however the stream was cut (it may end inside the secret, or print it indented or
// behind a prefix), so it never leaves the retained window.
function secretLineNeedles(secrets: readonly (readonly string[])[]): readonly string[] {
  return secrets.flatMap((lines) =>
    lines.map((line) => line.trim()).filter((line) => line.length >= MIN_NEEDLE_CHARS),
  );
}

// A long needle is carried by any line that contains it. A short one would match innocent text
// anywhere, so it must be the whole line or the end of a line after a non-alphanumeric prefix.
function lineCarriesNeedle(text: string, needle: string): boolean {
  if (needle.length >= MIN_SECRET_LINE_CHARS) return text.includes(needle);
  if (text === needle) return true;
  if (!text.endsWith(needle)) return false;
  return !/[\p{L}\p{N}]/u.test(text.charAt(text.length - needle.length - 1));
}

// The line was cut mid-print: its end may be the start of a secret line, behind any decoration.
function endsWithNeedleStart(text: string, needle: string): boolean {
  for (
    let size = Math.min(needle.length, text.length);
    size >= MIN_FRAGMENT_OVERLAP_CHARS;
    size -= 1
  ) {
    if (text.endsWith(needle.slice(0, size))) return true;
  }
  return text.length >= MIN_SECRET_LINE_CHARS && needle.includes(text);
}

// `endsMidLine`: the window ends without a newline (a stream killed mid-print), so its last line may
// be only the start of a secret line; it is dropped when its end is the start of any secret line.
function dropSecretLines(window: Buffer, needles: readonly string[], endsMidLine: boolean): Buffer {
  if (needles.length === 0 || window.length === 0) return window;
  const lines = window.toString("utf8").split("\n");
  const lastIndex = lines.length - 1;
  const kept = lines.filter((line, index) => {
    const text = line.trim();
    if (needles.some((needle) => lineCarriesNeedle(text, needle))) return false;
    const fragment = endsMidLine && index === lastIndex;
    return !(fragment && needles.some((needle) => endsWithNeedleStart(text, needle)));
  });
  return kept.length === lines.length ? window : Buffer.from(kept.join("\n"), "utf8");
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

// The head ends with the first `m` lines of a secret (its first line as a line suffix): drop from there.
function dropStraddlingSecretHead(head: Buffer, secrets: readonly (readonly string[])[]): Buffer {
  const lines = head.toString("utf8").split("\n").map(stripCarriageReturn);
  lines.pop(); // the empty remainder after the final newline
  let dropFrom = lines.length;
  for (const secret of secrets) {
    for (let m = Math.min(secret.length - 1, lines.length); m >= 1; m -= 1) {
      const start = lines.length - m;
      if (start >= dropFrom) break;
      const matches = lines.slice(start).every((line, index) => {
        const expected = secret[index] ?? "";
        return index === 0 ? line.endsWith(expected) : line === expected;
      });
      if (matches) {
        dropFrom = start;
        break;
      }
    }
  }
  if (dropFrom === lines.length) return head;
  return Buffer.from(
    lines
      .slice(0, dropFrom)
      .map((line) => `${line}\n`)
      .join(""),
    "utf8",
  );
}

// The tail starts with the last `m` lines of a secret (its last line as a line prefix): drop them.
function dropStraddlingSecretTail(tail: Buffer, secrets: readonly (readonly string[])[]): Buffer {
  const lines = tail.toString("utf8").split("\n");
  let dropTo = 0;
  for (const secret of secrets) {
    for (let m = Math.min(secret.length - 1, lines.length); m > dropTo; m -= 1) {
      const matches = lines.slice(0, m).every((raw, index) => {
        const line = stripCarriageReturn(raw);
        const expected = secret[secret.length - m + index] ?? "";
        return index === m - 1 ? line.startsWith(expected) : line === expected;
      });
      if (matches) {
        dropTo = m;
        break;
      }
    }
  }
  if (dropTo === 0) return tail;
  return Buffer.from(lines.slice(dropTo).join("\n"), "utf8");
}

function windowText(window: StreamWindow, secrets: readonly string[]): Buffer {
  const { head, tail } = windowParts(window, secrets);
  if (window.dropped === 0) return Buffer.concat([head, tail]);
  const omitted = window.headBytes + window.tailBytes + window.dropped - head.length - tail.length;
  const marker = Buffer.from(`[... ${String(omitted)} bytes of output omitted ...]\n`, "utf8");
  return Buffer.concat([head, marker, tail]);
}

const TRUNCATED_OUTPUT_MARKER = "[TRUNCATED OUTPUT REDACTED]";

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function hasNul(value: string): boolean {
  return value.includes("\u0000");
}

function realRoot(fs: WorkspaceFs, root: string): string {
  try {
    return fs.realPath(root);
  } catch {
    return root;
  }
}

// The real execution root a Windows step is granted. A root whose real path cannot be resolved is
// refused: its lexical spelling could hide a short name or a junction from the profile check.
export function windowsExecutionRoot(fs: WorkspaceFs, root: string, command: string): string {
  try {
    return fs.realPath(root);
  } catch {
    throw new CommandDeniedError("the execution root cannot be resolved", command);
  }
}

function assertBareExecutable(command: string): void {
  if (command.length === 0 || hasNul(command) || hasPathSeparator(command)) {
    throw new CommandDeniedError("executable must be a bare PATH-resolved name", command);
  }
}

function pathEntries(processEnv: NodeJS.ProcessEnv): readonly string[] {
  const pathValue = environmentVariableValue(processEnv, "PATH") ?? "";
  return pathValue.length === 0 ? [] : pathValue.split(delimiter).filter(Boolean);
}

function executableExtensions(processEnv: NodeJS.ProcessEnv): readonly string[] {
  if (process.platform !== "win32") {
    return [""];
  }
  return (environmentVariableValue(processEnv, "PATHEXT") ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter((value) => value.length > 0);
}

interface ExecutableCandidate {
  readonly path: string;
  readonly real: string;
}

function candidateExecutable(
  command: string,
  rawEntry: string,
  ext: string,
): ExecutableCandidate | undefined {
  const candidate = resolvePath(resolvePath(rawEntry), command + ext);
  try {
    accessSync(candidate, constants.X_OK);
    return { path: candidate, real: realpathSync(candidate) };
  } catch {
    return undefined;
  }
}

function assertExecutableOutsideWorkspace(
  command: string,
  lexicalWorkspaceRoot: string,
  realWorkspaceRoot: string,
  candidate: ExecutableCandidate,
): void {
  if (
    isWithinWorkspace(lexicalWorkspaceRoot, candidate.path) ||
    isWithinWorkspace(realWorkspaceRoot, candidate.real)
  ) {
    throw new CommandDeniedError(`executable resolves inside workspace: ${command}`, command);
  }
}

export interface WorkspacePortDeps {
  readonly workspace: WorkspaceInfo;
  readonly fs?: WorkspaceFs | undefined;
}

/**
 * The port every root-relative check in this package resolves through: an explicit `deps.fs`, else
 * the owned-root port the prover bound to a Keiko-owned root's WorkspaceInfo, else the plain node
 * port. A managed task worktree lives below the state directory's always-denied `.keiko` segment;
 * resolving its paths through the plain port re-admits it under the user-workspace rules and refuses
 * it. The spawn boundary learned this on 2026-09-10 (every git lane command refused before spawn);
 * the raw status reader's own filesystem helpers -- the index stat comparator, the index write-time
 * reader, the stage-file reader -- still asked the plain port with a bare root string and refused
 * the first verification of the same day's run 5. One resolver, every filesystem consumer.
 */
export function workspaceFsOf(deps: WorkspacePortDeps): WorkspaceFs {
  return deps.fs ?? boundWorkspaceFs(deps.workspace, nodeWorkspaceFs);
}

/** Shared internal trust check for the launched command and its fixed, first-party helpers. */
export function defaultResolveExecutable(command: string, deps: ExecutableResolverDeps): string {
  assertBareExecutable(command);
  const fs = workspaceFsOf(deps);
  const lexicalWorkspaceRoot = deps.workspace.root;
  const realWorkspaceRoot = realRoot(fs, lexicalWorkspaceRoot);
  for (const rawEntry of pathEntries(deps.processEnv)) {
    for (const ext of executableExtensions(deps.processEnv)) {
      const candidate = candidateExecutable(command, rawEntry, ext);
      if (candidate === undefined) {
        continue;
      }
      assertExecutableOutsideWorkspace(command, lexicalWorkspaceRoot, realWorkspaceRoot, candidate);
      return candidate.real;
    }
  }
  throw new ExecutableNotFoundError(`executable not found on PATH: ${command}`, command);
}

// The command/args/attestation actually handed to spawn. For an inherited-network run this is the
// resolved executable unchanged; for network:"none" it is the isolation wrapper (bwrap/sandbox-exec/
// unshare/container) with the resolved executable nested inside, and the attestation records how
// egress was enforced (ADR-0043).
interface SpawnTarget {
  readonly command: string;
  readonly args: readonly string[];
  readonly attestation: SandboxAttestation | undefined;
  // Set only when `command`/`args` were built by the hardened Windows cmd.exe wrapper (issue
  // #3350) and MUST reach spawn's options verbatim. Optional (never `false`) so the network:"none"
  // sandbox-wrapper branch below — POSIX-only, untouched by this issue — never has to mention it.
  readonly windowsVerbatimArguments?: boolean | undefined;
  // A strict bubblewrap execution-root run's own home inside `cwd`, already created and mounted as
  // the child's /tmp. The run state takes it over, so it is removed when the run settles.
  readonly executionHome?: string | undefined;
  readonly repositoryGit?: RepositoryGit | undefined;
  // A `windows-appcontainer` step (#4496): what the supervisor copy in `command` is sent, and the
  // removal of that copy. The run state takes it over.
  readonly windowsStep?:
    | {
        readonly launch: WindowsStepLaunch;
        /** The install folder of the step's npm; absent for Keiko's copy and any other step. */
        readonly npmHome?: string | undefined;
        readonly drivesReleased?: (() => boolean) | undefined;
        readonly drives: readonly WindowsStepDrive[];
        readonly release: () => void;
        readonly refused: (code: number, launched: boolean) => void;
      }
    | undefined;
}

// Planning admits the policy, executable and cwd. Windows custody starts only with a reserved slot.
type SpawnPlan = SpawnTarget | { readonly prepareStep: () => SpawnTarget | Promise<SpawnTarget> };

/** One command's wall-time, including a Windows step's custody and Workbench host queue wait. */
class WindowsStepDeadline {
  private readonly start = globalThis.performance.now();
  private executionStart: number | undefined;
  private preparation?: { readonly expiry: AbortController; readonly signal: AbortSignal };
  private timer?: NodeJS.Timeout;

  private readonly commandSignal: AbortSignal;
  private readonly limitMs: number;
  private readonly preparationLimitMs: number | undefined;

  public constructor(
    commandSignal: AbortSignal,
    limitMs: number,
    preparationLimitMs: number | undefined,
  ) {
    this.commandSignal = commandSignal;
    this.limitMs = limitMs;
    this.preparationLimitMs = preparationLimitMs;
  }

  public remaining(): number | undefined {
    if (this.preparation === undefined && this.executionStart === undefined) return undefined;
    return (
      this.activeLimit() - (globalThis.performance.now() - (this.executionStart ?? this.start))
    );
  }

  private activeLimit(): number {
    return this.executionStart === undefined
      ? (this.preparationLimitMs ?? this.limitMs)
      : this.limitMs;
  }

  public get signal(): AbortSignal {
    return this.preparation?.signal ?? this.commandSignal;
  }

  public beginPreparation(): AbortSignal {
    if (this.preparation === undefined) {
      assertWindowsPreparationLimit(this.preparationLimitMs);
      const expiry = new AbortController();
      this.preparation = { expiry, signal: AbortSignal.any([this.commandSignal, expiry.signal]) };
      this.timer = setTimeout(
        () => {
          this.expire();
        },
        Math.ceil(this.remaining() ?? 0),
      );
      this.timer.unref();
    }
    this.check();
    return this.signal;
  }

  public failure(): CommandCancelledError | CommandTimeoutError | undefined {
    const remaining = this.remaining();
    if (!this.signal.aborted && remaining !== undefined && remaining <= 0) {
      if (this.preparation === undefined)
        return new CommandTimeoutError("command timed out", this.limitMs);
      this.expire();
    }
    if (!this.signal.aborted) return undefined;
    const reason: unknown = this.signal.reason;
    return reason instanceof CommandTimeoutError &&
      this.preparation?.expiry.signal.reason === reason
      ? reason
      : new CommandCancelledError("command cancelled before spawn");
  }

  private expire(): void {
    this.preparation?.expiry.abort(
      new CommandTimeoutError("command timed out", this.activeLimit()),
    );
  }

  public check(): void {
    const failure = this.failure();
    if (failure !== undefined) throw failure;
  }

  public preventsStepLaunch(): boolean {
    return this.preparation !== undefined && this.failure() !== undefined;
  }

  public beginExecution(): void {
    this.check();
    this.disarmPreparation();
    if (this.preparation !== undefined && this.preparationLimitMs !== undefined) {
      this.executionStart = globalThis.performance.now();
    }
  }

  public observeStepExecution(): void {
    if (this.preparation === undefined) this.executionStart = globalThis.performance.now();
  }

  public disarmPreparation(): void {
    clearTimeout(this.timer);
  }
}

function assertWindowsPreparationLimit(limitMs: number | undefined): void {
  if (
    limitMs !== undefined &&
    (!Number.isSafeInteger(limitMs) || limitMs < 1 || limitMs > 2_147_483_647)
  ) {
    throw new TypeError("invalid Windows step preparation timeout");
  }
}

// Resolves what to spawn for an INHERITED-network run (deps.policy.network !== "none"): normally
// the resolved executable unchanged, but on Windows a resolved `.cmd`/`.bat` (PATHEXT resolution
// regularly produces one, e.g. `...\npm.CMD`) cannot be spawned with `shell:false` since Node's
// CVE-2024-27980 fix — it raises EINVAL. buildWindowsShellInvocation decides pass-through vs the
// hardened cmd.exe wrapper; every other platform/extension combination is returned unchanged.
function resolveInheritedSpawnTarget(
  executable: HostExecutable,
  args: readonly string[],
  deps: RunCommandDeps,
): SpawnTarget {
  const platform = deps.platform ?? process.platform;
  const invocation = buildWindowsShellInvocation(executable(), args, {
    platform,
    env: deps.processEnv,
  });
  if (!invocation.windowsVerbatimArguments) {
    return { command: invocation.command, args: invocation.args, attestation: undefined };
  }
  return {
    command: invocation.command,
    args: invocation.args,
    attestation: undefined,
    windowsVerbatimArguments: true,
  };
}

// Resolves the isolation wrapper binary (e.g. bwrap) to a real absolute path through the same
// resolver as the inner command, so the wrapper is PATH-resolved and proven to live outside the
// workspace before it is ever spawned.
function resolveWrapperExecutable(name: string, deps: RunCommandDeps): string {
  // Seatbelt's launcher is the OS-owned absolute path, never a PATH lookup (#4673 L-3).
  if (name === "/usr/bin/sandbox-exec") return name;
  const resolver = deps.resolveExecutable ?? defaultResolveExecutable;
  return resolver(name, {
    workspace: deps.workspace,
    processEnv: deps.processEnv,
    fs: workspaceFsOf(deps),
  });
}

// Decides what to spawn. Inherited network/filesystem run directly; either isolation request asks
// keiko-sandbox for an enforcing wrapper; a fail-closed decision throws (the command never spawns),
// so untrusted code is never executed without an enforced egress boundary.
//
// EXHAUSTIVE ON PURPOSE (#2951 residual finding): `SandboxPolicy.network` is `NetworkPolicy`
// ("inherit" | "none" — keiko-contracts/tools.ts), a DIFFERENT, narrower type than
// `NetworkGatewayPolicy` (the long-lived coding-sidecar gateway-allowlist shape), which is
// deliberately NOT folded into this union (see tools.ts's comment on why that fold-in was
// reverted). The old `deps.policy.network !== "none"` check treated ANYTHING that was not the
// literal string "none" — including a misrouted `NetworkGatewayPolicy` object, or any other
// non-conforming runtime value — as "inherited" and ran it on the fully unconfined path. A
// `switch` over the closed two-value vocabulary with a `default` that fails closed removes that
// hole: a value TypeScript never assigns to `NetworkPolicy` still cannot silently pass through as
// "inherit" at runtime, and any FUTURE widening of `NetworkPolicy` fails to compile here until
// this boundary explicitly decides what the new variant means for a general command run.
function inheritedFilesystemPolicy(value: unknown): boolean {
  return value === undefined || value === "inherit";
}

function explicitWorkbenchHostPolicy(policy: SandboxPolicy): boolean {
  return (
    policy.network === "inherit" &&
    policy.filesystem === "inherit" &&
    policy.homeIsolation !== "inherit" &&
    (policy.credentialEnvAllowlist?.length ?? 0) === 0
  );
}

// The server selects a host step only after establishing that no enforcing backend is served.
// The callback can veto this one explicit host invocation. It cannot change a sandbox request.
function validateWindowsWorkbenchHost(input: RunCommandInput, deps: RunCommandDeps): void {
  if (
    (deps.platform ?? process.platform) !== "win32" ||
    !explicitWorkbenchHostPolicy(deps.policy) ||
    deps.windowsStepPreparationTimeoutMs !== undefined ||
    deps.sandboxAvailability?.windowsAppContainer === true ||
    executionRootBackendFor(deps) !== "none"
  ) {
    throw new CommandDeniedError("invalid Windows Workbench host execution policy", input.command);
  }
}

function resolveSpawnTarget(
  input: RunCommandInput,
  deps: RunCommandDeps,
  executable: HostExecutable,
  cwd: string,
  deadline: WindowsStepDeadline,
): SpawnPlan {
  if (deps.windowsWorkbenchHost !== undefined) {
    validateWindowsWorkbenchHost(input, deps);
    assertWindowsPreparationLimit(input.timeoutMs ?? deps.policy.defaultTimeoutMs);
    deadline.beginPreparation();
  }
  switch (deps.policy.network) {
    case "inherit":
      if (deps.policy.filesystem === "execution-root") {
        return resolveIsolatedSpawnTarget(input, deps, executable, cwd, deadline);
      }
      if (!inheritedFilesystemPolicy(deps.policy.filesystem)) {
        throw new CommandDeniedError("unsupported sandbox filesystem policy", input.command);
      }
      return resolveInheritedSpawnTarget(executable, input.args, deps);
    case "none":
      return resolveIsolatedSpawnTarget(input, deps, executable, cwd, deadline);
    default:
      throw new CommandDeniedError(
        `unsupported sandbox network policy for runCommand: ${String(deps.policy.network)}`,
        input.command,
      );
  }
}

/**
 * The sandbox backend an execution-root step would run under with these dependencies, by the same
 * selection `runCommand` makes. A caller that hands the step host-only facts (the host's Node.js
 * path, the package manager's path) needs it to withhold them from a container, where those paths
 * do not exist.
 */
export function executionRootBackendFor(
  deps: Pick<
    RunCommandDeps,
    "platform" | "sandboxAvailability" | "processEnv" | "windowsStepSupervisor"
  >,
): SandboxBackend {
  const platform = deps.platform ?? process.platform;
  const probed = deps.sandboxAvailability ?? probeBackends(deps.processEnv, platform);
  return selectEnforcingBackend(
    platform,
    {
      ...probed,
      windowsAppContainer: deps.windowsStepSupervisor !== undefined,
    },
    "execution-root",
  );
}

function resolveIsolatedSpawnTarget(
  input: RunCommandInput,
  deps: RunCommandDeps,
  executable: HostExecutable,
  cwd: string,
  deadline: WindowsStepDeadline,
): SpawnPlan {
  const platform = deps.platform ?? process.platform;
  const probed = deps.sandboxAvailability ?? probeBackends(deps.processEnv, platform);
  // The Windows backend is exactly the presence of the pinned supervisor (#4496).
  const availability: BackendAvailability = {
    ...probed,
    windowsAppContainer: deps.windowsStepSupervisor !== undefined,
  };
  const executionHome = bubblewrapExecutionHome(deps, availability, platform, cwd);
  try {
    const target = planIsolatedSpawnTarget(input, deps, executable, cwd, deadline, {
      availability,
      platform,
      executionHome,
    });
    return executionHome === undefined ? target : { ...target, executionHome };
  } catch (error) {
    releaseExecutionHome(deps, cwd, executionHome);
    throw error;
  }
}

// Strict bubblewrap mounts the execution root itself, so a shared /tmp there is the caller's real
// directory: npm logs and Node's compile cache outlasted every run and left a governed worktree
// unclean (PR #4095). Each such run gets its own home there instead, made and removed through the
// same per-run lifecycle as the confined macOS profile.
function bubblewrapExecutionHome(
  deps: RunCommandDeps,
  availability: BackendAvailability,
  platform: NodeJS.Platform,
  cwd: string,
): string | undefined {
  if (deps.policy.filesystem !== "execution-root") return undefined;
  if (selectEnforcingBackend(platform, availability, "execution-root") !== "bubblewrap") {
    return undefined;
  }
  return executionHomeProvider(deps, cwd).make();
}

function executionHomeProvider(deps: RunCommandDeps, cwd: string): HomeProvider {
  return deps.home ?? executionHome(cwd, true);
}

function releaseExecutionHome(
  deps: RunCommandDeps,
  cwd: string,
  executionHome: string | undefined,
): void {
  if (executionHome !== undefined) executionHomeProvider(deps, cwd).cleanup(executionHome);
}

// What a target prepared before its run started: the execution home and the supervisor copy.
function releaseSpawnTarget(deps: RunCommandDeps, cwd: string, target: SpawnPlan): void {
  if ("prepareStep" in target) return;
  releaseExecutionHome(deps, cwd, target.executionHome);
  target.windowsStep?.release();
}

interface RepositoryGit {
  readonly path?: IsolatedRunPlan["executionGit"];
  readonly onSwept: DescendantSweepEvidence | undefined;
}

// Attach only the closed decision to the step's existing end proof. The host error and the
// candidate path stay out of the evidence callback, including on a failed lookup.
function recordGitAdmission(
  onSwept: DescendantSweepEvidence | undefined,
  gitAdmission: NonNullable<DescendantSweep["gitAdmission"]>,
  path?: IsolatedRunPlan["executionGit"],
): RepositoryGit {
  return {
    path,
    onSwept:
      onSwept === undefined
        ? undefined
        : (sweep, durationMs): void => {
            onSwept({ ...sweep, gitAdmission }, durationMs);
          },
  };
}

// Never resolve Git from a caller's search path. Unlike the native runtime, a verification
// step needs only its own checkout's index. No selector process, linked worktree or extra root.
function seatbeltRepositoryGit(
  deps: RunCommandDeps,
  cwd: string,
  availability: BackendAvailability,
  platform: NodeJS.Platform,
): RepositoryGit | undefined {
  if (
    platform !== "darwin" ||
    deps.policy.network !== "none" ||
    deps.policy.filesystem !== "execution-root" ||
    !deps.policy.envAllowlist.includes("PATH") ||
    Object.hasOwn(deps.policy.pinnedEnv ?? {}, "PATH") ||
    selectEnforcingBackend(platform, availability, "execution-root") !== "seatbelt"
  )
    return undefined;
  return localGitDirectory(deps, cwd);
}

function localGitDirectory(deps: RunCommandDeps, cwd: string): RepositoryGit {
  const onSwept = deps.onDescendantsSwept;
  try {
    const metadata = workspaceFsOf(deps).stat(join(cwd, ".git"));
    if (!metadata.isDirectory || metadata.isSymbolicLink)
      return recordGitAdmission(onSwept, "no-checkout");
  } catch (error) {
    const absent = error instanceof Error && "code" in error && error.code === "ENOENT";
    return recordGitAdmission(onSwept, absent ? "no-checkout" : "lookup-failed");
  }
  const first = checkAppleGit(
    onSwept,
    "/Library/Developer/CommandLineTools/usr/bin/git",
    "attested",
  );
  return first.path === undefined
    ? checkAppleGit(
        onSwept,
        "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
        "fallback-attested",
      )
    : first;
}

function checkAppleGit(
  onSwept: DescendantSweepEvidence | undefined,
  candidate: NonNullable<IsolatedRunPlan["executionGit"]>,
  admission: "attested" | "fallback-attested",
): RepositoryGit {
  try {
    return attestDarwinGitExecutable(candidate).path === candidate
      ? recordGitAdmission(onSwept, admission, candidate)
      : recordGitAdmission(onSwept, "attestation-failed");
  } catch {
    // Missing and untrusted candidates are equivalent for admission. Never log the host error.
    return recordGitAdmission(onSwept, "attestation-failed");
  }
}

function planIsolatedSpawnTarget(
  input: RunCommandInput,
  deps: RunCommandDeps,
  executable: HostExecutable,
  cwd: string,
  deadline: WindowsStepDeadline,
  host: {
    readonly availability: BackendAvailability;
    readonly platform: NodeJS.Platform;
    readonly executionHome: string | undefined;
  },
): SpawnPlan {
  const { availability, executionHome, platform } = host;
  const repositoryGit = seatbeltRepositoryGit(deps, cwd, availability, platform);
  const decision = planIsolatedRun(
    {
      command: isolatedInnerExecutable(input.command, executable, deps, availability, platform),
      args: input.args,
      cwd,
      network: deps.policy.network,
      filesystem: deps.policy.filesystem ?? "inherit",
      ...(executionHome === undefined ? {} : { executionTmp: executionHome }),
      executionGit: repositoryGit?.path,
    },
    availability,
    platform,
  );
  if (decision.kind === "fail-closed") {
    throw new CommandDeniedError(decision.reason, input.command);
  }
  if (decision.kind === "passthrough") {
    return { command: executable(), args: input.args, attestation: decision.attestation };
  }
  if (decision.attestation.backend === "windows-appcontainer") {
    return windowsStepTarget(input, deps, executable, decision, cwd, deadline);
  }
  return {
    command: resolveWrapperExecutable(decision.command, deps),
    args: isolatedWrapperArgs(decision, deps, cwd, input.command),
    attestation: decision.attestation,
    repositoryGit,
  };
}

function windowsStepTarget(
  input: RunCommandInput,
  deps: RunCommandDeps,
  executable: HostExecutable,
  decision: Extract<ReturnType<typeof planIsolatedRun>, { kind: "wrapped" }>,
  cwd: string,
  deadline: WindowsStepDeadline,
): SpawnPlan {
  const supervisor = deps.windowsStepSupervisor;
  if (supervisor === undefined) {
    throw new CommandDeniedError("the Windows step supervisor is unavailable", input.command);
  }
  const prepare = supervisor.prepare;
  if (prepare === undefined) {
    return {
      prepareStep: () => bindWindowsStepTarget(input, deps, executable, decision, supervisor),
    };
  }
  // An ordinary verification shares one wall clock across slot wait, custody and execution.
  deadline.beginPreparation();
  return {
    prepareStep: () =>
      prepareWindowsStepTarget(input, deps, cwd, deadline, supervisor, prepare, (prepared, copy) =>
        bindWindowsStepTarget(
          input,
          deps,
          hostExecutable(input, deps),
          decision,
          { ...supervisor, acquire: prepared.acquire },
          copy,
        ),
      ),
  };
}

async function prepareWindowsStepTarget(
  input: RunCommandInput,
  deps: RunCommandDeps,
  cwd: string,
  deadline: WindowsStepDeadline,
  supervisor: WindowsStepSupervisor,
  prepare: NonNullable<WindowsStepSupervisor["prepare"]>,
  bind: (
    prepared: PreparedWindowsStepSupervisorCopy,
    npmCopy: WindowsStepNpmCopy | undefined,
  ) => SpawnTarget,
): Promise<SpawnTarget> {
  let prepared: PreparedWindowsStepSupervisorCopy | undefined;
  try {
    deadline.check();
    prepared = await prepare(deadline.signal);
    deadline.check();
    // Compared after that wait and right before the start; no grant is held yet.
    const npmCopy =
      supervisor.npmCopies === undefined
        ? undefined
        : await requiredNpmCopy(
            stepNodeInput(input, deps, resolveExecutable(input, deps), supervisor),
            supervisor.npmCopies,
            deadline.signal,
          );
    deadline.check();
    // Custody waits on Windows subprocesses. No workspace or toolchain grant can cross that wait.
    if (resolveCwd(deps, input.cwd) !== cwd) {
      throw new CommandDeniedError(STEP_PROTECTION.cwd, input.command);
    }
    validateRunCommandInput(input, deps);
    return bind(prepared, npmCopy);
  } catch (error) {
    const failure = deadline.failure() ?? error;
    await prepared?.discard();
    throw failure;
  }
}

function stepNodeInput(
  input: RunCommandInput,
  deps: RunCommandDeps,
  executable: string,
  supervisor: WindowsStepSupervisor,
): WindowsStepNodeInput {
  return {
    command: input.command,
    executable,
    args: input.args,
    executionRoot: windowsExecutionRoot(workspaceFsOf(deps), deps.workspace.root, input.command),
    stepNode: supervisor.stepNode,
    probe: deps.windowsStepNodeProbe ?? nodeWindowsStepNodeProbe,
  };
}

function bindWindowsStepTarget(
  input: RunCommandInput,
  deps: RunCommandDeps,
  executable: HostExecutable,
  decision: Extract<ReturnType<typeof planIsolatedRun>, { kind: "wrapped" }>,
  supervisor: WindowsStepSupervisor,
  npmCopy?: WindowsStepNpmCopy,
): SpawnTarget {
  const resolved = executable();
  const planned = stepNodeInput(input, deps, resolved, supervisor);
  const plan = planWindowsStepNode({ ...planned, npmCopy });
  const applied = plan.kind === "applied" ? plan : undefined;
  const launch: WindowsStepLaunch = {
    ...windowsStepLaunch(
      windowsStepInvocation(input, deps, resolved, plan),
      applied?.grantExecutable ?? resolved,
      planned.executionRoot,
      supervisor,
      input.command,
      applied?.stepNode.directory,
    ),
    npmCopy: applied?.npmCopy,
  };
  const copy = supervisor.acquire(launch.grants.map((grant) => grant.path));
  // Recorded once the step holds its supervisor copy, so a refused step logs no launch decision.
  try {
    if (plan.kind !== "none") supervisor.stepNode?.record(plan.decision);
  } catch (error) {
    copy.release();
    throw error;
  }
  return {
    command: copy.path,
    args: decision.args,
    attestation: decision.attestation,
    windowsStep: {
      launch,
      npmHome: applied?.npmHome,
      drives: copy.drives,
      release: onceOnly(copy.release),
      refused: copy.refused,
      drivesReleased: copy.drivesReleased,
    },
  };
}

// The step's own launch: the step Node.js for `node`, `npm` and `npx` when the plan says so (#4492),
// otherwise the resolved executable, through cmd.exe for a command script.
function windowsStepInvocation(
  input: RunCommandInput,
  deps: RunCommandDeps,
  resolved: string,
  plan: ReturnType<typeof planWindowsStepNode>,
): ReturnType<typeof planWindowsShellInvocation> {
  if (plan.kind === "applied" && plan.invocation !== undefined) {
    return plan.invocation;
  }
  return planWindowsShellInvocation(resolved, input.args, {
    platform: "win32",
    env: deps.processEnv,
  });
}

// The two questions the step Node.js plan asks of the file system (#4492). A script that is not
// there is an ordinary condition for the plan: it falls back to the install's `.cmd`. Any other
// failure to stat it surfaces as the step's own launch error instead of being read as "absent".
const nodeWindowsStepNodeProbe: WindowsStepNodeProbe = {
  isFile: (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true,
  realPath: realWindowsSearchPathEntry,
};

function onceOnly(action: () => void): () => void {
  let done = false;
  return (): void => {
    if (done) return;
    done = true;
    action();
  };
}

function isolatedInnerExecutable(
  command: string,
  executable: HostExecutable,
  deps: RunCommandDeps,
  availability: BackendAvailability,
  platform: NodeJS.Platform,
): string {
  const backend = selectEnforcingBackend(
    platform,
    availability,
    deps.policy.filesystem ?? "inherit",
  );
  if (backend !== "container-docker" && backend !== "container-podman") return executable();
  // Host symlinks (npm -> npm-cli.js, npm.CMD) are not executable names in the container image.
  // The already-allowlisted bare request is resolved from that image's own trusted PATH instead, so
  // the host is never asked for it: a tool the host lacks must not deny a step the image runs, and
  // one the host has proves nothing about the image (#4068 W8). `isCommandAllowed` has already
  // refused an empty, NUL-bearing or path-shaped name before any target is built.
  return command;
}

function isolatedWrapperArgs(
  decision: Extract<ReturnType<typeof planIsolatedRun>, { kind: "wrapped" }>,
  deps: RunCommandDeps,
  cwd: string,
  command: string,
): readonly string[] {
  if (decision.attestation.backend !== "container-docker") return decision.args;
  try {
    const endpoint = resolveLocalDockerEndpoint(
      deps.processEnv,
      cwd,
      deps.platform ?? process.platform,
    );
    if (endpoint.kind === "unavailable") throw new CommandDeniedError(endpoint.reason, command);
    return ["--host", endpoint.host, ...decision.args];
  } catch (error) {
    if (error instanceof LocalDockerEndpointUnavailableError) {
      throw new CommandDeniedError(error.reason, command);
    }
    throw error;
  }
}

function appendCapped(buffers: Buffers, sink: Buffer[], chunk: Buffer, max: number): boolean {
  // Count every arriving byte BEFORE the cap so attempted reflects bytes dropped past max.
  buffers.attempted += chunk.length;
  if (buffers.truncated) {
    return false;
  }
  const remaining = max - buffers.total;
  if (chunk.length <= remaining) {
    sink.push(chunk);
    buffers.total += chunk.length;
    return false;
  }
  if (remaining > 0) {
    sink.push(chunk.subarray(0, remaining));
    buffers.total = max;
  }
  buffers.truncated = true;
  return true; // signals the caller to kill the child (flood protection)
}

// The retain-head-tail counterpart of appendCapped: every byte is counted, the retained windows stay
// bounded, and only an absolute runaway (bytes arrived past `runawayOutputBytes`) answers true.
function appendRetained(
  buffers: Buffers,
  window: StreamWindow,
  chunk: Buffer,
  runawayOutputBytes: number,
): boolean {
  buffers.attempted += chunk.length;
  if (buffers.truncated) return false;
  if (buffers.attempted > runawayOutputBytes) {
    buffers.truncated = true;
    return true;
  }
  appendWindow(window, chunk);
  return false;
}

// The runaway ceiling of a retain-head-tail command that names none: 1 GiB arrived across stdout and
// stderr. Far beyond any realistic CI log, still reached within seconds by an endless writer.
const DEFAULT_RUNAWAY_OUTPUT_BYTES = 1_073_741_824;

function runawayCeiling(policy: SandboxPolicy): number {
  return policy.runawayOutputBytes ?? DEFAULT_RUNAWAY_OUTPUT_BYTES;
}

interface RunState {
  settled: boolean;
  // Node emits "spawn" only after the child process was created successfully. An "error" before
  // that event is a spawn failure and owns no live process; an "error" after it may leave the
  // child running, so ownership, HOME and termination timers must remain until "close".
  spawnConfirmed: boolean;
  timedOut: boolean;
  // The FIRST terminal trigger, set exactly once by terminate(). Later triggers are no-ops: they
  // must not re-signal an already-terminated tree, arm a second grace timer (whose orphaned
  // callback would taskkill a raw pid after settle), or rewrite the evidence/error class the first
  // trigger established.
  terminalReason: CommandTerminationReason | undefined;
  spawnCallbackError: Error | undefined;
  childProcessError: Error | undefined;
  timer: NodeJS.Timeout | undefined;
  graceTimer: NodeJS.Timeout | undefined;
  escalationAt: number | undefined;
  // The grace timer hands the raw-pid escalation to the check phase. This gives libuv one poll
  // phase to publish an exit observed while synchronous taskkill blocked the event loop, before we
  // decide whether that pid still belongs to this child.
  graceImmediate: NodeJS.Immediate | undefined;
  onAbort: (() => void) | undefined;
  // The ephemeral HOME dir to remove once after the command settles, and the provider that owns
  // its removal. `homeCleaned` makes the cleanup idempotent (close AND error both call cleanup()).
  home: HomeProvider | undefined;
  homeDir: string | undefined;
  homeCleaned: boolean;
  windowsTerminationReservation: WindowsTerminationReservation | undefined;
  // A `windows-appcontainer` step (#4496): the supervisor's answers, the descriptor that ends the
  // step, and the removal of the supervisor copy, run once when the run settles.
  windowsStep: WindowsStepState | undefined;
  // A macOS execution-root step (#4878): the custody of its sandbox instance, and the failure its
  // sweep left when it could not prove that every process of the step ended.
  darwinCustody: DarwinStepCustody | undefined;
  descendantFailure: Error | undefined;
  // Whether the step's command had run out of time when it exited. The sweep that follows is
  // cleanup time, not step time, so it never turns a timely exit into a timeout.
  timedOutAtExit: boolean | undefined;
}

interface WindowsStepState {
  readonly optional: WindowsStepLaunch["optional"];
  readonly npmHome: string | undefined;
  readonly drivesReleased: (() => boolean) | undefined;
  readonly responses: WindowsStepResponses;
  readonly release: () => void;
  readonly refused: (code: number, launched: boolean) => void;
  control: Writable | undefined;
  pipeFailed?: true;
  answers: Readable | undefined;
  completion: WindowsStepCompletion | undefined;
  stopCleanup?:
    { readonly originalEscalationAt: number; readonly reason: "abort" | "timeout" } | undefined;
}

interface WindowsStepCompletion {
  readonly exitCode: number;
  readonly finishedAt: number;
}

// Resolves the validated cwd. Lexical containment first, then symlink containment via realpath
// (S-H1): a cwd that is a symlink escaping the root or resolving into an always-denied path must
// not become the spawn cwd. The returned path is the canonical real path that was checked, so the
// effectful spawn does not receive a weaker lexical path. Both denial cases surface as workspace path
// errors, which the host maps to a tool error — the command never spawns.
function resolveCwd(deps: RunCommandDeps, cwd: string | undefined): string {
  const lexical = resolveWithinWorkspace(deps.workspace.root, cwd ?? ".");
  const fs = workspaceFsOf(deps);
  const rel = lexical.slice(deps.workspace.root.length).replace(/^[/\\]/, "");
  if (isDenied(rel === "" ? (cwd ?? ".") : rel)) {
    throw new PathDeniedError("path matches an always-on deny pattern", cwd ?? ".");
  }
  const info = containedRealPathInfo(fs, deps.workspace.root, lexical);
  if (isDenied(info.realRelative)) {
    throw new PathDeniedError("path matches an always-on deny pattern", cwd ?? ".");
  }
  return info.path;
}

interface BuildResultOptions {
  readonly input: RunCommandInput;
  readonly buffers: Buffers;
  readonly state: RunState;
  readonly exitCode: number | null;
  readonly termSignal: NodeJS.Signals | null;
  readonly deps: RunCommandDeps;
  readonly startedAt: number;
  readonly finishedAt: number | undefined;
  readonly attestation: SandboxAttestation | undefined;
}

/** The scrub set of the default output mode: every non-allowlisted parent env value plus the
 * declared credentials. One computation for the spawn boundary and for a typed reader that holds
 * content-bearing text to the same standard (the pull-request body read in git-pr-node). */
export function defaultOutputScrubSecrets(
  processEnv: NodeJS.ProcessEnv,
  policy: SandboxPolicy,
): readonly string[] {
  return [
    ...collectSensitiveEnvValues(processEnv, policy.envAllowlist),
    ...collectCredentialEnvValues(processEnv, policy.credentialEnvAllowlist ?? []),
  ];
}

// `machine-metadata`: the credential floor only (literal credential values, URL credentials, private
// keys, issuer-shaped tokens). The full redactor additionally infers source code or YAML from the
// text and masks the rest of the output when that projection refuses, which closed machine
// metadata (index stat, object ids, paths) must never be exposed to (U-25).
function credentialFloor(text: string, secrets: readonly string[]): string {
  return redactCredentialShapes(text, secrets, false);
}

function outputScrubSecrets(deps: RunCommandDeps): readonly string[] {
  const mode = deps.policy.outputScrub;
  return mode === "credentials-only" || mode === "machine-metadata"
    ? collectCredentialLikeEnvValues(deps.processEnv, deps.policy.credentialEnvAllowlist ?? [])
    : defaultOutputScrubSecrets(deps.processEnv, deps.policy);
}

// Only a complete stdout can be compared: a retained window has already dropped its middle.
function handExactStdout(input: RunCommandInput, buffers: Buffers): void {
  if (input.onStdoutBytes === undefined || buffers.window !== undefined) return;
  input.onStdoutBytes(Buffer.concat(buffers.out));
}

function buildResult(options: BuildResultOptions): CommandResult {
  const { input, buffers, state, exitCode, termSignal, deps, startedAt, finishedAt, attestation } =
    options;
  // A credential the policy deliberately handed to the child is still scrubbed on the way out: a
  // forwarded token must never survive into stdout/stderr, and from there into a rejection
  // classifier, an error, an evidence record or a diagnostic.
  // `credentials-only` narrows the set to credential values (by governed name, credential-shaped
  // name and the policy's own list) for the one read whose stdout is the value the caller needs;
  // every other policy keeps the fail-closed default of scrubbing every non-allowlisted value.
  const secrets = outputScrubSecrets(deps);
  const attest = attestation === undefined ? {} : { attestation };
  if (buffers.truncated) {
    // Real over-cap byte count from the raw arrival counter (ADR-0054 D5). Clamped at 0 so a
    // straggler-free run never reports a negative value. Omitted entirely on the non-truncated
    // path (exactOptionalPropertyTypes: absent means "nothing omitted", never 0).
    const omitted = Math.max(0, buffers.attempted - deps.policy.maxOutputBytes);
    return {
      command: input.command,
      args: input.args,
      exitCode,
      signal: termSignal,
      stdout: TRUNCATED_OUTPUT_MARKER,
      stderr: TRUNCATED_OUTPUT_MARKER,
      durationMs: (finishedAt ?? deps.now()) - startedAt,
      timedOut: state.timedOut,
      truncated: true,
      omittedByteCount: omitted,
      ...attest,
    };
  }
  handExactStdout(input, buffers);
  const originalOut = (
    buffers.window ? windowText(buffers.window.out, secrets) : Buffer.concat(buffers.out)
  ).toString("utf8");
  const originalErr = (
    buffers.window ? windowText(buffers.window.err, secrets) : Buffer.concat(buffers.err)
  ).toString("utf8");
  const scrub = deps.policy.outputScrub === "machine-metadata" ? credentialFloor : redact;
  const stdout = scrub(originalOut, secrets);
  const stderr = scrub(originalErr, secrets);
  return {
    command: input.command,
    args: input.args,
    exitCode,
    signal: termSignal,
    stdout,
    stderr,
    ...(stdout === originalOut && stderr === originalErr ? {} : { outputRedacted: true as const }),
    durationMs: (finishedAt ?? deps.now()) - startedAt,
    timedOut: state.timedOut,
    truncated: buffers.truncated,
    ...retainedCounts(buffers, secrets),
    ...attest,
  };
}

// What "retain-head-tail" kept and dropped, only when it dropped something.
function retainedCounts(
  buffers: Buffers,
  secrets: readonly string[],
): {
  readonly retainedByteCount?: number;
  readonly discardedByteCount?: number;
} {
  const { window } = buffers;
  if (window === undefined || window.out.dropped + window.err.dropped === 0) return {};
  const kept = [window.out, window.err].reduce((sum, stream) => {
    const { head, tail } = windowParts(stream, secrets);
    return sum + head.length + tail.length;
  }, 0);
  return { retainedByteCount: kept, discardedByteCount: buffers.attempted - kept };
}

function cleanup(state: RunState, signal: AbortSignal): void {
  disarmCommandTriggers(state, signal);
  disarmTerminationEscalation(state);
  state.windowsTerminationReservation?.release();
  state.windowsStep?.release();
  state.darwinCustody?.release();
  // Remove the ephemeral HOME exactly once, on whichever settle path fires first (C5).
  if (!state.homeCleaned && state.home !== undefined && state.homeDir !== undefined) {
    state.homeCleaned = true;
    state.home.cleanup(state.homeDir);
  }
}

// Reports THE termination decision to the optional onTerminated seam — exactly once per
// terminated run (terminate() is single-flight), never on a clean exit. Fires from the initial
// BOTH termination steps — the initial SIGTERM and, since the escalation gained its own evidence
// line, the later SIGKILL. (This comment said "SIGTERM step only" until that second call site was
// added and it was not updated with it.) The win32 tree-kill disposition is already
// verified there (nodeWindowsTreeKill completes synchronously). A callback failure must never
// break termination — the same swallow-and-continue contract killGroup itself already holds for a
// misbehaving killWindowsTree.
function reportTermination(
  input: RunCommandInput,
  deps: RunCommandDeps,
  reason: CommandTerminationReason,
  childPid: number | undefined,
  windowsTreeKill: WindowsTreeKillDisposition,
  escalation?: WindowsTreeKillDisposition,
): void {
  const onTerminated = input.onTerminated ?? deps.onTerminated;
  if (childPid === undefined || onTerminated === undefined) {
    return;
  }
  try {
    // Conditional spread, not `escalation: undefined`: exactOptionalPropertyTypes distinguishes an
    // absent key from an explicit undefined, and the SIGTERM line must carry no key at all.
    onTerminated({
      reason,
      childPid,
      windowsTreeKill,
      ...(escalation === undefined ? {} : { escalation }),
    });
  } catch {
    // See the contract above: an evidence callback failure must never break termination.
  }
}

// The child has verifiably left the process table (or this run has settled). Guards the SIGKILL
// escalation: signalling a RAW pid after the handle is released is exactly the reused-pid hazard
// ADR-0006 D5 rules out, so an escalation that can no longer act on the original process must not
// act at all. `!= null` (not `!== null`) so a test double without exitCode/signalCode fields
// counts as still-running rather than as exited.
function childExited(child: ChildProcess, state: RunState): boolean {
  return state.settled || child.exitCode != null || child.signalCode != null;
}

function disarmCommandTriggers(state: RunState, signal: AbortSignal): void {
  if (state.timer !== undefined) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  if (state.onAbort !== undefined) {
    signal.removeEventListener("abort", state.onAbort);
    state.onAbort = undefined;
  }
}

// Makes the SIGKILL escalation eligible terminationGraceMs after the trigger. The timer is armed
// before the synchronous Windows tree-kill so that blocking work cannot silently shift the grace
// deadline later; its callback necessarily runs once the event loop is available again.
// SINGLE-FLIGHT: only the first
// trigger acts. Competing triggers (abort vs timeout vs output-cap vs a spawn-callback failure)
// previously each re-signalled the tree and re-armed the grace timer, overwriting the tracked
// handle — cleanup() then cleared only the LAST timer and the orphaned earlier one fired
// `taskkill /T /F` against a raw pid AFTER the run had settled and Node had released the handle
// keeping that pid reserved.
function terminate(
  child: ChildProcess,
  deps: RunCommandDeps,
  state: RunState,
  input: RunCommandInput,
  reason: CommandTerminationReason,
): void {
  if (state.settled || state.terminalReason !== undefined) {
    return;
  }
  state.terminalReason = reason;
  state.timedOut = reason === "timeout";
  // Disarm the competing triggers now that the terminal cause is fixed: the timeout timer must not
  // later rewrite an abort into CommandTimeoutError, and the abort listener must not re-enter.
  disarmCommandTriggers(state, input.signal);
  const escalationAt = globalThis.performance.now() + deps.policy.terminationGraceMs;
  armTerminationEscalation(child, deps, state, input, reason, escalationAt);
  // The SAME guard the SIGKILL escalation below carries, and for the same reason — it was missing
  // here. `state.settled` is set at 'close', but Node releases the child handle at 'exit', and
  // 'data' events keep arriving in the window between the two. An output-cap trigger firing in that
  // window reached this line with a pid Node no longer holds reserved, so a `taskkill /PID <pid> /T
  // /F` could land on a REUSED pid — some unrelated process on the customer's machine. ADR-0006 D5
  // called that hazard unreachable on the strength of the held handle; the escalation path needed
  // this check to make that true, and this path needs it just as much.
  // The evidence line is still emitted: "not-attempted" records that termination ran and
  // deliberately did not signal, which is a different fact from a tree-kill that failed.
  const disposition = childExited(child, state)
    ? "not-attempted"
    : firstTermination(child, state, terminationKillDeps(deps, state));
  reportTermination(input, deps, reason, child.pid, disposition);
}

function terminationKillDeps(deps: RunCommandDeps, state: RunState): KillGroupDeps {
  return {
    platform: deps.platform ?? process.platform,
    processEnv: deps.processEnv,
    killWindowsTree:
      deps.killWindowsTree ?? state.windowsTerminationReservation?.kill ?? nodeWindowsTreeKill,
  };
}

function disarmTerminationEscalation(state: RunState): void {
  clearTimeout(state.graceTimer);
  clearImmediate(state.graceImmediate);
  state.graceTimer = undefined;
  state.graceImmediate = undefined;
  state.escalationAt = undefined;
}

function armTerminationEscalation(
  child: ChildProcess,
  deps: RunCommandDeps,
  state: RunState,
  input: RunCommandInput,
  reason: CommandTerminationReason,
  escalationAt: number,
): void {
  state.escalationAt = escalationAt;
  const remaining = Math.max(0, Math.ceil(escalationAt - globalThis.performance.now()));
  state.graceTimer = setTimeout(() => {
    state.graceTimer = undefined;
    // A synchronous taskkill may have queued exit while the timer was overdue. Wait for the
    // check phase to revalidate the handle before any escalation can act on its PID.
    state.graceImmediate = setImmediate(() => {
      state.graceImmediate = undefined;
      state.escalationAt = undefined;
      if (childExited(child, state)) return;
      const escalated = killGroup(child, "SIGKILL", terminationKillDeps(deps, state));
      reportTermination(input, deps, reason, child.pid, escalated, escalated);
    });
    state.graceImmediate.unref();
  }, remaining);
  state.graceTimer.unref();
}

// A Windows step is ended through its supervisor, which terminates the whole job, reaps it and
// revokes the tree's grants (#4496). The grace escalation still ends the supervisor itself, whose
// Job Object then ends every process of the step.
function firstTermination(
  child: ChildProcess,
  state: RunState,
  killDeps: KillGroupDeps,
): WindowsTreeKillDisposition {
  const control = state.windowsStep?.control;
  if (control === undefined || state.terminalReason === "supervisor-cleanup")
    return killGroup(child, "SIGTERM", killDeps);
  if (control.writable) control.write(windowsStepTerminateFrame());
  return "not-attempted";
}

function wireStreams(
  child: ChildProcess,
  buffers: Buffers,
  deps: RunCommandDeps,
  state: RunState,
  input: RunCommandInput,
): void {
  const { window } = buffers;
  const onData =
    (sink: Buffer[], stream: StreamWindow | undefined) =>
    (chunk: Buffer): void => {
      const runaway =
        stream === undefined
          ? appendCapped(buffers, sink, chunk, deps.policy.maxOutputBytes)
          : appendRetained(buffers, stream, chunk, runawayCeiling(deps.policy));
      if (runaway && state.windowsStep?.completion === undefined) {
        terminate(child, deps, state, input, "output-cap"); // output flood → kill
      }
    };
  child.stdout?.on("data", onData(buffers.out, window?.out));
  child.stderr?.on("data", onData(buffers.err, window?.err));
}

interface ExecContext {
  readonly child: ChildProcess;
  readonly input: RunCommandInput;
  readonly deps: RunCommandDeps;
  readonly buffers: Buffers;
  readonly state: RunState;
  readonly startedAt: number;
  readonly attestation: SandboxAttestation | undefined;
  readonly deadline: WindowsStepDeadline;
}

function settleClosedChild(
  ctx: ExecContext,
  code: number | null,
  signalName: NodeJS.Signals | null,
  resolve: (r: CommandResult) => void,
  reject: (e: unknown) => void,
): void {
  if (ctx.state.settled) return;
  ctx.state.settled = true;
  // The step has ended. Releasing its drives and copy spends cleanup time, not the step budget.
  const completion = ctx.state.windowsStep?.completion;
  const timedOut =
    completion === undefined && (ctx.state.timedOutAtExit ?? commandTimedOutAtClose(ctx));
  cleanup(ctx.state, ctx.input.signal);
  const exitCode =
    completion === undefined
      ? unconfirmedExitCode(ctx, code, timedOut)
      : completedStepExitCode(ctx, completion, code);
  if (exitCode instanceof Error) {
    reject(exitCode);
    return;
  }
  resolve(
    buildResult({
      input: ctx.input,
      buffers: ctx.buffers,
      state: ctx.state,
      exitCode,
      termSignal: completion === undefined ? signalName : null,
      deps: ctx.deps,
      startedAt: ctx.startedAt,
      finishedAt: completion?.finishedAt,
      attestation: ctx.attestation,
    }),
  );
}

function unconfirmedExitCode(
  ctx: ExecContext,
  code: number | null,
  timedOut: boolean,
): number | null | Error {
  // A step whose processes could not all be proven ended fails closed, whatever else happened.
  if (ctx.state.descendantFailure !== undefined) return ctx.state.descendantFailure;
  if (ctx.state.spawnCallbackError !== undefined) return ctx.state.spawnCallbackError;
  if (ctx.state.childProcessError !== undefined) return ctx.state.childProcessError;
  if (timedOut) return new CommandTimeoutError("command timed out", timeoutOf(ctx));
  if (ctx.input.signal.aborted) return new CommandCancelledError("command cancelled");
  return settledExitCode(ctx, code);
}

function completedStepExitCode(
  ctx: ExecContext,
  completion: WindowsStepCompletion,
  supervisorCode: number | null,
): number | Error {
  if (
    ctx.state.terminalReason !== "supervisor-cleanup" &&
    (supervisorCode !== 0 || ctx.state.childProcessError !== undefined)
  ) {
    reportTermination(ctx.input, ctx.deps, "supervisor-cleanup", ctx.child.pid, "not-attempted");
  }
  // The protocol is terminal at REAPED. Further bytes on that descriptor invalidate the proof.
  return ctx.state.windowsStep?.responses.answer().kind === "reaped"
    ? completion.exitCode
    : new Error("the Windows step supervisor sent an invalid terminal proof");
}

function commandTimedOutAtClose(ctx: ExecContext): boolean {
  return (
    ctx.state.timedOut ||
    (ctx.state.terminalReason === undefined &&
      ctx.deadline.failure() instanceof CommandTimeoutError)
  );
}

/** Only a proven non-start. The Workbench must still authorize any host execution. */
export class WindowsStepUnavailableError extends CommandDeniedError {
  public readonly reason: keyof typeof STEP_UNAVAILABLE;

  public constructor(command: string, reason: keyof typeof STEP_UNAVAILABLE) {
    super("isolation unavailable: " + STEP_UNAVAILABLE[reason], command);
    this.reason = reason;
  }
}

function completeGrantRefusal(
  ctx: ExecContext,
  step: WindowsStepState,
  exit: number | null,
): boolean {
  return (
    exit === 1 &&
    ctx.child.signalCode == null &&
    ctx.state.spawnConfirmed &&
    !step.pipeFailed &&
    step.answers?.readableEnded === true
  );
}

function revokedSilently({ child, buffers }: ExecContext): boolean {
  if (buffers.attempted !== 0) return false;
  return child.stdout?.readableEnded === true && child.stderr?.readableEnded === true;
}

// The pinned supervisor revokes partial grants before replying and writes a diagnostic
// to stderr if revocation fails. Wait for close, clean EOF on all pipes and unmapping.
function grantRefusal(ctx: ExecContext, step: WindowsStepState, exit: number | null): Error {
  const command = ctx.input.command;
  if (!revokedSilently(ctx)) return new CommandDeniedError(STEP_PROTECTION.revoke, command);
  if (!step.drivesReleased?.()) return new CommandDeniedError(STEP_PROTECTION.release, command);
  if (step.optional && completeGrantRefusal(ctx, step, exit))
    return new WindowsStepToolchainError(command, step.optional);
  return new CommandDeniedError(windowsStepRefusal(8), command);
}

// Whether the refused attempt left nothing behind: no diagnostic, every pipe closed, every drive
// letter gone. Only then may the step be started again with other grants.
function revokedCompletely(ctx: ExecContext, step: WindowsStepState, exit: number | null): boolean {
  if (!revokedSilently(ctx) || step.drivesReleased?.() !== true) return false;
  return completeGrantRefusal(ctx, step, exit);
}

function refusedWindowsStep(
  ctx: ExecContext,
  step: WindowsStepState,
  exit: number | null,
  refusal: number,
): Error {
  const launched = step.responses.launched();
  step.refused(refusal, launched);
  if (launched)
    return new Error(
      "the Windows step supervisor failed after the step started (" + String(refusal) + ")",
    );
  if (step.responses.refusedGrants()) {
    if (step.npmHome !== undefined && revokedCompletely(ctx, step, exit))
      return new WindowsStepNpmGrantError(ctx.input.command, step.npmHome);
    if (step.optional || ctx.buffers.attempted > 0) return grantRefusal(ctx, step, exit);
  }
  return new CommandDeniedError(windowsStepRefusal(refusal), ctx.input.command);
}

// A Windows step's exit code is the one the supervisor reaped; the supervisor's own exit code only
// says whether it could answer. A refused launch never ran the step (#4496).
function settledExitCode(ctx: ExecContext, code: number | null): number | null | Error {
  const step = ctx.state.windowsStep;
  if (step === undefined) return code;
  const answer = step.responses.answer();
  if (answer.kind === "reaped") return answer.exitCode;
  // A step Keiko ended itself (an output flood) whose supervisor the grace escalation ended before
  // it reaped: the termination decides the result, as for any other ended command.
  if (ctx.state.terminalReason !== undefined) return code;
  if (answer.kind === "refused") return refusedWindowsStep(ctx, step, code, answer.code);
  if (answer.kind === "pending" || answer.kind === "prepared") {
    return missingWindowsStepReply(ctx, step);
  }
  return new Error("the Windows step supervisor ended without reporting the step's exit");
}

function missingWindowsStepReply(ctx: ExecContext, step: WindowsStepState): CommandDeniedError {
  step.refused(0, false);
  return new CommandDeniedError(
    "isolation unavailable: " + STEP_PROTECTION.stopped,
    ctx.input.command,
  );
}

// Creation may throw or report an error before "spawn". Neither ran the verification command.
// Code zero is reserved for the host refusal, before the supervisor could issue a protocol code.
function commandSpawnError(
  state: RunState,
  command: string,
  error: Error,
  pidlessEvent = false,
): Error {
  if (
    state.windowsStep === undefined ||
    !windowsCreationUnavailable(error, pidlessEvent ? "no-pid" : "spawn-call")
  )
    return error;
  state.windowsStep.refused(0, false);
  return new WindowsStepUnavailableError(command, "spawn-refused");
}

function settleChildProcessError(
  ctx: ExecContext,
  error: Error,
  reject: (e: unknown) => void,
): void {
  if (ctx.state.settled) return;
  if (ctx.state.windowsStep?.completion !== undefined) {
    ctx.state.childProcessError = error;
    return;
  }
  // A supervisor with a PID owns a process even if the spawn event has not arrived yet.
  const createdStep = ctx.state.windowsStep !== undefined && ctx.child.pid !== undefined;
  if (!ctx.state.spawnConfirmed && !createdStep) {
    ctx.state.settled = true;
    cleanup(ctx.state, ctx.input.signal);
    reject(
      ctx.state.spawnCallbackError ?? commandSpawnError(ctx.state, ctx.input.command, error, true),
    );
    return;
  }
  // A ChildProcess can emit "error" after a successful "spawn". That is not proof of exit: keep
  // the handle and ephemeral HOME, request bounded termination once, and settle only on "close".
  if (ctx.state.terminalReason === undefined) {
    ctx.state.childProcessError = error;
    terminate(ctx.child, ctx.deps, ctx.state, ctx.input, "child-process-error");
  }
}

function settleOnClose(
  ctx: ExecContext,
  resolve: (r: CommandResult) => void,
  reject: (e: unknown) => void,
): void {
  const custody = ctx.state.darwinCustody;
  if (custody !== undefined) {
    // The command's exit starts the sweep; its stdio may stay open until the sweep ends a holder.
    ctx.child.once("exit", () => {
      ctx.state.timedOutAtExit = commandTimedOutAtClose(ctx);
      disarmCommandTriggers(ctx.state, ctx.input.signal);
      void endDarwinStep(ctx, custody);
    });
  }
  ctx.child.on("close", (code, signalName) => {
    if (custody === undefined || ctx.state.settled) {
      settleClosedChild(ctx, code, signalName, resolve, reject);
      return;
    }
    void endDarwinStep(ctx, custody).then(() => {
      settleClosedChild(ctx, code, signalName, resolve, reject);
    });
  });
  ctx.child.once("spawn", () => {
    ctx.state.spawnConfirmed = true;
  });
  ctx.child.on("error", (error) => {
    settleChildProcessError(ctx, error, reject);
  });
  // #4068: an unheard pipe error is an uncaught exception that terminates the server. Before
  // "spawn", a refused CreateProcess (a Windows cwd at or above MAX_PATH) destroys both pipes with
  // `read ENOTCONN` and the child's own error follows with the real cause, so only a pipe that
  // fails on a running child is a failure of its own.
  const onPipeError = (error: Error): void => {
    if (ctx.state.spawnConfirmed) settleChildProcessError(ctx, error, reject);
  };
  ctx.child.stdout?.on("error", onPipeError);
  ctx.child.stderr?.on("error", onPipeError);
}

function timeoutOf(ctx: ExecContext): number {
  return ctx.input.timeoutMs ?? ctx.deps.policy.defaultTimeoutMs;
}

function armTimersAndAbort(ctx: ExecContext): void {
  if (ctx.state.windowsStep?.completion !== undefined) return;
  const remaining = ctx.deadline.remaining();
  const onTimeout = (): void => {
    terminate(ctx.child, ctx.deps, ctx.state, ctx.input, "timeout");
  };
  const onAbort = (): void => {
    terminate(ctx.child, ctx.deps, ctx.state, ctx.input, "abort");
  };
  const expired = remaining !== undefined && remaining <= 0;
  if (!expired) {
    ctx.state.timer = setTimeout(
      onTimeout,
      remaining === undefined ? timeoutOf(ctx) : Math.ceil(remaining),
    );
    ctx.state.timer.unref();
  }
  ctx.state.onAbort = onAbort;
  if (expired && ctx.deadline.failure() instanceof CommandTimeoutError) {
    onTimeout();
  } else if (ctx.input.signal.aborted) {
    onAbort();
  } else {
    ctx.input.signal.addEventListener("abort", onAbort, { once: true });
  }
}

function asError(error: unknown, fallback: string): Error {
  return error instanceof Error ? error : new Error(fallback);
}

function validStdin(value: unknown): boolean {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8") <= 16_384;
  return value instanceof Uint8Array && value.byteLength <= 65_536;
}

function validateRunCommandInput(input: RunCommandInput, deps: RunCommandDeps): void {
  if (input.stdin !== undefined && !validStdin(input.stdin)) {
    throw new CommandDeniedError("command input exceeds the bounded stdin contract", input.command);
  }
  if (!Array.isArray(deps.policy.envAllowlist) || deps.policy.envAllowlist.length === 0) {
    throw new CommandDeniedError("sandbox envAllowlist must be a non-empty array", input.command);
  }
  const decision = isCommandAllowed(deps.commandRules, input.command, input.args);
  if (!decision.allowed) {
    throw new CommandDeniedError(decision.reason ?? "command denied", input.command);
  }
}

function resolveExecutable(input: RunCommandInput, deps: RunCommandDeps): string {
  const resolver = deps.resolveExecutable ?? defaultResolveExecutable;
  return resolver(input.command, {
    workspace: deps.workspace,
    processEnv: deps.processEnv,
    fs: workspaceFsOf(deps),
  });
}

// The command's host executable, resolved on first use and then reused. Every host-side target
// (inherited, passthrough, native isolation) resolves it before it spawns; a container step never
// does, because its image's PATH, not the host's, supplies the tool.
type HostExecutable = () => string;

function hostExecutable(input: RunCommandInput, deps: RunCommandDeps): HostExecutable {
  let resolved: string | undefined;
  return (): string => (resolved ??= resolveExecutable(input, deps));
}

function createRunState(
  home: HomeProvider | undefined,
  homeDir: string | undefined,
  windowsTerminationReservation: WindowsTerminationReservation | undefined,
): RunState {
  return {
    settled: false,
    spawnConfirmed: false,
    timedOut: false,
    terminalReason: undefined,
    spawnCallbackError: undefined,
    childProcessError: undefined,
    timer: undefined,
    graceTimer: undefined,
    escalationAt: undefined,
    graceImmediate: undefined,
    onAbort: undefined,
    home,
    homeDir,
    homeCleaned: false,
    windowsTerminationReservation,
    windowsStep: undefined,
    darwinCustody: undefined,
    descendantFailure: undefined,
    timedOutAtExit: undefined,
  };
}

// The home the child would inherit from the (already name-copied) env, or undefined when the
// parent carries none. Only a NON-EMPTY value counts, and HOME losing to an empty string must not
// hide a usable USERPROFILE — an empty HOME is not a home directory, it is an absent one.
function inheritedHome(env: Record<string, string>): string | undefined {
  for (const candidate of [env.HOME, env.USERPROFILE]) {
    if (candidate !== undefined && candidate.length > 0) {
      return candidate;
    }
  }
  return undefined;
}

// Applies the home-isolation decision LAST, so neither an inherited nor a pinned value can redirect
// it. Default ("ephemeral", ADR-0006 D2 Dimension 1 / C5): an empty per-run directory, so a
// home-dir credential lookup resolves to nothing. "inherit" is reserved for the governed git lanes
// that cannot function without the user's own git/SSH/gh configuration; a lane that asks to inherit
// while the parent carries no HOME falls back to the ephemeral home rather than running homeless.
function applyHomeIsolation(
  env: Record<string, string>,
  deps: RunCommandDeps,
  reservation: WindowsTerminationReservation | undefined,
  target: SpawnTarget,
  cwd: string,
): RunState {
  const windowsHost = deps.windowsWorkbenchHost !== undefined;
  const privateHome = confinedExecutionTarget(target) || windowsHost;
  if (deps.policy.homeIsolation === "inherit" && !privateHome) {
    const inherited = inheritedHome(env);
    if (inherited !== undefined) {
      env.HOME = inherited;
      env.USERPROFILE = inherited;
      return createRunState(undefined, undefined, reservation);
    }
  }
  const home = deps.home ?? executionHome(cwd, privateHome);
  const homeDir = target.executionHome ?? home.make();
  return initializeCommandHome({
    home,
    homeDir,
    cwd,
    privateHome,
    target,
    windowsHost,
    env,
    reservation,
  });
}

interface CommandHomeSetup {
  readonly home: HomeProvider;
  readonly homeDir: string;
  readonly cwd: string;
  readonly privateHome: boolean;
  readonly target: SpawnTarget;
  readonly windowsHost: boolean;
  readonly env: Record<string, string>;
  readonly reservation: WindowsTerminationReservation | undefined;
}

function initializeCommandHome({
  home,
  homeDir,
  cwd,
  privateHome,
  target,
  windowsHost,
  env,
  reservation,
}: CommandHomeSetup): RunState {
  try {
    if (privateHome) prepareConfinedHome(env, cwd, homeDir);
    if (target.windowsStep !== undefined || windowsHost) prepareWindowsStepHome(env, homeDir);
  } catch (error) {
    if (target.executionHome === undefined) home.cleanup(homeDir);
    throw error;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  return createRunState(home, homeDir, reservation);
}

// The child's home lives inside its execution root: Seatbelt confines writes to that root, and
// strict bubblewrap already mounted the run's own home there as /tmp.
function confinedExecutionTarget(target: SpawnTarget): boolean {
  if (target.executionHome !== undefined || target.windowsStep !== undefined) return true;
  return target.attestation?.backend === "seatbelt" && target.attestation.filesystemEnforced;
}

function executionHome(cwd: string, confined: boolean): HomeProvider {
  return confined
    ? { ...nodeHomeProvider, make: (): string => mkdtempSync(join(cwd, ".keiko-home-")) }
    : nodeHomeProvider;
}

function prepareConfinedHome(env: Record<string, string>, cwd: string, homeDir: string): void {
  const canonicalHome = realpathSync(homeDir);
  if (!isWithinWorkspace(cwd, canonicalHome) || canonicalHome === cwd) {
    throw new CommandDeniedError("sandbox temporary directory escaped the execution root", "node");
  }
  env.TMPDIR = canonicalHome;
}

// The step's tree may write only its execution root, so its temporary files and npm's cache go to
// the home inside it (#4496).
function prepareWindowsStepHome(env: Record<string, string>, homeDir: string): void {
  env.TEMP = homeDir;
  env.TMP = homeDir;
  env.npm_config_cache = join(homeDir, "npm-cache");
}

function reserveWindowsTermination(
  input: RunCommandInput,
  deps: RunCommandDeps,
): WindowsTerminationReservation | undefined {
  if ((deps.platform ?? process.platform) !== "win32" || deps.killWindowsTree !== undefined) {
    return undefined;
  }
  const reservation = (
    deps.windowsTerminationCapacity ?? productionWindowsTerminationCapacity
  ).reserve(deps.processEnv);
  if (reservation === undefined) {
    throw new CommandCapacityError("Windows termination capacity exhausted", input.command);
  }
  return reservation;
}

// A refused launch can leave unconnected input and control pipes. settleOnClose
// handles stdout, stderr and the authoritative creation error.
function observeUnconnectedPipes(child: Partial<Pick<ChildProcess, "stdio">>): void {
  child.stdio?.[0]?.on("error", () => undefined);
  for (const pipe of child.stdio?.slice(3) ?? []) pipe?.on("error", () => undefined);
}

function beginCommandExecution(
  input: RunCommandInput,
  deps: RunCommandDeps,
  deadline: WindowsStepDeadline,
): void {
  if (deps.windowsWorkbenchHost !== undefined) {
    deadline.check();
    if (!deps.windowsWorkbenchHost()) {
      throw new CommandDeniedError(
        "the Windows Workbench step is no longer authorized",
        input.command,
      );
    }
  }
  // An admission callback may have observed Stop or consumed the last of the budget.
  deadline.beginExecution();
}

function windowsStepState(step: NonNullable<SpawnTarget["windowsStep"]>): WindowsStepState {
  return {
    responses: new WindowsStepResponses(),
    optional: step.launch.optional,
    npmHome: step.npmHome,
    drivesReleased: step.drivesReleased,
    release: step.release,
    refused: step.refused,
    control: undefined,
    answers: undefined,
    completion: undefined,
  };
}

function lendRunDirectories(
  state: RunState,
  cwd: string,
  target: SpawnTarget,
  env: Record<string, string>,
): (pid: number | undefined) => void {
  const launch = target.windowsStep?.launch;
  const directories = [
    state.homeDir,
    cwd,
    launch?.pathPrefix,
    launch?.npmCopy,
    dirname(target.command),
    env.npm_config_cache,
    ...target.args,
  ];
  const record = lendTempDirectories(directories);
  // A package manager can leave an installer running after npm itself exits.
  // Normal update reconciliation owns that handoff, even after a hard kill.
  // An uncontained Windows intermediary (notably cmd.exe) may exit before
  // its worker. Only the job supervisor owns the complete Windows step.
  const unboundedHost = !POSIX && target.windowsStep === undefined;
  if (unboundedHost || directories.some((path) => path?.includes("keiko-update-")))
    return () => undefined;
  return record;
}

function spawnChild(
  input: RunCommandInput,
  deps: RunCommandDeps,
  target: SpawnTarget,
  cwd: string,
  env: Record<string, string>,
  state: RunState,
  deadline: WindowsStepDeadline,
): ChildProcess {
  try {
    // Held first, so every refusal below releases the supervisor copy through `cleanup`.
    if (target.windowsStep !== undefined) {
      state.windowsStep = windowsStepState(target.windowsStep);
    }
    if (input.signal.aborted) throw new CommandCancelledError("command cancelled before spawn");
    // Encoded before the spawn: a supervisor that never receives its frames is never started.
    const frames =
      target.windowsStep === undefined
        ? undefined
        : windowsStepFrames(
            target.windowsStep.launch,
            cwd,
            env,
            target.windowsStep.drives,
            realWindowsSearchPathEntry,
          );
    // The step's environment travels in its launch frame. The supervisor itself starts empty, as
    // every native helper does: Windows expands the user's LocalAppData, where its per-user lock
    // lives, through the process's USERPROFILE, and the step's home there refused every step (#4492).
    beginCommandExecution(input, deps, deadline);
    const recordChild = lendRunDirectories(state, cwd, target, env);
    const child = spawnCommand(deps, input, target, state, {
      cwd,
      env: target.windowsStep === undefined ? env : {},
      shell: false,
      detached: POSIX,
      // The server owns no console on Windows: without this every command, and the step
      // supervisor's own child, gets a console window of its own (#4597, #4621).
      windowsHide: true,
      ...(target.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
      ...stepDescriptors(target),
    });
    recordChild(child.pid);
    if (child.pid !== undefined)
      startConfinedStep(child, { target, deps, state, frames, deadline });
    else observeUnconnectedPipes(child);
    return child;
  } catch (error) {
    cleanup(state, input.signal);
    throw asError(error, "spawn failed");
  }
}

function spawnCommand(
  deps: RunCommandDeps,
  input: RunCommandInput,
  target: SpawnTarget,
  state: RunState,
  options: SpawnOptions,
): ChildProcess {
  try {
    return deps.spawn(target.command, target.args, options);
  } catch (error) {
    throw commandSpawnError(state, input.command, asError(error, "spawn failed"));
  }
}

// The descriptors beyond the standard streams a confined step needs: the Windows supervisor's
// control and answers (#4496), or the macOS step's sandbox member (#4878).
function stepDescriptors(target: SpawnTarget): Pick<SpawnOptions, "stdio"> {
  if (target.windowsStep !== undefined) return { stdio: windowsStepStdio() };
  return confinedDarwinTarget(target) ? { stdio: darwinStepStdio() } : {};
}

// A Windows step receives its launch frames (#4496); a macOS execution-root step is held until its
// member proves that it left nothing behind (#4878).
function startConfinedStep(
  child: ChildProcess,
  step: {
    readonly target: SpawnTarget;
    readonly deps: RunCommandDeps;
    readonly state: RunState;
    readonly frames: ReturnType<typeof windowsStepFrames> | undefined;
    readonly deadline: WindowsStepDeadline;
  },
): void {
  const { target, deps, state, frames, deadline } = step;
  if (frames !== undefined && state.windowsStep !== undefined) {
    startWindowsStep(child, state.windowsStep, frames, deadline);
  }
  if (!confinedDarwinTarget(target) || child.pid === undefined) return;
  state.darwinCustody = takeDarwinStepCustody(
    child,
    child.pid,
    deps.darwinStepDescendants,
    target.repositoryGit?.onSwept ?? deps.onDescendantsSwept,
  );
}

/**
 * A search-path entry's real folder, resolved as the executable's granted folder was. A missing or
 * unreadable entry is an ordinary PATH condition, not a failure: it has no real folder and stays as
 * written (#4492).
 */
export function realWindowsSearchPathEntry(entry: string): string | undefined {
  try {
    return realpathSync(entry);
  } catch {
    return undefined;
  }
}

function windowsStepStdio(): ["pipe", "pipe", "pipe", "pipe", "pipe"] {
  return ["pipe", "pipe", "pipe", "pipe", "pipe"];
}

// The supervisor reads the launch and grants from descriptor 3 and answers on descriptor 4. A
// missing descriptor is a supervisor that cannot be governed: the spawn fails closed.
function startWindowsStep(
  child: ChildProcess,
  step: WindowsStepState,
  frames: Buffer,
  deadline: WindowsStepDeadline,
): void {
  const control = child.stdio[3];
  const answers = child.stdio[4];
  if (!(control instanceof Writable) || !(answers instanceof Readable)) {
    child.kill();
    throw new Error("windows-step-supervisor-descriptors-unavailable");
  }
  step.control = control;
  step.answers = answers;
  // A supervisor that ended or failed to start closes its pipes (`read ENOTCONN`, #4068); its
  // answer or exit decides the step, and an unheard pipe error would end the server.
  const markFailed = (): void => {
    step.pipeFailed = true;
  };
  control.on("error", markFailed);
  answers.on("error", markFailed);
  // CreateProcess can return after Stop or expiry. EOF leaves this supervisor with no admitted
  // step. Settlement still waits for the real close and can escalate a supervisor that lingers.
  if (deadline.preventsStepLaunch()) control.end();
  else control.write(frames);
}

// AppContainer grant revocation and profile deletion can take longer on slow Windows hosts than
// the short escalation grace. Give the reaped job's supervisor its own finite cleanup window.
const WINDOWS_STEP_SUPERVISOR_CLEANUP_MS = 30_000;

function observeWindowsStep(ctx: ExecContext): void {
  const step = ctx.state.windowsStep;
  if (step === undefined) return;
  step.answers?.on("data", (chunk: Buffer) => {
    step.responses.feed(chunk);
    acceptWindowsStepResponse(ctx, step);
  });
}

function acceptWindowsStepResponse(ctx: ExecContext, step: WindowsStepState): void {
  if (ctx.state.settled || step.completion !== undefined) return;
  const answer = step.responses.answer();
  if (step.stopCleanup !== undefined) {
    if (answer.kind !== "reaped") restoreStopEscalation(ctx, step);
    return;
  }
  if (answer.kind === "reaped") {
    acceptWindowsStepReaped(ctx, step, answer.exitCode);
  } else if (
    ctx.state.terminalReason === undefined &&
    (answer.kind === "prepared" || answer.kind === "malformed")
  ) {
    decideWindowsStepLaunch(ctx, step, answer.kind);
  }
}

function acceptWindowsStepReaped(ctx: ExecContext, step: WindowsStepState, exitCode: number): void {
  const { child, deadline, deps, input, state } = ctx;
  if (deadline.remaining() === undefined) return;
  if (state.terminalReason === undefined) {
    const failure = deadline.failure();
    if (failure !== undefined) terminate(child, deps, state, input, windowsStepStopReason(failure));
  }
  const reason = state.terminalReason;
  if (reason === "abort" || reason === "timeout") {
    // The pinned supervisor proved the job is empty. Preserve the original outcome and give its
    // grant cleanup the same bounded window as a normal completion, if escalation is still pending.
    if (state.escalationAt === undefined) return;
    step.stopCleanup = { originalEscalationAt: state.escalationAt, reason };
    disarmTerminationEscalation(state);
    const cleanupEscalationAt = globalThis.performance.now() + WINDOWS_STEP_SUPERVISOR_CLEANUP_MS;
    armTerminationEscalation(child, deps, state, input, reason, cleanupEscalationAt);
    return;
  }
  if (reason !== undefined) return;
  step.completion = { exitCode, finishedAt: deps.now() };
  disarmCommandTriggers(state, input.signal);
  state.timer = setTimeout(() => {
    terminate(child, deps, state, input, "supervisor-cleanup");
  }, WINDOWS_STEP_SUPERVISOR_CLEANUP_MS);
  state.timer.unref();
}

function restoreStopEscalation(ctx: ExecContext, step: WindowsStepState): void {
  const cleanup = step.stopCleanup;
  step.stopCleanup = undefined;
  const { child, deps, state, input } = ctx;
  if (cleanup === undefined || state.escalationAt === undefined) return;
  // Later bytes invalidate the terminal proof. The first deadline still owns escalation, even
  // if it elapsed while the supervisor was given time to clean up.
  disarmTerminationEscalation(state);
  armTerminationEscalation(child, deps, state, input, cleanup.reason, cleanup.originalEscalationAt);
}

function windowsStepStopReason(
  failure: CommandCancelledError | CommandTimeoutError,
): "abort" | "timeout" {
  return failure instanceof CommandTimeoutError ? "timeout" : "abort";
}

function decideWindowsStepLaunch(
  ctx: ExecContext,
  step: WindowsStepState,
  response: "prepared" | "malformed",
): void {
  const failure = ctx.deadline.failure();
  if (failure !== undefined) {
    terminate(ctx.child, ctx.deps, ctx.state, ctx.input, windowsStepStopReason(failure));
    return;
  }
  if (response === "malformed") {
    failWindowsStepControl(ctx, "the Windows step supervisor sent an invalid response");
    return;
  }
  if (childExited(ctx.child, ctx.state)) return;
  const control = step.control;
  if (control?.writable !== true) {
    failWindowsStepControl(ctx, "the Windows step supervisor control stream is closed");
    return;
  }
  const start = step.responses.authorizeStart();
  if (start !== undefined) control.write(start);
}

function failWindowsStepControl(ctx: ExecContext, message: string): void {
  ctx.state.childProcessError = new Error(message);
  terminate(ctx.child, ctx.deps, ctx.state, ctx.input, "child-process-error");
}

function runSpawnedChild(ctx: ExecContext): Promise<CommandResult> {
  return new Promise<CommandResult>((resolve, reject) => {
    settleOnClose(ctx, resolve, reject);
    if (ctx.child.pid === undefined) return;
    wireStreams(ctx.child, ctx.buffers, ctx.deps, ctx.state, ctx.input);
    if (ctx.deadline.preventsStepLaunch()) {
      armTimersAndAbort(ctx);
      return;
    }
    try {
      ctx.input.onSpawn?.(ctx.child.pid);
    } catch (error) {
      ctx.state.spawnCallbackError = asError(error, "spawn callback failed");
      terminate(ctx.child, ctx.deps, ctx.state, ctx.input, "spawn-callback-error");
      return;
    }
    armTimersAndAbort(ctx);
    writeBoundedInput(ctx);
    observeWindowsStep(ctx);
  });
}

function writeBoundedInput(ctx: ExecContext): void {
  if (ctx.input.stdin === undefined || ctx.state.terminalReason !== undefined) return;
  const inputFailed = (): void => {
    ctx.state.childProcessError = new Error("command input could not be delivered");
    terminate(ctx.child, ctx.deps, ctx.state, ctx.input, "child-process-error");
  };
  if (ctx.child.stdin === null) {
    inputFailed();
    return;
  }
  ctx.child.stdin.once("error", inputFailed);
  try {
    ctx.child.stdin.end(ctx.input.stdin, "utf8");
  } catch {
    inputFailed();
  }
}

// #4878: once the step's command has exited, its sandbox member ends every process of the step's
// instance and proves that none remains. A sweep that proves nothing leaves the step's failure and
// lets go of the streams a survivor may still hold, so the step settles, closed, instead of waiting
// on them.
function endDarwinStep(ctx: ExecContext, custody: DarwinStepCustody): Promise<void> {
  return custody.end().then(
    (sweep) => {
      const failure = unprovenEnd(sweep);
      if (failure === undefined) return;
      ctx.state.descendantFailure ??= failure;
      releaseDarwinStep(ctx.child, custody);
    },
    (error: unknown) => {
      ctx.state.descendantFailure ??= asError(error, "command descendant sweep failed");
      releaseDarwinStep(ctx.child, custody);
    },
  );
}

function releaseDarwinStep(child: ChildProcess, custody: DarwinStepCustody): void {
  custody.release();
  for (const stream of child.stdio) stream?.destroy();
}

function confinedDarwinTarget(target: SpawnTarget): boolean {
  return (
    target.attestation?.platform === "darwin" &&
    target.attestation.backend === "seatbelt" &&
    target.attestation.filesystemEnforced
  );
}

function commandEnvironment(
  input: RunCommandInput,
  deps: RunCommandDeps,
  target: SpawnTarget,
): Record<string, string> {
  const built = buildChildEnv(deps.processEnv, deps.policy);
  // Homebrew's ambient OpenSSL configuration lives outside the admitted execution root: one rule
  // in keiko-sandbox decides what a confined step imports (#4878).
  const env = confinedDarwinTarget(target)
    ? executionRootSeatbeltEnvironment(built, input.args, target.repositoryGit?.path)
    : built;
  if (confinedDarwinTarget(target) && (input.command === "npm" || input.command === "npx")) {
    // npm's bare shell lookup can hit an unreadable caller bin directory in PATH. The system
    // shell is already admitted by the execution-root profile; bind its exact executable.
    env.npm_config_script_shell = "/bin/sh";
  }
  return env;
}

// Everything between resolving the spawn target and owning a run state. A failure here releases what
// is already held: the Windows termination reservation and a strict bubblewrap run's own home.
function prepareRun(
  input: RunCommandInput,
  deps: RunCommandDeps,
  target: SpawnTarget,
  cwd: string,
  acquired: WindowsTerminationReservation | undefined,
): { readonly env: Record<string, string>; readonly state: RunState } {
  let reservation = acquired;
  try {
    const env = commandEnvironment(input, deps, target);
    reservation ??= reserveWindowsTermination(input, deps);
    return { env, state: applyHomeIsolation(env, deps, reservation, target, cwd) };
  } catch (error) {
    reservation?.release();
    releaseSpawnTarget(deps, cwd, target);
    throw error;
  }
}

// Runs an allowlisted command. Rejects with CommandDeniedError (before spawn) for a denied
// command or a workspace-escaping cwd (PathEscapeError), CommandTimeoutError on timeout, and
// CommandCancelledError on abort; otherwise resolves a redacted, byte-capped CommandResult. All
// failure paths are Promise rejections — the function never throws synchronously.
export function runCommand(input: RunCommandInput, deps: RunCommandDeps): Promise<CommandResult> {
  const started = globalThis.performance.now();
  const first = runCommandOnce(input, deps);
  const supervisor = deps.windowsStepSupervisor;
  if (supervisor?.npmCopies === undefined) return first;
  const timeoutMs = input.timeoutMs ?? deps.policy.defaultTimeoutMs;
  return first.catch((error: unknown) =>
    retryWithNpmCopy(error, {
      supervisor,
      timeoutMs,
      check: () => {
        if (input.signal.aborted) throw new CommandCancelledError("command cancelled before spawn");
        if (deps.windowsStepRetry?.() === false)
          throw new CommandDeniedError(STEP_PROTECTION.revoked, input.command);
      },
      elapsedMs: () => globalThis.performance.now() - started,
      run: async (windowsStepSupervisor, remainingMs) => {
        const result = await runCommandOnce(
          { ...input, timeoutMs: remainingMs },
          { ...deps, windowsStepSupervisor },
        );
        // The refused start and the copy are part of the time the command took.
        return { ...result, durationMs: Math.round(globalThis.performance.now() - started) };
      },
    }),
  );
}

async function runCommandOnce(
  input: RunCommandInput,
  deps: RunCommandDeps,
): Promise<CommandResult> {
  let deadline: WindowsStepDeadline | undefined;
  try {
    const runDeadline = new WindowsStepDeadline(
      input.signal,
      input.timeoutMs ?? deps.policy.defaultTimeoutMs,
      deps.windowsStepPreparationTimeoutMs,
    );
    deadline = runDeadline;
    if (input.signal.aborted) throw new CommandCancelledError("command cancelled before spawn");
    validateRunCommandInput(input, deps);
    const executable = hostExecutable(input, deps);
    const cwd = resolveCwd(deps, input.cwd);
    const target = resolveSpawnTarget(input, deps, executable, cwd, runDeadline);
    return await admitSpawnTarget(input, deps, target, cwd, runDeadline);
  } catch (error) {
    throw asError(error, "command execution failed");
  } finally {
    deadline?.disarmPreparation();
  }
}

function admitSpawnTarget(
  input: RunCommandInput,
  deps: RunCommandDeps,
  target: SpawnPlan,
  cwd: string,
  deadline: WindowsStepDeadline,
): Promise<CommandResult> {
  const capacity = queuedWindowsCapacity(deps);
  let immediate: WindowsTerminationReservation | undefined;
  try {
    deadline.check();
    immediate = capacity?.reserve(deps.processEnv);
  } catch (error) {
    releaseSpawnTarget(deps, cwd, target);
    throw error;
  }
  if (capacity === undefined || immediate !== undefined) {
    return startAdmittedRun(input, deps, target, cwd, immediate, deadline);
  }
  return acquireWindowsSlot(input.command, deps, capacity, deadline).then(
    (reservation) => startRunAfterWait(input, deps, target, cwd, reservation, deadline),
    (error: unknown) => {
      releaseSpawnTarget(deps, cwd, target);
      throw error;
    },
  );
}

// Host executable, cwd and policy checks done before a queue wait cannot authorize the
// later spawn. Revalidate and resolve them again with the slot in hand before starting custody.
function startRunAfterWait(
  input: RunCommandInput,
  deps: RunCommandDeps,
  staleTarget: SpawnPlan,
  staleCwd: string,
  reservation: WindowsTerminationReservation,
  deadline: WindowsStepDeadline,
): Promise<CommandResult> {
  let cwd: string;
  let target: SpawnPlan;
  try {
    releaseSpawnTarget(deps, staleCwd, staleTarget);
    deadline.check();
    validateRunCommandInput(input, deps);
    const executable = hostExecutable(input, deps);
    cwd = resolveCwd(deps, input.cwd);
    target = resolveSpawnTarget(input, deps, executable, cwd, deadline);
  } catch (error) {
    reservation.release();
    throw error;
  }
  return startAdmittedRun(input, deps, target, cwd, reservation, deadline);
}

function startAdmittedRun(
  input: RunCommandInput,
  deps: RunCommandDeps,
  plan: SpawnPlan,
  cwd: string,
  acquired: WindowsTerminationReservation | undefined,
  deadline: WindowsStepDeadline,
): Promise<CommandResult> {
  if (!("prepareStep" in plan)) return startRun(input, deps, plan, cwd, acquired, deadline);

  let reservation = acquired;
  let target: SpawnTarget | Promise<SpawnTarget>;
  try {
    reservation ??= reserveWindowsTermination(input, deps);
    deadline.check();
    target = plan.prepareStep();
  } catch (error) {
    reservation?.release();
    throw error;
  }
  if (target instanceof Promise) {
    return target.then(
      (prepared) => startRun(input, deps, prepared, cwd, reservation, deadline),
      (error: unknown) => {
        reservation?.release();
        throw error;
      },
    );
  }
  return startRun(input, deps, target, cwd, reservation, deadline);
}

function startRun(
  input: RunCommandInput,
  deps: RunCommandDeps,
  target: SpawnTarget,
  cwd: string,
  reservation: WindowsTerminationReservation | undefined,
  deadline: WindowsStepDeadline,
): Promise<CommandResult> {
  const { env, state } = prepareRun(input, deps, target, cwd, reservation);
  const child = spawnChild(input, deps, target, cwd, env, state, deadline);
  if (state.windowsStep !== undefined) deadline.observeStepExecution();
  const buffers: Buffers = {
    out: [],
    err: [],
    total: 0,
    truncated: false,
    attempted: 0,
    ...(deps.policy.outputOverflow === "retain-head-tail"
      ? { window: newWindows(deps.policy.maxOutputBytes) }
      : {}),
  };
  const ctx: ExecContext = {
    child,
    input,
    deps,
    buffers,
    state,
    startedAt: deps.now(),
    attestation: target.attestation,
    deadline,
  };
  return runSpawnedChild(ctx);
}

// The production capacity (and any injected one that can queue) lets a validated Windows command
// wait for a slot; a capacity without `acquire` keeps the immediate pre-spawn decision.
function queuedWindowsCapacity(deps: RunCommandDeps): WindowsTerminationCapacity | undefined {
  if ((deps.platform ?? process.platform) !== "win32" || deps.killWindowsTree !== undefined) {
    return undefined;
  }
  const capacity = deps.windowsTerminationCapacity ?? productionWindowsTerminationCapacity;
  return capacity.acquire === undefined ? undefined : capacity;
}

async function acquireWindowsSlot(
  command: string,
  deps: RunCommandDeps,
  capacity: WindowsTerminationCapacity,
  deadline: WindowsStepDeadline,
): Promise<WindowsTerminationReservation> {
  const waitMs = deps.windowsSlotWaitMs ?? DEFAULT_WINDOWS_SLOT_WAIT_MS;
  const reservation = await capacity.acquire?.(deps.processEnv, deadline.signal, waitMs);
  const failure = deadline.failure();
  if (failure !== undefined) {
    reservation?.release();
    throw failure;
  }
  if (reservation !== undefined) return reservation;
  throw new CommandCapacityError("Windows termination capacity exhausted", command);
}
