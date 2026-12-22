// Activity Log proof for `cli.doctor.inventory` (#3618).
//
// `doctorInventoryActivityLogEvent` is the registered emitter. It is driven here through
// `writeDoctorInventoryActivityLog`, the production caller `keiko doctor` uses after it has printed
// its report. The proof id `counts-only` names the contract: the line carries counts per kind and
// status and closed reason codes, never an install's location or version, or a PATH entry.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  entryFor,
  INSTALL_INVENTORY_REASONS,
  INSTALL_INVENTORY_SKIP_REASONS,
  type InstallInventory,
} from "./install-inventory.js";
import {
  DOCTOR_INVENTORY_OPERATION,
  writeDoctorInventoryActivityLog,
  type DoctorInventoryActivityLogEvent,
} from "./install-inventory-activity-log.js";
import {
  INSTALL_READ_FAILURE_KINDS,
  INSTALL_READ_FAILURE_STEPS,
} from "./install-inventory-failures.js";

const tempRoots: string[] = [];

function stateRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-doctor-log-"));
  tempRoots.push(root);
  mkdirSync(join(root, ".keiko"));
  return root;
}

// The entries come from the inventory's own entry builder, so their words are the ones doctor prints.
const NEWEST = { newest: "9.8.7", newestRelease: "9.8.7" };

const INVENTORY: InstallInventory = {
  schemaVersion: 1,
  newestVersion: NEWEST.newest,
  newestReleaseVersion: NEWEST.newestRelease,
  entries: [
    entryFor(
      {
        kind: "running-entry",
        version: "9.8.7",
        location: "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@oscharko-dev\\keiko",
        identity: "running",
        finding: undefined,
        pathRole: "winner",
      },
      NEWEST,
      ["running-entry", "path-shim"],
    ),
    entryFor(
      {
        kind: "path-shim",
        version: "1.6.0",
        location: "C:\\Users\\dev\\keiko-old\\node_modules\\@oscharko-dev\\keiko",
        identity: "old",
        finding: undefined,
        pathRole: "shadowed",
      },
      NEWEST,
    ),
    entryFor(
      {
        kind: "launcher-record",
        version: undefined,
        location:
          "C:\\Users\\dev\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Keiko.bat",
        identity: undefined,
        finding: "launcher-target-modified",
      },
      NEWEST,
    ),
  ],
  skipped: [
    { source: "path", reason: "path-entry-missing", location: "C:\\Users\\dev\\bin" },
    { source: "path", reason: "path-entry-missing", location: "C:\\tools" },
  ],
  readFailures: [
    { step: "package-manifest", errorKind: "permission-denied" },
    { step: "launcher-shortcut", errorKind: "permission-denied" },
  ],
};

