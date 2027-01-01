import type * as ChildProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { forgetWindowsPowerShellForTest } from "@oscharko-dev/keiko-security";
import type * as KeikoSecurity from "@oscharko-dev/keiko-security";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createVerifiedCommitService } from "../gitDelivery/verifiedCommitService.js";
import { OpenFailedChecks } from "../gitDelivery/openFailedChecks.js";
import type {
  VerifiedCommitRunContext,
  VerifiedCommitService,
  VerifiedCommitServiceOptions,
} from "../gitDelivery/verifiedCommitTypes.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { RuntimeCleanupContext } from "./codingRuntimeReapEvidence.js";
import { runMigrations } from "../store/schema.js";
import { createCodingRuntimeRunStore } from "./codingRuntimeSnapshotStore.js";
import { processServerLogSink } from "../process-log-sink.js";
import { verificationProcesses } from "./nativeCheckOwner.js";
import type { InterruptedWindowsRoot } from "./windowsUnguardedRuntime.js";
import { gateKey } from "./nativeWriteGate.js";

const host = vi.hoisted(() => ({
  readings: [] as (string | Error)[],
  reads: 0,
  powershell: [] as object[],
  starts: 0,
  slow: undefined as EventEmitter | undefined,
}));

vi.mock("./nativeCheckBoot.js", () => ({ nativeCheckBootDigest: (): string => "b".repeat(64) }));
vi.mock("@oscharko-dev/keiko-security", async (original) => ({
  ...(await original<typeof KeikoSecurity>()),
  // The one program that is left running until a slow PowerShell answers; it is never a real one here.
  watchSilentWindowsPowerShell: (
    _file: string,
    _program: string,
    _sink: unknown,
    machine: KeikoSecurity.WindowsPowerShellHost,
  ): void => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      unref: vi.fn(),
    });
    host.slow = child;
    machine.watch(() => child as unknown as ChildProcess.ChildProcess, vi.fn());
  },
  resolveWindowsSystemDirectory: (): string => String.raw`C:\Windows`,
  resolveWindowsPowerShellExecutable: (): string =>
    String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
}));

// The kernel's answers are scripted here: a real process table is different on every read.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    // Never a real program of a Windows test machine: without a scripted answer it cannot start.
    spawnSync: (...call: Parameters<typeof actual.spawnSync>): unknown => {
      if (!call[0].toLowerCase().endsWith("powershell.exe")) return actual.spawnSync(...call);
      host.starts += 1;
      const next = host.powershell.length > 1 ? host.powershell.shift() : host.powershell[0];
      return next ?? { status: null, error: new Error("no-reading") };
    },
    execFileSync: (file: string, args: readonly string[], options: object): unknown => {
      if (file !== "/usr/bin/perl") return actual.execFileSync(file, args, options);
      host.reads += 1;
      const next = host.readings.length > 1 ? host.readings.shift() : host.readings[0];
      if (next === undefined || next instanceof Error) throw next ?? new Error("no-reading");
      return next;
    },
  };
});

const ROOT = "/workspace/shared";
const RUN = "run-check-0001";
const FIRST = { pid: 71, started: "1777777777000123", unique: "414" };
const row = (pid: number, unique: number, parent: number, micros = 123): string =>
  `1777777777 ${String(micros)} ${String(pid)} 3 ${String(unique)} ${String(parent)}\n`;
const SERVER = `mark 900\n${row(process.pid, 41, 1)}`;
const BOTH = SERVER + row(71, 414, 41) + row(72, 500, 41);
const ENDED = "4711 gone\n";
const STARTED = row(4712, 901, 1);
const REFUSED = "4713 unidentified\n";

/** The native reservation of the run under test, whose runtime process is 72. */
function admission(
  db: DatabaseSync,
  cleanup?: RuntimeCleanupContext,
): () => ReturnType<NonNullable<VerifiedCommitService["reserveVerification"]>> | undefined {
  const snapshots = createCodingRuntimeRunStore(db, undefined, cleanup).forWorkbench(0);
  const service = createVerifiedCommitService({
    snapshots,
    openFailures: new OpenFailedChecks(),
    context: () => ({ runId: RUN }) as unknown as VerifiedCommitRunContext,
  } as unknown as VerifiedCommitServiceOptions);
  snapshots.nativeVerification?.track?.(RUN, 72);
  return () => service.reserveVerification?.(ROOT, "native");
}

