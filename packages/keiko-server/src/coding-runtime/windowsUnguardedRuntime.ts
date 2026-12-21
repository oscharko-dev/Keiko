// #4931 (ADR-0043 D21): corporate application control (AppLocker, WDAC, third-party allowlisting)
// blocks the unsigned per-run copy of `keiko-runtime-supervisor.exe`. Keiko must still work there,
// so a Windows Coding run whose supervisor cannot start runs its runtime as a plain child process.
// That tree has no AppContainer and no Job Object: it is guarded only by Keiko's own controls (the
// egress environment, the workspace write guard, approvals before commands) and ended with the
// operating system's own tools: `taskkill /T /F` on the root, then a sweep of every descendant seen
// while it ran, matched by process id AND creation time so a reused id is never killed. The run's
// evidence names the missing guard; the probe below is the one place that decides it.

import { execFile, spawn, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { dirname } from "node:path";
import { Readable, Writable } from "node:stream";
import { activityLogEvent } from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  resolveWindowsPowerShellExecutable,
  resolveWindowsSystemBinary,
  resolveWindowsSystemDirectory,
} from "@oscharko-dev/keiko-security";
import {
  RUNTIME_PROCESS_GUARD_UNAVAILABLE_OPERATION,
  RUNTIME_UNGUARDED_TREE_REAPED_OPERATION,
} from "./codingRuntimeActivityOperations.js";
import type { RuntimeProcessTree } from "./runtimeProcessSupervisor.js";

export const PROCESS_GUARD_UNAVAILABLE = "process-guard-unavailable";
export type RuntimeTreeIsolation = typeof PROCESS_GUARD_UNAVAILABLE;

export type HelperLaunchProbeOutcome =
  "started" | "spawn-refused" | "probe-failed" | "probe-timeout" | "probe-mismatch";
export type HelperLaunchProbe = (
  helperPath: string,
  signal: AbortSignal,
) => Promise<HelperLaunchProbeOutcome>;

const HELPER_PROBE_TIMEOUT_MS = 15_000;
const HELPER_PROBE_ANSWER = '{"schemaVersion":1,"ownedStdio":"windows-job"}';
const DESCENDANT_POLL_MS = 10_000;
const ROOT_EXIT_GRACE_MS = 5_000;

/** The probe over a given `execFile`; production passes Node's own, tests a refusing one. */
export function createWindowsHelperLaunchProbe(run: ExecFileUtf8): HelperLaunchProbe {
  return async (helperPath, signal) => {
    // A refusal to create the process is application control; anything else may be transient (a
    // slow scan, a busy host), so it is asked once more before the run goes without the guard.
    const first = await probeHelperOnce(helperPath, signal, run);
    if (first === "started" || first === "spawn-refused") return first;
    signal.throwIfAborted();
    return probeHelperOnce(helperPath, signal, run);
  };
}

/** Runs the verified helper copy once in its harmless probe mode: can Windows start it at all? */
export const probeWindowsHelperLaunch: HelperLaunchProbe = createWindowsHelperLaunchProbe(execFile);

function probeHelperOnce(
  helperPath: string,
  signal: AbortSignal,
  run: ExecFileUtf8,
): Promise<HelperLaunchProbeOutcome> {
  const deadline = AbortSignal.timeout(HELPER_PROBE_TIMEOUT_MS);
  return new Promise((resolve) => {
    execFileSettled(
      helperPath,
      ["--probe-stdio-owner"],
      {
        cwd: dirname(helperPath),
        windowsHide: true,
        shell: false,
        signal: AbortSignal.any([signal, deadline]),
        maxBuffer: 1024,
        encoding: "utf8",
        env: { SYSTEMROOT: resolveWindowsSystemDirectory() },
      },
      (error, stdout) => {
        resolve(helperProbeOutcome(error, stdout, deadline.aborted));
      },
      run,
    );
  });
}

type ExecFileCallback = (
  error: (Error & { readonly code?: unknown }) | null,
  stdout: string,
) => void;
export type ExecFileUtf8 = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
  callback: ExecFileCallback,
) => unknown;

/**
 * Runs `execFile` so that every failure reaches `callback`. Node throws synchronously, without
 * calling back, when Windows refuses to create the process at all (application control such as
 * AppLocker answers `spawn UNKNOWN`, errno -4094). Thrown inside a promise executor that refusal
 * rejected the probe instead of naming it `spawn-refused`, so the run failed where the fallback
 * should have started it (1.7.2 field report). The throw is handed to the callback as the error it is.
 */
