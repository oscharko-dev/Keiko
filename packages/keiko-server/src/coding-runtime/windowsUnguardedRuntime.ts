import {
  probeWindowsProgram,
  type WindowsLaunchProbeOutcome,
  type WindowsProbeSource,
  type WindowsProbeTrigger,
} from "./windowsProgramProbe.js";
import type { RuntimeCleanupContext } from "./codingRuntimeReapEvidence.js";
import type { WindowsSupervisorAbsence } from "./windowsHelperAvailability.js";
import { HelperNotCreated, requireCreatedChild } from "./nativeChildCreation.js";
// #4931 (ADR-0043 D21): corporate application control (AppLocker, WDAC, third-party allowlisting)
// blocks the unsigned per-run copy of `keiko-runtime-supervisor.exe`. Keiko must still work there,
// so a Windows Coding run whose supervisor cannot start runs its runtime as a plain child process,
// and so does a run of a project for which the person chose the conditions of OpenCode alone (#3897).
// That tree has no AppContainer and no Job Object: it is guarded only by Keiko's own controls (the
// egress environment, the workspace write guard, approvals before commands) and ended with the
// operating system's own tools: `taskkill /T /F` on a freshly identified root, then a sweep of
// observed descendants matched by process id and creation time. The run's
// evidence names the missing guard; the probe below is the one place that decides it.

import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { dirname } from "node:path";
import { Readable, Writable } from "node:stream";
import { activityLogEvent } from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  bindSecurityLogCorrelation,
  resolveWindowsPowerShellExecutable,
  resolveWindowsSystemBinary,
  resolveWindowsSystemDirectory,
  windowsPowerShellHost,
} from "@oscharko-dev/keiko-security";
import { correlationIdOrUnknown } from "../correlation.js";
import { bootSessionFromEvent } from "./windowsBootEvent.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  RUNTIME_PROCESS_GUARD_UNAVAILABLE_OPERATION,
  RUNTIME_UNGUARDED_TREE_REAPED_OPERATION,
} from "./codingRuntimeActivityOperations.js";
import type { RuntimeProcessTree, RuntimeTreeSignal } from "./runtimeProcessSupervisor.js";
import {
  processQuery,
  WindowsProcessTable,
  type UnguardedProcessEntry,
} from "./windowsProcessTable.js";

import { ProcessTableHost } from "./windowsProcessTableHost.js";
import {
  hasUnlinkedProcess,
  WindowsForeignProcessEvidence,
} from "./windowsForeignProcessEvidence.js";

export { parseProcessTable, type UnguardedProcessEntry } from "./windowsProcessTable.js";

export const PROCESS_GUARD_UNAVAILABLE = "process-guard-unavailable";
export type RuntimeTreeIsolation = typeof PROCESS_GUARD_UNAVAILABLE;

export type HelperLaunchProbeOutcome = WindowsLaunchProbeOutcome;
export type HelperProbeSource = WindowsProbeSource;
export { forgetWindowsProgramStart, rememberWindowsProgramRefusal } from "./windowsProgramProbe.js";

export type HelperLaunchProbe = (
  helperPath: string,
  signal: AbortSignal,
  source?: HelperProbeSource,
  trigger?: WindowsProbeTrigger,
  correlationId?: string,
) => Promise<HelperLaunchProbeOutcome>;

const HELPER_PROBE_ANSWER = '{"schemaVersion":1,"ownedStdio":"windows-job"}';
const HELPER_PROBE_REPLIES = ["\n", "\r\n"].map((ending) =>
  Buffer.from(HELPER_PROBE_ANSWER + ending, "ascii"),
);
export const DESCENDANT_POLL_MS = 10_000;
const ROOT_EXIT_GRACE_MS = 5_000;
type RootOnlyReason =
  (typeof RUNTIME_UNGUARDED_TREE_REAPED_OPERATION.fields.rootOnlyReason.values)[number];
type UnprovenStage =
  (typeof RUNTIME_UNGUARDED_TREE_REAPED_OPERATION.fields.unprovenStage.values)[number];