function releaseCheck(check: ReturnType<ReturnType<typeof admission>>): void {
  if (check === undefined || typeof check === "string") throw new Error("first check refused");
  check.release();
}

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  host.readings = [];
  host.reads = 0;
  host.powershell = [];
  host.starts = 0;
  forgetWindowsPowerShellForTest();
  return (): void => {
    vi.restoreAllMocks();
  };
});

describe("the next run checks as soon as the one before has verified and tried to commit", () => {
  it.each([
    ["a program of that commit ended during the reading", ENDED],
    ["a program started during the reading", STARTED],
    ["the system refused to name one unrelated program", REFUSED],
  ])("admits its check although %s", (_case, gap) => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    host.readings = [BOTH];
    const snapshots = createCodingRuntimeRunStore(db).forWorkbench(0);
    const openFailures = new OpenFailedChecks();
    let runId = "run-first";
    const service = createVerifiedCommitService({
      snapshots,
      openFailures,
      context: () => ({ runId }) as unknown as VerifiedCommitRunContext,
    } as unknown as VerifiedCommitServiceOptions);
    const exit = snapshots.nativeVerification?.track?.(runId, 71);
    releaseCheck(service.reserveVerification?.(ROOT, "native"));
    openFailures.admitCommit(gateKey(ROOT))?.();
    exit?.();

    runId = "run-second";
    snapshots.nativeVerification?.track?.(runId, 72);
    host.readings = [BOTH + gap];
    expect(service.reserveVerification?.(ROOT, "native")).toMatchObject({
      release: expect.any(Function) as unknown,
    });
    expect(
      db.prepare("SELECT owner_pid, owner_unique FROM coding_native_checks").get(),
    ).toMatchObject({ owner_pid: 72, owner_unique: "500" });
  });

  it("says that nothing is in the way when the host cannot name the run's own process", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const record = vi.fn<(line: ServerDiagnosticRecord) => void>();
    const reserve = admission(db, { runId: "server-start", diagnostics: { record } });
    host.readings = [SERVER + "72 unidentified\n", BOTH];
    expect(reserve()).toBe("check-unconfirmed");
    expect(record.mock.calls.map(([line]) => [line.correlationId, line.source])).toEqual([
      [RUN, "coding-runtime.check-owner"],
    ]);
    // The refused request holds nothing: the same check is admitted at once.
    expect(reserve()).toBeTypeOf("object");
  });

  it("records a failed reading under the run whose check it refused", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const record = vi.fn<(line: ServerDiagnosticRecord) => void>();
    const reserve = admission(db, { runId: "server-start", diagnostics: { record } });
    host.readings = [Object.assign(new Error("perl -e secret"), { code: "ETIMEDOUT" }), "garbage"];
    expect([reserve(), reserve()]).toEqual(["check-unconfirmed", "check-unconfirmed"]);
    expect(record.mock.calls.map(([line]) => [line.correlationId, line.errorClass])).toEqual([
      [RUN, "TimeoutError"],
      [RUN, "Error"],
    ]);
    expect(JSON.stringify(record.mock.calls)).not.toContain("secret");
    expect(host.reads).toBe(2);
  });
});

