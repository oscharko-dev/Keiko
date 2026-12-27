// ADR-0043 D21: an npm step on a machine whose Node.js folder a standard user cannot open to the
// step. The Node.js installer sets the access list of its folder itself and leaves out the entry
// for application packages; only an administrator may add one, so Windows refuses the grant before
// the step starts. The step is then started once more, in the same sandbox and with the same
// limits, from the copy of that npm keiko-server makes and checks. An install folder Windows does
// open keeps its npm and every command-line tool beside it, exactly as before.

import type { WindowsStepNpmCopies, WindowsStepSupervisor } from "@oscharko-dev/keiko-contracts";
import { CommandDeniedError, CommandTimeoutError } from "./errors.js";
import {
  planWindowsStepNode,
  type WindowsStepNodeInput,
  type WindowsStepNpmCopy,
} from "./windows-step-node.js";
import { windowsStepRefusal } from "./windows-step.js";

/** Windows opened none of the folders of a step that uses an installed npm, and nothing ran. */
export class WindowsStepNpmGrantError extends CommandDeniedError {
  public readonly home: string;

  public constructor(command: string, home: string) {
    super(windowsStepRefusal(8), command);
    this.home = home;
  }
}

/** The copy this step starts from, when Windows is known to refuse its npm's install folder. */
export async function requiredNpmCopy(
  input: WindowsStepNodeInput,
  copies: WindowsStepNpmCopies | undefined,
  signal: AbortSignal,
): Promise<WindowsStepNpmCopy | undefined> {
  if (copies === undefined) return undefined;
  const plan = planWindowsStepNode(input);
  const home = plan.kind === "applied" ? plan.npmHome : undefined;
  if (home === undefined || !copies.required(home)) return undefined;
  const directory = await copies.copy(home, signal);
  return directory === undefined ? undefined : { home, directory };
}

export interface NpmCopyRetry<Result> {
  readonly supervisor: WindowsStepSupervisor | undefined;
  readonly timeoutMs: number;
  /** Throws once the command was stopped or is no longer authorized. */
  readonly check: () => void;
  readonly elapsedMs: () => number;
  readonly run: (supervisor: WindowsStepSupervisor, timeoutMs: number) => Promise<Result>;
}

function remainingMs<Result>(retry: NpmCopyRetry<Result>): number {
  const remaining = Math.floor(retry.timeoutMs - retry.elapsedMs());
  if (remaining < 1) throw new CommandTimeoutError("command timed out", retry.timeoutMs);
  return remaining;
}

/**
 * Starts a refused npm step again from the copy, once and within the command's own time. Without a
 * copy, or without a supervisor for the second start, the refusal stands. The start itself asks for the copy, after its wait for the supervisor,
 * so nothing but the start lies between the comparison and the step.
 */
export async function retryWithNpmCopy<Result>(
  error: unknown,
  retry: NpmCopyRetry<Result>,
): Promise<Result> {
  const { supervisor } = retry;
  const copies = supervisor?.npmCopies;
  if (!(error instanceof WindowsStepNpmGrantError) || !supervisor?.prepare || !copies) throw error;
  retry.check();
  const refusedAt = retry.elapsedMs();
  const cure = { used: false };
  const copy = async (home: string, signal: AbortSignal): Promise<string> => {
    // Another install than the refused one was not refused: this start would prove nothing.
    const directory = home === error.home ? await copies.copy(home, signal) : undefined;
    retry.check();
    if (directory === undefined) throw error;
    cure.used = true;
    return directory;
  };
  const { prepare } = supervisor;
  const required: WindowsStepSupervisor = {
    ...supervisor,
    prepare: (signal) =>
      prepare(signal).catch(() => {
        throw error;
      }),
    npmCopies: { ...copies, required: (): boolean => true, copy },
  };
  const result = await retry.run(required, remainingMs(retry)).catch((error_: unknown) => {
    // Reported with the command's own limit, not with what was left of it.
    if (error_ instanceof CommandTimeoutError)
      throw new CommandTimeoutError(error_.message, retry.timeoutMs);
    throw error_;
  });
  // Only a step that ran to its end shows that Windows opened the copy.
  if (cure.used) copies.confirmed(error.home, retry.elapsedMs() - refusedAt);
  return result;
}