const silent = (): void => undefined;

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("install inventory activity log proof", () => {
  it("writes cli.doctor.inventory with counts and reason codes only", async () => {
    const root = stateRoot();
    const correlationId = "00000000-0000-4000-8000-000000000361";
    const events: DoctorInventoryActivityLogEvent[] = [];

    const outcome = await writeDoctorInventoryActivityLog(INVENTORY, {
      cwd: root,
      env: {},
      correlationId,
      notice: silent,
      loadSink: () => Promise.resolve({ write: (event) => void events.push(event) }),
    });

    expect(outcome).toBe("written");
    expect(events).toHaveLength(1);
    const line = formatActivityLogProofLine(events[0] ?? {});
    const record = expectActivityLogProof("cli.doctor.inventory.counts-only", line);
    expect(record).toMatchObject({
      correlationId,
      entryCount: 3,
      runningEntryCount: 1,
      pathShimCount: 1,
      launcherRecordCount: 1,
      currentCount: 1,
      staleCount: 1,
      repairRequiredCount: 1,
      shadowedCount: 1,
      skippedCount: 2,
      readFailureCount: 2,
      readFailureSteps: ["package-manifest", "launcher-shortcut"],
      readFailureKinds: ["permission-denied"],
      reasons: ["newest-found", "older-than-newest", "launcher-target-modified"],
      skipReasons: ["path-entry-missing"],
    });
    // The envelope's own productVersion names the writer; an install's version never appears.
    for (const forbidden of ["Users", "dev", "1.6.0", "9.8.7", "keiko-old", "tools"]) {
      expect(line).not.toContain(forbidden);
    }
  });

  it("writes nothing and creates nothing without a state folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-doctor-log-"));
    tempRoots.push(root);
    const outcome = await writeDoctorInventoryActivityLog(INVENTORY, {
      cwd: root,
      env: {},
      notice: silent,
      loadSink: () => Promise.reject(new Error("must not load")),
    });
    expect(outcome).toBe("no-state-dir");
    expect(existsSync(join(root, ".keiko"))).toBe(false);
  });

  it("reports a sink that cannot be loaded on stderr, with its closed kind, instead of throwing", async () => {
    const notices: string[] = [];
    const outcome = await writeDoctorInventoryActivityLog(INVENTORY, {
      cwd: stateRoot(),
      env: {},
      notice: (text) => void notices.push(text),
      loadSink: () =>
        Promise.reject(
          Object.assign(new Error("EACCES: C:\\Users\\dev\\.keiko"), { code: "EACCES" }),
        ),
    });
    expect(outcome).toBe("sink-unavailable");
    expect(notices).toEqual([
      "keiko doctor: the Activity Log could not be written (permission-denied); the report above is complete.\n",
    ]);
  });

  it("reports an Activity Log package that cannot be loaded like a sink that cannot", async () => {
    const notices: string[] = [];
    const outcome = await writeDoctorInventoryActivityLog(INVENTORY, {
      cwd: stateRoot(),
      env: {},
      notice: (text) => void notices.push(text),
      loadStateDirResolver: () => Promise.reject(new Error("activity log package damaged")),
      loadSink: () => Promise.reject(new Error("must not load")),
    });
    expect(outcome).toBe("sink-unavailable");
    expect(notices).toEqual([
      "keiko doctor: the Activity Log could not be written (read-failed); the report above is complete.\n",
    ]);
  });

  it("treats an empty KEIKO_STATE_DIR as unset, as the process logger does", async () => {
    const outcome = await writeDoctorInventoryActivityLog(INVENTORY, {
      cwd: stateRoot(),
      env: { KEIKO_STATE_DIR: "" },
      notice: silent,
      loadSink: () => Promise.resolve({ write: (): void => undefined }),
    });
    expect(outcome).toBe("written");
  });

  it("follows KEIKO_STATE_DIR like the process logger", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-doctor-log-"));
    tempRoots.push(root);
    const outcome = await writeDoctorInventoryActivityLog(INVENTORY, {
      cwd: root,
      env: { KEIKO_STATE_DIR: join(stateRoot(), ".keiko") },
      notice: silent,
      loadSink: () => Promise.resolve({ write: (): void => undefined }),
    });
    expect(outcome).toBe("written");
  });

  it("keeps the registered vocabularies equal to the inventory's own", () => {
    const { reasons, skipReasons } = DOCTOR_INVENTORY_OPERATION.fields;
    expect(reasons.values).toEqual(INSTALL_INVENTORY_REASONS);
    expect(reasons.maxItems).toBe(INSTALL_INVENTORY_REASONS.length);
    expect(skipReasons.values).toEqual(INSTALL_INVENTORY_SKIP_REASONS);
    expect(skipReasons.maxItems).toBe(INSTALL_INVENTORY_SKIP_REASONS.length);
    const { readFailureSteps, readFailureKinds } = DOCTOR_INVENTORY_OPERATION.fields;
    expect(readFailureSteps.values).toEqual(INSTALL_READ_FAILURE_STEPS);
    expect(readFailureSteps.maxItems).toBe(INSTALL_READ_FAILURE_STEPS.length);
    expect(readFailureKinds.values).toEqual(INSTALL_READ_FAILURE_KINDS);
    expect(readFailureKinds.maxItems).toBe(INSTALL_READ_FAILURE_KINDS.length);
  });
});
