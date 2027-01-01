import { decodeFrame } from "./windowsProcessTable.js";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { processServerLogSink } from "../process-log-sink.js";
import { rewindSchemaFixture } from "../store/legacySchemaTestFixture.js";
import { runMigrations } from "../store/schema.js";
import { createCodingRuntimeRunStore } from "./codingRuntimeSnapshotStore.js";
import * as host from "./nativeCheckOwner.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const runtime = { pid: 71, started: "1777777777000123", unique: "414" };
function darwin(include: boolean, parent = "1"): host.VerificationProcesses {
  const server = { pid: process.pid, uniqueId: "41", parentUniqueId: parent, zombie: false };
  const rows = include
    ? [server, { pid: 71, uniqueId: "414", parentUniqueId: "41", zombie: false }]
    : [server];
  return host.darwinOwners(rows, new Map([[71, runtime.started]]), true);
}

function ledger(
  db: DatabaseSync,
): NonNullable<ReturnType<typeof createCodingRuntimeRunStore>["nativeVerification"]> {
  const store = createCodingRuntimeRunStore(db).nativeVerification;
  if (!store) throw new Error("ledger-unavailable");
  return store;
}

function admitted(db: DatabaseSync): void {
  runMigrations(db);
  const original = ledger(db);
  original.track?.("fixture-run", 71);
  original.acquire("folder", "fixture-run");
}

it("reconciles at startup and again on retry without touching a later token or crediting a check", () => {
  using db = new DatabaseSync(":memory:");
  const probe = vi.spyOn(host, "verificationProcesses").mockReturnValue(darwin(true));
  const trace = vi.spyOn(processServerLogSink(), "write");
  admitted(db);
  const restored = ledger(db);
  expect(restored.busy("folder")).toBe(true);
  expect(restored.blockReason?.("folder")).toBe("verification-running");
  expect(restored.busy("other")).toBe(false);
  restored.track?.("same-checkout", 71);
  const release = restored.acquire("folder", "same-checkout");
  if (typeof release === "string") throw new Error("Missing reader");
  probe.mockReturnValue(darwin(false));
  expect(restored.busy("folder")).toBe(true);
  expect(restored.blockReason?.("folder")).toBe("checkout-busy");
  release();
  expect(restored.busy("folder")).toBe(false);
  expect(
    trace.mock.calls.map(([line]) => [
      line.op,
      line.correlationId,
      line.extra?.stage,
      line.extra?.outcome,
    ]),
  ).toContainEqual(["coding-runtime.reap.stage", "fixture-run", "verification-recovery", "reaped"]);
  expect(JSON.stringify(trace.mock.calls)).not.toContain(runtime.started);
});

it("retains a reservation across an unavailable host and a conflicting second observation", () => {
  using db = new DatabaseSync(":memory:");
  const probe = vi.spyOn(host, "verificationProcesses").mockReturnValue(darwin(true));
  admitted(db);
  probe
    .mockReturnValueOnce(darwin(false))
    .mockReturnValueOnce(darwin(true))
    .mockReturnValue(undefined);
  const restored = ledger(db);
  expect(restored.busy("folder")).toBe(true);
  expect(restored.blockReason?.("folder")).toBe("verification-unconfirmed");
  probe.mockReturnValue(darwin(false));
  ledger(db);
  expect(db.prepare("SELECT count(*) AS held FROM coding_native_checks").get()).toEqual({
    held: 0,
  });
});

it("does not mistake the server, a different child or an unobservable runtime for an owner", () => {
  using db = new DatabaseSync(":memory:");
  vi.spyOn(host, "verificationProcesses").mockReturnValue(darwin(false));
  runMigrations(db);
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  expect(ledger(db).acquire("folder", "unbound")).toBe("check-unconfirmed");
  expect(ledger(db).busy("folder")).toBe(false);
  expect(darwin(true).child(process.pid)).toBeUndefined();
  expect(darwin(true).child(72)).toBeUndefined();
});

it("distinguishes Darwin pid reuse from a surviving detached branch", () => {
  const server = { pid: process.pid, uniqueId: "91", parentUniqueId: "1", zombie: false };
  const other = { pid: 71, uniqueId: "800", parentUniqueId: "91", zombie: false };
  const starts = new Map([[71, "1777777777000124"]]);
  expect(host.darwinOwners([server, other], starts, true).inspect(runtime)).toBe("absent");
  expect(
    host.darwinOwners([server, other], starts, true).inspect({ ...runtime, unique: "800" }),
  ).toBe("uncertain");
  expect(darwin(false, "414").inspect(runtime)).toBe("uncertain");
  const zombie = { ...other, uniqueId: runtime.unique, zombie: true };
  expect(host.darwinOwners([server, zombie], starts, true).inspect(runtime)).toBe("absent");
  expect(
    host
      .darwinOwners(
        [server, zombie, { ...other, pid: 72, parentUniqueId: runtime.unique }],
        starts,
        true,
      )
      .inspect(runtime),
  ).toBe("uncertain");
  expect(darwin(false, "500").inspect(runtime)).toBe("uncertain");
  expect(darwin(true).inspect({ ...runtime, started: "2" })).toBe("uncertain");
  expect(darwin(false).inspect({ ...runtime, unique: null })).toBe("uncertain");
});

