import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { plantSymlinkOrSkip } from "../../../tests/support/symlink-fixture.js";
import { writeBrowserHandoffPage } from "@oscharko-dev/keiko-security";
import { writeLauncherSecretFile } from "./launcher-handoff-file.js";
import {
  ACTIVITY_LOG_STORE_POLICY_FILE_NAME,
  activityLogPinFileName,
  activityLogSegmentFileName,
  supportIncidentFileName,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  ATLASSIAN_CREDENTIAL_ARTIFACTS,
  DEFAULT_STATE_DIR_NAME,
  KEIKO_STATE_FILES,
  UI_SHUTDOWN_REQUEST_FILE,
  classifyPid,
  clearOpenPrograms,
  clearShutdownRequest,
  defaultUiDataDir,
  defaultIsProcessAlive,
  isInsidePath,
  peekShutdownRequest,
  readOpenPrograms,
  readPidFile,
  readPidRecord,
  removePidFileIfMatches,
  removeStaleShutdownRequest,
  resolveStateDir,
  assertStateDirOutsideStartFolder,
  pathInsideRoot,
  stateDirInsideStartFolder,
  resolveContainedStateDir,
  scanRuntimeState,
  readUiLifecycleTracking,
  writeExclusivePidFile,
  writeOpenPrograms,
  writeShutdownRequest,
  type RuntimeStateCategory,
} from "./state-paths.js";

const tempRoots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-state-paths-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("resolveStateDir", () => {
  it("refuses a default state directory redirected outside the selected working directory", () => {
    const cwd = makeRoot();
    const outside = makeRoot();
    symlinkSync(outside, join(cwd, DEFAULT_STATE_DIR_NAME), "junction");
    expect(() => resolveContainedStateDir(cwd, {}, cwd)).toThrow(
      expect.objectContaining({ code: "STATE_DIR_ESCAPE" }),
    );
  });

  it("says from the top folder of a drive which step helps", () => {
    const top = parse(process.cwd()).root;
    const home = makeRoot();
    const says = (step: string): Error =>
      expect.objectContaining({
        message: expect.stringMatching(
          new RegExp(`top folder of that drive .*Change to ${step}`, "u"),
        ) as string,
      }) as Error;
    expect(() => resolveContainedStateDir(top, {}, home)).toThrow(says("another folder"));
    const chosen = resolveContainedStateDir(top, {}, home, join(home, "state"));
    // The home folder would not help here: the chosen folder lies inside it as well.
    expect(() => {
      assertStateDirOutsideStartFolder(top, chosen, {});
    }).toThrow(says("a folder that does not contain the state directory"));
    expect(() => {
      assertStateDirOutsideStartFolder(top, chosen, { KEIKO_UI_DATA_DIR: join(home, "data") });
    }).toThrow(says("a folder that does not contain KEIKO_UI_DATA_DIR"));
  });

  it("names the home folder rule from there when the chosen state directory breaks that one", () => {
    const top = parse(process.cwd()).root;
    expect(() => resolveContainedStateDir(top, {}, makeRoot(), makeRoot())).toThrow(
      "outside the user's home directory",
    );
  });

  it("accepts an absent default state directory below a canonical working directory", () => {
    const cwd = makeRoot();
    expect(resolveContainedStateDir(cwd, {}, cwd)).toBe(join(cwd, DEFAULT_STATE_DIR_NAME));
  });

  it("retains the selected workspace state when a native restart makes its path explicit", () => {
    const cwd = makeRoot(),
      home = makeRoot();
    const state = join(cwd, DEFAULT_STATE_DIR_NAME);
    expect(resolveContainedStateDir(cwd, { KEIKO_STATE_DIR: state }, home)).toBe(state);
    expect(resolveContainedStateDir(cwd, { KEIKO_STATE_DIR: `${state}/` }, home)).toBe(state);
    expect(resolveContainedStateDir(cwd, {}, home, state)).toBe(state);
  });

  it("refuses explicit workspace state redirected by a symlink or to another external folder", () => {
    const cwd = makeRoot(),
      home = makeRoot(),
      outside = makeRoot();
    const state = join(cwd, DEFAULT_STATE_DIR_NAME);
    symlinkSync(outside, state, "junction");
    for (const selected of [state, outside])
      expect(() => resolveContainedStateDir(cwd, { KEIKO_STATE_DIR: selected }, home)).toThrow(
        expect.objectContaining({ code: "STATE_DIR_ESCAPE" }),
      );
  });

  it("uses an explicit --state-dir argument over env and default", () => {
    const dir = resolveStateDir("/cwd", { KEIKO_STATE_DIR: "/env/state" }, "/explicit/state");
    expect(dir).toBe(resolve("/explicit/state"));
  });

  it("resolves a relative --state-dir argument against cwd", () => {
    const dir = resolveStateDir("/cwd", {}, "custom-state");
    expect(dir).toBe(resolve("/cwd", "custom-state"));
  });

  it("falls back to KEIKO_STATE_DIR when no argument is given", () => {
    const dir = resolveStateDir("/cwd", { KEIKO_STATE_DIR: "/env/state" });
    expect(dir).toBe(resolve("/env/state"));
  });

  it("ignores an empty-string argument and uses env", () => {
    const dir = resolveStateDir("/cwd", { KEIKO_STATE_DIR: "/env/state" }, "");
    expect(dir).toBe(resolve("/env/state"));
  });

  it("gives one folder one spelling, whichever way it was typed", () => {
    const spelled = `${resolve("/env/state")}${sep}`;
    expect(resolveStateDir("/cwd", { KEIKO_STATE_DIR: spelled })).toBe(resolve("/env/state"));
    expect(resolveStateDir("/cwd", {}, `${spelled}..${sep}state`)).toBe(resolve("/env/state"));
  });

  it.runIf(process.platform === "win32")("keeps the place of drive and share paths", () => {
    const named = (value: string): string => resolveStateDir("C:\\cwd", { KEIKO_STATE_DIR: value });
    expect(named("D:/data/.keiko")).toBe("D:\\data\\.keiko");
    expect(named("\\\\server\\share\\.keiko")).toBe("\\\\server\\share\\.keiko");
    expect(named("\\data")).toBe("C:\\data");
  });

  it("defaults to <cwd>/.keiko when neither argument nor env is set", () => {
    const dir = resolveStateDir("/cwd", {});
    expect(dir).toBe(resolve("/cwd", DEFAULT_STATE_DIR_NAME));
    expect(isAbsolute(dir)).toBe(true);
  });

  it("resolves a relative KEIKO_STATE_DIR against cwd", () => {
    const dir = resolveStateDir("/cwd", { KEIKO_STATE_DIR: "rel" });
    expect(dir).toBe(resolve("/cwd", "rel"));
  });

  it("derives the UI data directory from the resolved state directory", () => {
    expect(defaultUiDataDir("/state")).toBe(join("/state", "ui"));
  });
});

describe("readPidFile", () => {
  it("returns undefined when the file is absent", () => {
    expect(readPidFile(join(makeRoot(), "ui.pid"))).toBeUndefined();
  });

  it("returns undefined for a non-numeric pid", () => {
    const root = makeRoot();
    const path = join(root, "ui.pid");
    writeFileSync(path, "not-a-pid\n", "utf8");
    expect(readPidFile(path)).toBeUndefined();
  });

  it("returns undefined for a zero or negative pid", () => {
    const root = makeRoot();
    const path = join(root, "ui.pid");
    writeFileSync(path, "0\n", "utf8");
    expect(readPidFile(path)).toBeUndefined();
  });

  it("parses a valid positive pid, trimming whitespace", () => {
    const root = makeRoot();
    const path = join(root, "ui.pid");
    writeFileSync(path, "  4242 \n", "utf8");
    expect(readPidFile(path)).toBe(4242);
  });

  it("parses an optional launch id on the second line", () => {
    const root = makeRoot();
    const path = join(root, "ui.pid");
    const launchId = "ab".repeat(16);
    writeExclusivePidFile(path, 4242, launchId);
    expect(readPidRecord(path)).toEqual({ pid: 4242, launchId });
    expect(readPidFile(path)).toBe(4242);
  });
});