// A cold PowerShell needs 6.5 to 20 s under x64 emulation, a policy may refuse it for good, and a slow
// reading holds up the whole server. So a check never waits for a process list; the list is needed
// only to prove that a check an earlier run left has ended.
describe("a check on Windows, where the process list may be slow or refused", () => {
  const AT = "2026-09-05T00:00:00.000Z";
  // Ten minutes before AT in the process table's own unit: 2026-09-05 is 155,475 days after 1601-01-01.
  const ADMITTED = 134_330_394_000_000_000n;
  const CREATED = String(ADMITTED + 15n);
  const READER = 900;
  const diagnostics = vi.fn<(line: ServerDiagnosticRecord) => void>();
  beforeEach(() => {
    diagnostics.mockClear();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  });

  function createRun(db: DatabaseSync, ...roots: readonly InterruptedWindowsRoot[]): void {
    runMigrations(db);
    const snapshots = createCodingRuntimeRunStore(db).forWorkbench(0);
    const digest = "a".repeat(64);
    snapshots.create({
      schemaVersion: "1",
      runId: RUN,
      state: "running",
      revision: 0,
      requestedMode: "governed-assist",
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
      createdAt: AT,
      updatedAt: AT,
      taskDigest: digest,
      workspaceDigest: digest,
      operatorDigest: digest,
      authorityDigest: digest,
      bindingDigest: digest,
      provenanceDigest: digest,
      patchByteCount: 0,
      modelRequestCount: 0,
    });
    for (const root of roots) snapshots.recordWindowsRoot?.(RUN, root);
  }
  const start = (db: DatabaseSync): ReturnType<typeof admission> =>
    admission(db, { runId: "server-start", diagnostics: { record: diagnostics } });
  const owner = (db: DatabaseSync): unknown =>
    db.prepare("SELECT owner_pid, owner_started, owner_unique FROM coding_native_checks").get();

  /** A process list: id, parent, and whole seconds after the run was admitted. */
  function list(...rows: readonly (readonly [number, number, number])[]): object {
    // The restarted server itself is younger than the run, and its launcher has ended.
    const all: (readonly [number, number, number])[] = [
      [process.pid, 5, 80],
      [READER, process.pid, 99],
      ...rows,
    ];
    const lines = all.map(([pid, parent, second]) => {
      const at = new Date(Date.parse(AT) + second * 1000).toISOString();
      return `${String(pid)} ${String(parent)} ${at.slice(0, 19).replace(/\D/gu, "")}.000000+000`;
    });
    const tag = `1 ${String(all.length)}`;
    const text = `snapshot ${tag}|${lines.join("|")}|done ${tag}\r\n`;
    return { status: 0, pid: READER, stdout: Buffer.from(text, "latin1") };
  }
  const STALLED = {
    status: null,
    stdout: Buffer.alloc(0),
    error: Object.assign(new Error("powershell secret"), { code: "ETIMEDOUT" }),
  };
  const ENDED_BY_POLICY = { status: 1, pid: READER, stdout: Buffer.from("Blocked\r\n") };
  const NOT_CREATED = {
    status: null,
    stdout: null,
    error: Object.assign(new Error("powershell secret"), { code: "EPERM" }),
  };
  const REFUSALS = [
    ["application control ends PowerShell", ENDED_BY_POLICY, ["host-ended", "refused-earlier"]],
    ["Windows does not create PowerShell", NOT_CREATED, ["EPERM", "EPERM"]],
    ["PowerShell stays silent", STALLED, ["host-start-timeout", "not-answered-yet"]],
  ] as const;

  it("takes the root the run has already identified", () => {
    using db = new DatabaseSync(":memory:");
    createRun(db, { pid: 72 }, { pid: 72, createdAt: CREATED });
    expect(start(db)()).toBeTypeOf("object");
    expect(owner(db)).toEqual({ owner_pid: 72, owner_started: CREATED, owner_unique: null });
    expect(host.starts).toBe(0);
  });

  it.each([
    ["no list has named it yet", [{ pid: 72 }]],
    ["a list named another process", [{ pid: 71, createdAt: CREATED }]],
  ])("admits the check by what Keiko knows from the start itself while %s", (_case, roots) => {
    using db = new DatabaseSync(":memory:");
    createRun(db, ...roots);
    const reserve = start(db);
    const check = reserve();
    expect(check).toBeTypeOf("object");
    expect(owner(db)).toEqual({
      owner_pid: 72,
      owner_started: `>=${String(ADMITTED)}`,
      owner_unique: null,
    });
    expect([host.starts, diagnostics.mock.calls.length]).toEqual([0, 0]);
    releaseCheck(check);
    expect(owner(db)).toBeUndefined();
  });

  it("refuses a check for a run whose process it does not track", () => {
    using db = new DatabaseSync(":memory:");
    createRun(db);
    const ledger = createCodingRuntimeRunStore(db).forWorkbench(0).nativeVerification;
    expect(ledger?.acquire(gateKey(ROOT), RUN)).toBe("check-unconfirmed");
  });

  /** Keiko crashed during a check; `answers` are what the next one reads. */
  function restarted(db: DatabaseSync, ...answers: object[]): () => string | undefined {
    createRun(db, { pid: 72 });
    start(db)();
    host.powershell = answers;
    const ledger = createCodingRuntimeRunStore(db, undefined, {
      runId: "server-start",
      diagnostics: { record: diagnostics },
    }).forWorkbench(0).nativeVerification;
    return () => ledger?.blockReason?.(gateKey(ROOT));
  }

  it.each(REFUSALS)("keeps the folder blocked and says why when %s", (_case, answer, reasons) => {
    using db = new DatabaseSync(":memory:");
    const trace = vi.spyOn(processServerLogSink(), "write");
    const blocked = restarted(db, answer);
    expect(blocked()).toBe("verification-unreadable");
    // Where the policy ended it, a further start would only open another window.
    expect(host.starts).toBe(answer === NOT_CREATED ? 2 : 1);
    expect(owner(db)).toBeDefined();
    expect(diagnostics.mock.calls.map(([line]) => [line.source, line.errorClass]).at(-1)).toEqual([
      "coding-runtime.check-owner",
      "Error",
    ]);
    expect(
      trace.mock.calls
        .map(([line]) => line)
        .filter((line) => line.op === "security.windows-program.run")
        .map((line) => [line.correlationId, line.extra?.program, line.extra?.failureKind]),
    ).toEqual(
      // The first reading belongs to the start, the retry to the run whose check is asked about.
      reasons.map((reason, i) => [i === 0 ? "server-start" : RUN, "process-table", reason]),
    );
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain("secret");
  });

  it("frees the folder without a restart of the computer once a list proves the end", async () => {
    using db = new DatabaseSync(":memory:");
    const blocked = restarted(db, STALLED);
    host.powershell = [list()];
    // No second wait of five seconds while the slow host has not answered.
    expect(blocked()).toBe("verification-unreadable");
    expect(host.starts).toBe(1);
    const { stdout } = host.slow as unknown as { stdout: PassThrough };
    const answered = once(stdout, "close");
    stdout.write("KEIKO_PROGRAM_STARTED\n");
    await answered;
    expect(blocked()).toBeUndefined();
    expect(owner(db)).toBeUndefined();
  });

  it.each([
    ["the process itself", [72, 1, 1]],
    ["a later holder of its id", [72, 1, 90]],
    ["a child it left", [73, 72, 2]],
    ["a grandchild whose parent has ended", [74, 73, 3]],
    ["a process created at the very time of the admission", [72, 1, 0]],
    ["a process stamped before it, because the clock was set back", [72, 1, -240]],
  ] as const)("keeps the folder blocked while the list shows %s", (_case, survivor) => {
    using db = new DatabaseSync(":memory:");
    const blocked = restarted(db, list(survivor));
    expect(blocked()).toBe("verification-unconfirmed");
    // The same survivor in the second list alone is enough.
    host.powershell = [list(), list(survivor)];
    expect(blocked()).toBe("verification-unconfirmed");
    expect(owner(db)).toBeDefined();
  });

  it("is not held up by processes older than the run", () => {
    using db = new DatabaseSync(":memory:");
    const blocked = restarted(db, list([72, 1, -900], [73, 72, -800], [74, 99, -700]));
    expect(blocked()).toBeUndefined();
  });

  it("says why a check blocks the commit after its run was stopped, not that another run works", () => {
    using db = new DatabaseSync(":memory:");
    createRun(db, { pid: 72 });
    const ledger = createCodingRuntimeRunStore(db).forWorkbench(0).nativeVerification;
    const exit = ledger?.track?.(RUN, 72);
    ledger?.acquire(gateKey(ROOT), RUN);
    host.powershell = [ENDED_BY_POLICY];
    expect(ledger?.blockReason?.(gateKey(ROOT))).toBe("checkout-busy");
    expect(host.starts).toBe(0);
    exit?.();
    expect(ledger?.blockReason?.(gateKey(ROOT))).toBe("verification-unreadable");
  });
});