// Bound only the extra observation on escalation, within the existing force window.
const FORCE_OBSERVATION_MS = 1_000;

export const probeWindowsHelperLaunch: HelperLaunchProbe = (
  path,
  signal,
  source,
  trigger,
  correlationId,
) =>
  probeWindowsProgram(
    {
      program: "runtime-supervisor",
      spawn: () => spawnProbe(path),
      expected: HELPER_PROBE_REPLIES,
      copyPath: path,
      correlationId,
    },
    signal,
    source,
    trigger,
  );

function spawnProbe(helperPath: string): ChildProcessWithoutNullStreams {
  const child = spawn(helperPath, ["--probe-stdio-owner"], {
    cwd: dirname(helperPath),
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    env: { SYSTEMROOT: resolveWindowsSystemDirectory() },
  });
  requireCreatedChild(child);
  return child;
}

export function isCreationRefusal(
  code: unknown,
): code is "UNKNOWN" | "EPERM" | "EACCES" | "ENOENT" | "EBUSY" {
  return (
    code === "UNKNOWN" ||
    code === "EPERM" ||
    code === "EACCES" ||
    code === "ENOENT" ||
    code === "EBUSY"
  );
}

export function recordProcessGuardUnavailable(
  sink: ServerLogSink,
  runId: string,
  reason:
    | Exclude<HelperLaunchProbeOutcome, "started">
    | WindowsSupervisorAbsence
    | "stopped-before-start"
    | "probe-timeout",
): void {
  sink.write(
    activityLogEvent(
      RUNTIME_PROCESS_GUARD_UNAVAILABLE_OPERATION,
      { level: reason === "chosen-standalone" ? "info" : "warn", correlationId: runId },
      { reason },
    ),
  );
}

export interface UnguardedChildProcess {
  readonly pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  stopRoot(): void;
  onExit(listener: (code: number | null) => void): void;
  onError(listener: () => void): void;
}

/** The operating-system seam of an unguarded tree; tests replace it, production uses Windows. */
export interface UnguardedProcessHost {
  startProcess(
    executable: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
  ): UnguardedChildProcess;
  killTree(pid: number): Promise<void>;
  killProcess(pid: number): Promise<void>;
  /** Every process with its parent and creation time, or undefined when the table is unreadable. */
  listProcesses(final?: boolean): Promise<readonly UnguardedProcessEntry[] | undefined>;
  readBootTime?(): string | undefined;
  releaseProcessTable?(): void;
  waitForProcessTableClose?(): Promise<void>;
  /** True only when Windows denied every reader launch or WMI query, or no reader identified itself. */
  onlyProcessTablePolicyRefusals?(): boolean;
  /** Whether a later reader may answer although all so far did not: the tree is still worth asking for. */
  processTableMayAnswer?(): boolean;
}

export interface InterruptedWindowsRoot {
  readonly pid: number;
  /** Both timestamps use the reader's exact decimal FILETIME values. */
  readonly createdAt?: string | undefined;
  readonly bootTime?: string | undefined;
}

export interface UnguardedTreeLaunch {
  readonly onRootIdentity?: ((root: InterruptedWindowsRoot) => void) | undefined;
  readonly runId: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export class WindowsRuntimeCreationFailure extends Error {
  public constructor(cause: unknown) {
    super("windows-runtime-creation-failed", { cause });
  }
}

interface BeforeStopSnapshot {
  readonly table: readonly UnguardedProcessEntry[] | undefined;
  readonly observe: () => void;
}

export class WindowsUnguardedRuntimeTree implements RuntimeProcessTree {
  public get verificationPid(): number | undefined {
    return this.child.pid;
  }