describe("defaultIsProcessAlive", () => {
  it("reports the current process as alive", () => {
    expect(defaultIsProcessAlive(process.pid)).toBe(true);
  });

  it("reports an unused high pid as not alive", () => {
    expect(defaultIsProcessAlive(2147483646)).toBe(false);
  });
});

describe("classifyPid", () => {
  it("classifies an absent pid file", () => {
    const result = classifyPid(join(makeRoot(), "ui.pid"), () => true);
    expect(result.state).toBe("absent");
    expect(result.pid).toBeUndefined();
  });

  it("classifies a recorded but dead pid as stale", () => {
    const root = makeRoot();
    const path = join(root, "ui.pid");
    writeFileSync(path, "1234\n", "utf8");
    const result = classifyPid(path, () => false);
    expect(result.state).toBe("stale");
    expect(result.pid).toBe(1234);
  });

  it("classifies a recorded and live pid as running", () => {
    const root = makeRoot();
    const path = join(root, "ui.pid");
    writeFileSync(path, "1234\n", "utf8");
    const result = classifyPid(path, () => true);
    expect(result.state).toBe("running");
    expect(result.pid).toBe(1234);
  });

  it("returns the launch id from the same pid record as the pid", () => {
    const root = makeRoot();
    const path = join(root, "ui.pid");
    const launchId = "ab".repeat(16);
    writeExclusivePidFile(path, 1234, launchId);
    const result = classifyPid(path, () => true);
    expect(result).toEqual({ state: "running", pid: 1234, launchId });
  });
});

describe("KEIKO_STATE_FILES", () => {
  it("enumerates the lifecycle and launcher state files", () => {
    expect(KEIKO_STATE_FILES).toContain("ui.pid");
    expect(KEIKO_STATE_FILES).toContain("ui.log");
    expect(KEIKO_STATE_FILES).toContain(UI_SHUTDOWN_REQUEST_FILE);
    expect(KEIKO_STATE_FILES).toContain("launcher-state.json");
    expect(KEIKO_STATE_FILES).toContain("portable-install-state.json");
  });
});

describe("the note about programs a server could not end", () => {
  it("keeps at most eight ids, and none reads as an empty note", () => {
    const stateDir = makeRoot();
    expect(readOpenPrograms(stateDir)).toBeUndefined();
    writeOpenPrograms(stateDir, [11, 12, 13, 14, 15, 16, 17, 18, 19]);
    expect(readOpenPrograms(stateDir)).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
    clearOpenPrograms(stateDir);
    expect(readOpenPrograms(stateDir)).toBeUndefined();
    writeOpenPrograms(stateDir, []);
    expect(readOpenPrograms(stateDir)).toEqual([]);
  });

  it("reads nothing out of a damaged note or through a link", () => {
    const stateDir = makeRoot();
    const note = join(stateDir, "ui.open-programs");
    writeFileSync(note, "open-programs 12; rm\n");
    expect(readOpenPrograms(stateDir)).toBeUndefined();
    rmSync(note);
    writeFileSync(join(stateDir, "other"), "open-programs 12\n");
    linkSync(join(stateDir, "other"), note);
    expect(readOpenPrograms(stateDir)).toBeUndefined();
  });
});

describe("ui.shutdown request", () => {
  it("is pid-bound: peek is true only for the written pid", () => {
    const stateDir = makeRoot();
    writeShutdownRequest(stateDir, 4242);
    expect(peekShutdownRequest(stateDir, 4242)).toBe(true);
    expect(peekShutdownRequest(stateDir, 1)).toBe(false);
    clearShutdownRequest(stateDir);
    expect(peekShutdownRequest(stateDir, 4242)).toBe(false);
  });

  it("does not throw when the sentinel path is a directory", () => {
    const stateDir = makeRoot();
    mkdirSync(join(stateDir, UI_SHUTDOWN_REQUEST_FILE));
    expect(() => {
      clearShutdownRequest(stateDir);
    }).not.toThrow();
  });

  it("fails closed when a stale sentinel path is a directory", () => {
    const stateDir = makeRoot();
    mkdirSync(join(stateDir, UI_SHUTDOWN_REQUEST_FILE));
    expect(() => {
      removeStaleShutdownRequest(stateDir);
    }).toThrow();
  });

  it("matches a launch id across a re-exec pid change", () => {
    const stateDir = makeRoot();
    const launchId = "cd".repeat(16);
    writeShutdownRequest(stateDir, 100, launchId);
    expect(peekShutdownRequest(stateDir, 999, launchId)).toBe(true);
    expect(peekShutdownRequest(stateDir, 999, "ef".repeat(16))).toBe(false);
  });

  it("returns false for empty, malformed, and oversized requests", () => {
    const stateDir = makeRoot();
    const path = join(stateDir, UI_SHUTDOWN_REQUEST_FILE);
    writeFileSync(path, "", "utf8");
    expect(peekShutdownRequest(stateDir, 1)).toBe(false);
    writeFileSync(path, "not-a-pid\n", "utf8");
    expect(peekShutdownRequest(stateDir, 1)).toBe(false);
    writeFileSync(path, "9".repeat(64), "utf8");
    expect(peekShutdownRequest(stateDir, 1)).toBe(false);
  });

  it("refuses a symlinked shutdown request the same way ui.pid does", () => {
    const root = makeRoot();
    const target = join(root, "decoy");
    writeFileSync(target, "999\n", "utf8");
    symlinkSync(target, join(root, UI_SHUTDOWN_REQUEST_FILE));
    expect(peekShutdownRequest(root, 999)).toBe(false);
  });

  it("writeExclusivePidFile creates a regular single-link pid file", () => {
    const path = join(makeRoot(), "ui.pid");
    writeExclusivePidFile(path, 17);
    expect(readPidFile(path)).toBe(17);
  });

  it("an empty pid file names no process, so nothing is tracked and nothing is in the way", () => {
    const path = join(makeRoot(), "ui.pid");
    writeFileSync(path, "", "utf8");
    expect(readUiLifecycleTracking(path)).toEqual({ kind: "empty" });
    expect(readPidFile(path)).toBeUndefined();
    expect(classifyPid(path, () => true)).toEqual({ state: "absent", pid: undefined });
  });

  it("removePidFileIfMatches unlinks only the pid this stop owns", () => {
    const root = makeRoot();
    const path = join(root, "ui.pid");
    writeExclusivePidFile(path, 17, "ab".repeat(16));
    expect(removePidFileIfMatches(path, 99)).toBe(false);
    expect(readPidFile(path)).toBe(17);
    expect(removePidFileIfMatches(path, 17, "ab".repeat(16))).toBe(true);
    expect(readPidFile(path)).toBeUndefined();
  });
});

function touch(path: string): void {
  writeFileSync(path, "x", "utf8");
}

