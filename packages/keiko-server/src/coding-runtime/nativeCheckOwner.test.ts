import type * as ChildProcess from "node:child_process";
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
import { verificationProcesses } from "./nativeCheckOwner.js";
import type { InterruptedWindowsRoot } from "./windowsUnguardedRuntime.js";
import { gateKey } from "./nativeWriteGate.js";

const host = vi.hoisted(() => ({ readings: [] as (string | Error)[], reads: 0 }));

// The kernel's answers are scripted here: a real process table is different on every read.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    // Never the real PowerShell of a Windows test machine: every reading there fails at once.
    spawnSync: (...call: Parameters<typeof actual.spawnSync>): unknown =>
      call[0].toLowerCase().endsWith("powershell.exe")
        ? { status: null, error: new Error("no-reading") }
        : actual.spawnSync(...call),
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

// A cold PowerShell needs 6.5 to 20 s under x64 emulation, a blocked one never answers. The run's own
// tracking has asked it once and waited, so a check must not depend on a second answer.
describe("a check on Windows, where the process list is slow", () => {
  const CREATED = "133456789000000010";
  const failedReading = vi.fn<(line: ServerDiagnosticRecord) => void>();
  beforeEach(() => {
    failedReading.mockClear();
  });
  function windowsRun(
    db: DatabaseSync,
    ...roots: readonly InterruptedWindowsRoot[]
  ): ReturnType<typeof admission> {
    runMigrations(db);
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const snapshots = createCodingRuntimeRunStore(db).forWorkbench(0);
    const digest = "a".repeat(64);
    const at = "2026-09-05T00:00:00.000Z";
    snapshots.create({
      schemaVersion: "1",
      runId: RUN,
      state: "running",
      revision: 0,
      requestedMode: "governed-assist",
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
      createdAt: at,
      updatedAt: at,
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
    return admission(db, { runId: "server-start", diagnostics: { record: failedReading } });
  }

  it("takes the root the run has already identified, without another reading", () => {
    using db = new DatabaseSync(":memory:");
    const reserve = windowsRun(db, { pid: 72 }, { pid: 72, createdAt: CREATED });
    expect(reserve()).toBeTypeOf("object");
    expect(failedReading).not.toHaveBeenCalled();
    expect(
      db.prepare("SELECT owner_pid, owner_started, owner_unique FROM coding_native_checks").get(),
    ).toEqual({ owner_pid: 72, owner_started: CREATED, owner_unique: null });
  });

  it("never binds a check to a recorded root that is not the process it tracks", () => {
    using db = new DatabaseSync(":memory:");
    expect(windowsRun(db, { pid: 71, createdAt: CREATED })()).toBe("check-unconfirmed");
    expect(failedReading).toHaveBeenCalledOnce();
  });

  it("still refuses a check while the root has no creation time", () => {
    using db = new DatabaseSync(":memory:");
    const reserve = windowsRun(db, { pid: 72 });
    expect(reserve()).toBe("check-unconfirmed");
    expect(db.prepare("SELECT 1 FROM coding_native_checks").get()).toBeUndefined();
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
    expect(verificationProcesses(undefined, "one-process")?.child(71)).toBeUndefined();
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
