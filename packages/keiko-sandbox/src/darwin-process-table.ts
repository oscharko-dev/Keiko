// #3899 AC2 / #3901 AC3 (PR #4064 review): the host's processes as the kernel identifies them,
// read outside every sandbox. `proc_info` lists every PID (LISTPIDS, all) and then reads each one's
// PIDINFO (PROC_PIDT_BSDINFOWITHUNIQID, zombies included): its status, its `p_uniqueid` (the
// kernel's per-boot identity, assigned at fork from a counter that only grows, kept across exec and
// never handed out again) and its `p_puniqueid` (the identity of the process that forked it, which
// reparenting never changes). A PID that ended between the listing and its read is counted as gone.
// The kernel refuses that read (EPERM) for a process whose effective uid is another user's; its
// short BSD info, which the kernel gives for every process, names that uid. Only a process proven
// to be another user's counts as foreign: it cannot be a member of a run, because Seatbelt refuses
// to execute a setuid program inside a sandbox, so every process of a run keeps the user's uid. Any
// other refusal leaves the process unidentified. Perl (`/usr/bin/perl`, part of macOS) makes the
// calls, as it does for the run's sandbox member; the process layers run it (keiko-server
// devLaneRuntimeProcessBackend.ts, keiko-tools darwin-step-custody.ts).
//
// The listing and the reads are not one snapshot: a listed process can end and its PID pass to a
// process forked later before the read, so the row then names the newcomer, not the process listed
// (PR #4064 review). Just before listing, the lister therefore forks a child, reads its identity and
// reaps it: the mark. Every process forked after the listing began has a larger identity than the
// mark, so a row with one (`lateCount`) may stand in for a listed process it never names. A process
// forked between the mark and the listing counts too; that only costs a proof another round.

/** One process the kernel listed and identified. */
export interface ProcessRecord {
  readonly pid: number;
  /** The process has exited and waits to be reaped. */
  readonly zombie: boolean;
  /** `p_uniqueid`: the kernel's per-boot identity of the process. */
  readonly uniqueId: string;
  /** `p_puniqueid`: the identity of the process that forked it. */
  readonly parentUniqueId: string;
}

export interface ProcessTable {
  readonly records: readonly ProcessRecord[];
  /** PIDs the listing named that had ended, and been reaped, before their identity was read. */
  readonly goneCount: number;
  /** Processes of other users, which no run of this user can own. */
  readonly foreignUserCount: number;
  /** Processes the kernel refused to identify for another reason. */
  readonly unidentifiedCount: number;
  /** Processes forked after the listing began: each may hold the PID of a process it listed. */
  readonly lateCount: number;
}

export type ProcessTableReader = () => Promise<ProcessTable>;
export type DarwinProcessIdsReader = () => Promise<readonly number[]>;

/** `execFile`, promisified: runs a program without a shell and returns its standard output. */
export type ProcessTableExec = (
  file: string,
  args: readonly string[],
  options: {
    readonly encoding: "utf8";
    readonly env: Readonly<Record<string, string>>;
    readonly maxBuffer: number;
    readonly timeout: number;
    readonly killSignal: "SIGKILL";
  },
) => Promise<{ readonly stdout: string }>;