// The server died while a check of an earlier run was still at work. Its process is the one the
// reading misses, in each way a reading can miss one.
describe("a check that still runs, hidden in the gap of a reading", () => {
  function restarted(db: DatabaseSync, ...after: string[]): () => string | undefined {
    runMigrations(db);
    host.readings = [BOTH];
    const before = createCodingRuntimeRunStore(db).forWorkbench(0).nativeVerification;
    before?.track?.("run-earlier", 71);
    before?.acquire(gateKey(ROOT), "run-earlier");
    host.reads = 0;
    host.readings = after;
    const ledger = createCodingRuntimeRunStore(db).forWorkbench(0).nativeVerification;
    return () => ledger?.blockReason?.(gateKey(ROOT));
  }
  const held = (db: DatabaseSync): unknown =>
    db.prepare("SELECT run_id FROM coding_native_checks").all();

  it.each([
    ["it ended up unread", "71 gone\n"],
    ["the system refused to name it", "71 unidentified\n"],
    ["a new process took its number", row(71, 901, 1)],
    ["only its child is left, and unread", "73 gone\n"],
  ])("keeps the folder blocked while %s", (_case, gap) => {
    using db = new DatabaseSync(":memory:");
    const blocked = restarted(db, SERVER + gap);
    // Read again, three times at most, and never taken for the proof of an end.
    expect(host.reads).toBe(3);
    expect(blocked()).toBe("verification-unconfirmed");
    expect(held(db)).toEqual([{ run_id: "run-earlier" }]);

    host.readings = [BOTH];
    expect(blocked()).toBe("verification-running");
    host.readings = [SERVER];
    expect(blocked()).toBeUndefined();
    expect(held(db)).toEqual([]);
  });

  it("needs the second reading without a gap as well", () => {
    using db = new DatabaseSync(":memory:");
    const blocked = restarted(db, SERVER, SERVER + "71 gone\n");
    expect(blocked()).toBe("verification-unconfirmed");
    expect(held(db)).toEqual([{ run_id: "run-earlier" }]);
  });
});