  public readonly treeId: string;
  public readonly stdin: Writable;
  public readonly stdout: Readable;
  public readonly stderr: Readable;
  private readonly exitCallbacks = new Set<(code: number | null) => void>();
  private readonly descendants = new Map<number, string>();
  private readonly absentParents = new Set<number>();
  private readonly ambiguous = new Set<number>();
  private readonly foreignProcesses = new WindowsForeignProcessEvidence();
  private rootCreatedAt: string | undefined;
  private unobservedRoot: "absent" | "uncertain" | undefined;
  private readonly child: UnguardedChildProcess;
  private poll: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private rootReused = false;
  private rootStopRequested = false;
  private rootListing: Promise<BeforeStopSnapshot> | undefined;
  private forceObservation: Promise<boolean> | undefined;
  private sweeping = false;
  private rootExit: { readonly code: number | null } | undefined;
  private proof: Promise<boolean> | undefined;
  private rootOnly = false;
  /** The last list still showed the run's own root. */
  private rootListed = false;
  /** The last list showed a process that may be the run's although no list linked it to the run. */
  private unlinkedSeen = false;

  public get rootExitWithoutTable(): boolean {
    return this.rootOnly;
  }

  private constructor(
    private readonly launch: UnguardedTreeLaunch,
    private readonly host: UnguardedProcessHost,
    private readonly activityLog: ServerLogSink,
  ) {
    this.treeId = `unguarded:${launch.runId}`;
    try {
      this.child = host.startProcess(launch.executable, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
      });
    } catch (error) {
      throw new WindowsRuntimeCreationFailure(error);
    }
    this.stdin = this.child.stdin;
    this.stdout = this.child.stdout;
    this.stderr = this.child.stderr;
    this.child.onExit((code) => {
      this.settleRoot(code);
    });
    this.child.onError(() => {
      // Only a failed spawn has no future exit. A spawned child's IPC or kill can fail
      // while it is still running. Neither condition establishes that the root ended.
      if (this.child.pid === undefined) this.settleRoot(null);
    });
    // A runtime that dies while Keiko writes to it must not raise an unhandled pipe error. A pipe
    // error proves nothing about the root: only its exit does, and the reap still ends the tree.
    for (const pipe of [this.stdin, this.stdout, this.stderr]) {
      pipe.on("error", () => undefined);
    }
    const pid = this.child.pid;
    if (pid !== undefined) launch.onRootIdentity?.({ pid });
  }

  /** Starts the tree and its descendant tracking; the only way to obtain a tree. */
  public static start(
    launch: UnguardedTreeLaunch,
    host: UnguardedProcessHost,
    activityLog: ServerLogSink,
  ): WindowsUnguardedRuntimeTree {
    const tree = new WindowsUnguardedRuntimeTree(launch, host, activityLog);
    tree.startTracking();
    return tree;
  }

  private identifyRoot(pid: number, table: readonly UnguardedProcessEntry[]): void {
    const row = table.find((entry) => entry.pid === pid);
    this.rootCreatedAt = row?.createdAt;
    // Only the server's own direct child may become a persisted stop target.
    if (row?.parentPid !== process.pid) return;
    this.launch.onRootIdentity?.({
      pid,
      createdAt: row.createdAt,
      bootTime: this.host.readBootTime?.(),
    });
  }

  private startTracking(): void {
    const sample = (): void => {
      this.polling ??= this.pollDescendants().finally(() => {
        this.polling = undefined;
      });
    };
    sample();
    this.poll = setInterval(sample, DESCENDANT_POLL_MS);
    this.poll.unref();
  }

  public isolation(): RuntimeTreeIsolation {
    return PROCESS_GUARD_UNAVAILABLE;
  }

  public onTreeExit(callback: (code: number | null) => void): void {
    if (this.rootExit !== undefined) {
      callback(this.rootExit.code);
      return;
    }
    this.exitCallbacks.add(callback);
  }

  /** Force remains available while a blocked process-table query or taskkill is pending. */
  public terminate(signal: RuntimeTreeSignal): void {
    if (signal === "force" && this.proof && !this.rootExit && !this.rootStopRequested) {
      // A stalled poll or the sweep already owns the single reader. Never overlap its request.
      if (this.polling || this.sweeping) this.stopRootByHandle();
      else this.forceObservation ??= this.observeBeforeForce();
    }
    void this.endTree();
  }

