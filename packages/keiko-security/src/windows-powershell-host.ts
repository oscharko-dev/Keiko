// What this process has learned about the machine's PowerShell, for every caller that starts one.
//
// Application control can end PowerShell silently or start a message program in its place, which shows a
// window and may stay open. An answer therefore counts only with one of our markers, and what a start
// teaches decides whether the next check may start another one:
//   - it answered: from then on every check is asked, whatever a single run does;
//   - it ended without a marker, or wrote something else: no further one is started until the Workbench is
//     opened again (`askWindowsPowerShellAgain`) or the file changes;
//   - it was still silent at a check's limit: a slow machine looks the same, so this is no verdict. One
//     further program is started and left running (`watch`). Until it says something, checks fail at once;
//     its late answer counts for the next check;
//   - it could not be created, or a pipe broke: that decides the one call and is not kept.
import { spawnSync, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import type { Readable } from "node:stream";

/** First line of a bounded program: without it nothing of the program was executed. */
export const WINDOWS_PROGRAM_STARTED_MARKER = "KEIKO_PROGRAM_STARTED";
/** Written instead when the host refuses .NET methods; the program did not run. */
export const CONSTRAINED_LANGUAGE_MARKER = "KEIKO_CONSTRAINED_LANGUAGE";

/** Why no program is started now: the last one ended without an answer, or one has yet to answer. */
export type WindowsHostRefusal = "refused-earlier" | "not-answered-yet";
/** What became of a watched program; `failed`: it could not be created or read, or something ended it. */
export type WindowsHostLateOutcome =
  | { readonly kind: "answered" }
  | { readonly kind: "ended"; readonly exitCode?: number }
  | { readonly kind: "failed"; readonly error?: Error };

const MAX_LATE_OUTPUT_BYTES = 4_096;

export class WindowsPowerShellHost {
  public answered = false;
  /**
   * It answered in Constrained Language Mode. The mode belongs to the machine's policy, so later programs
   * skip the first question. Should the policy be lifted meanwhile, this process keeps asking the
   * constrained programs, whose answers are the stricter ones, until it ends.
   */
  public constrained = false;
  private ended = false;
  private watching = false;

  public get refusal(): WindowsHostRefusal | undefined {
    if (this.answered) return undefined;
    if (this.watching) return "not-answered-yet";
    return this.ended ? "refused-earlier" : undefined;
  }

  public endedWithoutAnswer(): void {
    this.ended = true;
  }

  public askAgain(): void {
    this.ended = false;
  }

  /**
   * Starts one more program that only identifies itself, and leaves it running until it does. `start`
   * returns `undefined` when Windows did not create it; that decides nothing.
   */
  public watch(
    start: () => ChildProcess | undefined,
    settled: (outcome: WindowsHostLateOutcome) => void,
  ): void {
    if (this.answered || this.watching) return;
    this.watching = true;
    const settle = (outcome: WindowsHostLateOutcome): void => {
      if (!this.watching) return;
      this.watching = false;
      this.answered ||= outcome.kind === "answered";
      this.ended ||= outcome.kind === "ended";
      settled(outcome);
    };
    const child = start();
    if (child === undefined) {
      this.watching = false;
      return;
    }
    child.once("error", (error) => {
      settle({ kind: "failed", error });
    });
    this.readLateAnswer(child, settle);
    // Keiko must be able to end while the program is still open.
    child.unref();
  }

  private readLateAnswer(
    child: ChildProcess,
    settle: (outcome: WindowsHostLateOutcome) => void,
  ): void {
    const output: (Readable & { unref?: () => void }) | null = child.stdout;
    let text = "";
    const finish = (outcome: WindowsHostLateOutcome): void => {
      settle(outcome);
      output?.destroy();
    };
    output?.on("error", (error) => {
      finish({ kind: "failed", error });
    });
    output?.on("data", (chunk: Buffer) => {
      text += chunk.toString("latin1");
      if (text.includes(CONSTRAINED_LANGUAGE_MARKER)) this.constrained = true;
      if (this.constrained || text.includes(WINDOWS_PROGRAM_STARTED_MARKER))
        finish({ kind: "answered" });
      else if (text.length > MAX_LATE_OUTPUT_BYTES) finish({ kind: "ended" });
    });
    child.once("close", (code) => {
      finish(code === null ? { kind: "failed" } : { kind: "ended", exitCode: code });
    });
    output?.unref?.();
  }
}

let machineHosts = new Map<string, WindowsPowerShellHost>();
let testHosts = new WeakMap<object, WindowsPowerShellHost>();

// The path and the file behind it, without its time stamps: a changed date alone is no other program.
function machineKey(executable: string): string {
  const file = statSync(executable, { throwIfNoEntry: false });
  return JSON.stringify([executable, file?.dev, file?.ino, file?.size]);
}

/** The knowledge about the PowerShell at `executable`; every check of this process shares it. */
export function windowsPowerShellHost(executable: string): WindowsPowerShellHost {
  const key = machineKey(executable);
  const known = machineHosts.get(key) ?? new WindowsPowerShellHost();
  machineHosts.set(key, known);
  return known;
}

/** The same for a check's runner: a test's own runner is a host of its own. */
export function windowsPowerShellHostOf(runner: object, executable: string): WindowsPowerShellHost {
  if (runner === spawnSync) return windowsPowerShellHost(executable);
  const known = testHosts.get(runner) ?? new WindowsPowerShellHost();
  testHosts.set(runner, known);
  return known;
}

/** The Workbench was opened: a PowerShell that ended without an answer may be tried once more. */
export function askWindowsPowerShellAgain(): void {
  for (const host of machineHosts.values()) host.askAgain();
}

/** Test seam: a process forgets nothing on its own. */
export function forgetWindowsPowerShellForTest(): void {
  machineHosts = new Map();
  testHosts = new WeakMap();
}