const PERL_PATH = "/usr/bin/perl";
const TABLE_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
// A listing that stalls is ended, so a sweep waiting on it fails instead of waiting forever.
const TABLE_READ_TIMEOUT_MS = 15_000;
const SZOMB = 5;
const TABLE_SCRIPT = [
  // The mark: a child forked, identified (alive or a zombie) and reaped before the listing.
  String.raw`my $mark = fork(); die "mark\n" unless defined $mark; if ($mark == 0) { exit 0; }`,
  String.raw`my $marked = "\0" x 192; my $mread = syscall(336, 2, $mark, 18, 1, $marked, 192);`,
  String.raw`waitpid($mark, 0); die "mark\n" if $mread != 192;`,
  String.raw`print "mark ", unpack("Q", substr($marked, 152, 8)), "\n";`,
  String.raw`my $size = 4 * 65536; my $buf = "\0" x $size;`,
  // proc_info(LISTPIDS = 1, PROC_ALL_PIDS = 1): the size of the PID array in bytes.
  "my $n = syscall(336, 1, 1, 0, 0, $buf, $size);",
  String.raw`die "listpids\n" unless $n > 0 && $n < $size && $n % 4 == 0;`,
  'for my $pid (grep { $_ > 0 } unpack("l*", substr($buf, 0, $n))) {',
  String.raw`  my $info = "\0" x 192;`,
  // proc_info(PIDINFO = 2, pid, PROC_PIDT_BSDINFOWITHUNIQID = 18, arg 1 = zombies too).
  "  my $read = syscall(336, 2, $pid, 18, 1, $info, 192); my $errno = $! + 0;",
  "  if ($read == 192) {",
  '    my ($status) = unpack("x4 L", $info);',
  '    my ($uniq, $puniq) = unpack("Q Q", substr($info, 152, 16));',
  // The synchronous recovery reader also needs the kernel start time (proc_bsdinfo).
  '    if (@ARGV) { my ($sec, $usec) = unpack("x120 Q Q", $info); print "$sec $usec "; }',
  String.raw`    print "$pid $status $uniq $puniq\n";`,
  String.raw`  } elsif ($errno == 3) { print "$pid gone\n"; }`,
  // EPERM: PROC_PIDT_SHORTBSDINFO (13, 64 bytes) names the effective uid at offset 36.
  "  elsif ($errno == 1) {",
  String.raw`    my $short = "\0" x 64;`,
  '    my $other = syscall(336, 2, $pid, 13, 1, $short, 64) == 64 && unpack("L", substr($short, 36, 4)) != $>;',
  String.raw`    print "$pid ", ($other ? "foreign" : "unidentified"), "\n";`,
  String.raw`  } else { print "$pid unidentified\n"; }`,
  "}",
].join("\n");
const USER_PROCESS_IDS_SCRIPT = [
  String.raw`my $size = 4 * 65536; my $buf = "\0" x $size;`,
  // LISTPIDS (1), PROC_UID_ONLY (4). A run's Seatbelt profile prevents changing its effective UID.
  "my $read = syscall(336, 1, 4, $> + 0, 0, $buf, $size);",
  String.raw`die "listpids\n" unless $read > 0 && $read < $size && $read % 4 == 0;`,
  String.raw`print join(" ", grep { $_ > 0 } unpack("l*", substr($buf, 0, $read))), "\n";`,
].join("\n");
const RECORD = /^(\d+) (\d+) (\d+) (\d+)$/u;
const UNREAD = /^\d+ (foreign|gone|unidentified)$/u;
const MARK = /^mark (\d+)$/u;

type UnreadReason = "foreign" | "gone" | "unidentified";

function unreadReason(line: string): UnreadReason | undefined {
  const reason = UNREAD.exec(line)?.[1];
  return reason === "foreign" || reason === "gone" || reason === "unidentified"
    ? reason
    : undefined;
}

function parsedRecord(match: RegExpExecArray): ProcessRecord | undefined {
  const [, pid, status, uniqueId, parentUniqueId] = match;
  if (uniqueId === undefined || parentUniqueId === undefined) return undefined;
  return { pid: Number(pid), zombie: Number(status) === SZOMB, uniqueId, parentUniqueId };
}

// The mark is the first line, and exactly one: without it no row can be told from a newcomer.
function markOf(lines: readonly string[]): bigint {
  const mark = MARK.exec(lines[0] ?? "")?.[1];
  if (mark === undefined || lines.slice(1).some((line) => MARK.test(line)))
    throw new TypeError("darwin-process-table-malformed");
  return BigInt(mark);
}