export function execFileSettled(
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
  callback: ExecFileCallback,
  run: ExecFileUtf8,
): void {
  try {
    run(file, args, options, callback);
  } catch (error) {
    callback(error instanceof Error ? error : new Error(String(error)), "");
  }
}

export function helperProbeOutcome(
  error: (Error & { readonly code?: unknown }) | null,
  stdout: string,
  timedOut: boolean,
): HelperLaunchProbeOutcome {
  if (timedOut) return "probe-timeout";
  // A refusal to create the process at all arrives as an errno string (EPERM, EACCES, ENOENT,
  // UNKNOWN for ERROR_ACCESS_DISABLED_BY_POLICY); an exit status arrives as a number.
  if (error !== null) return typeof error.code === "string" ? "spawn-refused" : "probe-failed";
  return stdout.trim() === HELPER_PROBE_ANSWER ? "started" : "probe-mismatch";
}

export function recordProcessGuardUnavailable(
  sink: ServerLogSink,
  runId: string,
  reason: Exclude<HelperLaunchProbeOutcome, "started">,
): void {
  sink.write(
    activityLogEvent(
      RUNTIME_PROCESS_GUARD_UNAVAILABLE_OPERATION,
      { level: "warn", correlationId: runId },
      { reason },
    ),
  );
}

export interface UnguardedProcessEntry {
  readonly pid: number;
  readonly parentPid: number;
  /** Creation time as the operating system reports it; pairs with the id against reuse. */
  readonly createdAt: string;
}

export interface UnguardedChildProcess {
  readonly pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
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
  listProcesses(): Promise<readonly UnguardedProcessEntry[] | undefined>;
}

