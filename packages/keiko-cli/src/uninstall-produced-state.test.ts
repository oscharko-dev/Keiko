import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";
import { buildUiHandlerDeps } from "@oscharko-dev/keiko-server";
import { createActivityLogSink } from "@oscharko-dev/keiko-activity-log";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { resolveCliControlStateDir } from "./cli-control-state.js";
import { recordLaunchOrder } from "./launch-order.js";
import { scanRuntimeState, writeExclusivePidFile } from "./state-paths.js";
import { makeCapturedIo } from "./test-support/cli-io.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { runRepairCli } from "./repair.js";
import { runUninstallCli } from "./uninstall.js";

const faults = vi.hoisted(
  (): {
    vanishedDir?: string | undefined;
    vanishedFile?: string | undefined;
    unreadableFile?: string | undefined;
    keyFirstDirectory?: string | undefined;
    busyMemoryFile?: string | undefined;
  } => ({}),
);
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>): number => {
      const [path] = args;
      if (typeof path === "string" && path === faults.vanishedFile) {
        faults.vanishedFile = undefined;
        fs.unlinkSync(path);
      }
      if (path === faults.unreadableFile) {
        throw Object.assign(new Error("Fixture cannot be read"), { code: "EACCES" });
      }
      return fs.openSync(...args);
    },
    readdirSync: (path: unknown, ...args: unknown[]): unknown => {
      if (faults.vanishedDir !== undefined && path === faults.vanishedDir) {
        fs.rmdirSync(faults.vanishedDir);
        faults.vanishedDir = undefined;
      }
      if (typeof path === "string" && path === faults.keyFirstDirectory && args.length === 0) {
        const entries = fs.readdirSync(path);
        const key = "vault.key";
        if (entries.includes(key)) return [key, ...entries.filter((name) => name !== key)];
      }
      return Reflect.apply(fs.readdirSync, fs, [path, ...args]);
    },
    unlinkSync: (path: Parameters<typeof fs.unlinkSync>[0]): void => {
      if (path === faults.busyMemoryFile) {
        throw Object.assign(new Error("Fixture memory file is locked"), { code: "EBUSY" });
      }
      fs.unlinkSync(path);
    },
  };
});

const ROOTS: string[] = [];
const PID = 2147483646;
const LAUNCH_ID = "ab".repeat(16);

afterEach(() => {
  faults.vanishedDir = undefined;
  faults.vanishedFile = undefined;
  faults.unreadableFile = undefined;
  faults.keyFirstDirectory = undefined;
  faults.busyMemoryFile = undefined;
  for (const root of ROOTS.splice(0)) rmSync(root, { force: true, recursive: true });
});

interface IsolatedState {
  readonly root: string;
  readonly stateDir: string;
}

function isolatedState(): IsolatedState {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-uninstall-produced-"));
  ROOTS.push(root);
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  return { root, stateDir };
}

async function produceRuntimeState({ stateDir }: IsolatedState): Promise<void> {
  const evidenceDir = join(stateDir, "evidence");
  const runtime = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir,
    env: {
      KEIKO_STATE_DIR: stateDir,
      KEIKO_UI_DATA_DIR: join(stateDir, "ui"),
      KEIKO_MEMORY_DIR: join(stateDir, "memory"),
      KEIKO_OS_KEYCHAIN: "off",
    },
    activityLog: createBufferedServerLogSink(),
  });
  await runtime.dispose?.();
  writeExclusivePidFile(join(stateDir, "ui.pid"), PID, LAUNCH_ID, true);
  expect(recordLaunchOrder(stateDir, 1_767_000_000_000, undefined)).toBe("recorded");
}

