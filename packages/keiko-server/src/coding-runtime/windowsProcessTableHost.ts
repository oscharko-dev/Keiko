import {
  emitWindowsProgramUnavailable,
  watchSilentWindowsPowerShell,
  windowsPowerShellHost,
  WindowsProgramHostStartError,
  WindowsProgramNotRunError,
  type SecurityLogSink,
  type WindowsPowerShellHost,
} from "@oscharko-dev/keiko-security";
import { HelperNotCreated } from "./nativeChildCreation.js";

/**
 * What the process table of one run learns from the checks of this process about the machine's
 * PowerShell, and teaches them (ADR-0182 D7). Each start of a message program that application control
 * puts in PowerShell's place opens another window.
 */
export class ProcessTableHost {
  private executable: string | undefined;
  /** Looked up once per reader: the look-up reads the file, which must not fail in an event handler. */
  private machine: WindowsPowerShellHost | undefined;
  private reported: string | undefined;
  private endedUnidentified = false;
  private readonly sink: SecurityLogSink | undefined;

  public constructor(sink: SecurityLogSink | undefined) {
    this.sink = sink;
  }

  /** Before each start of a reader: throws where Keiko starts no further PowerShell for now. */
  public admit(executable: string): void {
    this.executable = executable;
    this.machine = windowsPowerShellHost(executable);
    const { refusal } = this.machine;
    if (refusal === undefined) return;
    const failure = new WindowsProgramNotRunError(refusal);
    // A waiting run asks again on every poll; one line per reason is enough.
    if (this.reported !== refusal) this.report(failure);
    this.reported = refusal;
    throw new HelperNotCreated(Promise.resolve(failure));
  }

  /**
   * Whether a later reader may still get an answer although this one did not: a slow PowerShell is being
   * waited for, or a PowerShell that has answered before ended this once.
   */
  public get mayAnswer(): boolean {
    const refusal = this.machine?.refusal;
    return refusal === undefined ? this.endedUnidentified : refusal === "not-answered-yet";
  }

  public answered(): void {
    this.endedUnidentified = false;
    if (this.machine !== undefined) this.machine.answered = true;
  }

  public endedWithoutAnswer(): void {
    this.endedUnidentified = true;
    this.report(new WindowsProgramNotRunError("host-ended"));
    this.machine?.endedWithoutAnswer();
  }

  /** Silence at the reader's limit is no verdict: a slow machine looks the same. */
  public stayedSilent(): void {
    this.report(new WindowsProgramHostStartError());
    if (this.executable !== undefined && this.machine !== undefined) {
      watchSilentWindowsPowerShell(this.executable, "process-table", this.sink, this.machine);
    }
  }

  private report(failure: Error): void {
    emitWindowsProgramUnavailable(this.sink, "process-table", failure);
  }
}