export interface UnguardedTreeLaunch {
  readonly runId: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export class WindowsUnguardedRuntimeTree implements RuntimeProcessTree {
  public readonly treeId: string;
  public readonly stdin: Writable;
  public readonly stdout: Readable;
  public readonly stderr: Readable;
  private readonly exitCallbacks = new Set<(code: number | null) => void>();
  private readonly descendants = new Map<number, string>();
  private rootCreatedAt: string | undefined;
  private readonly child: UnguardedChildProcess;
  private poll: NodeJS.Timeout | undefined;
  private rootExit: { readonly code: number | null } | undefined;
  private proof: Promise<boolean> | undefined;

  private constructor(
    private readonly launch: UnguardedTreeLaunch,
    private readonly host: UnguardedProcessHost,
    private readonly activityLog: ServerLogSink,
  ) {
    this.treeId = `unguarded:${launch.runId}`;
    this.child = host.startProcess(launch.executable, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
    });
    this.stdin = this.child.stdin;
    this.stdout = this.child.stdout;
    this.stderr = this.child.stderr;
    this.child.onExit((code) => {
      this.settleRoot(code);
    });
    this.child.onError(() => {
      this.settleRoot(null);
    });
    // A runtime that dies while Keiko writes to it must not raise an unhandled pipe error. A pipe
    // error proves nothing about the root: only its exit does, and the reap still ends the tree.
    for (const pipe of [this.stdin, this.stdout, this.stderr]) {
      pipe.on("error", () => undefined);
    }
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

  private startTracking(): void {
    void this.trackDescendants();
    this.poll = setInterval(() => {
      void this.trackDescendants();
    }, DESCENDANT_POLL_MS);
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

  /** Ends the whole tree. Both signals force: there is no console to deliver a graceful one to. */
  public terminate(): void {
    void this.endTree();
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
    this.proof ??= this.reap().then((proven) => {
      if (!proven) this.proof = undefined;
      return proven;
    });
    return this.proof;
  }

  private async reap(): Promise<boolean> {
    clearInterval(this.poll);
    await this.trackDescendants();
    const root = this.child.pid;
    if (root !== undefined && this.rootExit === undefined) {
      await this.host.killTree(root).catch(() => undefined);
    }
    const rootEnded = await this.waitForRootExit();
    const killed = await this.sweepDescendants();
    const remaining = await this.liveDescendants();
    // Proof needs the root's identity seen while it ran and a readable table now: an empty list
    // that was never read is not an absence.
    const proven = rootEnded && this.rootCreatedAt !== undefined && remaining?.length === 0;
    this.activityLog.write(
      activityLogEvent(
        RUNTIME_UNGUARDED_TREE_REAPED_OPERATION,
        { level: proven ? "info" : "warn", correlationId: this.launch.runId },
        {
          outcome: proven ? "proven" : "unproven",
          trackedDescendantCount: this.descendants.size,
          killedDescendantCount: killed,
        },
      ),
    );
    return proven;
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

  private async trackDescendants(): Promise<void> {
    const root = this.child.pid;
    if (root === undefined) return;
    const table = await this.host.listProcesses().catch(() => undefined);
    if (table === undefined) return;
    if (this.rootCreatedAt === undefined && this.rootExit === undefined) {
      this.rootCreatedAt = table.find((entry) => entry.pid === root)?.createdAt;
    }
    if (this.rootCreatedAt === undefined) return;
    const known = new Map([[root, this.rootCreatedAt], ...this.descendants]);
    for (const entry of descendantsOf(root, table, known)) {
      this.descendants.set(entry.pid, entry.createdAt);
    }
  }

  private async sweepDescendants(): Promise<number> {
    await this.trackDescendants();
    // An unreadable table kills nothing: without the creation time an id may be someone else's.
    const live = (await this.liveDescendants()) ?? [];
    for (const pid of live) {
      // An entry that ended between the listing and the kill is already what the sweep wants;
      // one that survives is counted by the next listing and leaves the proof unproven.
      await this.host.killProcess(pid).catch(() => undefined);
    }
    return live.length;
  }

  /** The tracked descendants still alive, or undefined when the table cannot be read. */
  private async liveDescendants(): Promise<readonly number[] | undefined> {
    const table = await this.host.listProcesses().catch(() => undefined);
    if (table === undefined) return undefined;
    return table
      .filter((entry) => this.descendants.get(entry.pid) === entry.createdAt)
      .map((entry) => entry.pid);
  }
}

/**
 * Every process whose parent chain reaches the root or an already known process (id -> creation
 * time). A parent counts only while its id is not held by a different process: a reused id is
 * never the tree's, so neither are its children.
 */
export function descendantsOf(
  root: number,
  table: readonly UnguardedProcessEntry[],
  known: ReadonlyMap<number, string>,
): readonly UnguardedProcessEntry[] {
  const holders = new Map(table.map((entry) => [entry.pid, entry.createdAt]));
  const parents = new Set<number>(
    [root, ...known.keys()].filter((pid) => {
      const holder = holders.get(pid);
      return holder === undefined || known.get(pid) === undefined || holder === known.get(pid);
    }),
  );
  const found: UnguardedProcessEntry[] = [];
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of table) {
      if (entry.pid === root || parents.has(entry.pid) || !parents.has(entry.parentPid)) continue;
      parents.add(entry.pid);
      found.push(entry);
      grew = true;
    }
  }
  return found;
}

const WINDOWS_PROCESS_TABLE_SCRIPT =
  "Get-CimInstance Win32_Process | ForEach-Object { " +
  '"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc())" }';

/** Production host: Node child processes, `taskkill`, and the CIM process table. */
export function windowsUnguardedProcessHost(): UnguardedProcessHost {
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
    listProcesses: async (): Promise<readonly UnguardedProcessEntry[] | undefined> => {
      const output = await runForOutput(resolveWindowsPowerShellExecutable(), [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS_PROCESS_TABLE_SCRIPT,
      ]);
      return output === undefined ? undefined : parseProcessTable(output);
    },
  };
}

export function parseProcessTable(output: string): readonly UnguardedProcessEntry[] {
  const entries: UnguardedProcessEntry[] = [];
  for (const line of output.split(/\r?\n/u)) {
    const [pid, parentPid, createdAt] = line.trim().split(" ");
    if (pid === undefined || parentPid === undefined || createdAt === undefined) continue;
    const id = Number(pid);
    const parent = Number(parentPid);
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(parent) || createdAt === "") continue;
    entries.push({ pid: id, parentPid: parent, createdAt });
  }
  return entries;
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
    stdin,
    stdout,
    stderr,
    onExit: (listener): void => {
      child.once("exit", listener);
    },
    onError: (listener): void => {
      child.once("error", listener);
    },
  };
}

function runQuietly(file: string, args: readonly string[]): Promise<void> {
  return runForOutput(file, args).then(() => undefined);
}

function runForOutput(file: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFileSettled(
      file,
      args,
      {
        windowsHide: true,
        shell: false,
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout) => {
        resolve(error === null ? stdout : undefined);
      },
      execFile,
    );
  });
}
