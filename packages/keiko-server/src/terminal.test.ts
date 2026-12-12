import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
// ADR-0018 — TerminalExecutionManager unit tests. Each test composes a fake SpawnFn so the
// manager exercises the real allowlist + cwd containment + redaction passthrough without a real
// child process. Route-level coverage lives in terminal-routes.test.ts.

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listEvidence, loadEvidence } from "@oscharko-dev/keiko-evidence";
import {
  createTerminalExecutionManager,
  listDirectories,
  type TerminalEventEnvelope,
  type TerminalExecutionManager,
} from "./terminal.js";
import { createInMemoryEvidenceStore, type EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { TerminalToolError } from "./terminal-errors.js";
import { COMMAND_RUN_MAX_DURATION_MS } from "./command-wall-time.js";
import type { SpawnFn } from "@oscharko-dev/keiko-tools";
import type { ServerLogEvent, ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import {
  grantedWorkspaceRootAccess,
  type WorkspaceRootAccess,
  type WorkspaceRootAccessOutcome,
} from "./task-workspace/workspace-root-access.js";
import { forwardWorkspaceFs, nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";

// ── Fake spawn helpers ─────────────────────────────────────────────────────────

interface FakeChildOptions {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly delayMs?: number;
  readonly hangs?: boolean;
}

// Registry mapping pid → fakeChild emitter so the patched process.kill below can deliver
// SIGTERM/SIGKILL into the fake's `close` emission. The real process.kill on a synthetic pid
// (we never spawn a real process) would always throw ESRCH; this mock makes the abort/timeout
// settle paths in runCommand reach their reject branch.
const FAKE_CHILDREN = new Map<number, ChildProcess>();
let nextPid = 100_000;

function fakeChild(opts: FakeChildOptions = {}): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess;
  const stdoutEmitter = new EventEmitter();
  const stderrEmitter = new EventEmitter();
  (emitter as unknown as { stdout: EventEmitter }).stdout = stdoutEmitter;
  (emitter as unknown as { stderr: EventEmitter }).stderr = stderrEmitter;
  const pid = nextPid;
  nextPid += 1;
  (emitter as unknown as { pid: number }).pid = pid;
  FAKE_CHILDREN.set(pid, emitter);
  const killImpl = (): boolean => {
    setImmediate(() => {
      emitter.emit("close", null, "SIGTERM");
    });
    return true;
  };
  emitter.kill = killImpl;
  if (opts.hangs === true) {
    return emitter;
  }
  setImmediate(() => {
    if (opts.stdout !== undefined && opts.stdout.length > 0) {
      stdoutEmitter.emit("data", Buffer.from(opts.stdout, "utf8"));
    }
    if (opts.stderr !== undefined && opts.stderr.length > 0) {
      stderrEmitter.emit("data", Buffer.from(opts.stderr, "utf8"));
    }
    setTimeout(() => {
      emitter.emit("close", opts.exitCode ?? 0, null);
      FAKE_CHILDREN.delete(pid);
    }, opts.delayMs ?? 0);
  });
  return emitter;
}

// Patch process.kill so killGroup(-pid, sig) on a fake pid emits 'close' on the fake instead of
// throwing ESRCH. Real-process kills (positive pid not in the registry) fall back to the original.
const realProcessKill = process.kill.bind(process);
let processKillPatched = false;
function ensureProcessKillPatched(): void {
  if (processKillPatched) return;
  processKillPatched = true;
  vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number): true => {
    const positivePid = Math.abs(pid);
    const child = FAKE_CHILDREN.get(positivePid);
    if (child !== undefined) {
      FAKE_CHILDREN.delete(positivePid);
      setImmediate(() => {
        child.emit("close", null, signal ?? "SIGTERM");
      });
      return true;
    }
    return realProcessKill(pid, signal);
  });
}

function makeSpawn(opts: FakeChildOptions = {}): SpawnFn {
  return (_command, _args, _options) => fakeChild(opts);
}

function makeFailingEvidenceStore(): EvidenceStore {
  return {
    ...createInMemoryEvidenceStore(),
    put: (): string => {
      throw new Error("evidence write failed");
    },
  };
}

// ── Test fixture ───────────────────────────────────────────────────────────────

let workspaceRoot: string;
let store: UiStore;
let evidenceStore: EvidenceStore;
let outsideRoots: string[];