async function uninstallFixture({ root, stateDir }: IsolatedState): Promise<{
  readonly code: number;
  readonly output: string;
  readonly errors: string;
  readonly events: SecurityLogEvent[];
}> {
  const captured = makeCapturedIo();
  const events: SecurityLogEvent[] = [];
  let running = existsSync(join(stateDir, "ui.pid"));
  const code = await runUninstallCli(
    ["--state", "--force"],
    captured.io,
    { KEIKO_STATE_DIR: stateDir },
    {
      cwd: root,
      homedir: () => root,
      activityStateDir: join(root, "control"),
      platform: () => "linux",
      isProcessAlive: (pid) => pid === PID && running,
      verifyLaunchIdentity: (pid, launch) => pid === PID && launch === LAUNCH_ID,
      killProcess: (pid, signal) => {
        if (pid === PID && signal === "SIGTERM") running = false;
      },
      sleep: () => Promise.resolve(),
      securityLogSinkFactory: (): SecurityLogSink => ({
        write: (event) => events.push(event),
      }),
    },
  );
  return { code, output: captured.out(), errors: captured.err(), events };
}

describe("uninstall's state manifest against files Keiko produces", () => {
  it("recognizes the entire runtime tree written on startup", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    expect(existsSync(join(target.stateDir, "memory", "vault.key"))).toBe(true);
    expect(existsSync(join(target.stateDir, "ui", "task-workspaces"))).toBe(true);
    expect(existsSync(join(target.stateDir, "ui.launch-order"))).toBe(true);

    const scan = scanRuntimeState(target.stateDir);
    expect(scan.retained.map(({ relPath }) => relPath)).toEqual([]);
  });

  it("removes the isolated state tree after stopping its tracked launch", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    const { code, output, errors, events } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    expect(existsSync(target.stateDir), output).toBe(false);
    const completed = events.find(({ op }) => op === "cli.uninstall.completed");
    expect(typeof completed?.correlationId).toBe("string");
    expect(completed?.extra).toMatchObject({ stateDisposition: "removed", retainedCount: 0 });
  });

  it("keeps the memory key on each uninstall while its database cannot be removed", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    const memory = join(target.stateDir, "memory");
    const database = join(memory, "keiko-memory.db");
    const key = join(memory, "vault.key");
    const originalKey = readFileSync(key);
    faults.keyFirstDirectory = memory;
    faults.busyMemoryFile = database;

    for (let attempt = 0; attempt < 2; attempt++) {
      const { code, errors, events } = await uninstallFixture(target);
      expect(code, errors).toBe(1);
      expect(errors).toContain("Fixture memory file is locked");
      expect(existsSync(database)).toBe(true);
      expect(existsSync(key)).toBe(true);
      expect(readFileSync(key).equals(originalKey)).toBe(true);
      const failure = events.find(({ op }) => op === "cli.uninstall.failed");
      expect(failure).toMatchObject({
        correlationId: events[0]?.correlationId,
        errorKind: "internal",
        extra: { failureKind: "EBUSY", reason: "operation-error" },
      });
      expect(JSON.stringify(failure)).not.toContain(memory);
    }

    faults.busyMemoryFile = undefined;
    const retry = await uninstallFixture(target);
    expect(retry.code, retry.errors).toBe(0);
    expect(existsSync(target.stateDir)).toBe(false);
  });

  it("keeps personal files and similar names inside owned store directories", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    const mine = [
      join(target.stateDir, "ui", "task-workspaces", "my-notes.txt"),
      join(target.stateDir, "memory", "vault.key.backup"),
      join(target.stateDir, "ui.launch-order.backup"),
    ];
    for (const path of mine) writeFileSync(path, "personal notes");
    expect(scanRuntimeState(target.stateDir).directories).not.toContainEqual(
      expect.objectContaining({ relPath: "ui/task-workspaces" }),
    );
    const { code, errors } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    for (const path of mine) expect(readFileSync(path, "utf8")).toBe("personal notes");
  });

  it("keeps personal text even at the keyfile and launch-order names", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    const paths = [
      join(target.stateDir, "memory", "vault.key"),
      join(target.stateDir, "ui.launch-order"),
    ];
    for (const path of paths) writeFileSync(path, "personal notes");
    const { code, errors } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    for (const path of paths) expect(readFileSync(path, "utf8")).toBe("personal notes");
  });

  it("keeps noncanonical text even next to this installation's own state", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    const order = join(target.stateDir, "ui.launch-order");
    const key = join(target.stateDir, "memory", "vault.key");
    const unpaddedOrder = "00012\n";
    const noncanonicalKey = `${"A".repeat(42)}B=`;
    writeFileSync(order, unpaddedOrder);
    writeFileSync(key, noncanonicalKey);
    const { code, errors } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    expect(readFileSync(order, "utf8")).toBe(unpaddedOrder);
    expect(readFileSync(key, "utf8")).toBe(noncanonicalKey);
  });

  it("keeps ambiguous standalone files when there is no other Keiko state", async () => {
    const target = isolatedState();
    const memoryDir = join(target.stateDir, "memory");
    mkdirSync(memoryDir);
    const order = join(target.stateDir, "ui.launch-order");
    const key = join(memoryDir, "vault.key");
    writeFileSync(order, "12\n");
    writeFileSync(key, `${"A".repeat(43)}=`);
    const { code, errors } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    expect(existsSync(order)).toBe(true);
    expect(existsSync(key)).toBe(true);
  });

  it("finishes removal if the empty managed directory vanishes during the state walk", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    faults.vanishedDir = join(target.stateDir, "ui", "task-workspaces");
    const { code, errors } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    expect(existsSync(target.stateDir)).toBe(false);
  });

  it("finishes removal if a candidate keyfile vanishes before the descriptor opens", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    faults.vanishedFile = join(target.stateDir, "memory", "vault.key");
    const { code, errors, output } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    expect(existsSync(target.stateDir), output).toBe(false);
  });

  it("reports an ownership read error and retains the state without deleting artifacts", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    const key = join(target.stateDir, "memory", "vault.key");
    faults.unreadableFile = key;
    const { code, errors, events } = await uninstallFixture(target);
    expect(code, errors).toBe(1);
    expect(errors).toContain("Fixture cannot be read");
    expect(existsSync(key)).toBe(true);
    expect(existsSync(join(target.stateDir, "ui", "keiko-ui.db"))).toBe(true);
    const failure = events.find(({ op }) => op === "cli.uninstall.failed");
    expect(typeof failure?.correlationId).toBe("string");
    expect(failure?.errorKind).toBe("internal");
    expect(failure?.extra).toMatchObject({ failureKind: "EACCES", reason: "operation-error" });
    expect(JSON.stringify(failure)).not.toContain(key);
  });

  it("removes the empty secure-reader directories from the native startup layout", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    mkdirSync(join(target.stateDir, "ui", "coding-runtime", "secure-read"), { recursive: true });
    const { code, errors } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    expect(existsSync(target.stateDir)).toBe(false);
  });

  it("retains files placed inside the secure-reader directory", async () => {
    const target = isolatedState();
    await produceRuntimeState(target);
    const scratch = join(target.stateDir, "ui", "coding-runtime", "secure-read");
    mkdirSync(scratch, { recursive: true });
    const saved = join(scratch, "personal-notes.txt");
    writeFileSync(saved, "personal notes");
    const scan = scanRuntimeState(target.stateDir);
    expect(scan.directories).not.toContainEqual(
      expect.objectContaining({ relPath: "ui/coding-runtime" }),
    );
    const { code, errors } = await uninstallFixture(target);
    expect(code, errors).toBe(0);
    expect(readFileSync(saved, "utf8")).toBe("personal notes");
  });
});