/** The table the lister printed; a line out of its grammar makes the whole table unusable. */
export function parseProcessTable(output: string): ProcessTable {
  const lines = output.split("\n").filter((line) => line !== "");
  const mark = markOf(lines);
  const records: ProcessRecord[] = [];
  const unread: Record<UnreadReason, number> = { foreign: 0, gone: 0, unidentified: 0 };
  for (const line of lines.slice(1)) {
    const record = RECORD.exec(line);
    const parsed = record === null ? undefined : parsedRecord(record);
    const reason = unreadReason(line);
    if (parsed !== undefined) records.push(parsed);
    else if (reason !== undefined) unread[reason] += 1;
    else throw new TypeError("darwin-process-table-malformed");
  }
  return {
    records,
    goneCount: unread.gone,
    foreignUserCount: unread.foreign,
    unidentifiedCount: unread.unidentified,
    lateCount: records.filter((row) => BigInt(row.uniqueId) > mark).length,
  };
}

export interface DarwinVerificationReading {
  readonly table: ProcessTable;
  /** Kernel start times. A row that may stand in for an ended process has none and proves nothing. */
  readonly starts: ReadonlyMap<number, string>;
  /** Every process the listing named is identified: only then does a missing process mean its end. */
  readonly complete: boolean;
}

/**
 * One bounded reading for the durable verification owners. Processes start and end on every host
 * while it is taken, so a reading with such a gap is an ordinary result. It still identifies the
 * rows it holds; `complete` says whether it also proves that a process is gone.
 */
export function darwinVerificationProcesses(
  exec: (file: string, args: readonly string[], options: Parameters<ProcessTableExec>[2]) => string,
): DarwinVerificationReading {
  const output = exec(PERL_PATH, ["-e", TABLE_SCRIPT, "timestamps"], {
    encoding: "utf8",
    env: {},
    maxBuffer: TABLE_MAX_BUFFER_BYTES,
    timeout: 3000,
    killSignal: "SIGKILL",
  });
  const starts = new Map<number, string>();
  const records = output.replace(
    /^(\d+) (\d+) (\d+) (\d+ \d+ \d+)$/gmu,
    (_line: string, seconds: string, micros: string, pid: string, info: string) => {
      if (starts.has(Number(pid)) || Number(micros) >= 1_000_000)
        throw new TypeError("invalid-start");
      starts.set(Number(pid), seconds + micros.padStart(6, "0"));
      return pid + " " + info;
    },
  );
  const table = parseProcessTable(records);
  if (!table.records.length || table.records.length !== starts.size)
    throw new TypeError("incomplete-verification-table");
  const mark = markOf(records.split("\n"));
  for (const row of table.records) if (BigInt(row.uniqueId) > mark) starts.delete(row.pid);
  const complete = !table.unidentifiedCount && !table.lateCount && !table.goneCount;
  return { table, starts, complete };
}

/** Reads this host's process table outside every sandbox, through the given `execFile`. */
export function darwinProcessTableReader(exec: ProcessTableExec): ProcessTableReader {
  return async () => {
    const { stdout } = await exec(PERL_PATH, ["-e", TABLE_SCRIPT], {
      encoding: "utf8",
      env: {},
      maxBuffer: TABLE_MAX_BUFFER_BYTES,
      timeout: TABLE_READ_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    return parseProcessTable(stdout);
  };
}

/** Host candidates only. The sandbox member separately proves each sampled process belongs to its run. */
export function darwinProcessIdsReader(exec: ProcessTableExec): DarwinProcessIdsReader {
  return async () => {
    const { stdout } = await exec(PERL_PATH, ["-e", USER_PROCESS_IDS_SCRIPT], {
      encoding: "utf8",
      env: {},
      maxBuffer: 11 * 65_536,
      timeout: 2_000,
      killSignal: "SIGKILL",
    });
    const pids = stdout.trim().split(" ").map(Number);
    if (pids.some((pid) => !Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647))
      throw new TypeError("darwin-resource-pid-list-invalid");
    return [...new Set(pids)];
  };
}
