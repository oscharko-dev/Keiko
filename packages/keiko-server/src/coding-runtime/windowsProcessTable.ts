import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  WindowsSystemBinaryMissingError,
  windowsHostResourcesExhausted,
} from "@oscharko-dev/keiko-security";
import { HelperNotCreated } from "./nativeChildCreation.js";
import {
  reportRuntimeCleanupFailure,
  type RuntimeCleanupContext,
} from "./codingRuntimeReapEvidence.js";

export interface UnguardedProcessEntry {
  readonly pid: number;
  readonly parentPid: number;
  /** Decimal FILETIME ticks exceed Number precision. */
  readonly createdAt: string;
}

export function childrenByParent(
  rows: readonly UnguardedProcessEntry[],
): ReadonlyMap<number, readonly UnguardedProcessEntry[]> {
  const children = new Map<number, UnguardedProcessEntry[]>();
  for (const row of rows) {
    const siblings = children.get(row.parentPid);
    if (siblings) siblings.push(row);
    else children.set(row.parentPid, [row]);
  }
  return children;
}

type Snapshot = readonly UnguardedProcessEntry[] | undefined;
const MAX_BYTES = 16 * 1024 * 1024;
const QUERY_MS = 30_000;

// Windows PowerShell 5.1 streams plain requests through $input. Only the fixed
// program is executable. WMI returns DMTF timestamps without any method calls.
export function processQuery(withBoot: boolean): string {
  const wmi = String.raw`Microsoft.PowerShell.Management\Get-WmiObject -Class `;
  const setup = [
    "$PSModuleAutoLoadingPreference = 'None'",
    "$ErrorActionPreference = 'Stop'",
    String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop`,
  ].join("; ");
  const commands = [
    "$global:keikoSnapshotSequence = 1 + $global:keikoSnapshotSequence",
    "$prefix = ''",
    ...(withBoot
      ? [
          "if ($global:keikoSnapshotSequence -eq 1) { " +
            "try { $boot = (" +
            wmi +
            "Win32_OperatingSystem -Property LastBootUpTime).LastBootUpTime } " +
            'catch { $boot = $null }; $prefix = "boot $boot|"; $boot = $null }',
        ]
      : []),
    "try { $rows = @(" +
      wmi +
      "Win32_Process -Property ProcessId,ParentProcessId,CreationDate) } catch { " +
      "if ($_.FullyQualifiedErrorId -eq 'GetWMIManagementException,Microsoft.PowerShell.Commands.GetWmiObjectCommand' -and $_.Exception.ErrorCode -eq 'AccessDenied') " +
      '{ "denied $global:keikoSnapshotSequence"; exit 5 }; throw }',
    '$tag = "$global:keikoSnapshotSequence $($rows.Count)"',
    '$lines = foreach ($row in $rows) { "$($row.ProcessId) $($row.ParentProcessId) $($row.CreationDate)" }',
    '($prefix + "snapshot $tag|" + ($lines -join "|") + "|done $tag")',
    "$lines = $rows = $row = $tag = $null",
  ].join("; ");
  return (
    setup + "; $input | ForEach-Object { if ($_ -ne 'snapshot') { exit 6 }; " + commands + " }"
  );
}

// A reader that obtained a PID still owes a clean close. Windows can use the
// same error code for unrelated causes. Only the creation boundary knows
// whether a child existed. Bound deferred errors by the original deadline.
async function deniedBeforeCreation(error: unknown, deadline: number): Promise<boolean> {
  if (error instanceof WindowsSystemBinaryMissingError)
    return error.inspectionResourceCode === undefined && performance.now() < deadline;
  if (!(error instanceof HelperNotCreated)) return false;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, deadline - performance.now()).unref();
  });
  try {
    const failure = await Promise.race([error.creationError, expired]);
    // A temporary resource shortage leaves the tree unobserved. The next poll or Stop
    // must be allowed to read it, even when Windows never assigned the reader a PID.
    return (
      failure !== undefined &&
      !windowsHostResourcesExhausted(failure) &&
      performance.now() < deadline
    );
  } finally {
    clearTimeout(timer);
  }
}

const FILETIME_EPOCH_MS = Date.UTC(1601, 0, 1);
const FILETIME_LIMIT_MS = Date.UTC(10000, 0, 1);

function calendarSecond(value: string): number | undefined {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(8, 10));
  const minute = Number(value.slice(10, 12));
  const second = Number(value.slice(12, 14));
  if (year < 1601 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59)
    return undefined;
  const time = Date.UTC(year, month - 1, day, hour, minute, second);
  // Date.UTC normalizes impossible dates such as February 30 and day zero.
  return new Date(time).getUTCDate() === day ? time : undefined;
}

// DMTF includes the signed offset in minutes and exactly six microsecond digits. Do not
// round distinct processes to the same millisecond or use the server's own time zone.
function wmiFileTime(value: string): string | undefined {
  if (!/^\d{14}\.\d{6}[+-]\d{3}$/u.test(value)) return undefined;
  const local = calendarSecond(value);
  if (local === undefined) return undefined;
  const utc = local - Number(value.slice(21)) * 60_000;
  if (utc < FILETIME_EPOCH_MS || utc >= FILETIME_LIMIT_MS) return undefined;
  return String(BigInt(utc - FILETIME_EPOCH_MS) * 10_000n + BigInt(value.slice(15, 21)) * 10n);
}

/** A moment of this host's clock in the unit of the process table's creation times. */
export function fileTimeAt(epochMs: number): string {
  return String(BigInt(Math.floor(epochMs) - FILETIME_EPOCH_MS) * 10_000n);
}

export function decimalFileTime(value: string): string | undefined {
  return /^(0|[1-9]\d{0,18})$/u.test(value) && BigInt(value) <= 0x7fffffffffffffffn
    ? value
    : undefined;
}

type ReadTime = (value: string) => string | undefined;
function parseEntry(line: string, readTime: ReadTime): UnguardedProcessEntry | undefined {
  const match = /^(0|[1-9]\d{0,9}) (0|[1-9]\d{0,9}) ([\d.+-]{1,25})$/u.exec(line);
  if (!match) return undefined;
  const [, id, parent, stamp] = match;
  const pid = Number(id);
  const parentPid = Number(parent);
  if (pid > 0xffffffff || parentPid > 0xffffffff || stamp === undefined) return undefined;
  const createdAt = readTime(stamp);
  return createdAt === undefined ? undefined : { pid, parentPid, createdAt };
}

// Standalone snapshots already contain decimal FILETIME values. Only the private reader
// accepts WMI timestamps, and a frame mixing the two formats must never prove cleanup.
export function parseProcessTable(output: string, separator: "\n" | "|" = "\n"): Snapshot {
  const body = separator === "|" ? output : output.replaceAll("\r\n", "\n").replace(/\n$/u, "");
  return parseRows(body, separator, decimalFileTime);
}

// Reject a damaged row before materializing the rest of a potentially large table.
function parseRows(body: string, separator: "\n" | "|", readTime: ReadTime): Snapshot {
  const text = body + separator;
  const entries = new Map<number, UnguardedProcessEntry>();
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf(separator, start);
    const entry = parseEntry(text.slice(start, end), readTime);
    if (!entry || entries.has(entry.pid)) return undefined;
    entries.set(entry.pid, entry);
    start = end + 1;
  }
  return [...entries.values()];
}

export function decodeFrame(bytes: Buffer, sequence: number, reader: number | undefined): Snapshot {
  const text = bytes.toString("latin1");
  const start = text.indexOf("|");
  const end = text.lastIndexOf("|");
  if (start < 0 || end <= start) return undefined;
  const entries = parseRows(text.slice(start + 1, end), "|", wmiFileTime);
  if (!entries?.some((row) => row.pid === process.pid)) return undefined;
  if (!entries.some((row) => row.pid === reader && row.parentPid === process.pid)) return undefined;
  const tag = `${String(sequence)} ${String(entries.length)}`;
  if (text.slice(0, start) !== `snapshot ${tag}` || text.slice(end + 1) !== `done ${tag}\r\n`)
    return undefined;
  return entries;
}

// The first word of every reply of our own program. A program that ends without one never ran it.
export const OWN_REPLY = /^(?:snapshot|boot|denied) /u;

/** What the readers of one run tell about the machine's PowerShell; see `ProcessTableHost`. */
interface ReaderObserver {
  answered(): void;
  endedWithoutAnswer(): void;
  stayedSilent(): void;
}

interface Request {
  readonly resolve: (rows: Snapshot) => void;
  readonly final: boolean;
  readonly timer: NodeJS.Timeout;
  readonly deadline: number;
  readonly chunks: Buffer[];
  size: number;
  rows?: Snapshot;
  refused?: true;
}

/** One outstanding request on one private pipe pair for one unguarded tree. */
export class WindowsProcessTable {
  private child: ChildProcessWithoutNullStreams | undefined;
  private pending: Request | undefined;
  private sequence = 0;
  private stopped = false;
  private released = false;
  private closing?: Promise<void>;
  private denied = false;
  private identified = false;
  /** The reader failed after it was created: no later refusal makes this tree a policy-only case. */
  private broken = false;
  /** This side ended the reader first: its end then says nothing about the program. */
  private interrupted = false;
  /** It wrote to its error output. Our own program does that only when it fails. */
  private complained = false;
  /** It wrote something that is not our own reply, and this side ended it for that. */
  private foreign = false;
  private boot: string | undefined;

  private readonly startReader: (withBoot: boolean) => ChildProcessWithoutNullStreams;
  private readonly includeBootTime: boolean;
  private readonly context: RuntimeCleanupContext | undefined;
  private readonly machine: ReaderObserver | undefined;

  public constructor(
    startReader: (withBoot: boolean) => ChildProcessWithoutNullStreams,
    includeBootTime: boolean,
    context?: RuntimeCleanupContext,
    machine?: ReaderObserver,
  ) {
    this.machine = machine;
    this.startReader = startReader;
    this.includeBootTime = includeBootTime;
    this.context = context;
  }

  public get bootTime(): string | undefined {
    return this.boot;
  }

  public get policyRefused(): boolean {
    return this.denied && this.child === undefined;
  }

  /**
   * Whether no program of ours has spoken through this reader, and nothing else failed. Its table is
   * then as unavailable as a refused one; `policyRefused` follows once the reader has closed.
   */
  public get neverAnswered(): boolean {
    return !this.identified && !this.broken;
  }

  // The reader is a sibling of the runtime. No snapshot of the runtime's descendants
  // can prove it exited. A signal, even a successful one, is not a close receipt.
  public get replaceable(): boolean {
    return this.released && this.child === undefined;
  }

  public release(): void {
    this.interrupt();
    this.released = true;
  }

  public waitForClose(): Promise<void> {
    const child = this.child;
    if (!child) return Promise.resolve();
    // A caller preparing a fresh reader can join closure under its existing deadline.
    this.closing ??= new Promise<void>((resolve) => {
      child.once("close", () => {
        resolve();
      });
    });
    return this.closing;
  }

  public async read(final: boolean): Promise<Snapshot> {
    this.released = false;
    if (this.stopped || this.pending !== undefined) {
      this.interrupt();
      return undefined;
    }
    let rows: Snapshot;
    const deadline = performance.now() + QUERY_MS;
    try {
      this.child ??= this.launch();
      const child = this.child;
      rows = await new Promise<Snapshot>((resolve) => {
        this.sequence += 1;
        this.pending = {
          resolve,
          final,
          deadline,
          timer: setTimeout(() => {
            this.expire();
          }, deadline - performance.now()).unref(),
          chunks: [],
          size: 0,
        };
        const query = "snapshot\n";
        if (final) child.stdin.end(query);
        else child.stdin.write(query);
      });
      return rows;
    } catch (error) {
      this.denied = await deniedBeforeCreation(error, deadline);
      this.broken = !this.denied;
      if (this.broken) throw error;
      return undefined;
    } finally {
      if (rows === undefined) this.stop();
    }
  }

  private launch(): ChildProcessWithoutNullStreams {
    const child = this.startReader(this.includeBootTime);
    const fail = (): void => {
      this.broken ||= !this.stopped;
      this.interrupt();
    };
    let exited = false;
    child.once("exit", () => {
      exited = true;
    });
    child.on("error", fail);
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on("error", fail);
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.once("close", () => {
        if (!pipe.readableEnded) fail();
      });
    }
    child.stdin.once("close", () => {
      // Node closes our end when the program has ended; only a close before that is a broken pipe.
      if (!child.stdin.writableFinished && !exited) fail();
    });
    // Beside a reply of our own program it is a failure. Alone it proves nothing about who wrote it: a
    // program in PowerShell's place may write there too, so its end decides, as for any other output.
    child.stderr.on("data", () => {
      this.complained = true;
      if (this.identified) fail();
    });
    child.stdout.on("data", (chunk: Buffer) => {
      this.receive(chunk);
    });
    child.stdout.once("end", () => {
      if (this.pending?.refused !== true && (!this.pending?.final || !this.pending.rows))
        this.endOfOutput();
    });
    child.once("close", (code) => {
      this.child = undefined;
      this.stopped = true;
      // Only a full final reply followed by a clean child close proves absence.
      const drained = child.stdout.readableEnded && child.stderr.readableEnded;
      this.closed(code, drained);
      this.concludeUnidentified(code);
    });
    return child;
  }

  // The program ended, or was ended for what it wrote, and none of it was our own reply. Application
  // control does that when it starts a message program in PowerShell's place.
  private concludeUnidentified(code: number | null): void {
    if (this.identified || this.broken || this.interrupted) return;
    // Ended by a signal that was not ours: that says nothing about the next start. (On Windows an end
    // from outside is an exit code like any other and counts as no answer.)
    if (code === null && !this.foreign) return;
    this.denied = true;
    this.machine?.endedWithoutAnswer();
  }

  // Silence at the deadline is no verdict: a slow machine looks the same.
  private expire(): void {
    const silent = this.neverAnswered && !this.stopped;
    this.interrupt();
    if (silent) this.machine?.stayedSilent();
  }

  // A program that closes its output unidentified is about to end; its exit code decides, within the
  // deadline of the request.
  private endOfOutput(): void {
    if (this.identified || this.stopped || this.pending === undefined) this.stop();
  }

  private interrupt(): void {
    this.interrupted ||= !this.stopped;
    this.stop();
  }

  private identify(frame: Buffer): void {
    if (this.identified || !OWN_REPLY.test(frame.toString("latin1", 0, 9))) return;
    this.identified = true;
    this.machine?.answered();
    if (this.complained) {
      this.broken = true;
      this.interrupt();
    }
  }

  private closed(code: number | null, drained: boolean): void {
    const request = this.pending;
    if (!request) return;
    // A query refusal is conclusive only on its own complete, timely, cleanly drained reply.
    // It does not confirm the absence of descendants.
    this.denied =
      drained && code === 5 && request.refused === true && performance.now() < request.deadline;
    this.finish(drained && code === 0 && request.final ? request.rows : undefined);
  }

  private receive(chunk: Buffer): void {
    const request = this.pending;
    if (!request || request.rows || request.refused || request.size + chunk.length > MAX_BYTES) {
      this.stop();
      return;
    }
    request.chunks.push(chunk);
    request.size += chunk.length;
    if (!this.identified) this.identify(Buffer.concat(request.chunks));
    const newline = chunk.indexOf(10);
    if (newline < 0) return;
    if (newline !== chunk.length - 1) {
      this.stop();
      return;
    }
    this.completeFrame(request, Buffer.concat(request.chunks));
  }

  private completeFrame(request: Request, frame: Buffer): void {
    if (frame.equals(Buffer.from(`denied ${String(this.sequence)}\r\n`))) {
      request.refused = true;
      if (!request.final) this.child?.stdin.end();
      return;
    }
    request.rows = this.snapshot(frame);
    if (request.rows === undefined) this.stop();
    else if (!request.final) this.finish(request.rows);
  }

  // A reader cannot span boots. The first fixed command supplies the boot time when
  // WMI permits it. The normal owner, reader, sequence and count checks still apply.
  private snapshot(frame: Buffer): Snapshot {
    if (!this.includeBootTime || this.sequence !== 1)
      return decodeFrame(frame, this.sequence, this.child?.pid);
    const separator = frame.indexOf("|");
    if (separator < 5 || frame.toString("latin1", 0, 5) !== "boot ") return undefined;
    const raw = frame.toString("latin1", 5, separator);
    const boot = wmiFileTime(raw);
    if (raw !== "" && boot === undefined) return undefined;
    const rows = decodeFrame(frame.subarray(separator + 1), this.sequence, this.child?.pid);
    if (rows !== undefined) this.boot = boot;
    return rows;
  }

  private finish(rows: Snapshot): void {
    const request = this.pending;
    if (!request) return;
    this.pending = undefined;
    clearTimeout(request.timer);
    request.resolve(performance.now() < request.deadline ? rows : undefined);
  }

  private stop(): void {
    if (this.stopped) return;
    this.foreign = this.neverAnswered && !this.interrupted;
    this.stopped = true;
    this.finish(undefined);
    const child = this.child;
    if (!child) return;
    child.stdin.destroy();
    // A signal error can be thrown or emitted. Unblock the writer once and wait for close.
    let reported = false;
    const reportReaderStopFailure = (error: unknown): void => {
      if (reported || this.child !== child) return;
      reported = true;
      child.stdout.destroy();
      child.stderr.destroy();
      reportRuntimeCleanupFailure(this.context, "windows-reader-stop", error);
    };
    child.once("error", reportReaderStopFailure);
    try {
      child.kill("SIGKILL");
    } catch (error) {
      reportReaderStopFailure(error);
    }
  }
}