// Seeds a representative `.keiko` tree containing one artifact of every manifest category
// plus a customer file the manifest must not claim.
function seedRuntimeState(root: string): string {
  const stateDir = join(root, ".keiko");
  const toolArtifactId = "a".repeat(64);
  mkdirSync(join(stateDir, "credentials"), { recursive: true });
  mkdirSync(join(defaultUiDataDir(stateDir), "credentials"), { recursive: true });
  mkdirSync(join(stateDir, "memory"), { recursive: true });
  mkdirSync(join(stateDir, "local-knowledge", "default"), { recursive: true });
  mkdirSync(join(stateDir, "evidence", "tool-results"), { recursive: true });
  mkdirSync(join(stateDir, "evidence", "figma"), { recursive: true });
  mkdirSync(join(stateDir, "evidence", "qi", "figma-snapshots", "run-1"), { recursive: true });
  mkdirSync(join(stateDir, "editor-hot-exit"), { recursive: true });
  mkdirSync(join(stateDir, "updates", "snapshots", "snap-1"), { recursive: true });
  mkdirSync(join(stateDir, "logs"), { recursive: true });
  mkdirSync(join(stateDir, "support-incidents"), { recursive: true });
  touch(join(stateDir, "ui.pid"));
  touch(join(stateDir, "ui.log"));
  touch(join(stateDir, UI_SHUTDOWN_REQUEST_FILE));
  touch(join(stateDir, "launcher-state.json"));
  touch(join(stateDir, "portable-install-state.json"));
  touch(join(stateDir, "keiko-ui.db"));
  touch(join(stateDir, "keiko-ui.db-wal"));
  touch(join(stateDir, "keiko-ui.db-shm"));
  touch(join(stateDir, "keiko-ui.db.owner")); // the hold of a running Keiko
  touch(join(stateDir, "keiko-ui.db.owner-journal"));
  touch(join(stateDir, "keiko-ui.db.corrupt.2026-06-20T12-00-00-000Z")); // quarantined db
  touch(join(stateDir, "keiko.config.json"));
  touch(join(stateDir, "credentials", "provider-credentials.vault"));
  touch(join(stateDir, "credentials", "provider-credentials-vault.key"));
  touch(join(stateDir, "credentials", ".secret-vault.1234.deadbeefdeadbeef.tmp"));
  for (const artifact of ATLASSIAN_CREDENTIAL_ARTIFACTS) {
    touch(join(defaultUiDataDir(stateDir), "credentials", artifact));
  }
  touch(join(stateDir, "memory", "keiko-memory.db"));
  touch(join(stateDir, "memory", "keiko-memory.db-wal"));
  touch(join(stateDir, "memory", "keiko-memory.db-wal.corrupt.2026-06-20T12-00-00-000Z"));
  touch(join(stateDir, "local-knowledge", "default", "capsules.db"));
  touch(join(stateDir, "local-knowledge", "default", "capsules.db-shm"));
  touch(join(stateDir, "evidence", "run-1.json"));
  touch(join(stateDir, "evidence", "run-1.json.123e4567-e89b-12d3-a456-426614174000.tmp"));
  touch(join(stateDir, "evidence", "run-1.lock"));
  touch(join(stateDir, "evidence", "tool-results", `${toolArtifactId}.tool-result.txt`));
  touch(
    join(
      stateDir,
      "evidence",
      "tool-results",
      `${toolArtifactId}.tool-result.txt.123e4567-e89b-12d3-a456-426614174000.tmp`,
    ),
  );
  touch(join(stateDir, "evidence", "figma", "figma-token.vault"));
  touch(join(stateDir, "evidence", "figma", "figma-vault.key"));
  touch(join(stateDir, "evidence", "qi", "run-1.qi.json"));
  touch(join(stateDir, "evidence", "qi", "run-1.qi.json.123e4567-e89b-12d3-a456-426614174000.tmp"));
  touch(join(stateDir, "evidence", "qi", "run-1.candidates.json"));
  touch(join(stateDir, "evidence", "qi", "run-1.review.json"));
  touch(join(stateDir, "evidence", "qi", "run-1.figma-snapshot.management.json"));
  touch(
    join(
      stateDir,
      "evidence",
      "qi",
      "run-1.figma-snapshot.management.json.123e4567-e89b-12d3-a456-426614174000.tmp",
    ),
  );
  touch(join(stateDir, "evidence", "qi", "figma-snapshots", "run-1", "screen.png"));
  touch(join(stateDir, "editor-hot-exit", "snapshots.vault"));
  touch(join(stateDir, "editor-hot-exit", "editor-hot-exit-vault.key"));
  touch(join(stateDir, "editor-hot-exit", ".secret-vault.1234.deadbeefdeadbeef.tmp"));
  touch(join(stateDir, "updates", "runtime-state.json"));
  touch(join(stateDir, "updates", "update-audit.jsonl"));
  touch(join(stateDir, "updates", "snapshots", "snap-1", "manifest.json"));
  touch(join(stateDir, "logs", "server.log"));
  touch(join(stateDir, "logs", "server-2026-06-20.log"));
  touch(join(stateDir, "logs", SEALED_SEGMENT));
  touch(join(stateDir, "logs", ACTIVE_SEGMENT));
  touch(join(stateDir, "logs", PIN_RECORD));
  touch(join(stateDir, "logs", ACTIVITY_LOG_STORE_POLICY_FILE_NAME)); // #3554 store policy record
  touch(join(stateDir, "logs", "activity-not-a-segment.jsonl")); // outside the grammar — retained
  touch(join(stateDir, "logs", "operator-notes.txt")); // a foreign file — must be retained
  mkdirSync(join(stateDir, "logs", "archive"), { recursive: true });
  touch(join(stateDir, "logs", "archive", "old.log")); // nested dir — must be retained, not recursed
  touch(join(stateDir, "support-incidents", INCIDENT_RECORD));
  touch(join(stateDir, "support-incidents", "incident-draft.json")); // outside the grammar — retained
  touch(join(stateDir, "user-notes.txt")); // a customer file — must be retained
  return stateDir;
}

// Activity Log names come from the shared closed grammar (#3530), never a hand-written spelling.
const SEGMENT_IDENTITY = {
  startMs: Date.parse("2026-06-20T10:00:00.000Z"),
  pid: 4242,
  instanceId: "a1b2c3d4",
  index: 1,
};
const SEALED_SEGMENT = activityLogSegmentFileName(SEGMENT_IDENTITY, "sealed");
const ACTIVE_SEGMENT = activityLogSegmentFileName({ ...SEGMENT_IDENTITY, index: 2 }, "active");
const PIN_RECORD = activityLogPinFileName("0123456789abcdef01234567");
const INCIDENT_RECORD = supportIncidentFileName("0123456789abcdef0123456789abcdef");

function categoryOf(
  scan: ReturnType<typeof scanRuntimeState>,
  relPath: string,
): RuntimeStateCategory | undefined {
  return [...scan.files, ...scan.directories].find((n) => n.relPath === relPath)?.category;
}