  // A concurrent graceful stop may already be asking for the same live root.
  private listBeforeStop(): Promise<BeforeStopSnapshot> {
    this.rootListing ??= this.host
      .listProcesses()
      .catch(() => undefined)
      .then((table) => {
        let observed = false;
        return {
          table,
          observe: (): void => {
            // Two callers of one reader request still have only one sample.
            if (observed) return;
            observed = true;
            this.observe(table);
          },
        };
      })
      .finally(() => {
        this.rootListing = undefined;
      });
    return this.rootListing;
  }

  private async observeBeforeForce(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
        this.host.releaseProcessTable?.();
      }, FORCE_OBSERVATION_MS).unref();
    });
    try {
      const snapshot = await Promise.race([this.listBeforeStop(), expired]);
      if (snapshot === undefined) this.observe(undefined);
      else snapshot.observe();
      return snapshot?.table !== undefined;
    } finally {
      clearTimeout(timer);
      this.stopRootByHandle();
    }
  }

  private stopRootByHandle(): void {
    if (this.rootStopRequested || this.rootExit) return;
    this.rootStopRequested = true;
    this.child.stopRoot();
  }

  public waitForProof(timeoutMs: number): Promise<boolean> {
    return Promise.race([
      this.endTree(),
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(false);
        }, timeoutMs).unref();
      }),
    ]);
  }

  /** After the root ended on its own: sweep what it left and say whether the tree is gone. */
  public reconcile(): Promise<boolean> {
    return this.endTree();
  }

  private settleRoot(code: number | null): void {
    if (this.rootExit !== undefined) return;
    this.rootExit = { code };
    for (const callback of this.exitCallbacks) callback(code);
    this.exitCallbacks.clear();
  }

  // Concurrent callers share one attempt; a proven end is kept, an unproven one may be retried.
  private endTree(): Promise<boolean> {
    this.proof ??= this.reap()
      .finally(() => {
        this.forceObservation = undefined;
        this.host.releaseProcessTable?.();
      })
      .then((proven) => {
        if (!proven && !this.rootOnly) this.proof = undefined;
        return proven;
      });
    return this.proof;
  }

  private async reap(): Promise<boolean> {
    clearInterval(this.poll);
    this.sweeping = false;
    await this.polling;
    // The first reader has already closed with a conclusive refusal. Relaunching it
    // during Stop can consume both shutdown windows before recording the root exit.
    if (this.processTableClosed()) {
      this.stopRootByHandle();
      const exited = await this.waitForRootExit();
      this.recordObservation(false, exited, 0, exited ? "table-unreadable" : "root-alive");
      return false;
    }
    const rootChecked = await this.stopTree();
    const rootEnded = await this.waitForRootExit();
    this.sweeping = true;
    const observed = this.forceObservation === undefined || (await this.forceObservation);
    const signalled = await this.sweepDescendants();
    const remaining = await this.liveDescendants(true);
    const killed = signalled.filter((pid) => remaining?.includes(pid) === false).length;
    // Proof needs the root's identity seen while it ran and a readable table now: an empty list
    // that was never read is not an absence.
    const clean = rootChecked && rootEnded && observed && remaining?.length === 0;
    // A process whose parent ended between two lists may be the run's or anyone's: it is never
    // signalled, and while it lives the end is confirmed for the root only.
    const proven = clean && this.rootCreatedAt !== undefined && !this.unlinkedSeen;
    this.recordObservation(
      proven,
      clean,
      killed,
      unprovenStage({ rootEnded, rootListed: this.rootListed, rootChecked, observed, remaining }),
    );
    return proven;
  }

  private recordObservation(
    proven: boolean,
    confirmedExit: boolean,
    killed: number,
    stage: UnprovenStage,
  ): void {
    const rootOnlyReason = proven ? undefined : this.rootOnlyReason(confirmedExit);
    this.rootOnly = rootOnlyReason !== undefined;
    const unprovenOutcome = this.rootOnly ? "root-only" : "unproven";
    const outcome = proven ? "proven" : unprovenOutcome;
    this.activityLog.write(
      activityLogEvent(
        RUNTIME_UNGUARDED_TREE_REAPED_OPERATION,
        { level: proven || this.rootOnly ? "info" : "warn", correlationId: this.launch.runId },
        {
          outcome,
          ...(rootOnlyReason === undefined ? {} : { rootOnlyReason }),
          ...(outcome === "unproven" ? { unprovenStage: stage } : {}),
          trackedDescendantCount: this.descendants.size,
          killedDescendantCount: killed,
        },
      ),
    );
  }

  private rootOnlyReason(confirmedExit: boolean): RootOnlyReason | undefined {
    if (this.rootExit === undefined) return undefined;
    if (this.processTableDenied()) return "table-denied";
    if (!confirmedExit) return undefined;
    if (this.unlinkedSeen) return "unlinked-process";
    return this.unobservedRoot === "absent" ? "early-exit" : undefined;
  }

  private processTableDenied(): boolean {
    return (
      this.child.pid !== undefined &&
      this.rootCreatedAt === undefined &&
      this.descendants.size === 0 &&
      this.host.onlyProcessTablePolicyRefusals?.() === true
    );
  }

  /** Denied, and no later reader of this run could answer either. */
  private processTableClosed(): boolean {
    return this.processTableDenied() && processTableStaysClosed(this.host);
  }

  private async stopTree(): Promise<boolean> {
    const snapshot = await this.listBeforeStop();
    snapshot.observe();
    const { table } = snapshot;
    if (this.rootExit) return table !== undefined;
    const root = this.child.pid;
    if (
      root === undefined ||
      this.rootReused ||
      !table?.some((entry) => entry.pid === root && entry.createdAt === this.rootCreatedAt)
    ) {
      // The last poll cannot authorize taskkill against a PID that could have changed hands.
      this.stopRootByHandle();
      return false;
    }
    await this.host.killTree(root).catch(() => undefined);
    return true;
  }

  private waitForRootExit(): Promise<boolean> {
    if (this.rootExit !== undefined) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
      }, ROOT_EXIT_GRACE_MS);
      timer.unref();
      this.exitCallbacks.add(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private async pollDescendants(): Promise<void> {
    const table = await this.host.listProcesses().catch(() => undefined);
    this.observe(table);
    // Only an inconclusive poll can try a new reader. A failed cleanup read never
    // establishes absence, even if an earlier snapshot succeeded.
    if (table === undefined) {
      this.host.releaseProcessTable?.();
      if (this.processTableClosed()) clearInterval(this.poll);
    }
  }

  private observe(table: readonly UnguardedProcessEntry[] | undefined): void {
    if (table === undefined) {
      this.unobservedRoot = "uncertain";
      return;
    }
    const root = this.child.pid;
    if (root === undefined) return;
    if (this.rootCreatedAt === undefined && this.rootExit === undefined) {
      this.identifyRoot(root, table);
    }
    if (this.rootCreatedAt === undefined) {
      this.observeMissingRoot(root, table);
      return;
    }
    this.retireReusedParents(root, table);
    const known = new Map([[root, this.rootCreatedAt], ...this.descendants]);
    const eligible = this.rootReused ? table.filter((item) => item.parentPid !== root) : table;
    // A replacement may have come and gone between the last two observations.
    // The first table missing a holder already makes its newly seen children uncertain.
    const present = new Set(table.map((entry) => entry.pid));
    for (const pid of known.keys()) {
      if (!present.has(pid)) this.absentParents.add(pid);
    }
    for (const entry of descendantsOf(root, eligible, known)) {
      this.trackCandidate(entry);
      known.set(entry.pid, entry.createdAt);
    }
    this.foreignProcesses.observe(table, this.rootCreatedAt, known);
  }

  private observeMissingRoot(root: number, table: readonly UnguardedProcessEntry[]): void {
    // A late PID could belong to another process. A possible child or failed read also
    // prevents early settlement, even if a later list no longer shows the ambiguity.
    if (table.some((entry) => entry.pid === root || entry.parentPid === root))
      this.unobservedRoot = "uncertain";
    else this.unobservedRoot ??= "absent";
  }

  private trackCandidate(entry: UnguardedProcessEntry): void {
    // Candidates arrive parent first. A PID that disappeared from a previous snapshot may
    // have had another holder in the gap. Keep that whole branch in the absence proof, but
    // never signal it. A child already identified before the gap keeps its own identity.
    if (this.absentParents.has(entry.parentPid) || this.ambiguous.has(entry.parentPid))
      this.ambiguous.add(entry.pid);
    this.descendants.set(entry.pid, entry.createdAt);
  }

  // Once a PID has changed hands, an absent parent in a later snapshot cannot link an
  // orphan to the old holder. A newly observed descendant can establish its own identity.
  private retireReusedParents(root: number, table: readonly UnguardedProcessEntry[]): void {
    for (const entry of table) {
      if (entry.pid === root && entry.createdAt !== this.rootCreatedAt) this.rootReused = true;
      const previous = this.descendants.get(entry.pid);
      if (previous !== undefined && previous !== entry.createdAt) {
        this.descendants.delete(entry.pid);
        this.absentParents.delete(entry.pid);
        this.ambiguous.delete(entry.pid);
      }
    }
  }

  private async sweepDescendants(): Promise<readonly number[]> {
    // An unreadable table kills nothing: without the creation time an id may be someone else's.
    const live = (await this.liveDescendants())?.filter((pid) => !this.ambiguous.has(pid)) ?? [];
    // Signal every observed descendant even if another signal fails synchronously.
    // Only the fresh process table after all attempts can prove the tree is gone.
    const attempts = await Promise.allSettled(
      live.map(async (pid) => {
        await this.host.killProcess(pid);
        return pid;
      }),
    );
    return attempts.flatMap((attempt) => (attempt.status === "fulfilled" ? [attempt.value] : []));
  }

  /** The tracked descendants still alive, or undefined when the table cannot be read. */
  private async liveDescendants(requireRootGone = false): Promise<readonly number[] | undefined> {
    const table = await this.host.listProcesses(requireRootGone).catch(() => undefined);
    // Scan the proof snapshot too. A new descendant can outlive a previously tracked parent.
    this.observe(table);
    this.rootListed = false;
    this.unlinkedSeen =
      table !== undefined &&
      this.rootCreatedAt !== undefined &&
      hasUnlinkedProcess(this.rootCreatedAt, table, this.foreignProcesses);
    if (table === undefined) return undefined;
    this.rootListed = table.some(
      (entry) => entry.pid === this.child.pid && entry.createdAt === this.rootCreatedAt,
    );
    if (requireRootGone && this.rootListed) return undefined;
    return table
      .filter((entry) => this.descendants.get(entry.pid) === entry.createdAt)
      .map((entry) => entry.pid);
  }
}