beforeEach(() => {
  ensureProcessKillPatched();
  FAKE_CHILDREN.clear();
  workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-term-")));
  store = createInMemoryUiStore();
  store.createProject(workspaceRoot, "test-project");
  evidenceStore = createInMemoryEvidenceStore();
  outsideRoots = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  processKillPatched = false;
  store.close();
  rmSync(workspaceRoot, { recursive: true, force: true });
  for (const root of outsideRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeManager(
  spawnImpl: SpawnFn = makeSpawn(),
  extra: {
    processEnv?: NodeJS.ProcessEnv;
    activityLog?: ServerLogSink;
    resolveWorkspaceRootAccess?: (
      root: string,
      correlationId?: string,
    ) => WorkspaceRootAccessOutcome;
  } = {},
): TerminalExecutionManager {
  return createTerminalExecutionManager({
    store,
    evidenceStore,
    processEnv: extra.processEnv ?? { PATH: "/usr/bin" },
    ...(extra.activityLog === undefined ? {} : { activityLog: extra.activityLog }),
    ...(extra.resolveWorkspaceRootAccess === undefined
      ? {}
      : { resolveWorkspaceRootAccess: extra.resolveWorkspaceRootAccess }),
    runDeps: {
      spawn: spawnImpl,
      resolveExecutable: (command: string) => command,
    },
  });
}

function collect(manager: TerminalExecutionManager): TerminalEventEnvelope[] {
  const events: TerminalEventEnvelope[] = [];
  manager.subscribe((event) => {
    events.push(event);
  });
  return events;
}

async function waitForCondition(
  predicate: () => boolean,
  message: string,
  timeoutMs = 1_000,
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(message);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

// ── Tests ──────────────────────────────────────────────────────────────────────

// #3347 owner P2 (reproduced): the picker's checks were containment-only, so `isDenied` — the
// always-on read-surface deny vocabulary the rest of this module already applies to a cwd and to
// command operands — never ran on it. A root listing offered node_modules/.git/.keiko/.aws/.ssh and
// navigating straight into one returned its contents.
describe("listDirectories — deny vocabulary (#3347)", () => {
  const DENIED_CHILDREN = ["node_modules", ".git", ".keiko", ".aws", ".ssh"] as const;

  function spiedAccess(): { access: WorkspaceRootAccess; fs: WorkspaceFs } {
    const fs = forwardWorkspaceFs(nodeWorkspaceFs);
    return { access: { kind: "ordinary", canonicalRoot: workspaceRoot, fs }, fs };
  }

  // listDirectories validates before it returns its promise, so a refusal surfaces as a synchronous
  // throw here and as a rejection through the route's async handler. Capture either shape.
  async function refusal(...args: Parameters<typeof listDirectories>): Promise<unknown> {
    try {
      await listDirectories(...args);
    } catch (error) {
      return error;
    }
    throw new Error("expected listDirectories to refuse the request");
  }

  it("omits every denied child from a root listing", async () => {
    for (const name of [...DENIED_CHILDREN, "src", "docs"]) {
      mkdirSync(join(workspaceRoot, name), { recursive: true });
    }
    const { access } = spiedAccess();

    const listing = await listDirectories(store, workspaceRoot, undefined, undefined, access);

    expect(listing.entries.map((entry) => entry.name)).toEqual(["docs", "src"]);
  });

  it("omits a denied child nested below the listed directory", async () => {
    mkdirSync(join(workspaceRoot, "packages", "node_modules"), { recursive: true });
    mkdirSync(join(workspaceRoot, "packages", "keiko-ui"), { recursive: true });
    const { access } = spiedAccess();

    const listing = await listDirectories(
      store,
      workspaceRoot,
      join(workspaceRoot, "packages"),
      undefined,
      access,
    );

    expect(listing.entries.map((entry) => entry.name)).toEqual(["keiko-ui"]);
  });

  it("refuses a denied target before any filesystem read", async () => {
    mkdirSync(join(workspaceRoot, "node_modules", "pkg"), { recursive: true });
    const { access, fs } = spiedAccess();
    const readDir = vi.spyOn(fs, "readDir");
    const realPath = vi.spyOn(fs, "realPath");
    const stat = vi.spyOn(fs, "stat");

    const error = await refusal(
      store,
      workspaceRoot,
      join(workspaceRoot, "node_modules"),
      undefined,
      access,
    );

    expect(error).toMatchObject({ code: "CWD_DENIED" });
    expect(readDir).not.toHaveBeenCalled();
    expect(realPath).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
  });

  it("refuses a benign-named symlink that resolves into a denied directory", async () => {
    mkdirSync(join(workspaceRoot, ".keiko", "state"), { recursive: true });
    symlinkSync(join(workspaceRoot, ".keiko", "state"), join(workspaceRoot, "shortcut"), "dir");
    const { access } = spiedAccess();

    const error = await refusal(
      store,
      workspaceRoot,
      join(workspaceRoot, "shortcut"),
      undefined,
      access,
    );

    expect(error).toMatchObject({ code: "CWD_DENIED" });
  });

  it("records the refusal as a correlated, body-free denial event", async () => {
    mkdirSync(join(workspaceRoot, ".aws"), { recursive: true });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { access } = spiedAccess();

    let error: unknown;
    try {
      error = await refusal(
        store,
        workspaceRoot,
        join(workspaceRoot, ".aws"),
        "terminal-picker-correlation-0001",
        access,
      );
    } finally {
      resetServerLogger();
    }

    expect(error).toMatchObject({ code: "CWD_DENIED" });
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({
      op: "workspace.root.denied",
      correlationId: "terminal-picker-correlation-0001",
      errorKind: "permission-denied",
      extra: { decision: "denied", failureKind: "WORKSPACE_PATH_DENIED" },
    });
    expect(JSON.stringify(sink.events)).not.toContain(workspaceRoot);
  });
});

describe("TerminalExecutionManager — happy path", () => {
  it("uses the resolved root access for directory inspection", async () => {
    mkdirSync(join(workspaceRoot, "managed-directory"));
    const fs = forwardWorkspaceFs(nodeWorkspaceFs);
    const readDir = vi.spyOn(fs, "readDir");
    const access: WorkspaceRootAccess = {
      kind: "managed-task",
      canonicalRoot: workspaceRoot,
      fs,
      repositoryRoot: workspaceRoot,
    };

    const listing = await listDirectories(store, workspaceRoot, undefined, undefined, access);

    expect(readDir).toHaveBeenCalledExactlyOnceWith(workspaceRoot);
    expect(listing.entries).toContainEqual({
      name: "managed-directory",
      path: join(workspaceRoot, "managed-directory"),
    });
  });

  it("uses a centrally resolved managed-root access and fails closed when it is absent", async () => {
    const spawn = vi.fn(makeSpawn({ stdout: "ok" }));
    const access: WorkspaceRootAccess = {
      kind: "managed-task",
      canonicalRoot: workspaceRoot,
      fs: nodeWorkspaceFs,
      repositoryRoot: workspaceRoot,
    };
    const admitted = makeManager(spawn, {
      resolveWorkspaceRootAccess: () => grantedWorkspaceRootAccess(access),
    });
    await expect(
      admitted.execute({ projectId: workspaceRoot, command: "pwd", args: [] }),
    ).resolves.toMatchObject({ exitCode: 0 });

    const deniedSpawn = vi.fn(makeSpawn());
    const denied = makeManager(deniedSpawn, {
      resolveWorkspaceRootAccess: () => ({ decision: "denied" }),
    });
    await expect(
      denied.execute({ projectId: workspaceRoot, command: "pwd", args: [] }),
    ).rejects.toMatchObject({ code: "CWD_DENIED" });
    expect(deniedSpawn).not.toHaveBeenCalled();
  });

  // #3347 (cursor): the injected resolver IS the production composition, so this branch answers
  // every real request. It used to map both refusal decisions onto CWD_DENIED, which made
  // projectRootOrThrow's PROJECT_NOT_FOUND branch dead code in production. A missing or unreadable
  // root must not be reported to the user as a policy denial.
  it("reports an unresolvable root as PROJECT_NOT_FOUND, not as a policy denial", async () => {
    const spawn = vi.fn(makeSpawn());
    const manager = makeManager(spawn, {
      resolveWorkspaceRootAccess: () => ({ decision: "unresolved" }),
    });

    await expect(
      manager.execute({ projectId: workspaceRoot, command: "pwd", args: [] }),
    ).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("threads the request correlation id into the injected root resolver", async () => {
    const seen: (string | undefined)[] = [];
    const manager = makeManager(makeSpawn(), {
      resolveWorkspaceRootAccess: (_root, correlationId) => {
        seen.push(correlationId);
        return { decision: "denied" };
      },
    });

    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "pwd",
        args: [],
        correlationId: "terminal-exec-correlation-0001",
      }),
    ).rejects.toMatchObject({ code: "CWD_DENIED" });
    expect(seen).toEqual(["terminal-exec-correlation-0001"]);
  });

  it("runs an allowed command, returns redacted output, emits start+complete events", async () => {
    const manager = makeManager(makeSpawn({ stdout: "hello\n", exitCode: 0 }));
    const events = collect(manager);
    const result = await manager.execute({
      projectId: workspaceRoot,
      command: "ls",
      args: ["-la"],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hello\n");
    expect(result.timedOut).toBe(false);
    expect(result.truncated).toBe(false);
    expect(events.map((e) => e.kind)).toEqual(["execution-started", "execution-completed"]);
    expect(evidenceStore.list()).toHaveLength(1);
  });

  it("emits execution-started strictly before execution-completed", async () => {
    const manager = makeManager(makeSpawn({ stdout: "ok" }));
    const events = collect(manager);
    await manager.execute({ projectId: workspaceRoot, command: "pwd", args: [] });
    expect(events[0]?.kind).toBe("execution-started");
    expect(events[1]?.kind).toBe("execution-completed");
  });

  it("allows scalar option values for permitted read-only commands", async () => {
    const manager = makeManager(makeSpawn({ stdout: "ok" }));
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "head",
        args: ["-n", "10", "file.txt"],
      }),
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      manager.execute({ projectId: workspaceRoot, command: "tail", args: ["-n", "5", "file.txt"] }),
    ).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      manager.execute({ projectId: workspaceRoot, command: "tree", args: ["-L", "2"] }),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  it("allows grep exclusion files inside the selected project without consuming the pattern", async () => {
    writeFileSync(join(workspaceRoot, "patterns.txt"), "node_modules\n", "utf8");
    const manager = makeManager(makeSpawn({ stdout: "ok" }));
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "grep",
        args: ["--exclude-from", "patterns.txt", "needle", "."],
      }),
    ).resolves.toMatchObject({ exitCode: 0 });
  });
});

describe("TerminalExecutionManager — denials and validation", () => {
  it("rejects a registered project alias relocated into a denied root before spawn", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "keiko-term-denied-root-"));
    outsideRoots.push(fixture);
    const deniedTarget = join(fixture, ".aws", "workspace");
    const linkedRoot = join(fixture, "selected-project");
    mkdirSync(linkedRoot);
    store.createProject(linkedRoot, "denied-root");
    rmSync(linkedRoot, { recursive: true });
    mkdirSync(deniedTarget, { recursive: true });
    symlinkSync(deniedTarget, linkedRoot, process.platform === "win32" ? "junction" : "dir");
    const spawn = vi.fn<SpawnFn>(makeSpawn());
    const activityEvents: ServerLogEvent[] = [];
    const manager = makeManager(spawn, {
      activityLog: { write: (event): void => void activityEvents.push(event) },
    });
    const events = collect(manager);
    const correlationId = "terminal-root-correlation-0001";

    await expect(
      manager.execute({
        projectId: linkedRoot,
        command: "ls",
        args: [],
        correlationId,
      }),
    ).rejects.toMatchObject({ code: "CWD_DENIED" });

    expect(spawn).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(activityEvents).toHaveLength(1);
    expect(activityEvents[0]).toMatchObject({
      op: "workspace.root.denied",
      correlationId,
      errorKind: "permission-denied",
    });
    expect(activityEvents[0]?.extra).toMatchObject({
      decision: "denied",
      reason: "denied-locus",
      failureKind: "WORKSPACE_PATH_DENIED",
    });
    expect(JSON.stringify(activityEvents)).not.toContain(fixture);
  });

  it("keeps an ordinary registered project alias usable with its canonical cwd", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "keiko-term-safe-root-"));
    outsideRoots.push(fixture);
    const linkedRoot = join(fixture, "selected-project");
    const safeTarget = join(fixture, "physical-project");
    mkdirSync(linkedRoot);
    store.createProject(linkedRoot, "safe-alias");
    renameSync(linkedRoot, safeTarget);
    symlinkSync(safeTarget, linkedRoot, process.platform === "win32" ? "junction" : "dir");
    const spawn = vi.fn<SpawnFn>(makeSpawn());
    const manager = makeManager(spawn);

    await expect(
      manager.execute({ projectId: linkedRoot, command: "ls", args: [] }),
    ).resolves.toMatchObject({ exitCode: 0 });

    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0]?.[2]?.cwd).toBe(realpathSync(safeTarget));
  });

  it("rejects a command not on the allowlist (COMMAND_DENIED)", async () => {
    const manager = makeManager();
    await expect(
      manager.execute({ projectId: workspaceRoot, command: "rm", args: ["-rf", "/"] }),
    ).rejects.toMatchObject({ code: "COMMAND_DENIED" });
  });

  it("rejects cwd outside the project (CWD_OUTSIDE_PROJECT)", async () => {
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "ls",
        args: [],
        cwd: "/tmp/outside",
      }),
    ).rejects.toMatchObject({ code: "CWD_OUTSIDE_PROJECT" });
  });

  it("rejects an unknown projectId (PROJECT_NOT_FOUND)", async () => {
    const manager = makeManager();
    const rejection = manager.execute({
      projectId: "/no/such/project",
      command: "ls",
      args: [],
    });
    await expect(rejection).rejects.toBeInstanceOf(TerminalToolError);
    await expect(rejection).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND" });
  });

  it("denies find -exec via Layer 2 even though find is on the allowlist", async () => {
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "find",
        args: [".", "-exec", "rm", "{}", ";"],
      }),
    ).rejects.toMatchObject({ code: "COMMAND_DENIED" });
  });

  it.each([
    ["diff", "--no-ind", "/etc/hosts", "/dev/null"],
    ["diff", "--outp=/tmp/keiko-out"],
    ["diff", "--out", "/tmp/keiko-out"],
    ["blame", "--cont=/etc/hosts", "README.md"],
    ["cat-file", "--textc", "HEAD:README.md"],
    ["log", "--ext-d"],
  ])(
    "refuses abbreviated git option `git %s %s` with COMMAND_DENIED before any spawn",
    async (...args) => {
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn);
      await expect(
        manager.execute({ projectId: workspaceRoot, command: "git", args }),
      ).rejects.toMatchObject({ code: "COMMAND_DENIED" });
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it("rejects an absolute file path operand outside the selected project before spawn", async () => {
    const outside = mkdtempSync(join(tmpdir(), "keiko-term-outside-"));
    outsideRoots.push(outside);
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(outsideFile, "secret\n", "utf8");
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "cat",
        args: [outsideFile],
      }),
    ).rejects.toMatchObject({ code: "CWD_OUTSIDE_PROJECT" });
  });

  it("rejects a symlink operand whose real target escapes the selected project before spawn", async () => {
    const outside = mkdtempSync(join(tmpdir(), "keiko-term-outside-"));
    outsideRoots.push(outside);
    const outsideFile = join(outside, "secret.txt");
    const symlinkPath = join(workspaceRoot, "leak.txt");
    writeFileSync(outsideFile, "secret\n", "utf8");
    symlinkSync(outsideFile, symlinkPath);
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "cat",
        args: [symlinkPath],
      }),
    ).rejects.toMatchObject({ code: "CWD_OUTSIDE_PROJECT" });
  });

  it("rejects a symlink cwd whose real target escapes the selected project before spawn", async () => {
    const outside = mkdtempSync(join(tmpdir(), "keiko-term-outside-"));
    outsideRoots.push(outside);
    const symlinkPath = join(workspaceRoot, "escaped-cwd");
    symlinkSync(outside, symlinkPath, "dir");
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "ls",
        args: [],
        cwd: symlinkPath,
      }),
    ).rejects.toMatchObject({ code: "CWD_DENIED" });
  });

  it("refuses git operands that name files outside the selected project before any spawn", async () => {
    const outside = mkdtempSync(join(tmpdir(), "keiko-term-outside-"));
    outsideRoots.push(outside);
    const first = join(outside, "a.txt");
    const second = join(outside, "b.txt");
    writeFileSync(first, "secret-a\n", "utf8");
    writeFileSync(second, "secret-b\n", "utf8");
    const refused: readonly (readonly string[])[] = [
      // Two outside paths make `git diff` a plain file comparison without `--no-index`.
      ["diff", first, second],
      ["diff", "--", first, second],
      ["diff", "README.md", first],
      ["diff", "../../outside-a", "../../outside-b"],
      ["blame", first],
    ];
    for (const args of refused) {
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn);
      await expect(
        manager.execute({ projectId: workspaceRoot, command: "git", args: [...args] }),
      ).rejects.toMatchObject({ code: "CWD_OUTSIDE_PROJECT" });
      expect(spawn).not.toHaveBeenCalled();
    }
  });

  it("still runs git with revisions, ranges and in-project paths as operands", async () => {
    writeFileSync(join(workspaceRoot, "kept.txt"), "kept\n", "utf8");
    const allowed: readonly (readonly string[])[] = [
      ["diff", "HEAD~1..HEAD"],
      ["diff", "main...feature", "--", "kept.txt"],
      ["log", "--oneline", "origin/main..HEAD"],
      ["show", "HEAD:kept.txt"],
      ["diff", join(workspaceRoot, "kept.txt")],
      ["blame", "./kept.txt"],
    ];
    for (const args of allowed) {
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn);
      await manager.execute({ projectId: workspaceRoot, command: "git", args: [...args] });
      expect(spawn).toHaveBeenCalledTimes(1);
    }
  });

  // Containment of a Git operand is decided on the real path, not on its spelling: a symlink inside
  // the project that points outside makes `git diff lnk/a.txt lnk/b.txt` a plain comparison of two
  // outside files (an implicit no-index diff when no repository encloses the project).
  describe("git operands resolved through the real path", () => {
    let outside: string;

    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), "keiko-term-outside-"));
      outsideRoots.push(outside);
      writeFileSync(join(outside, "a.txt"), "secret-a\n", "utf8");
      writeFileSync(join(outside, "b.txt"), "secret-b\n", "utf8");
      symlinkSync(outside, join(workspaceRoot, "lnk"), "dir");
      symlinkSync(join(outside, "a.txt"), join(workspaceRoot, "file-lnk.txt"));
      symlinkSync(join(outside, "missing.txt"), join(workspaceRoot, "dangling.txt"));
    });

    async function refusedBeforeSpawn(args: readonly string[]): Promise<void> {
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn);
      await expect(
        manager.execute({ projectId: workspaceRoot, command: "git", args: [...args] }),
      ).rejects.toMatchObject({ code: "CWD_OUTSIDE_PROJECT" });
      expect(spawn).not.toHaveBeenCalled();
    }

    it.each([
      ["diff", "lnk/a.txt", "lnk/b.txt"],
      ["diff", "--", "lnk/a.txt", "lnk/b.txt"],
      ["diff", "file-lnk.txt", "lnk/b.txt"],
      ["diff", "dangling.txt", "README.md"],
      ["blame", "lnk/a.txt"],
      ["log", "--", "lnk/a.txt"],
      ["ls-files", "lnk"],
      ["show", "HEAD", "--", "./lnk/a.txt"],
    ])(
      "refuses `git %s` when an existing operand resolves outside the project",
      async (...args) => {
        await refusedBeforeSpawn(args);
      },
    );

    it.each([
      ["diff", "--relative=lnk"],
      ["diff", "--relative=lnk/a.txt"],
      ["log", "--follow=file-lnk.txt"],
      ["diff", "--relative=../outside"],
      ["diff", "--relative=/abs/outside"],
    ])(
      "refuses `git %s`: a path attached to an option is checked like an operand",
      async (...args) => {
        await refusedBeforeSpawn(args);
      },
    );

    it("refuses an operand whose existence cannot be determined, before any spawn", async () => {
      const fs = forwardWorkspaceFs(nodeWorkspaceFs);
      const exists = fs.exists.bind(fs);
      vi.spyOn(fs, "exists").mockImplementation((path) => {
        if (path.endsWith("unreadable-name")) throw new Error("existence check failed");
        return exists(path);
      });
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn, {
        resolveWorkspaceRootAccess: () =>
          grantedWorkspaceRootAccess({ kind: "ordinary", canonicalRoot: workspaceRoot, fs }),
      });
      await expect(
        manager.execute({
          projectId: workspaceRoot,
          command: "git",
          args: ["diff", "unreadable-name"],
        }),
      ).rejects.toMatchObject({ code: "COMMAND_DENIED" });
      expect(spawn).not.toHaveBeenCalled();
    });

    it("does not read the subcommand as an operand, and still checks an operand of that name", async () => {
      symlinkSync(outside, join(workspaceRoot, "log"), "dir");
      for (const args of [
        ["log", "--oneline"],
        ["--no-pager", "log", "-n", "1"],
      ]) {
        const spawn = vi.fn<SpawnFn>(makeSpawn());
        const manager = makeManager(spawn);
        await manager.execute({ projectId: workspaceRoot, command: "git", args });
        expect(spawn).toHaveBeenCalledTimes(1);
      }
      await refusedBeforeSpawn(["log", "--", "log"]);
      await refusedBeforeSpawn(["log", "log"]);
      await refusedBeforeSpawn(["diff", "log"]);
    });

    it("reads a token after git's end-of-options marker as a pathspec", async () => {
      writeFileSync(join(workspaceRoot, "-Overview.md"), "kept\n", "utf8");
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn);
      await manager.execute({
        projectId: workspaceRoot,
        command: "git",
        args: ["diff", "--", "-Overview.md"],
      });
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    // `--exclude` takes the `--` as its value, so git parses the next token as an option and the
    // path attached to it is checked like any other option value.
    it("still checks an option value after a `--` that an option took as its value", async () => {
      await refusedBeforeSpawn(["ls-files", "--exclude", "--", "--with-tree=lnk"]);
    });

    it("refuses a path glued to a short option once it resolves outside the project", async () => {
      await refusedBeforeSpawn(["log", "-Llnk/a.txt"]);
      await refusedBeforeSpawn(["diff", "-U../outside"]);
    });

    it("still runs git with ordinary in-project operands, revisions and ranges", async () => {
      mkdirSync(join(workspaceRoot, "src"));
      writeFileSync(join(workspaceRoot, "src", "kept.txt"), "kept\n", "utf8");
      symlinkSync(join(workspaceRoot, "src"), join(workspaceRoot, "inner-lnk"), "dir");
      const allowed: readonly (readonly string[])[] = [
        ["diff", "src/kept.txt"],
        ["diff", "--", "src/kept.txt", "src"],
        ["diff", "inner-lnk/kept.txt"],
        ["log", "--oneline", "--", "src"],
        ["log", "HEAD", "v1.0", "feature/x", "origin/main..HEAD", "main@{1}"],
        ["show", "HEAD:src/kept.txt"],
        ["diff", "--relative=src"],
        ["diff", "--stat=120", "-U5", "HEAD~2...HEAD"],
        ["log", "--format=%H", "-n", "3"],
      ];
      for (const args of allowed) {
        const spawn = vi.fn<SpawnFn>(makeSpawn());
        const manager = makeManager(spawn);
        await manager.execute({ projectId: workspaceRoot, command: "git", args: [...args] });
        expect(spawn).toHaveBeenCalledTimes(1);
      }
    });

    // A value Git matches or prints is no path: `--grep=/api/` searches commit messages. Only the
    // options named as text-valued are exempt; every other attached value stays a path candidate.
    it.each([
      ["log", "--grep=/api/"],
      ["log", "--author=a/b..c", "--committer=/x/"],
      ["log", "-S/etc/x", "-G../y"],
      ["show", "--format=../%H", "--date=format:/%Y/"],
      ["diff", "--src-prefix=/old/", "--dst-prefix=../new/", "--word-diff-regex=/+"],
      ["log", "--glob=/refs/*", "--exclude=../x", "--decorate-refs=/tags/"],
      ["describe", "--match=/v*", "--exclude=../rc"],
      ["ls-files", "-x/build/", "--exclude=/dist/"],
    ])("runs `git %s`: the value of a text option is not a path", async (...args) => {
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn);
      await manager.execute({ projectId: workspaceRoot, command: "git", args: [...args] });
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it.each([
      // The same spelling under a subcommand where the option is not a text option.
      ["ls-files", "--grep=/etc"],
      ["describe", "-S/etc/x"],
      // An abbreviation or an unknown option is not on the list.
      ["log", "--gre=/api/"],
      ["log", "--unknown-option=/etc/x"],
    ])("refuses `git %s`: only a named text option is exempt", async (...args) => {
      await refusedBeforeSpawn(args);
    });

    it("does not refuse a revision for a denied-looking name that is no file in the project", async () => {
      // The deny vocabulary applies to a path that exists on disk, never to a revision name.
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn);
      await manager.execute({
        projectId: workspaceRoot,
        command: "git",
        args: ["log", "node_modules", ".env", "refs/heads/.git", "release/.aws"],
      });
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("refuses an existing operand the deny vocabulary names, by its real path", async () => {
      writeFileSync(join(workspaceRoot, ".env"), "K=V\n", "utf8");
      const spawn = vi.fn<SpawnFn>(makeSpawn());
      const manager = makeManager(spawn);
      await expect(
        manager.execute({ projectId: workspaceRoot, command: "git", args: ["log", "--", ".env"] }),
      ).rejects.toMatchObject({ code: "CWD_DENIED" });
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it("rejects git -C / status even though the subcommand is otherwise read-only", async () => {
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "git",
        args: ["-C", "/", "status"],
      }),
    ).rejects.toMatchObject({ code: "COMMAND_DENIED" });
  });

  it("rejects npm --prefix outside the selected project before spawn", async () => {
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "npm",
        args: ["--prefix", "/tmp", "ls"],
      }),
    ).rejects.toMatchObject({ code: "COMMAND_DENIED" });
  });

  it("rejects find path-bearing predicates outside the selected project before spawn", async () => {
    const outside = mkdtempSync(join(tmpdir(), "keiko-term-outside-"));
    outsideRoots.push(outside);
    const outsideFile = join(outside, "reference.txt");
    writeFileSync(outsideFile, "secret\n", "utf8");
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "find",
        args: [".", "-newer", outsideFile],
      }),
    ).rejects.toMatchObject({ code: "CWD_OUTSIDE_PROJECT" });
  });

  it("rejects grep file-bearing flags outside the selected project before spawn", async () => {
    const outside = mkdtempSync(join(tmpdir(), "keiko-term-outside-"));
    outsideRoots.push(outside);
    const outsideFile = join(outside, "patterns.txt");
    writeFileSync(outsideFile, "secret\n", "utf8");
    const manager = makeManager();
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "grep",
        args: [`--exclude-from=${outsideFile}`, "secret", "."],
      }),
    ).rejects.toMatchObject({ code: "CWD_OUTSIDE_PROJECT" });
  });
});