describe("scanRuntimeState — runtime-state manifest", () => {
  it("reports an absent state directory as not present", () => {
    const scan = scanRuntimeState(join(makeRoot(), ".keiko"));
    expect(scan.present).toBe(false);
    expect(scan.root.status).toBe("absent");
    expect(scan.files).toHaveLength(0);
    expect(scan.directories).toHaveLength(0);
  });

  it("refuses a symlinked state root without following it", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const target = join(root, "outside-state");
    const stateDir = join(root, ".keiko");
    mkdirSync(target, { recursive: true });
    touch(join(target, "keiko-ui.db"));
    symlinkSync(target, stateDir, "dir");
    const scan = scanRuntimeState(stateDir);
    expect(scan.root.status).toBe("symlink");
    expect(scan.files).toHaveLength(0);
    expect(scan.directories).toHaveLength(0);
    expect(scan.retained).toHaveLength(0);
  });

  it("refuses a non-directory state root without traversing it", () => {
    const root = makeRoot();
    const stateDir = join(root, ".keiko");
    touch(stateDir);
    const scan = scanRuntimeState(stateDir);
    expect(scan.root.status).toBe("not-directory");
    expect(scan.files).toHaveLength(0);
    expect(scan.directories).toHaveLength(0);
  });

  // #4358: a start that was ended while it started (a tree kill on Windows) leaves its own records
  // behind; the uninstall called them "not a recognized Keiko artifact" and kept the state directory.
  it.each(["ui.starting", "ui.browser-open"])("owns the start record %s", (name) => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(stateDir, { recursive: true });
    touch(join(stateDir, name));
    const scan = scanRuntimeState(stateDir);
    expect(categoryOf(scan, name)).toBe("lifecycle");
    expect(scan.retained).toEqual([]);
  });

  // #4673: an ungraceful exit leaves the UI's per-port operator capability behind; repair and
  // uninstall own exactly that name and nothing that merely looks like it.
  it("owns the operator capability file and only its exact name", () => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(stateDir, { recursive: true });
    const stem = "4242.mj2k9x1a.0f3a6b2c-1d4e-4f5a-8b9c-0d1e2f3a4b5c";
    const staging = `operator-capability-staging-${stem}`;
    const lookAlike = "operator-capability-staging-4242.mj2k9x1a.not-a-uuid";
    mkdirSync(join(stateDir, staging));
    mkdirSync(join(stateDir, lookAlike));
    const owned = [
      "operator-capability-1983.json",
      "operator-capability-65535.json",
      // The staging file of a publication interrupted before its rename, in its own directory.
      `${staging}/operator-capability-${stem}.json`,
    ];
    const foreign = [
      `${staging}/operator-capability-4242.mj2k9x1a.not-a-uuid.json`,
      // A valid staging name of another publication is not this directory's own file.
      `${staging}/operator-capability-4243.mj2k9x1a.0f3a6b2c-1d4e-4f5a-8b9c-0d1e2f3a4b5c.json`,
      `${staging}/operator-capability-${stem}.json.bak`,
      // An unrecognized directory is retained whole, with whatever it holds.
      lookAlike,
      // A staging name outside a staging directory is not one Keiko writes.
      `operator-capability-${stem}.json`,
      "operator-capability-0.json",
      "operator-capability-65536.json",
      "operator-capability-01983.json",
      "operator-capability-1983.json.bak",
      "operator-capability-.json",
    ];
    touch(join(stateDir, lookAlike, `operator-capability-${stem}.json`));
    for (const name of [...owned, ...foreign.filter((name) => name !== lookAlike)]) {
      touch(join(stateDir, name));
    }
    const scan = scanRuntimeState(stateDir);
    for (const name of owned) expect(categoryOf(scan, name)).toBe("lifecycle");
    expect(scan.retained.map((node) => node.relPath).sort()).toEqual([...foreign].sort());
  });

  // #4673: an interrupted launch leaves its pairing-secret file and one-shot browser handoff pages
  // behind, the pages below the state directory (CLI) and below the UI data directory (BFF). The
  // manifest owns exactly the names the writers produce and keeps every other entry and link.
  it("owns an interrupted launch's secret file and handoff pages in both state locations", () => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(stateDir, { recursive: true });
    const launchId = "ab".repeat(16);
    writeLauncherSecretFile(stateDir, launchId, "s".repeat(32));
    // Windows requires a sink for its owner-private directory protection.
    const options = { securityLogSink: { write: (): void => undefined } };
    const [cliPage, uiPage] = [
      join(stateDir, "browser-handoff"),
      join(stateDir, "ui", "browser-handoff"),
    ].map((directory) =>
      fileURLToPath(writeBrowserHandoffPage(directory, "http://127.0.0.1:1983/", options)),
    );
    if (cliPage === undefined || uiPage === undefined) throw new Error("missing handoff pages");
    const owned = [
      `launcher-secret-${launchId}`,
      relative(stateDir, cliPage).split(sep).join("/"),
      relative(stateDir, uiPage).split(sep).join("/"),
    ];
    const foreign = [
      "launcher-secret-not-a-launch-id",
      `launcher-secret-${launchId}.bak`,
      // Uppercase hex is not a launch id; distinct from the owned id on case-insensitive volumes.
      `launcher-secret-${"CD".repeat(16)}`,
      "browser-handoff/notes.html",
      `browser-handoff/handoff-${"0".repeat(31)}.html`,
      "ui/browser-handoff/notes.txt",
    ];
    for (const name of foreign) touch(join(stateDir, name));
    writeFileSync(join(stateDir, "outside-target"), "keep\n");
    const link = `browser-handoff/handoff-${"1".repeat(32)}.html`;
    symlinkSync(join(stateDir, "outside-target"), join(stateDir, link));
    const scan = scanRuntimeState(stateDir);
    for (const name of owned) expect(categoryOf(scan, name)).toBe("lifecycle");
    expect(scan.retained.find((node) => node.relPath === link)?.reason).toBe("symlink");
    expect(scan.retained.map((node) => node.relPath).sort()).toEqual(
      [...foreign, "outside-target", link].sort(),
    );
  });

  it("owns the Git lock records a crash left, and only files named like one", () => {
    const stateDir = join(makeRoot(), ".keiko");
    const record = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const owned = [`git-locks/${record}`, `ui/git-locks/${record}`];
    mkdirSync(join(stateDir, "git-locks"), { recursive: true });
    mkdirSync(join(stateDir, "ui", "git-locks"), { recursive: true });
    const foreign = ["git-locks/notes.txt", `ui/git-locks/${record}.bak`];
    for (const name of [...owned, ...foreign]) touch(join(stateDir, name));
    const scan = scanRuntimeState(stateDir);
    for (const name of owned) expect(categoryOf(scan, name)).toBe("lifecycle");
    expect(scan.retained.map((node) => node.relPath).sort()).toEqual([...foreign].sort());
  });

  it("classifies every Keiko-owned artifact with the correct category", () => {
    const stateDir = seedRuntimeState(makeRoot());
    const scan = scanRuntimeState(stateDir);
    expect(scan.present).toBe(true);
    expect(categoryOf(scan, "ui.pid")).toBe("lifecycle");
    expect(categoryOf(scan, UI_SHUTDOWN_REQUEST_FILE)).toBe("lifecycle");
    expect(categoryOf(scan, "launcher-state.json")).toBe("launcher");
    expect(categoryOf(scan, "portable-install-state.json")).toBe("launcher");
    expect(categoryOf(scan, "keiko-ui.db")).toBe("ui-database");
    expect(categoryOf(scan, "keiko-ui.db-wal")).toBe("ui-database");
    expect(categoryOf(scan, "keiko-ui.db.owner")).toBe("ui-database");
    expect(categoryOf(scan, "keiko-ui.db.owner-journal")).toBe("ui-database");
    expect(categoryOf(scan, "keiko.config.json")).toBe("gateway-config");
    expect(categoryOf(scan, "credentials/provider-credentials.vault")).toBe("credential-vault");
    expect(categoryOf(scan, "credentials/provider-credentials-vault.key")).toBe("credential-vault");
    expect(categoryOf(scan, "credentials/.secret-vault.1234.deadbeefdeadbeef.tmp")).toBe(
      "credential-vault",
    );
    for (const artifact of ATLASSIAN_CREDENTIAL_ARTIFACTS) {
      expect(categoryOf(scan, `ui/credentials/${artifact}`)).toBe("credential-vault");
    }
    expect(categoryOf(scan, "memory/keiko-memory.db")).toBe("memory-vault");
    expect(categoryOf(scan, "local-knowledge/default/capsules.db")).toBe("local-knowledge");
    expect(categoryOf(scan, "evidence/run-1.json")).toBe("evidence");
    expect(categoryOf(scan, "evidence/run-1.json.123e4567-e89b-12d3-a456-426614174000.tmp")).toBe(
      "evidence",
    );
    expect(categoryOf(scan, "evidence/run-1.lock")).toBe("evidence");
    expect(categoryOf(scan, `evidence/tool-results/${"a".repeat(64)}.tool-result.txt`)).toBe(
      "evidence",
    );
    expect(
      categoryOf(
        scan,
        `evidence/tool-results/${"a".repeat(
          64,
        )}.tool-result.txt.123e4567-e89b-12d3-a456-426614174000.tmp`,
      ),
    ).toBe("evidence");
    expect(categoryOf(scan, "evidence/figma/figma-token.vault")).toBe("credential-vault");
    expect(categoryOf(scan, "evidence/figma/figma-vault.key")).toBe("credential-vault");
    expect(categoryOf(scan, "evidence/qi/run-1.qi.json")).toBe("quality-intelligence");
    expect(
      categoryOf(scan, "evidence/qi/run-1.qi.json.123e4567-e89b-12d3-a456-426614174000.tmp"),
    ).toBe("quality-intelligence");
    expect(categoryOf(scan, "evidence/qi/run-1.candidates.json")).toBe("quality-intelligence");
    expect(categoryOf(scan, "evidence/qi/run-1.review.json")).toBe("quality-intelligence");
    expect(categoryOf(scan, "evidence/qi/run-1.figma-snapshot.management.json")).toBe(
      "quality-intelligence",
    );
    expect(
      categoryOf(
        scan,
        "evidence/qi/run-1.figma-snapshot.management.json.123e4567-e89b-12d3-a456-426614174000.tmp",
      ),
    ).toBe("quality-intelligence");
    expect(categoryOf(scan, "evidence/qi/figma-snapshots/run-1/screen.png")).toBe(
      "quality-intelligence",
    );
    expect(categoryOf(scan, "editor-hot-exit/snapshots.vault")).toBe("editor-hot-exit");
    expect(categoryOf(scan, "editor-hot-exit/editor-hot-exit-vault.key")).toBe("editor-hot-exit");
    expect(categoryOf(scan, "editor-hot-exit/.secret-vault.1234.deadbeefdeadbeef.tmp")).toBe(
      "editor-hot-exit",
    );
    expect(categoryOf(scan, "updates")).toBe("update-recovery");
    expect(categoryOf(scan, "updates/runtime-state.json")).toBe("update-recovery");
    expect(categoryOf(scan, "updates/update-audit.jsonl")).toBe("update-recovery");
    expect(categoryOf(scan, "updates/snapshots/snap-1/manifest.json")).toBe("update-recovery");
    expect(categoryOf(scan, "logs")).toBe("activity-log");
    expect(categoryOf(scan, "logs/server.log")).toBe("activity-log");
    expect(categoryOf(scan, "logs/server-2026-06-20.log")).toBe("activity-log");
    expect(categoryOf(scan, `logs/${SEALED_SEGMENT}`)).toBe("activity-log");
    expect(categoryOf(scan, `logs/${ACTIVE_SEGMENT}`)).toBe("activity-log");
    expect(categoryOf(scan, `logs/${PIN_RECORD}`)).toBe("activity-log");
    // #3554: the store's one governing policy record is owned (repair/uninstall must claim it)
    // through the same shared grammar, never a second hand-written name here.
    expect(categoryOf(scan, `logs/${ACTIVITY_LOG_STORE_POLICY_FILE_NAME}`)).toBe("activity-log");
    // `logsSubtree` is classified, not `whole`: only the Activity Log's closed grammar (segments,
    // pin records, legacy files) is owned. A foreign file, a near-miss name, or an unexpected nested
    // directory under `logs/` must be retained, not claimed by `repair`/`uninstall` (#2902 PR review).
    expect(categoryOf(scan, "logs/activity-not-a-segment.jsonl")).toBeUndefined();
    expect(categoryOf(scan, "logs/operator-notes.txt")).toBeUndefined();
    expect(categoryOf(scan, "logs/archive")).toBeUndefined();
    const logsRetained = scan.retained.map((r) => r.relPath);
    expect(logsRetained).toContain("logs/operator-notes.txt");
    expect(logsRetained).toContain("logs/archive");
    expect(logsRetained.some((relPath) => relPath.startsWith("logs/archive/"))).toBe(false);
    // #3533: the local incident store is owned by its closed grammar, like `logs/`.
    expect(categoryOf(scan, "support-incidents")).toBe("support-incident");
    expect(categoryOf(scan, `support-incidents/${INCIDENT_RECORD}`)).toBe("support-incident");
    expect(categoryOf(scan, "support-incidents/incident-draft.json")).toBeUndefined();
    expect(scan.retained.map((r) => r.relPath)).toContain("support-incidents/incident-draft.json");
  });

  // #3534: the default report directory owns exactly the closed report names.
  it("owns only the closed report grammar under support-reports/", () => {
    const stateDir = join(makeRoot(), ".keiko");
    const reports = join(stateDir, "support-reports");
    mkdirSync(reports, { recursive: true });
    const report = `keiko-support-v1-${"a".repeat(12)}-2026-09-30.json`;
    writeFileSync(join(reports, report), "{}\n");
    writeFileSync(join(reports, "my-notes.json"), "{}\n");
    const stage = `.keiko-publish-${"c".repeat(24)}-0.stage`;
    writeFileSync(join(reports, stage), "{}\n");
    const scan = scanRuntimeState(stateDir);
    expect(categoryOf(scan, "support-reports")).toBe("support-report");
    expect(categoryOf(scan, `support-reports/${report}`)).toBe("support-report");
    expect(categoryOf(scan, `support-reports/${stage}`)).toBe("support-report");
    expect(categoryOf(scan, "support-reports/my-notes.json")).toBeUndefined();
    expect(scan.retained.map((r) => r.relPath)).toContain("support-reports/my-notes.json");
  });

  // #3531: the rebuildable segment-manifest store owns exactly `manifest-<segmentId>.json`.
  it("owns only the closed segment-manifest grammar under activity-log-manifests/", () => {
    const stateDir = join(makeRoot(), ".keiko");
    const manifests = join(stateDir, "activity-log-manifests");
    mkdirSync(join(manifests, "nested"), { recursive: true });
    const manifestName = SEALED_SEGMENT.replace(/^activity-/u, "manifest-").replace(
      /\.jsonl$/u,
      ".json",
    );
    for (const name of [manifestName, "notes.txt", "manifest-bogus.json"]) {
      touch(join(manifests, name));
    }

    const scan = scanRuntimeState(stateDir);

    expect(categoryOf(scan, "activity-log-manifests")).toBe("activity-log");
    expect(categoryOf(scan, `activity-log-manifests/${manifestName}`)).toBe("activity-log");
    for (const foreign of ["notes.txt", "manifest-bogus.json", "nested"]) {
      expect(categoryOf(scan, `activity-log-manifests/${foreign}`)).toBeUndefined();
      expect(scan.retained.map((r) => r.relPath)).toContain(`activity-log-manifests/${foreign}`);
    }
  });

  it("classifies quarantined .corrupt.<ts> database and sidecar copies as owned", () => {
    const stateDir = seedRuntimeState(makeRoot());
    const scan = scanRuntimeState(stateDir);
    expect(categoryOf(scan, "keiko-ui.db.corrupt.2026-06-20T12-00-00-000Z")).toBe("ui-database");
    expect(categoryOf(scan, "memory/keiko-memory.db-wal.corrupt.2026-06-20T12-00-00-000Z")).toBe(
      "memory-vault",
    );
  });

  it("retains a stray file dropped directly under a subtree that owns no files of its own", () => {
    // `local-knowledge/` and `evidence/qi/figma-snapshots/` are classified subtrees that own
    // NOTHING but their recognized child directories (`OWNS_NO_FILE`): a namespace/run-id
    // directory is owned via `childSubtree`, but any plain FILE sitting directly inside them —
    // which nothing in this manifest ever writes — must be retained, not silently swallowed.
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(join(stateDir, "local-knowledge", "default"), { recursive: true });
    touch(join(stateDir, "local-knowledge", "default", "capsules.db"));
    touch(join(stateDir, "local-knowledge", "stray.txt"));

    const scan = scanRuntimeState(stateDir);

    expect(categoryOf(scan, "local-knowledge/default/capsules.db")).toBe("local-knowledge");
    expect(categoryOf(scan, "local-knowledge/stray.txt")).toBeUndefined();
    const retained = scan.retained.find((r) => r.relPath === "local-knowledge/stray.txt");
    expect(retained).toEqual({
      relPath: "local-knowledge/stray.txt",
      absPath: join(stateDir, "local-knowledge", "stray.txt"),
      reason: "unknown",
      owned: false,
    });
  });

  it("retains a customer file whose name only resembles a database (no prefix over-match)", () => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "keiko-ui.db"), "x", "utf8");
    // Names that share a prefix with the DB but are NOT Keiko sidecars/quarantine files.
    for (const name of ["keiko-ui.db.backup", "keiko-ui.db-old", "keiko-ui.dbackup"]) {
      writeFileSync(join(stateDir, name), "customer", "utf8");
    }
    const scan = scanRuntimeState(stateDir);
    expect(scan.files.some((f) => f.relPath === "keiko-ui.db")).toBe(true);
    const retainedNames = scan.retained.map((r) => r.relPath);
    expect(retainedNames).toContain("keiko-ui.db.backup");
    expect(retainedNames).toContain("keiko-ui.db-old");
    expect(retainedNames).toContain("keiko-ui.dbackup");
  });

  it("retains a tool-result lookalike whose id contains a supplementary-plane character", () => {
    // Regression for the S7758 codePointAt() rename in isSha256Hex(): the artifact id
    // below is 62 ASCII hex chars plus one emoji ("\u{1F600}", a 2-UTF-16-code-unit
    // supplementary-plane character), which is exactly 64 UTF-16 code units — the same
    // length as a real sha256 hex digest — but is not valid hex. Both surrogate halves
    // of the emoji must still fail the digit/lower-hex range check, so this must be
    // retained as a customer file rather than misclassified as an owned tool-result
    // artifact.
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(join(stateDir, "evidence", "tool-results"), { recursive: true });
    const lookalikeId = `${"a".repeat(62)}\u{1F600}`;
    expect(lookalikeId).toHaveLength(64);
    const relPath = `evidence/tool-results/${lookalikeId}.tool-result.txt`;
    touch(join(stateDir, "evidence", "tool-results", `${lookalikeId}.tool-result.txt`));

    const scan = scanRuntimeState(stateDir);

    expect(categoryOf(scan, relPath)).toBeUndefined();
    const retained = scan.retained.find((r) => r.relPath === relPath);
    expect(retained).toBeDefined();
    expect(retained?.owned).toBe(false);
  });

  it("retains a customer file and never claims it as Keiko-owned", () => {
    const stateDir = seedRuntimeState(makeRoot());
    const scan = scanRuntimeState(stateDir);
    const retained = scan.retained.find((r) => r.relPath === "user-notes.txt");
    expect(retained).toBeDefined();
    expect(retained?.reason).toBe("unknown");
    expect(retained?.owned).toBe(false);
    expect(scan.files.some((f) => f.relPath === "user-notes.txt")).toBe(false);
  });

  it("orders owned directories shallowest-first (parent before child)", () => {
    const stateDir = seedRuntimeState(makeRoot());
    const scan = scanRuntimeState(stateDir);
    const rels = scan.directories.map((d) => d.relPath);
    expect(rels.indexOf("evidence")).toBeLessThan(rels.indexOf("evidence/qi"));
    expect(rels.indexOf("evidence/qi")).toBeLessThan(rels.indexOf("evidence/qi/figma-snapshots"));
  });

  it("flags a symlink in an owned position without following it", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "secret-target"), "x", "utf8");
    symlinkSync(join(stateDir, "secret-target"), join(stateDir, "keiko-ui.db"));
    const scan = scanRuntimeState(stateDir);
    const link = scan.retained.find((r) => r.relPath === "keiko-ui.db");
    expect(link?.reason).toBe("symlink");
    expect(link?.owned).toBe(true);
    expect(scan.files.some((f) => f.relPath === "keiko-ui.db")).toBe(false);
  });

  it("treats a customer symlink in an unowned position as not owned", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "target"), "x", "utf8");
    symlinkSync(join(stateDir, "target"), join(stateDir, "my-link"));
    const scan = scanRuntimeState(stateDir);
    const link = scan.retained.find((r) => r.relPath === "my-link");
    expect(link?.reason).toBe("symlink");
    expect(link?.owned).toBe(false);
  });

  it("does not recurse into an unknown top-level directory", () => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(join(stateDir, "user-dir", "nested"), { recursive: true });
    writeFileSync(join(stateDir, "user-dir", "nested", "secret.txt"), "x", "utf8");
    const scan = scanRuntimeState(stateDir);
    expect(scan.retained.map((r) => r.relPath)).toContain("user-dir");
    expect(scan.retained.some((r) => r.relPath.startsWith("user-dir/"))).toBe(false);
  });

  it("owns only the exact EvidenceStore recovery guard in its private directory", () => {
    const stateDir = seedRuntimeState(makeRoot());
    const guard = "evidence/.keiko/guards/.manifest-reclaim.sqlite";
    const neighbor = "evidence/.keiko/guards/customer.sqlite";
    const lookalike = `${guard}.backup`;
    mkdirSync(join(stateDir, "evidence", ".keiko", "guards"), { recursive: true });
    for (const artifact of [guard, neighbor, lookalike]) touch(join(stateDir, artifact));

    const scan = scanRuntimeState(stateDir);
    expect(categoryOf(scan, guard)).toBe("evidence");
    expect(scan.retained.map(({ relPath }) => relPath)).toEqual(
      expect.arrayContaining([neighbor, lookalike]),
    );
  });

  it("owns only the matching day records and its private guard in a Memory audit scope", () => {
    const stateDir = seedRuntimeState(makeRoot());
    const day = "memory-audit-2026-12-16";
    const scope = `evidence/memory-audit/${day}`;
    const owned = [
      `${scope}/${day}.json`,
      `${scope}/${day}.tail.lock`,
      `${scope}/${day}.s000001.json`,
      `${scope}/.keiko/guards/.manifest-reclaim.sqlite`,
    ];
    const retained = [
      `${scope}/${day}.s000000.json`,
      `${scope}/${day}.tail.json.bak`,
      `${scope}/memory-audit-2026-12-15.json`,
    ];
    mkdirSync(join(stateDir, scope, ".keiko", "guards"), { recursive: true });
    for (const file of [...owned, ...retained]) touch(join(stateDir, file));

    const scan = scanRuntimeState(stateDir);
    expect(owned.map((file) => categoryOf(scan, file))).toEqual(owned.map(() => "evidence"));
    expect(scan.retained.map(({ relPath }) => relPath)).toEqual(expect.arrayContaining(retained));
  });

  it("retains customer lookalikes in known evidence, QI, and vault directories", () => {
    const stateDir = seedRuntimeState(makeRoot());
    touch(join(stateDir, "evidence", "manual export.json"));
    touch(
      join(stateDir, "evidence", "manual export.json.123e4567-e89b-12d3-a456-426614174000.tmp"),
    );
    touch(join(stateDir, "evidence", "manual export.lock"));
    touch(join(stateDir, "evidence", "qi", "debug dump.json"));
    touch(
      join(
        stateDir,
        "evidence",
        "qi",
        "debug dump.qi.json.123e4567-e89b-12d3-a456-426614174000.tmp",
      ),
    );
    touch(join(stateDir, "evidence", "qi", "run-1.notes.json"));
    touch(join(stateDir, "credentials", "backup.key"));
    touch(join(stateDir, "credentials", "backup.vault"));
    touch(join(stateDir, "credentials", ".secret-vault.abc.deadbeefdeadbeef.tmp"));
    touch(join(stateDir, "evidence", "figma", "backup.key"));
    touch(join(stateDir, "evidence", "figma", "backup.vault"));
    touch(join(stateDir, "editor-hot-exit", "snapshots.vault.backup"));
    touch(join(stateDir, "editor-hot-exit", "backup.key"));
    touch(join(stateDir, "editor-hot-exit", ".secret-vault.abc.deadbeefdeadbeef.tmp"));

    const scan = scanRuntimeState(stateDir);
    const retained = scan.retained.map((r) => r.relPath);
    expect(retained).toContain("evidence/manual export.json");
    expect(retained).toContain(
      "evidence/manual export.json.123e4567-e89b-12d3-a456-426614174000.tmp",
    );
    expect(retained).toContain("evidence/manual export.lock");
    expect(retained).toContain("evidence/qi/debug dump.json");
    expect(retained).toContain(
      "evidence/qi/debug dump.qi.json.123e4567-e89b-12d3-a456-426614174000.tmp",
    );
    expect(retained).toContain("evidence/qi/run-1.notes.json");
    expect(retained).toContain("credentials/backup.key");
    expect(retained).toContain("credentials/backup.vault");
    expect(retained).toContain("credentials/.secret-vault.abc.deadbeefdeadbeef.tmp");
    expect(retained).toContain("evidence/figma/backup.key");
    expect(retained).toContain("evidence/figma/backup.vault");
    expect(retained).toContain("editor-hot-exit/snapshots.vault.backup");
    expect(retained).toContain("editor-hot-exit/backup.key");
    expect(retained).toContain("editor-hot-exit/.secret-vault.abc.deadbeefdeadbeef.tmp");
  });

  it("retains an owned-looking hardlink without classifying it as an owned file", (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const root = makeRoot();
    const stateDir = join(root, ".keiko");
    mkdirSync(stateDir, { recursive: true });
    const outside = join(root, "outside-db");
    writeFileSync(outside, "x", "utf8");
    linkSync(outside, join(stateDir, "keiko-ui.db"));

    const scan = scanRuntimeState(stateDir);
    const hardlink = scan.retained.find((r) => r.relPath === "keiko-ui.db");
    expect(hardlink?.reason).toBe("hardlink");
    expect(hardlink?.owned).toBe(true);
    expect(scan.files.some((f) => f.relPath === "keiko-ui.db")).toBe(false);
  });

  it("retains Local Knowledge namespace directories until they contain a known DB artifact", () => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(join(stateDir, "local-knowledge", "notes"), { recursive: true });
    mkdirSync(join(stateDir, "local-knowledge", "empty"), { recursive: true });
    touch(join(stateDir, "local-knowledge", "notes", "customer.txt"));
    mkdirSync(join(stateDir, "local-knowledge", "default"), { recursive: true });
    touch(join(stateDir, "local-knowledge", "default", "capsules.db-wal"));

    const scan = scanRuntimeState(stateDir);
    const retained = scan.retained.map((r) => r.relPath);
    expect(retained).toContain("local-knowledge/notes");
    expect(retained).toContain("local-knowledge/empty");
    expect(categoryOf(scan, "local-knowledge/default")).toBe("local-knowledge");
    expect(categoryOf(scan, "local-knowledge/default/capsules.db-wal")).toBe("local-knowledge");
  });

  it("retains invalid Figma snapshot side-file run directories", () => {
    const stateDir = seedRuntimeState(makeRoot());
    mkdirSync(join(stateDir, "evidence", "qi", "figma-snapshots", "invalid run"), {
      recursive: true,
    });
    touch(join(stateDir, "evidence", "qi", "figma-snapshots", "invalid run", "screen.png"));

    const scan = scanRuntimeState(stateDir);
    expect(scan.retained.map((r) => r.relPath)).toContain(
      "evidence/qi/figma-snapshots/invalid run",
    );
    expect(
      scan.files.some((f) => f.relPath === "evidence/qi/figma-snapshots/invalid run/screen.png"),
    ).toBe(false);
  });
});