/** Every reader so far was refused, and Keiko will not get another answer for this run. */
export function processTableStaysClosed(host: UnguardedProcessHost): boolean {
  return (
    host.onlyProcessTablePolicyRefusals?.() === true && host.processTableMayAnswer?.() !== true
  );
}

/**
 * Candidates whose parent chain reaches the root or a known process (id -> creation time),
 * in parent-first order. A different holder breaks the chain. For absent parents the caller
 * also needs the earlier snapshots to distinguish known children from uncertain branches.
 */
export function descendantsOf(
  root: number,
  table: readonly UnguardedProcessEntry[],
  known: ReadonlyMap<number, string>,
): readonly UnguardedProcessEntry[] {
  const parents = knownParents(root, table, known);
  const found: UnguardedProcessEntry[] = [];
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of table) {
      if (entry.pid === root || parents.has(entry.pid)) continue;
      const parent = parents.get(entry.parentPid);
      // A stale parent PID can point at a newer holder. FILETIME ticks exceed Number precision.
      if (parent === undefined || BigInt(entry.createdAt) < BigInt(parent)) continue;
      parents.set(entry.pid, entry.createdAt);
      found.push(entry);
      grew = true;
    }
  }
  return found;
}

/** Which stage of the stop gave no proof, the root's own end first. */
function unprovenStage(stop: {
  readonly rootEnded: boolean;
  readonly rootListed: boolean;
  readonly rootChecked: boolean;
  readonly observed: boolean;
  readonly remaining: readonly number[] | undefined;
}): UnprovenStage {
  if (!stop.rootEnded || stop.rootListed) return "root-alive";
  if (!stop.observed || stop.remaining === undefined) return "table-unreadable";
  if (stop.remaining.length > 0) return "descendants-alive";
  return stop.rootChecked ? "root-unidentified" : "root-unverified";
}