it("matches Windows FILETIME exactly and retains a child or disconnected branch after root loss", () => {
  const parent = { pid: process.pid, parentPid: process.pid, createdAt: "100" };
  const root = { pid: 71, parentPid: process.pid, createdAt: "133456789000000010" };
  const owner = { pid: 71, started: root.createdAt, unique: null };
  const table = host.windowsOwners([parent, root]);
  expect(table.child(71)).toEqual(owner);
  expect(table.inspect(owner)).toBe("live");
  expect(table.inspect({ ...owner, started: "133456789000000020" })).toBe("absent");
  const detached = { pid: 72, parentPid: 71, createdAt: "133456789000000020" };
  expect(host.windowsOwners([parent, detached]).inspect(owner)).toBe("uncertain");
  expect(host.windowsOwners([parent, { ...detached, parentPid: 99 }]).inspect(owner)).toBe(
    "uncertain",
  );
  expect(host.windowsOwners([]).inspect(owner)).toBe("uncertain");
  expect(host.windowsOwners([parent]).inspect(owner)).toBe("absent");
  expect(table.child(72)).toBeUndefined();
});

it("remembers a failed capture as unknown, verifies direct parenthood again and forgets the binding on exit", () => {
  using db = new DatabaseSync(":memory:");
  runMigrations(db);
  const probe = vi
    .spyOn(host, "verificationProcesses")
    .mockReturnValueOnce(undefined)
    .mockReturnValue(darwin(true));
  const owner = ledger(db);
  const exit = owner.track?.("fixture-run", 71);
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  expect(owner.acquire("old", "fixture-run")).toBe("check-unconfirmed");
  owner.acquire("retry", "fixture-run");
  exit?.();
  expect(owner.acquire("late", "fixture-run")).toBe("check-unconfirmed");
  expect(probe).toHaveBeenCalledTimes(2);
  probe.mockReturnValue(darwin(false));
  const gate = ledger(db);
  expect(gate.busy("old")).toBe(false);
  expect(gate.busy("retry")).toBe(false);
  expect(gate.busy("late")).toBe(false);
});

it("retains a missing owner on a second-probe failure and logs the closed diagnosis", () => {
  using db = new DatabaseSync(":memory:");
  const probe = vi.spyOn(host, "verificationProcesses").mockReturnValue(darwin(true));
  const trace = vi.spyOn(processServerLogSink(), "write");
  admitted(db);
  probe.mockReturnValueOnce(darwin(false)).mockReturnValue(undefined);
  expect(ledger(db).busy("folder")).toBe(true);
  // Only the scope that reads again for a complete table may prove that a process is gone.
  expect(probe.mock.calls.slice(1).every(([, scope]) => scope === "whole-host")).toBe(true);
  expect(
    trace.mock.calls.map(([line]) => [
      line.op,
      line.correlationId,
      line.errorKind,
      line.extra?.stage,
      line.extra?.outcome,
    ]),
  ).toContainEqual([
    "coding-runtime.reap.stage",
    "fixture-run",
    "internal",
    "verification-recovery",
    "unproven",
  ]);
});

it("keeps damaged stored identities and pre-migration readers out of process recovery", () => {
  using db = new DatabaseSync(":memory:");
  const probe = vi.spyOn(host, "verificationProcesses").mockReturnValue(darwin(true));
  admitted(db);
  db.exec("UPDATE coding_native_checks SET owner_started = 'invalid'");
  probe.mockReturnValue(darwin(false));
  const gate = ledger(db);
  expect(gate.busy("folder")).toBe(true);
  gate.reaped("fixture-run");
  expect(gate.busy("folder")).toBe(false);
});

it("passes the exact Windows creation stamp through framed WMI and rejects a partial reply", () => {
  const stamp = "20261229191704.000001+060";
  const line = `snapshot 1 3|${String(process.pid)} 1 ${stamp}|731 ${String(process.pid)} ${stamp}|732 ${String(process.pid)} ${stamp}|done 1 3\r\n`;
  const frame = decodeFrame(Buffer.from(line), 1, 731);
  if (!frame) throw new Error("Missing host frame");
  const owner = host.windowsOwners(frame).child(732);
  if (!owner) throw new Error("Missing WMI owner");
  expect(owner.started.endsWith("10")).toBe(true);
  expect(host.windowsOwners(frame).inspect(owner)).toBe("live");
  expect(decodeFrame(Buffer.from(line.slice(0, -2)), 1, 731)).toBeUndefined();
  expect(decodeFrame(Buffer.from(line), 1, 7321)).toBeUndefined();
  expect(decodeFrame(Buffer.from(line.replace(stamp, "?")), 1, 731)).toBeUndefined();
});

it("migrates schema 119 holdings without inventing a PID or affecting the next reservation", () => {
  using db = new DatabaseSync(":memory:");
  runMigrations(db);
  rewindSchemaFixture(db, 119);
  db.prepare("INSERT INTO coding_native_checks VALUES(?,?,?,?,?)").run(
    "f".repeat(64),
    "f".repeat(36),
    "legacy",
    process.hrtime.bigint(),
    null,
  );
  runMigrations(db);
  const probe = vi.spyOn(host, "verificationProcesses").mockReturnValue(darwin(false));
  const held = ledger(db);
  expect(
    db.prepare("SELECT owner_pid,owner_started, owner_unique FROM coding_native_checks").get(),
  ).toEqual({
    owner_pid: null,
    owner_started: null,
    owner_unique: null,
  });
  expect(probe).not.toHaveBeenCalled();
  held.reaped("legacy");
  expect(db.prepare("SELECT 1 FROM coding_native_checks").get()).toBeUndefined();
});