describe("isInsidePath", () => {
  const ancestor = join("root", "a", "b");

  it("treats a path as inside itself", () => {
    expect(isInsidePath(ancestor, ancestor)).toBe(true);
  });

  it("recognizes a descendant", () => {
    expect(isInsidePath(ancestor, join(ancestor, "c", "d"))).toBe(true);
  });

  it("rejects a sibling with a shared prefix", () => {
    expect(isInsidePath(ancestor, `${ancestor}c`)).toBe(false);
  });
});

describe("assertStateDirOutsideStartFolder (#4491)", () => {
  it("keeps the .keiko exemption when .keiko is a link to a folder inside the start folder", () => {
    const cwd = mkdtempSync(join(tmpdir(), "keiko-start-folder-"));
    mkdirSync(join(cwd, "data"));
    symlinkSync(join(cwd, "data"), join(cwd, DEFAULT_STATE_DIR_NAME), "junction");
    expect(() => {
      assertStateDirOutsideStartFolder(cwd, join(cwd, DEFAULT_STATE_DIR_NAME), {});
    }).not.toThrow();
    // The UI process accepts its data only below the spelled .keiko, never the link's target.
    expect(() => {
      assertStateDirOutsideStartFolder(cwd, join(cwd, "data"), {});
    }).toThrow(/inside the folder Keiko starts from/u);
  });

  it("refuses a state directory inside the start folder outside its .keiko", () => {
    const cwd = mkdtempSync(join(tmpdir(), "keiko-start-folder-"));
    expect(() => {
      assertStateDirOutsideStartFolder(cwd, join(cwd, "state"), {});
    }).toThrow(/inside the folder Keiko starts from/u);
  });

  it("admits the start folder's .keiko and folders below it, and folders outside it", () => {
    const cwd = mkdtempSync(join(tmpdir(), "keiko-start-folder-"));
    const outside = mkdtempSync(join(tmpdir(), "keiko-state-elsewhere-"));
    for (const stateDir of [
      join(cwd, DEFAULT_STATE_DIR_NAME),
      join(cwd, ".keiko", "dev"),
      outside,
    ]) {
      expect(() => {
        assertStateDirOutsideStartFolder(cwd, stateDir, {});
      }).not.toThrow();
    }
  });

  it("leaves the decision to the UI data folder when KEIKO_UI_DATA_DIR names one", () => {
    const cwd = mkdtempSync(join(tmpdir(), "keiko-start-folder-"));
    expect(() => {
      assertStateDirOutsideStartFolder(cwd, join(cwd, "state"), {
        KEIKO_UI_DATA_DIR: "/elsewhere",
      });
    }).not.toThrow();
  });

  it("refuses a KEIKO_UI_DATA_DIR the UI process would refuse, before anything starts", () => {
    const cwd = mkdtempSync(join(tmpdir(), "keiko-start-folder-"));
    const outside = mkdtempSync(join(tmpdir(), "keiko-state-elsewhere-"));
    expect(() => {
      assertStateDirOutsideStartFolder(outside, outside, { KEIKO_UI_DATA_DIR: join(cwd, "ui") });
    }).not.toThrow();
    expect(() => {
      assertStateDirOutsideStartFolder(cwd, outside, { KEIKO_UI_DATA_DIR: join(cwd, "ui") });
    }).toThrow(/KEIKO_UI_DATA_DIR lies inside the folder Keiko starts from/u);
    expect(() => {
      assertStateDirOutsideStartFolder(cwd, outside, {
        KEIKO_UI_DATA_DIR: join(cwd, DEFAULT_STATE_DIR_NAME, "ui"),
      });
    }).not.toThrow();
    let refusal: unknown;
    try {
      assertStateDirOutsideStartFolder(cwd, outside, { KEIKO_UI_DATA_DIR: "ui" });
    } catch (e) {
      refusal = e;
    }
    expect(refusal).toMatchObject({ code: "UI_DATA_DIR_INVALID" });
    expect(() => {
      assertStateDirOutsideStartFolder(cwd, outside, { KEIKO_UI_DATA_DIR: `${outside}\0/ui` });
    }).toThrow(/KEIKO_UI_DATA_DIR must be an absolute path without NUL bytes/u);
  });
});