function knownParents(
  root: number,
  table: readonly UnguardedProcessEntry[],
  known: ReadonlyMap<number, string>,
): Map<number, string> {
  const holders = new Map(table.map((entry) => [entry.pid, entry.createdAt]));
  const parents = new Map<number, string>();
  for (const [pid, createdAt] of known) {
    const holder = holders.get(pid);
    if (holder === undefined || holder === createdAt) parents.set(pid, createdAt);
  }
  if (!known.has(root)) {
    const createdAt = holders.get(root);
    if (createdAt !== undefined) parents.set(root, createdAt);
  }
  return parents;
}

export function readWindowsBootSession(): string | undefined {
  const root = resolveWindowsSystemDirectory();
  const executable = resolveWindowsPowerShellExecutable();
  // Where PowerShell is known not to answer, another start could only open another message window.
  if (windowsPowerShellHost(executable).refusal !== undefined) return undefined;
  // The trusted system start record survives wall-clock corrections during a boot. Only
  // its numeric identity and UTC ticks leave the fixed query. No event body is requested.
  const program = [
    "$PSModuleAutoLoadingPreference = 'None'",
    "$ErrorActionPreference = 'Stop'",
    String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Diagnostics\Microsoft.PowerShell.Diagnostics.psd1"`,
    "$filter = @{ LogName='System'; ProviderName='Microsoft-Windows-Kernel-General'; Id=12 }",
    String.raw`$start = Microsoft.PowerShell.Diagnostics\Get-WinEvent -FilterHashtable $filter -MaxEvents 1`,
    "if ($start.Id -eq 12 -and $start.ProviderName -eq 'Microsoft-Windows-Kernel-General') {",
    "[string]$start.RecordId + '/' + [string]$start.TimeCreated.ToUniversalTime().Ticks }",
  ].join("\n");
  const result = spawnSync(
    executable,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", program],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 1024,
      cwd: root,
      env: { SystemRoot: root, WINDIR: root, SystemDrive: root.slice(0, 2) },
    },
  );
  if (result.status !== 0) return undefined;
  const stamp = result.stdout.trim();
  return /^[1-9]\d{0,19}\/[1-9]\d{17,18}$/u.test(stamp) ? stamp : undefined;
}

