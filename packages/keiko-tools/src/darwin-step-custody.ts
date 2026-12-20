import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";
import { promisify } from "node:util";
import {
  createSandboxMembership,
  darwinProcessTableReader,
  DescendantSweeper,
  SANDBOX_MEMBER_FD,
  sweepProvesEnd,
  type DescendantSweep,
  type DescendantSweepOutcome,
  type ProcessTableReader,
} from "@oscharko-dev/keiko-sandbox";

// #4878 (ADR-0043 D22): a macOS execution-root step runs under Seatbelt with its sandbox member
// beside it on descriptor 3 (keiko-sandbox backends.ts). Seatbelt alone cannot bind a detached
// descendant (`cmd &`, `nohup`, `setsid`) to the step's lifetime, so the step is not over when its
// command exits: once it has, the member ends every process of the step's sandbox instance and the
// sweep proves from kernel facts that none remains (keiko-sandbox darwin-descendant-sweep.ts), the
// same proof the native coding runtime gives. Only then does the step settle. A sweep that proves
// nothing fails the step closed; it never counts as a finished, let alone a passed, check.

/** Hermetic seams of the sweep; production reads the host's real process table. */
export interface DarwinStepDescendantPorts {
  readonly readTable?: ProcessTableReader | undefined;
  readonly settleMs?: number | undefined;
}

/** Body-free evidence of one finished sweep, for a caller that owns a log port. */
export type DescendantSweepEvidence = (sweep: DescendantSweep, durationMs: number) => void;

/** The step's command exited, and the end of what it started could not be proven. */
export class CommandDescendantsUnprovenError extends Error {
  public readonly outcome: DescendantSweepOutcome;

  public constructor(outcome: DescendantSweepOutcome) {
    super(`command descendants could not be proven ended (${outcome})`);
    this.name = "CommandDescendantsUnprovenError";
    this.outcome = outcome;
  }
}

/** The custody of one macOS step's sandbox instance. */
export interface DarwinStepCustody {
  /** Ends and proves the end of every process of the instance; later calls share the first. */
  readonly end: () => Promise<DescendantSweep>;
  /** Ends the member; it is not part of the step's work. Idempotent. */
  readonly release: () => void;
}

const productionReadTable: ProcessTableReader = darwinProcessTableReader(promisify(execFile));

/** Standard streams plus the member's descriptor. */
export function darwinStepStdio(): ["pipe", "pipe", "pipe", "pipe"] {
  return ["pipe", "pipe", "pipe", "pipe"];
}

/**
 * Takes custody of a spawned step. A child without the member's descriptor gets a custody whose
 * sweep reports `unproven`: it is never signalled by anything but the kernel's answer, and the step
 * fails closed once its command exits.
 */
export function takeDarwinStepCustody(
  child: ChildProcess,
  rootPid: number,
  ports: DarwinStepDescendantPorts | undefined,
  onSwept: DescendantSweepEvidence | undefined,
): DarwinStepCustody {
  const channel = child.stdio[SANDBOX_MEMBER_FD];
  const membership = channel instanceof Duplex ? createSandboxMembership(channel) : undefined;
  const sweeper = new DescendantSweeper({
    readTable: ports?.readTable ?? productionReadTable,
    rootPid,
    ...(membership === undefined ? {} : { membership }),
    ...(ports?.settleMs === undefined ? {} : { settleMs: ports.settleMs }),
    ...(onSwept === undefined ? {} : { onSwept }),
  });
  let ended: Promise<DescendantSweep> | undefined;
  return {
    end: (): Promise<DescendantSweep> => {
      ended ??= sweeper.sweep();
      return ended;
    },
    release: (): void => {
      membership?.close();
    },
  };
}

/** The failure a finished sweep leaves on the step, or undefined when it proved the end. */
export function unprovenEnd(sweep: DescendantSweep): CommandDescendantsUnprovenError | undefined {
  return sweepProvesEnd(sweep) ? undefined : new CommandDescendantsUnprovenError(sweep.outcome);
}