describe("the start-folder placement follows the UI process's containment (#4491)", () => {
  it("compares case-insensitively on win32, also for a tail that does not exist yet", () => {
    expect(stateDirInsideStartFolder("C:\\Work", "c:\\work\\data", "win32")).toBe(true);
    expect(stateDirInsideStartFolder("C:\\Work", "C:\\WORK\\.KEIKO\\dev", "win32")).toBe(false);
    expect(stateDirInsideStartFolder("C:\\Work", "C:\\Workshop", "win32")).toBe(false);
    expect(stateDirInsideStartFolder("C:\\Work", "D:\\work\\data", "win32")).toBe(false);
  });

  it("keeps linux byte-exact and darwin's .keiko segment exact", () => {
    expect(stateDirInsideStartFolder("/Work", "/work/data", "linux")).toBe(false);
    expect(stateDirInsideStartFolder("/work", "/work/.KEIKO/dev", "darwin")).toBe(true);
    expect(stateDirInsideStartFolder("/work", "/work/.keiko/dev", "darwin")).toBe(false);
    expect(stateDirInsideStartFolder("/work", "/WORK/data", "darwin")).toBe(true);
  });

  it("treats a drive or filesystem root as containing everything below it", () => {
    expect(pathInsideRoot("C:\\", "C:\\data", "win32")).toBe(true);
    expect(stateDirInsideStartFolder("C:\\", "C:\\data", "win32")).toBe(true);
    expect(stateDirInsideStartFolder("C:\\", "C:\\.keiko", "win32")).toBe(false);
    expect(stateDirInsideStartFolder("/", "/data", "linux")).toBe(true);
    expect(stateDirInsideStartFolder("/", "/.keiko/x", "linux")).toBe(false);
    expect(stateDirInsideStartFolder("/", "/.keiko/x", "darwin")).toBe(false);
    expect(stateDirInsideStartFolder("/", "/.KEIKO/x", "darwin")).toBe(true);
  });
});