it("lets repair report unreadable candidates individually and continue inspecting the state", async () => {
  const target = isolatedState();
  await produceRuntimeState(target);
  const key = join(target.stateDir, "memory", "vault.key");
  faults.unreadableFile = key;
  const captured = makeCapturedIo();
  const events: SecurityLogEvent[] = [];
  const destinations: string[] = [];
  const control = resolveCliControlStateDir(process.platform, target.root);
  const code = await runRepairCli(
    ["--dry-run", "--config", join(target.root, "absent-config.json")],
    captured.io,
    { KEIKO_STATE_DIR: target.stateDir, KEIKO_OS_KEYCHAIN: "off" },
    {
      cwd: target.root,
      homedir: () => target.root,
      isProcessAlive: () => true,
      securityLogSinkFactory: (stateDir): SecurityLogSink => ({
        write: (event): void => {
          destinations.push(stateDir);
          events.push(event);
        },
      }),
    },
  );

  if (process.platform === "win32") {
    expect(captured.out()).toContain("NTFS ACLs govern access");
    expect(existsSync(key)).toBe(true);
    return;
  }
  expect(code).toBe(1);
  expect(destinations).toEqual([control]);
  expect(captured.out()).toContain(
    "artifact could not be inspected (unreadable): memory/vault.key",
  );
  expect(captured.out()).not.toContain("repair aborted");
  expect(existsSync(key)).toBe(true);
  const event = events.find(({ op }) => op === "security.state-file.path-refused");
  if (event === undefined) throw new Error("Missing repair inspection refusal evidence");
  const persisted = expectActivityLogProof(
    "security.state-file.path-refused.emitted-line",
    formatActivityLogProofLine(event),
  );
  expect(persisted).toMatchObject({
    stateFile: "runtime-artifact",
    refusedCount: 1,
    errorKind: "permission-denied",
  });
  expect(typeof persisted.correlationId).toBe("string");
  expect(JSON.stringify(persisted)).not.toContain(key);
});