describe("TerminalExecutionManager — cancel/timeout/concurrency", () => {
  it("cancels an in-flight execution via abort()", async () => {
    const manager = makeManager(makeSpawn({ hangs: true }));
    const events = collect(manager);
    const pending = manager.execute({ projectId: workspaceRoot, command: "ls", args: [] });
    await waitForCondition(
      () => events.some((e) => e.kind === "execution-started"),
      "terminal execution did not start",
    );
    const started = events.find((e) => e.kind === "execution-started");
    expect(started).toBeDefined();
    expect(manager.abort(started?.executionId ?? "")).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(events.some((e) => e.kind === "execution-cancelled")).toBe(true);
  });

  it("times out per the policy ceiling — HTTP throws TIMEOUT, SSE emits execution-completed{timedOut:true} (D7)", async () => {
    const manager = createTerminalExecutionManager({
      store,
      evidenceStore,
      policy: {
        envAllowlist: ["PATH"],
        network: "inherit",
        maxOutputBytes: 1024,
        defaultTimeoutMs: 50,
        terminationGraceMs: 10,
      },
      processEnv: { PATH: "/usr/bin" },
      runDeps: {
        spawn: makeSpawn({ hangs: true }),
        resolveExecutable: (command) => command,
      },
    });
    const events = collect(manager);
    await expect(
      manager.execute({ projectId: workspaceRoot, command: "ls", args: [] }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    // ADR-0018 D7: timeout is "completed with timedOut=true", never "execution-failed".
    expect(events.map((e) => e.kind)).toEqual(["execution-started", "execution-completed"]);
    const completed = events.find((e) => e.kind === "execution-completed");
    const payload = completed?.payload as Record<string, unknown>;
    expect(payload.timedOut).toBe(true);
    expect(payload.exitCode).toBeNull();
    expect(events.some((e) => e.kind === "execution-failed")).toBe(false);
  });

  // AGENTS.md §8 Rule 1 (PR reviewer finding): the keiko-tools win32 taskkill.exe tree-kill
  // decision shipped with no activity-log evidence anywhere. Proves the wiring to this manager's
  // injected activityLog port; the seam's own reason/pid/tree-kill-outcome matrix is covered by
  // packages/keiko-tools/src/exec.test.ts.
  it("logs command.terminated with the execution's own correlationId on timeout", async () => {
    const logged: ServerLogEvent[] = [];
    const manager = createTerminalExecutionManager({
      store,
      evidenceStore,
      policy: {
        envAllowlist: ["PATH"],
        network: "inherit",
        maxOutputBytes: 1024,
        defaultTimeoutMs: 50,
        terminationGraceMs: 10,
      },
      processEnv: { PATH: "/usr/bin" },
      activityLog: { write: (event): void => void logged.push(event) },
      runDeps: {
        spawn: makeSpawn({ hangs: true }),
        resolveExecutable: (command) => command,
      },
    });
    const events = collect(manager);
    await expect(
      manager.execute({ projectId: workspaceRoot, command: "ls", args: [] }),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    const executionId = events[0]?.executionId ?? "";
    expect(executionId).not.toBe("");
    const terminated = logged.find((event) => event.op === "command.terminated");
    expect(terminated).toBeDefined();
    expect(terminated?.category).toBe("diagnostic");
    expect(terminated?.correlationId).toBe(executionId);
    const extra = terminated?.extra ?? {};
    expect(extra.reason).toBe("timeout");
    expect(typeof extra.childPid).toBe("number");
    expect(extra.windowsTreeKill).toBe("not-attempted");
    // Body-free: exactly the three evidence fields — never the command, argv, or cwd. `childPid`
    // (not the reserved `pid`) so the child identity survives the real redactor — pinned against
    // redactLogFields in command-runner.test.ts.
    expect(Object.keys(extra).sort()).toEqual([
      "childPid",
      "completeness",
      "loss",
      "reason",
      "windowsTreeKill",
    ]);
  });

  it("rejects when MAX_CONCURRENT_EXECUTIONS is reached (D9 cap of 8)", async () => {
    const manager = makeManager(makeSpawn({ hangs: true }));
    const events = collect(manager);
    const pendings: Promise<unknown>[] = [];
    for (let i = 0; i < 8; i += 1) {
      pendings.push(
        manager
          .execute({ projectId: workspaceRoot, command: "ls", args: [] })
          .catch(() => undefined),
      );
    }
    await waitForCondition(
      () => manager.inFlightCount() === 8,
      "terminal executions did not reach the concurrency cap",
    );
    await expect(
      manager.execute({ projectId: workspaceRoot, command: "ls", args: [] }),
    ).rejects.toMatchObject({ code: "EXECUTION_LIMIT_EXCEEDED" });
    for (const e of events) {
      if (e.kind === "execution-started") {
        manager.abort(e.executionId);
      }
    }
    await Promise.all(pendings);
  });
});

describe("TerminalExecutionManager — evidence persistence", () => {
  it("fails closed when evidence persistence throws", async () => {
    evidenceStore = makeFailingEvidenceStore();
    const manager = makeManager(makeSpawn({ stdout: "ok\n" }));
    const events = collect(manager);
    await expect(
      manager.execute({
        projectId: workspaceRoot,
        command: "pwd",
        args: [],
      }),
    ).rejects.toMatchObject({ code: "EVIDENCE_WRITE_FAILED" });
    expect(events.map((event) => event.kind)).toEqual(["execution-started", "execution-failed"]);
    expect(events[1]?.payload).toMatchObject({ code: "EVIDENCE_WRITE_FAILED" });
  });

  it("emits a terminal SSE failure when evidence persistence fails after command timeout", async () => {
    evidenceStore = makeFailingEvidenceStore();
    const manager = createTerminalExecutionManager({
      store,
      evidenceStore,
      policy: {
        envAllowlist: ["PATH"],
        network: "inherit",
        maxOutputBytes: 1024,
        defaultTimeoutMs: 50,
        terminationGraceMs: 10,
      },
      processEnv: { PATH: "/usr/bin" },
      runDeps: {
        spawn: makeSpawn({ hangs: true }),
        resolveExecutable: (command) => command,
      },
    });
    const events = collect(manager);
    await expect(
      manager.execute({ projectId: workspaceRoot, command: "ls", args: [] }),
    ).rejects.toMatchObject({ code: "EVIDENCE_WRITE_FAILED" });
    expect(events.map((event) => event.kind)).toEqual(["execution-started", "execution-failed"]);
    expect(events[1]?.payload).toMatchObject({ code: "EVIDENCE_WRITE_FAILED" });
  });

  it("writes terminal evidence as a standard manifest parseable by listEvidence/loadEvidence", async () => {
    const manager = makeManager(makeSpawn({ stdout: "ok\n" }));
    const result = await manager.execute({
      projectId: workspaceRoot,
      command: "pwd",
      args: [],
    });
    const entries = listEvidence(evidenceStore);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.runId).toBe(result.executionId);
    expect(entries[0]?.taskType).toBe("terminal-execution");
    const manifest = loadEvidence(evidenceStore, result.executionId);
    expect(manifest?.run.runId).toBe(result.executionId);
    expect(manifest?.run.taskType).toBe("terminal-execution");
    expect(manifest?.commandExecutions[0]?.executable).toBe("pwd");
  });
});

describe("TerminalExecutionManager — redaction and evidence", () => {
  it("Layer 1: redacts env values that appear in command output", async () => {
    const manager = makeManager(makeSpawn({ stdout: "secret-token-1234567" }), {
      processEnv: { PATH: "/usr/bin", MY_SECRET: "secret-token-1234567" },
    });
    const result = await manager.execute({
      projectId: workspaceRoot,
      command: "echo",
      args: ["x"],
    });
    expect(result.stdout).not.toContain("secret-token-1234567");
  });

  it("Layer 2: applies the audit redactor to evidence before persist", async () => {
    let redactCalls = 0;
    const recordingRedactor = (input: string): string => {
      redactCalls += 1;
      return input;
    };
    const manager = createTerminalExecutionManager({
      store,
      evidenceStore,
      processEnv: { PATH: "/usr/bin" },
      redactor: recordingRedactor,
      runDeps: {
        spawn: makeSpawn({ stdout: "ok", exitCode: 0 }),
        resolveExecutable: (command) => command,
      },
    });
    await manager.execute({ projectId: workspaceRoot, command: "ls", args: [] });
    expect(redactCalls).toBeGreaterThan(0);
    expect(evidenceStore.list()).toHaveLength(1);
  });

  it("evidence entry never includes args or output bytes", async () => {
    const manager = makeManager(makeSpawn({ stdout: "secret-output", exitCode: 0 }));
    await manager.execute({
      projectId: workspaceRoot,
      command: "grep",
      args: ["secret-pattern", "file.txt"],
    });
    const list = evidenceStore.list();
    expect(list).toHaveLength(1);
    const firstId = list[0] ?? "";
    const json = evidenceStore.get(firstId);
    expect(json).toBeDefined();
    expect(json).not.toContain("secret-output");
    expect(json).not.toContain("secret-pattern");
    expect(json).not.toContain("file.txt");
  });
});

describe("TerminalExecutionManager — SSE event shape (ADR-0018 D7)", () => {
  it("execution-started carries projectId, command, argCount, startedAt — never args", async () => {
    const manager = makeManager(makeSpawn({ stdout: "ok" }));
    const events = collect(manager);
    await manager.execute({
      projectId: workspaceRoot,
      command: "grep",
      args: ["pattern", "file.txt"],
    });
    const started = events.find((e) => e.kind === "execution-started");
    expect(started).toBeDefined();
    const payload = started?.payload as Record<string, unknown>;
    expect(payload.projectId).toBe(workspaceRoot);
    expect(payload.command).toBe("grep");
    expect(payload.argCount).toBe(2);
    expect(payload).not.toHaveProperty("args");
    expect(typeof payload.startedAt).toBe("number");
  });

  it("execution-completed carries byte counts, not output bytes", async () => {
    const manager = makeManager(makeSpawn({ stdout: "hello", stderr: "world", exitCode: 0 }));
    const events = collect(manager);
    await manager.execute({ projectId: workspaceRoot, command: "ls", args: [] });
    const done = events.find((e) => e.kind === "execution-completed");
    expect(done).toBeDefined();
    const payload = done?.payload as Record<string, unknown>;
    expect(payload).not.toHaveProperty("stdout");
    expect(payload).not.toHaveProperty("stderr");
    expect(payload.stdoutByteLength).toBe(5);
    expect(payload.stderrByteLength).toBe(5);
    expect(payload.exitCode).toBe(0);
  });
});

describe("TerminalExecutionManager — subscribe lifecycle", () => {
  it("subscribe returns an unsubscribe that stops fan-out", async () => {
    const manager = makeManager(makeSpawn({ stdout: "ok" }));
    const received: TerminalEventEnvelope[] = [];
    const unsubscribe = manager.subscribe((event) => {
      received.push(event);
    });
    unsubscribe();
    await manager.execute({ projectId: workspaceRoot, command: "ls", args: [] });
    expect(received).toHaveLength(0);
  });

  it("a throwing subscriber does not break fan-out to others", async () => {
    const manager = makeManager(makeSpawn({ stdout: "ok" }));
    const ok: TerminalEventEnvelope[] = [];
    manager.subscribe(() => {
      throw new Error("boom");
    });
    manager.subscribe((event) => {
      ok.push(event);
    });
    await manager.execute({ projectId: workspaceRoot, command: "ls", args: [] });
    expect(ok.length).toBeGreaterThan(0);
  });
});

// Owner decision 2026-11-24: a terminal command may run for the command wall time (was 30 seconds).
describe("TerminalExecutionManager — command wall time", () => {
  it("arms the command's timer at the command wall time and honours a longer request up to it", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    const manager = makeManager(makeSpawn({ stdout: "ok\n", exitCode: 0 }));
    for (const timeoutMs of [undefined, 600_000, COMMAND_RUN_MAX_DURATION_MS * 2]) {
      const result = await manager.execute({
        projectId: workspaceRoot,
        command: "ls",
        args: [],
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      expect(result.timedOut).toBe(false);
    }
    const delays = timers.mock.calls.map((call) => call[1]);
    expect(delays.filter((delay) => delay === COMMAND_RUN_MAX_DURATION_MS)).toHaveLength(2);
    expect(delays).toContain(600_000);
    expect(delays).not.toContain(COMMAND_RUN_MAX_DURATION_MS * 2);
  });
});