describe("scanRuntimeState memory key", () => {
  it("keeps the key of a memory database that stays behind", (ctx) => {
    const stateDir = seedRuntimeState(makeRoot());
    const database = join(stateDir, "memory", "keiko-memory.db");
    mkdirSync(join(stateDir, "memory"), { recursive: true });
    rmSync(database, { force: true });
    plantSymlinkOrSkip(ctx, join(stateDir, "outside.db"), database);
    writeFileSync(join(stateDir, "memory", "vault.key"), Buffer.alloc(32).toString("base64"));

    const scan = scanRuntimeState(stateDir);

    expect(scan.files.map(({ relPath }) => relPath)).not.toContain("memory/vault.key");
    expect(scan.retained).toContainEqual(
      expect.objectContaining({ relPath: "memory/vault.key", reason: "database-key" }),
    );
  });
});

describe("scanRuntimeState memory key beside a look-alike file", () => {
  it("does not take a key for a file that only resembles the database", () => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(join(stateDir, "memory"), { recursive: true });
    writeFileSync(join(stateDir, "memory", "keiko-memory.db.bak"), "x", "utf8");
    writeFileSync(join(stateDir, "memory", "vault.key"), Buffer.alloc(32).toString("base64"));

    const scan = scanRuntimeState(stateDir);

    expect(scan.retained).toContainEqual(
      expect.objectContaining({ relPath: "memory/vault.key", reason: "unknown", owned: false }),
    );
  });
});