describe("what a reading with a gap proves", () => {
  it("never takes a process that only took over the number of the run's process for it", () => {
    host.readings = [SERVER + row(71, 901, 41)];
    expect(verificationProcesses(undefined, "one-process")?.child?.(71)).toBeUndefined();
    expect(host.reads).toBe(1);
  });

  it("still sees a running owner, and never calls a missing one gone", () => {
    for (const gap of [ENDED, STARTED, REFUSED]) {
      host.readings = [BOTH + gap];
      expect(verificationProcesses(undefined, "one-process")?.inspect(FIRST)).toBe("live");
      host.readings = [SERVER + gap];
      expect(verificationProcesses(undefined, "one-process")?.inspect(FIRST)).toBe("uncertain");
    }
  });

  it("reads again for the proof that a process is gone, three times at most", () => {
    host.readings = [SERVER + ENDED, SERVER + STARTED, SERVER];
    expect(verificationProcesses(undefined, "whole-host")?.inspect(FIRST)).toBe("absent");
    expect(host.reads).toBe(3);

    host.reads = 0;
    host.readings = [SERVER + ENDED];
    expect(verificationProcesses(undefined, "whole-host")?.inspect(FIRST)).toBe("uncertain");
    expect(host.reads).toBe(3);

    host.reads = 0;
    host.readings = [SERVER];
    expect(verificationProcesses(undefined, "whole-host")?.inspect(FIRST)).toBe("absent");
    expect(host.reads).toBe(1);
  });
});