it("leaves an overlapping control path unopened during repair dry-run", async () => {
  const { root } = isolatedState();
  const control = resolveCliControlStateDir(process.platform, root);
  const stateDir = dirname(control);
  mkdirSync(stateDir, { recursive: true });
  await produceRuntimeState({ root, stateDir });
  faults.unreadableFile = join(stateDir, "memory", "vault.key");
  const names = (): string[] => readdirSync(stateDir, { recursive: true, encoding: "utf8" }).sort();
  const before = names();
  const captured = makeCapturedIo();

  await runRepairCli(
    ["--dry-run", "--config", join(root, "absent-config.json")],
    captured.io,
    { KEIKO_STATE_DIR: stateDir, KEIKO_OS_KEYCHAIN: "off" },
    {
      cwd: root,
      homedir: () => root,
      isProcessAlive: () => true,
      securityLogSinkFactory: createActivityLogSink,
    },
  );

  if (process.platform !== "win32") expect(captured.out()).toContain("memory/vault.key");
  expect(names()).toEqual(before);
  expect(existsSync(control)).toBe(false);
});

describe("which launch-order files are Keiko's", () => {
  it("claims the staging name of a publication and keeps a look-alike with a valid order", () => {
    const { stateDir } = isolatedState();
    const staging = "ui.launch-order.0123456789abcdef.tmp";
    for (const name of ["state-id", staging, "ui.launch-order.backup"]) {
      writeFileSync(join(stateDir, name), name === "state-id" ? "a".repeat(64) : "12\n");
    }
    const scan = scanRuntimeState(stateDir);
    expect(scan.files.map(({ relPath }) => relPath)).toContain(staging);
    expect(scan.retained.map(({ relPath }) => relPath)).toEqual(["ui.launch-order.backup"]);
  });

  it.each([
    ["state-id", "state-id", "a".repeat(64)],
    ["the UI database", "keiko-ui.db", ""],
    ["the UI database in its folder", "ui/keiko-ui.db", ""],
    ["a PID record", "ui.pid", `${String(PID)}\n`],
  ])("claims the launch order beside %s alone", (_source, relPath, content) => {
    const { stateDir } = isolatedState();
    mkdirSync(dirname(join(stateDir, relPath)), { recursive: true });
    writeFileSync(join(stateDir, relPath), content);
    writeFileSync(join(stateDir, "ui.launch-order"), "12\n");

    expect(scanRuntimeState(stateDir).files.map((file) => file.relPath)).toContain(
      "ui.launch-order",
    );
  });

  it("claims neither the launch order nor an empty workspace folder without any of them", () => {
    const { stateDir } = isolatedState();
    mkdirSync(join(stateDir, "ui", "task-workspaces"), { recursive: true });
    writeFileSync(join(stateDir, "ui.launch-order"), "12\n");

    const scan = scanRuntimeState(stateDir);
    expect(scan.files.map(({ relPath }) => relPath)).not.toContain("ui.launch-order");
    expect(scan.directories.map(({ relPath }) => relPath)).not.toContain("ui/task-workspaces");
  });
});