const KERNEL_START =
  "*[System[Provider[@Name='Microsoft-Windows-Kernel-General'] and (EventID=12)]]";
const MAX_BOOT_EVENT_BYTES = 16 * 1024;

/** For a machine whose PowerShell is refused or too slow; undefined when Windows gives no answer. */
export function readWindowsBootEvent(): string | undefined {
  const root = resolveWindowsSystemDirectory();
  const result = spawnSync(
    resolveWindowsSystemBinary("wevtutil.exe"),
    ["qe", "System", `/q:${KERNEL_START}`, "/c:1", "/rd:true", "/f:xml"],
    {
      encoding: "latin1",
      windowsHide: true,
      timeout: 3000,
      maxBuffer: MAX_BOOT_EVENT_BYTES,
      cwd: root,
      env: { SystemRoot: root, WINDIR: root, SystemDrive: root.slice(0, 2) },
    },
  );
  return result.status === 0 && result.error === undefined
    ? bootSessionFromEvent(result.stdout)
    : undefined;
}

function startProcessTableReader(
  withBoot: boolean,
  machine: ProcessTableHost,
): ChildProcessWithoutNullStreams {
  const root = resolveWindowsSystemDirectory();
  // Resolver and path validation errors are never policy denials from process creation.
  const executable = resolveWindowsPowerShellExecutable();
  machine.admit(executable);
  const query = processQuery(withBoot);
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
      executable,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", query],
      {
        cwd: root,
        env: { SystemRoot: root, WINDIR: root, SystemDrive: root.slice(0, 2) },
        windowsHide: true,
        shell: false,
        stdio: "pipe",
      },
    );
  } catch (error) {
    if (error instanceof Error && !(error instanceof TypeError || error instanceof RangeError))
      throw new HelperNotCreated(Promise.resolve(error));
    throw error;
  }
  requireCreatedChild(child);
  return child;
}

