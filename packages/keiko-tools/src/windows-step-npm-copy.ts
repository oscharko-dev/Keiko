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
  readonly signal: AbortSignal;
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

// The wait for the copy ends with Stop and with the command's own time, each under its own error.
async function copyInTime<Result>(
  copies: WindowsStepNpmCopies,
  home: string,
  retry: NpmCopyRetry<Result>,
): Promise<string | undefined> {
  retry.check();
  const expiry = AbortSignal.timeout(remainingMs(retry));
  try {
    return await copies.copy(home, AbortSignal.any([retry.signal, expiry]));
  } catch (error) {
    retry.check();
    if (expiry.aborted) throw new CommandTimeoutError("command timed out", retry.timeoutMs);
    throw error;
  }
}

/**
 * Starts a refused npm step again from the copy, once and within the command's own time. Without a
 * copy the refusal stands.
 */
export async function retryWithNpmCopy<Result>(
  error: unknown,
  retry: NpmCopyRetry<Result>,
): Promise<Result> {
  const { supervisor } = retry;
  const copies = supervisor?.npmCopies;
  if (!(error instanceof WindowsStepNpmGrantError) || !supervisor || !copies) throw error;
  const directory = await copyInTime(copies, error.home, retry);
  retry.check();
  if (directory === undefined) throw error;
  const required = {
    ...supervisor,
    npmCopies: {
      ...copies,
      required: (): boolean => true,
      copy: (): Promise<string> => Promise.resolve(directory),
    },
  };
  // Only a step that ran to its end shows that Windows opened the copy.
  const result = await retry.run(required, remainingMs(retry)).catch((failure: unknown) => {
    // Reported with the command's own limit, not with what was left of it.
    if (failure instanceof CommandTimeoutError)
      throw new CommandTimeoutError(failure.message, retry.timeoutMs);
    throw failure;
  });
  copies.confirmed(error.home);
  return result;
}