describe("scanRuntimeState memory key beside a copy of the database", () => {
  it.each(["keiko-memory.db.bak", "keiko-memory copy.db", "notes.txt"])(
    "keeps the key with %s that stays",
    (name) => {
      const stateDir = seedRuntimeState(makeRoot());
      mkdirSync(join(stateDir, "memory"), { recursive: true });
      writeFileSync(join(stateDir, "memory", name), "x", "utf8");
      writeFileSync(join(stateDir, "memory", "vault.key"), Buffer.alloc(32).toString("base64"));

      const scan = scanRuntimeState(stateDir);

      expect(scan.files.map(({ relPath }) => relPath)).not.toContain("memory/vault.key");
      expect(scan.retained).toContainEqual(
        expect.objectContaining({ relPath: "memory/vault.key", reason: "database-key" }),
      );
    },
  );

  it("claims the key when what stays lies outside the memory folder", () => {
    const stateDir = seedRuntimeState(makeRoot());
    mkdirSync(join(stateDir, "memory"), { recursive: true });
    writeFileSync(join(stateDir, "notes.txt"), "x", "utf8");
    writeFileSync(join(stateDir, "memory", "vault.key"), Buffer.alloc(32).toString("base64"));

    const scan = scanRuntimeState(stateDir);

    expect(scan.retained.map(({ relPath }) => relPath)).toContain("notes.txt");
    expect(scan.files.map(({ relPath }) => relPath)).toContain("memory/vault.key");
  });

  it("claims no key when a folder of the database's name stays without it being Keiko's", () => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(join(stateDir, "memory", "keiko-memory.db"), { recursive: true });
    writeFileSync(join(stateDir, "memory", "vault.key"), Buffer.alloc(32).toString("base64"));

    const scan = scanRuntimeState(stateDir);

    expect(scan.retained).toContainEqual(
      expect.objectContaining({ relPath: "memory/vault.key", reason: "unknown" }),
    );
  });
});

describe("scanRuntimeState memory key beside only its database", () => {
  it("claims the key, since the database is Keiko's own proof for it", () => {
    const stateDir = join(makeRoot(), ".keiko");
    mkdirSync(join(stateDir, "memory"), { recursive: true });
    writeFileSync(join(stateDir, "memory", "keiko-memory.db"), "x", "utf8");
    writeFileSync(join(stateDir, "memory", "vault.key"), Buffer.alloc(32).toString("base64"));

    const scan = scanRuntimeState(stateDir);

    expect(scan.files.map(({ relPath }) => relPath)).toContain("memory/vault.key");
  });
});