function processTableReaders(
  includeBootTime: boolean,
  context: RuntimeCleanupContext | undefined,
  machine: ProcessTableHost,
): () => WindowsProcessTable {
  const start = (withBoot: boolean): ChildProcessWithoutNullStreams =>
    startProcessTableReader(withBoot, machine);
  return () => new WindowsProcessTable(start, includeBootTime, context, machine);
}

/** Production host: Node child processes, `taskkill`, and the WMI process table. */
export function windowsUnguardedProcessHost(
  includeBootTime = false,
  context?: RuntimeCleanupContext,
): UnguardedProcessHost {
  const machine = new ProcessTableHost(
    bindSecurityLogCorrelation(processServerLogSink(), correlationIdOrUnknown(context?.runId)),
  );
  const createReader = processTableReaders(includeBootTime, context, machine);
  let reader = createReader();
  let policyOnly = true;
  return {
    startProcess: (executable, args, options): UnguardedChildProcess =>
      spawnUnguardedChild(executable, args, options),
    killTree: async (pid): Promise<void> => {
      await runQuietly(resolveWindowsSystemBinary("taskkill.exe"), [
        "/PID",
        String(pid),
        "/T",
        "/F",
      ]);
    },
    // A throw in the executor rejects the promise, so a process that already ended is a rejection.
    killProcess: (pid): Promise<void> =>
      new Promise<void>((resolve) => {
        process.kill(pid, "SIGKILL");
        resolve();
      }),
    listProcesses: async (final = false): Promise<readonly UnguardedProcessEntry[] | undefined> => {
      if (reader.replaceable) reader = createReader();
      const current = reader;
      try {
        return await current.read(final);
      } finally {
        // Any reply of our own program, or a reader that failed after its creation, permanently
        // excludes the policy-only case for this tree, including across reader restarts.
        policyOnly &&= current.policyRefused || current.neverAnswered;
      }
    },
    readBootTime: () => reader.bootTime,
    onlyProcessTablePolicyRefusals: () => policyOnly && reader.policyRefused,
    processTableMayAnswer: () => machine.mayAnswer,
    releaseProcessTable: (): void => {
      reader.release();
    },
    waitForProcessTableClose: (): Promise<void> => reader.waitForClose(),
  };
}

function spawnUnguardedChild(
  executable: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
): UnguardedChildProcess {
  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: { ...options.env },
    shell: false,
    windowsHide: true,
    detached: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
  requireCreatedChild(child);
  const [stdin, stdout, stderr] = child.stdio;
  if (
    !(stdin instanceof Writable) ||
    !(stdout instanceof Readable) ||
    !(stderr instanceof Readable)
  ) {
    throw new TypeError("unguarded-runtime-pipes-unavailable");
  }
  return {
    pid: child.pid,
    stopRoot: (): void => {
      child.kill("SIGKILL");
    },
    stdin,
    stdout,
    stderr,
    onExit: (listener): void => {
      child.once("exit", listener);
    },
    onError: (listener): void => {
      child.on("error", listener);
    },
  };
}

function runQuietly(file: string, args: readonly string[]): Promise<void> {
  return runForOutput(file, args).then(() => undefined);
}

function runForOutput(file: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { windowsHide: true, shell: false, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        resolve(error === null ? stdout : undefined);
      },
    );
  });
}
