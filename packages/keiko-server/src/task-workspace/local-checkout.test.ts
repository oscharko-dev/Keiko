import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { isClientDiagnosticIngestRequest } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { WorkspaceLifecycleEvidenceRecord } from "./evidence.js";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  statSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { leaveAbandonedGitLock } from "@oscharko-dev/keiko-workspace/testing";
import { runNativeWorkspaceWrite } from "../coding-runtime/nativeWriteGate.js";
import { createInMemoryUiStore } from "../store/index.js";
import { readProductionWorkspaceHead } from "../coding-runtime/productionWorkspaceHeadReader.js";
import {
  productionWorkspaceMatches,
  resolveProductionRuntimeContext,
} from "../coding-runtime/productionRuntimeWorkspaceAuthority.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { guardedWorkspaceLifecycle } from "../workspace-write-guard.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { runMigrations } from "../store/schema.js";
import { buildActiveWorkspacePointerStoreOverDatabase } from "./active-store.js";
import { readLocalCheckoutBinding, withLocalCheckout } from "./local-checkout.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "./store.js";
import type { WorkspaceLifecycleService } from "./types.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: vi.fn(actual.execFile), execFileSync: vi.fn(actual.execFileSync) };
});

let root: string;
let db: DatabaseSync;
let lifecycleEvidence: string[];

function capturingEvidenceStore(): EvidenceStore {
  return {
    put: (id, json): string => {
      lifecycleEvidence.push(json);
      return id;
    },
    list: (): readonly string[] => [],
    get: (): undefined => undefined,
    delete: (): void => undefined,
  };
}

function git(...args: readonly string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

async function withFailingFeatureSwitch(
  interrupt: (switchBranch: () => void) => never,
  exercise: () => void,
): Promise<void> {
  const { execFileSync: runGit } =
    await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const mock = vi.mocked(execFileSync);
  mock.mockImplementation((...args) => {
    const [, command] = args;
    if (Array.isArray(command) && command.includes("switch") && command.at(-1) === "feature") {
      interrupt(() => {
        runGit(...args);
      });
    }
    return runGit(...args);
  });
  try {
    exercise();
  } finally {
    mock.mockImplementation(runGit);
  }
}

function fixture(
  activityLog?: ServerLogSink,
  registeredRoot = root,
  now: () => number = Date.now,
  evidenceStore: EvidenceStore = capturingEvidenceStore(),
  instances = buildWorkspaceInstanceStoreOverDatabase(db),
  pointer = buildActiveWorkspacePointerStoreOverDatabase(db),
): ReturnType<typeof withLocalCheckout> {
  const uiStore = createInMemoryUiStore();
  uiStore.createProject(registeredRoot, "local-checkout-fixture");
  const managed = {
    list: (): readonly [] => [],
    listAll: (): readonly [] => [],
    getActive: (): undefined => undefined,
    // The managed service holds no worktree pointer in this fixture.
    activeRepositoryRoot: (): undefined => undefined,
    clearActive: (): void => {
      pointer.clear();
    },
  } as unknown as WorkspaceLifecycleService;
  return withLocalCheckout(managed, pointer, uiStore, instances, {
    activityLog,
    evidenceStore,
    redactString: (value): string => value,
    now,
  });
}

beforeEach(() => {
  // Counted calls and one-time answers belong to one test. Without this, a test that counts Git
  // starts passes or fails by the order in which the file runs.
  vi.mocked(execFile).mockReset();
  vi.mocked(execFileSync).mockReset();
  lifecycleEvidence = [];
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko local checkout-")));
  db = new DatabaseSync(":memory:");
  runMigrations(db);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Keiko Test");
  git("config", "core.autocrlf", "false");
  git("config", "commit.gpgsign", "false");
  git("config", "tag.gpgsign", "false");
  writeFileSync(join(root, "README.md"), "fixture\n");
  git("add", "README.md");
  git("commit", "-qm", "fixture");
  git("branch", "feature");
});

afterEach(() => {
  db.close();
  rmSync(`${root}-hook-marker`, { force: true });
  rmSync(root, { recursive: true, force: true });
  rmSync(`${root}-old-git`, { recursive: true, force: true });
});

describe("local checkout selection", () => {
  it("refuses a registered checkout that became a data folder before switching branches", () => {
    const service = fixture();
    vi.stubEnv("KEIKO_STATE_DIR", root);
    try {
      expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow(
        expect.objectContaining({ code: "UNSAFE_PATH" }),
      );
      expect(service.getActive()).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(git("branch", "--show-current")).toBe("main");
  });

  it("binds Git's native top-level path spelling and preserves correlated lifecycle evidence", () => {
    const gitRoot = git("rev-parse", "--show-toplevel");
    const registeredIdentity = statSync(root);
    const gitIdentity = statSync(gitRoot);
    expect(gitIdentity.dev).toBe(registeredIdentity.dev);
    expect(gitIdentity.ino).toBe(registeredIdentity.ino);
    if (process.platform === "win32") {
      expect(gitRoot).toContain("/");
      expect(gitRoot).not.toBe(root);
    }
    const log = createBufferedServerLogSink();
    const service = fixture(log);
    const selected = service.selectLocal({
      root,
      branch: "main",
      requestedBy: "test",
      correlationId: "windows-path-binding",
    });
    expect(selected.binding.activeRoot).toBe(root);
    expect(service.getActive()?.instance.workspaceId).toBe(selected.instance.workspaceId);
    const line = log.events.find((event) => event.extra?.outcome === "activated");
    expect(line).toMatchObject({
      op: "task-workspace.lifecycle",
      correlationId: "windows-path-binding",
      extra: { operation: "activate", outcome: "activated" },
    });
    expectActivityLogProof("task-workspace.lifecycle.line", formatActivityLogProofLine(line ?? {}));
    expect(JSON.stringify(line)).not.toContain(root);
  });

  it("switches the branch although a crashed Keiko left its lock on the index", () => {
    leaveAbandonedGitLock(join(root, ".git", "index.lock"));
    fixture().selectLocal({ root, branch: "feature", requestedBy: "test" });
    expect(git("branch", "--show-current")).toBe("feature");
  });

  it("still rejects a registered subdirectory rather than binding its parent repository", () => {
    const nested = join(root, "nested");
    mkdirSync(nested);
    const service = fixture(undefined, nested);
    expect(() =>
      service.selectLocal({ root: nested, branch: "main", requestedBy: "test" }),
    ).toThrow("The local checkout is unavailable.");
    expect(service.getActive()).toBeUndefined();
    expect(git("branch", "--show-current")).toBe("main");
  });

  it("records a body-free diagnostic when checkout admission cannot read the Git binding", () => {
    const sink = createBufferedServerLogSink();
    const correlationId = "req-unreadable-local-binding";
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      expect(
        readLocalCheckoutBinding(join(root, "missing-checkout"), correlationId),
      ).toBeUndefined();
    } finally {
      resetServerLogger();
    }

    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]).toMatchObject({
      op: "task-workspace.lifecycle",
      correlationId,
      extra: { operation: "verify-head", failureKind: "REPOSITORY_UNREACHABLE" },
    });
    expect(JSON.stringify(sink.events)).not.toContain(root);
    expect(JSON.stringify(sink.events)).not.toContain("missing-checkout");
  });

  it("binds a checkout registered under another spelling of the same directory (#4404)", () => {
    // The route always passes the native real path; Windows keeps the spelling a person typed or a
    // dialog returned (drive-letter case, 8.3 short names, a mapped drive, a junction). A symbolic
    // link is the portable stand-in: the registration and the real path name one directory.
    const alias = `${root}-alias`;
    symlinkSync(root, alias, "junction");
    const other = realpathSync(mkdtempSync(join(tmpdir(), "keiko other checkout-")));
    try {
      const service = fixture(undefined, alias);
      const selected = service.selectLocal({ root, branch: "main", requestedBy: "test" });
      expect(selected.binding.activeRoot).toBe(root);
      expect(service.getActive()?.instance.workspaceId).toBe(selected.instance.workspaceId);

      expect(() =>
        fixture(undefined, other).selectLocal({ root, branch: "main", requestedBy: "test" }),
      ).toThrow("Select a registered repository.");
    } finally {
      rmSync(alias, { force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("still requires the registered root itself to be canonical", () => {
    const noncanonical = `${root}${sep}.`;
    const service = fixture(undefined, noncanonical);
    expect(() =>
      service.selectLocal({ root: noncanonical, branch: "main", requestedBy: "test" }),
    ).toThrow("Select a registered repository.");
    expect(service.getActive()).toBeUndefined();
  });

  it("produces a Local trust identity accepted by the diagnostic ingest contract", () => {
    const { instance } = fixture().selectLocal({ root, branch: "main", requestedBy: "test" });
    expect(
      isClientDiagnosticIngestRequest({
        message: "coding workbench repository trust bound",
        clientTs: "2026-09-27T12:30:00.000Z",
        workspaceTrustBinding: {
          repositoryId: instance.repositoryId,
          workspaceId: instance.workspaceId,
        },
      }),
    ).toBe(true);
  });

  it("reports a new binding when the checkout is selected on another branch, not on the same", () => {
    const service = fixture();
    let changes = 0;
    service.onBindingChange(() => {
      changes += 1;
    });
    service.selectLocal({ root, branch: "main", requestedBy: "test" });
    expect(changes).toBe(1);
    service.selectLocal({ root, branch: "main", requestedBy: "test" });
    expect(changes).toBe(1);
    const switched = service.selectLocal({ root, branch: "feature", requestedBy: "test" });
    expect(switched.instance.taskBranch).toBe("feature");
    expect(changes).toBe(2);
    service.selectLocal({ root, branch: "feature", requestedBy: "test" });
    expect(changes).toBe(2);
  });

  it("switches the real checkout and restores a durable active binding", () => {
    const service = fixture();
    const selected = service.selectLocal({ root, branch: "feature", requestedBy: "test" });
    expect(git("branch", "--show-current")).toBe("feature");
    expect(selected.binding.activeRoot).toBe(root);
    expect(selected.instance.executionLocation).toBe("local");
    expect(selected.instance.taskBranch).toBe("feature");
    expect(service.getActive()?.instance.workspaceId).toBe(selected.instance.workspaceId);
    expect(service.list(root)).toEqual([]);
    expect(service.listAll()).toEqual([]);
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe("fixture\n");
  });

  it("refuses to switch the checkout while a runtime revert write runs, and switches once it ended", async () => {
    const selectLocal = guardedWorkspaceLifecycle(fixture(), () => ({})).selectLocal;
    if (selectLocal === undefined) throw new Error("Missing guarded Local selection");
    let enter: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const native = runNativeWorkspaceWrite(root, async () => {
      enter();
      await released;
    });
    await entered;

    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      expect(() =>
        selectLocal({
          root,
          branch: "feature",
          requestedBy: "test",
          correlationId: "req-switch-busy-0001",
        }),
      ).toThrow(/still writing these files/u);
    } finally {
      resetServerLogger();
    }
    expect(
      sink.events.filter((event) => event.op === "coding-runtime.revert.refused"),
    ).toMatchObject([
      {
        correlationId: "req-switch-busy-0001",
        extra: { operation: "write", reason: "write-gate-busy" },
      },
    ]);
    expect(git("branch", "--show-current")).toBe("main");
    release();
    await native;

    // Positive control: the same switch succeeds once no runtime write runs.
    selectLocal({ root, branch: "feature", requestedBy: "test" });
    expect(git("branch", "--show-current")).toBe("feature");
  });

  it("switches a large dirty checkout without terminating Git between index and HEAD updates", () => {
    for (let index = 0; index < 400; index += 1) {
      writeFileSync(join(root, `tracked-file-${String(index).padStart(4, "0")}.txt`), "base\n");
    }
    git("add", ".");
    git("commit", "-qm", "large tracked tree");
    git("branch", "-f", "feature");
    git("switch", "feature");
    writeFileSync(join(root, "feature-only.txt"), "feature\n");
    git("add", "feature-only.txt");
    git("commit", "-qm", "feature tree");
    git("switch", "main");
    for (let index = 0; index < 400; index += 1) {
      writeFileSync(join(root, `tracked-file-${String(index).padStart(4, "0")}.txt`), "edited\n");
    }

    const selected = fixture().selectLocal({ root, branch: "feature", requestedBy: "test" });
    expect(git("symbolic-ref", "HEAD")).toBe("refs/heads/feature");
    expect(git("diff", "--cached", "--name-only")).toBe("");
    expect(selected.instance.taskBranch).toBe("feature");
    expect(readFileSync(join(root, "tracked-file-0000.txt"), "utf8")).toBe("edited\n");
  });

  it("accepts a branch sharing its name with a tag", () => {
    git("tag", "feature", "main");
    const service = fixture();
    const selected = service.selectLocal({ root, branch: "feature", requestedBy: "test" });
    expect(git("symbolic-ref", "HEAD")).toBe("refs/heads/feature");
    expect(service.getActive()?.instance.workspaceId).toBe(selected.instance.workspaceId);
  });

  it.each(["feature+test", "feature@version", "topic/änderung", "feature=next"])(
    "accepts the Git-valid branch name %s",
    (branch) => {
      git("branch", branch);
      const service = fixture();
      const selected = service.selectLocal({ root, branch, requestedBy: "test" });
      expect(git("symbolic-ref", "HEAD")).toBe(`refs/heads/${branch}`);
      expect(service.getActive()?.instance.workspaceId).toBe(selected.instance.workspaceId);
    },
  );

  it("validates the active local binding without spawning Git on the request path", () => {
    const service = fixture();
    service.selectLocal({ root, branch: "main", requestedBy: "test" });
    vi.mocked(execFileSync).mockClear();
    expect(service.getActive()?.instance.taskBranch).toBe("main");
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("starts every Git child hidden so Windows opens no console window per call", () => {
    const service = fixture();
    vi.mocked(execFileSync).mockClear();
    service.selectLocal({ root, branch: "feature", requestedBy: "test" });
    const keikoGitCalls = vi
      .mocked(execFileSync)
      .mock.calls.filter(
        ([, args]) => Array.isArray(args) && args.includes("core.fsmonitor=false"),
      );
    expect(keikoGitCalls.length).toBeGreaterThan(0);
    for (const call of keikoGitCalls) {
      expect(call[2]).toMatchObject({ windowsHide: true });
    }
  });

  it("keeps request correlation after an uncorrelated background invalidation", () => {
    const log = createBufferedServerLogSink();
    const service = fixture(log);
    service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("switch", "feature");
    expect(service.getActive()).toBeUndefined();
    expect(service.getActive("corr-after-background")).toBeUndefined();
    expect(service.getActive("corr-after-background")).toBeUndefined();
    const correlated = log.events.filter(
      (event) => event.correlationId === "corr-after-background",
    );
    expect(correlated).toHaveLength(1);
    expect(correlated[0]).toMatchObject({
      op: "task-workspace.lifecycle",
      extra: { failureKind: "POINTER_DRIFT", outcome: "retry-required" },
    });
    expectActivityLogProof(
      "task-workspace.lifecycle.line",
      formatActivityLogProofLine(correlated[0] ?? {}),
    );
  });

  it("invalidates a local binding when Git switches branches outside the Workbench", () => {
    const activityLog = createBufferedServerLogSink();
    const service = fixture(activityLog);
    service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("switch", "feature");

    expect(service.getActive("corr-local-drift")).toBeUndefined();
    expect(service.getActive("corr-local-drift")).toBeUndefined();
    const refusals = activityLog.events.filter(
      (event) =>
        event.op === "task-workspace.lifecycle" && event.extra?.outcome === "retry-required",
    );
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({
      correlationId: "corr-local-drift",
      extra: { operation: "activate", failureKind: "POINTER_DRIFT" },
    });
  });

  // #4667: a clear or a removal decides from the stored pointer. A drifted Local binding re-proves as
  // nothing active, yet it is still stored and comes back when the branch does, so it must be seen.
  it("still names a drifted Local binding and its repository from the stored pointer", () => {
    const service = fixture();
    const selected = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("switch", "feature");

    expect(service.getActive()).toBeUndefined();
    expect(service.activeWorkspaceId()).toBe(selected.binding.workspaceId);
    expect(service.activeRepositoryRoot()).toBe(root);

    service.clearActive();
    git("switch", "main");
    expect(service.getActive()).toBeUndefined();
    expect(service.activeWorkspaceId()).toBeUndefined();
    expect(service.activeRepositoryRoot()).toBeUndefined();
  });

  it("selects a checkout whose Git answers slower than five seconds", async () => {
    const { execFileSync: runGit } =
      await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const service = fixture();
    const slowestAnswerMs = 6_000;
    const mock = vi.mocked(execFileSync);
    mock.mockImplementation((...args) => {
      const limit = args[2]?.timeout ?? 0;
      if (limit > 0 && limit < slowestAnswerMs)
        throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
      return runGit(...args);
    });
    try {
      service.selectLocal({ root, branch: "feature", requestedBy: "test" });
      expect(git("branch", "--show-current")).toBe("feature");
    } finally {
      mock.mockImplementation(runGit);
    }
  });

  it("waits for the first Git start without blocking and leaves Git's own errors to the selection", async () => {
    const service = fixture();
    const blocking = vi.mocked(execFileSync);
    blocking.mockClear();
    await expect(service.prepareLocalSelection?.(root)).resolves.toBeUndefined();
    const plainFolder = mkdtempSync(join(tmpdir(), "keiko plain folder-"));
    try {
      await expect(service.prepareLocalSelection?.(plainFolder)).resolves.toBeUndefined();
    } finally {
      rmSync(plainFolder, { recursive: true, force: true });
    }
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
    expect(blocking).not.toHaveBeenCalled();
  });

  it("refuses a Git that never answers and names the timeout as its cause", async () => {
    const killed = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGKILL" });
    vi.mocked(execFile).mockImplementationOnce(((...args: readonly unknown[]) => {
      const options = args[2] as { readonly timeout?: number };
      expect(options.timeout).toBeGreaterThan(0);
      (args[3] as (error: Error) => void)(killed);
    }) as unknown as typeof execFile);
    await expect(fixture().prepareLocalSelection?.(root)).rejects.toMatchObject({
      code: "REPOSITORY_UNREACHABLE",
      message: "Git did not answer in time.",
      cause: { name: "GitTimeoutError", cause: killed },
    });
  });

  it("logs a selection whose Git read expired as a timeout", async () => {
    const { execFileSync: runGit } =
      await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const activityLog = createBufferedServerLogSink();
    const service = fixture(activityLog);
    const mock = vi.mocked(execFileSync);
    mock.mockImplementation(() => {
      throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" });
    });
    try {
      expect(() =>
        service.selectLocal({
          root,
          branch: "main",
          requestedBy: "test",
          correlationId: "slow-git",
        }),
      ).toThrow(expect.objectContaining({ code: "REPOSITORY_UNREACHABLE" }) as Error);
    } finally {
      mock.mockImplementation(runGit);
    }
    const failure = activityLog.events.find((event) => event.correlationId === "slow-git");
    expect(failure).toMatchObject({
      op: "task-workspace.lifecycle",
      errorKind: "unavailable",
      extra: { failureKind: "REPOSITORY_UNREACHABLE", causeChain: ["GitTimeoutError", "Error"] },
    });
  });

  it("deduplicates a missing checkout while retaining the first correlated failure", () => {
    const activityLog = createBufferedServerLogSink();
    const service = fixture(activityLog);
    service.selectLocal({ root, branch: "main", requestedBy: "test" });
    rmSync(root, { recursive: true, force: true });
    for (let index = 0; index < 3; index += 1) expect(service.getActive()).toBeUndefined();
    for (let index = 0; index < 3; index += 1)
      expect(service.getActive("missing-checkout")).toBeUndefined();
    const failures = activityLog.events.filter(
      (event) => event.extra?.failureKind === "REPOSITORY_UNREACHABLE",
    );
    expect(failures).toHaveLength(2);
    expect(failures[1]).toMatchObject({ correlationId: "missing-checkout" });
    expect(failures[1]?.extra?.causeChain).toBeDefined();
    expectActivityLogProof(
      "task-workspace.lifecycle.line",
      formatActivityLogProofLine(failures[1] ?? {}),
    );
  });

  it("logs a successful local selection under the request correlation", () => {
    const activityLog = createBufferedServerLogSink();
    const service = fixture(activityLog);
    service.selectLocal({
      root,
      branch: "feature",
      requestedBy: "test",
      correlationId: "corr-local-selection",
    });

    const activated = activityLog.events.find(
      (event) => event.op === "task-workspace.lifecycle" && event.extra?.outcome === "activated",
    );
    expect(activated).toMatchObject({
      correlationId: "corr-local-selection",
      extra: { operation: "activate", outcome: "activated" },
    });
  });

  it("restores a persisted Local workspace through the ordinary active-workspace action", async () => {
    const service = fixture();
    const selected = service.selectLocal({ root, branch: "feature", requestedBy: "test" });
    service.clearActive();
    expect(service.getActive()).toBeUndefined();

    const restored = await service.setActive({
      workspaceId: selected.instance.workspaceId,
      requestedBy: "history",
      acquireLock: false,
    });
    expect(restored.instance.workspaceId).toBe(selected.instance.workspaceId);
    expect(restored.binding.activeRoot).toBe(root);
    expect(service.getActive()?.instance.taskBranch).toBe("feature");
  });

  it("refuses to reselect a persisted Local ID once the checkout's Git directory was replaced (#4271)", () => {
    const activityLog = createBufferedServerLogSink();
    const service = fixture(activityLog);
    const selected = service.selectLocal({ root, branch: "feature", requestedBy: "test" });
    service.clearActive();
    // A re-clone under the same registered path: the old Git directory moves aside (its inode stays
    // allocated) and a new repository with the same branch names takes its place.
    renameSync(join(root, ".git"), `${root}-old-git`);
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Keiko Test");
    git("config", "commit.gpgsign", "false");
    git("add", "README.md");
    git("commit", "-qm", "replacement");
    git("branch", "feature");
    expect(service.selectable?.(selected.instance.workspaceId)).toBe(true);

    expect(() =>
      service.setActive({
        workspaceId: selected.instance.workspaceId,
        requestedBy: "history",
        acquireLock: false,
        correlationId: "corr-stale-local",
      }),
    ).toThrow(expect.objectContaining({ code: "WORKSPACE_NOT_FOUND" }));
    expect(git("branch", "--show-current")).toBe("main");
    expect(service.getActive()).toBeUndefined();
    expect(activityLog.events.at(-1)).toMatchObject({
      op: "task-workspace.lifecycle",
      correlationId: "corr-stale-local",
      errorKind: "unavailable",
      extra: { operation: "activate" },
    });
  });

  it("verifies a registered linked checkout against its owning repository", () => {
    const linkedRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-linked-checkout-")));
    try {
      git("worktree", "add", "-q", "-b", "linked", linkedRoot);
      const service = fixture(undefined, linkedRoot);

      const selected = service.selectLocal({
        root: linkedRoot,
        branch: "linked",
        requestedBy: "test",
      });
      expect(selected.binding.activeRoot).toBe(linkedRoot);
      expect(selected.instance.lastVerifiedHead).toBe(git("rev-parse", "linked"));
      expect(service.getActive()?.instance.workspaceId).toBe(selected.instance.workspaceId);
      const runtime = {
        workspaceLifecycle: service,
        managedTaskWorkspaceRoot: root,
        deploymentCeiling: "governed-assist" as const,
        readWorkspaceHead: readProductionWorkspaceHead,
      };
      const context = resolveProductionRuntimeContext(runtime, {
        runId: "run-local-linked",
        requestId: "request-local-linked",
        taskIntent: "Read the project",
        requestedMode: "governed-assist",
        workspaceId: selected.instance.workspaceId,
        workspaceRoot: linkedRoot,
        serverPrincipal: "test",
      });
      expect(productionWorkspaceMatches(runtime, context)).toBe(true);
    } finally {
      git("worktree", "remove", "--force", linkedRoot);
      rmSync(linkedRoot, { recursive: true, force: true });
    }
  });

  // #4068 W7: the active pointer names the path the human selected. Once Git moves the linked
  // checkout, that path must refuse instead of following Git's metadata to the new location; the
  // new location binds only when the human registers and selects it, under a new identity.
  describe("a moved linked checkout", () => {
    let scratch: string;
    let linkedRoot: string;

    beforeEach(() => {
      scratch = realpathSync(mkdtempSync(join(tmpdir(), "keiko-linked-move-")));
      linkedRoot = join(scratch, "linked wt ä");
      git("worktree", "add", "-q", "-b", "linked", linkedRoot);
    });

    afterEach(() => {
      git("worktree", "prune");
      rmSync(scratch, { recursive: true, force: true });
    });

    function selectAt(path: string): ReturnType<ReturnType<typeof fixture>["selectLocal"]> {
      return fixture(undefined, path).selectLocal({
        root: path,
        branch: "linked",
        requestedBy: "test",
      });
    }

    it("refuses the selected path after `git worktree move` and binds the new path anew", () => {
      const service = fixture(undefined, linkedRoot);
      const selected = service.selectLocal({
        root: linkedRoot,
        branch: "linked",
        requestedBy: "t",
      });
      const moved = join(scratch, "moved wt ö");

      git("worktree", "move", linkedRoot, moved);

      expect(service.getActive()).toBeUndefined();
      const rebound = selectAt(moved);
      expect(rebound.binding.activeRoot).toBe(moved);
      expect(rebound.instance.workspaceId).not.toBe(selected.instance.workspaceId);
    });

    it("refuses the selected path after a folder rename, before and after `git worktree repair`", () => {
      const service = fixture(undefined, linkedRoot);
      service.selectLocal({ root: linkedRoot, branch: "linked", requestedBy: "t" });
      const renamed = join(scratch, "renamed wt ü");

      renameSync(linkedRoot, renamed);
      expect(service.getActive()).toBeUndefined();

      git("worktree", "repair", renamed);
      expect(service.getActive()).toBeUndefined();
      expect(selectAt(renamed).binding.activeRoot).toBe(renamed);
    });
  });

  it("rejects unknown branches without changing HEAD or the active pointer", () => {
    const service = fixture();
    const original = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    expect(() => service.selectLocal({ root, branch: "missing", requestedBy: "test" })).toThrow();
    expect(git("branch", "--show-current")).toBe("main");
    expect(service.getActive()?.instance.workspaceId).toBe(original.instance.workspaceId);
  });

  it.each([
    [
      "peer selection deletion",
      `CREATE TRIGGER refuse_peer_selection_delete
       BEFORE DELETE ON task_workspace_slot_pointer
       WHEN OLD.slot = 2
       BEGIN SELECT RAISE(ABORT, 'fixture peer selection deletion failed'); END`,
    ],
    [
      "transaction commit",
      `CREATE TABLE deferred_peer_effect (
         workspace_id TEXT REFERENCES task_workspace_instances(workspace_id)
         DEFERRABLE INITIALLY DEFERRED
       );
       CREATE TRIGGER refuse_peer_selection_commit
       AFTER DELETE ON task_workspace_slot_pointer
       WHEN OLD.slot = 2
       BEGIN INSERT INTO deferred_peer_effect VALUES ('missing-rollback-workspace'); END`,
    ],
  ])("rolls back the Local selection when %s fails", (_phase, trigger) => {
    git("switch", "feature");
    writeFileSync(join(root, "README.md"), "feature content\n");
    git("add", "README.md");
    git("commit", "-qm", "feature content");
    git("switch", "main");
    const instances = buildWorkspaceInstanceStoreOverDatabase(db);
    const primary = buildActiveWorkspacePointerStoreOverDatabase(db);
    const selecting = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
    const peer = buildActiveWorkspacePointerStoreOverDatabase(db, 2);
    const service = fixture(
      undefined,
      root,
      Date.now,
      capturingEvidenceStore(),
      instances,
      selecting,
    );
    const { pointer } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    const { workspaceId, setAt: atIso } = pointer;
    primary.set({ workspaceId, atIso, setBy: "primary" });
    peer.set({ workspaceId, atIso, setBy: "peer" });
    const pointers = [primary, selecting, peer];
    const before = pointers.map((current) => current.get());
    const beforeInstance = instances.getById(workspaceId);
    const changed = vi.fn();
    for (const current of pointers) current.onBindingChange(changed);
    const head = git("rev-parse", "HEAD");
    db.exec(trigger);

    expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow();
    expect(git("branch", "--show-current")).toBe("main");
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe("fixture\n");
    expect(instances.getById(workspaceId)).toEqual(beforeInstance);
    expect(pointers.map((current) => current.get())).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
  });

  it("rejects a conflicting branch switch and keeps local changes", () => {
    const service = fixture();
    git("switch", "feature");
    writeFileSync(join(root, "README.md"), "feature\n");
    git("add", "README.md");
    git("commit", "-qm", "feature content");
    git("switch", "main");
    service.selectLocal({ root, branch: "main", requestedBy: "test" });
    writeFileSync(join(root, "README.md"), "uncommitted\n");
    expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow();
    expect(git("branch", "--show-current")).toBe("main");
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe("uncommitted\n");
  });

  it("restores the checkout if Git reports a failure after switching branches", async () => {
    git("switch", "feature");
    writeFileSync(join(root, "README.md"), "feature content\n");
    git("add", "README.md");
    git("commit", "-qm", "feature content");
    const featureHead = git("rev-parse", "HEAD");
    git("switch", "main");
    const originalHead = git("rev-parse", "HEAD");
    const service = fixture();
    const { pointer } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    const instances = buildWorkspaceInstanceStoreOverDatabase(db);
    const original = instances.getById(pointer.workspaceId);
    const changedHead = vi.fn();

    await withFailingFeatureSwitch(
      (switchBranch) => {
        switchBranch();
        changedHead(git("rev-parse", "HEAD"));
        throw new Error("fixture switch failed after changing HEAD");
      },
      () => {
        expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow(
          expect.objectContaining({ code: "BRANCH_CONFLICT" }),
        );
      },
    );

    expect(changedHead).toHaveBeenCalledExactlyOnceWith(featureHead);
    expect(git("branch", "--show-current")).toBe("main");
    expect(git("rev-parse", "HEAD")).toBe(originalHead);
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe("fixture\n");
    expect(instances.getById(pointer.workspaceId)).toEqual(original);
    expect(service.getActive()?.pointer).toEqual(pointer);
  });

  it("reports checkout drift if a failed switch changes the index before HEAD", async () => {
    const service = fixture();
    const { pointer } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    const originalHead = git("rev-parse", "HEAD");
    const originalChanges = "uncommitted local content\n";
    writeFileSync(join(root, "README.md"), originalChanges);

    await withFailingFeatureSwitch(
      () => {
        writeFileSync(join(root, "partial.txt"), "partially applied change\n");
        git("add", "partial.txt");
        throw new Error("fixture switch failed before changing HEAD");
      },
      () => {
        expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow(
          expect.objectContaining({ code: "POINTER_DRIFT" }),
        );
      },
    );

    expect(git("branch", "--show-current")).toBe("main");
    expect(git("rev-parse", "HEAD")).toBe(originalHead);
    expect(git("diff", "--cached", "--name-only")).toBe("partial.txt");
    expect(readFileSync(join(root, "README.md"), "utf8")).toBe(originalChanges);
    expect(buildActiveWorkspacePointerStoreOverDatabase(db).get()?.workspaceId).toBe(
      pointer.workspaceId,
    );
  });

  it("keeps ignored local files when the selected branch tracks the same path", () => {
    git("switch", "feature");
    writeFileSync(join(root, "local.txt"), "tracked content\n");
    git("add", "local.txt");
    git("commit", "-qm", "track local path");
    git("switch", "main");
    writeFileSync(join(root, ".gitignore"), "local.txt\n");
    writeFileSync(join(root, "local.txt"), "ignored local content\n");
    const service = fixture();
    service.selectLocal({ root, branch: "main", requestedBy: "test" });

    expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow();
    expect(git("branch", "--show-current")).toBe("main");
    expect(readFileSync(join(root, "local.txt"), "utf8")).toBe("ignored local content\n");
  });

  it("refuses a partial target tree before switching or replacing the active binding", () => {
    const service = fixture();
    const active = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("switch", "feature");
    writeFileSync(join(root, "feature.txt"), "must be present\n");
    git("add", "feature.txt");
    git("commit", "-qm", "add feature file");
    const blob = git("rev-parse", "feature:feature.txt");
    git("switch", "main");
    git("config", "remote.origin.promisor", "true");
    rmSync(join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

    expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow(
      "unavailable Git objects",
    );
    expect(git("branch", "--show-current")).toBe("main");
    expect(service.getActive()?.instance.workspaceId).toBe(active.instance.workspaceId);
  });

  it("inspects the branch rather than a same-named complete tag", () => {
    const service = fixture();
    git("switch", "feature");
    writeFileSync(join(root, "feature.txt"), "branch-only file\n");
    git("add", "feature.txt");
    git("commit", "-qm", "feature tree");
    const blob = git("rev-parse", "refs/heads/feature:feature.txt");
    git("switch", "main");
    git("tag", "feature", "main");
    git("config", "remote.origin.promisor", "true");
    rmSync(join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

    expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow(
      "unavailable Git objects",
    );
    expect(git("branch", "--show-current")).toBe("main");
  });

  it("classifies an inventory failure with elapsed time and a body-free trace", () => {
    const activityLog = createBufferedServerLogSink();
    const service = fixture(activityLog);
    git("switch", "feature");
    writeFileSync(join(root, "feature.txt"), "feature tree\n");
    git("add", "feature.txt");
    git("commit", "-qm", "feature tree");
    const tree = git("rev-parse", "refs/heads/feature^{tree}");
    git("switch", "main");
    rmSync(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));

    expect(() =>
      service.selectLocal({
        root,
        branch: "feature",
        requestedBy: "test",
        correlationId: "corr-inventory",
      }),
    ).toThrow("could not be inspected");
    expect(git("branch", "--show-current")).toBe("main");
    const line = activityLog.events.find((event) => event.op === "task-workspace.lifecycle");
    expect(line).toMatchObject({
      correlationId: "corr-inventory",
      errorKind: "unavailable",
      extra: {
        operation: "activate",
        failureKind: "REPOSITORY_UNREACHABLE",
        outcome: "retry-required",
      },
    });
    expect(line?.durationMs).toBeGreaterThanOrEqual(0);
    expect(line?.extra?.causeChain).toBeDefined();
    expectActivityLogProof("task-workspace.lifecycle.line", formatActivityLogProofLine(line ?? {}));
  });

  it.skipIf(process.platform === "win32")(
    "does not execute a repository post-checkout hook",
    () => {
      const marker = `${root}-hook-marker`;
      const hook = join(root, ".git", "hooks", "post-checkout");
      writeFileSync(hook, `#!/bin/sh\nprintf reached > '${marker}'\n`);
      chmodSync(hook, 0o755);
      const service = fixture();
      service.selectLocal({ root, branch: "feature", requestedBy: "test" });
      expect(() => readFileSync(marker, "utf8")).toThrow();
    },
  );

  it("refuses branch switching when checkout filters could execute", () => {
    git("config", "filter.unsafe.smudge", "echo unsafe");
    const service = fixture();
    expect(() => service.selectLocal({ root, branch: "feature", requestedBy: "test" })).toThrow();
    expect(git("branch", "--show-current")).toBe("main");
  });

  it("recovers a detached checkout by selecting an existing local branch", () => {
    git("checkout", "--detach", "-q");
    const service = fixture();
    const selected = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    expect(git("branch", "--show-current")).toBe("main");
    expect(selected.instance.taskBranch).toBe("main");
  });
});

describe("Local selection lifecycle evidence", () => {
  it("records reactivation from the persisted state without leaking branch names", () => {
    const service = fixture();
    service.selectLocal({ root, branch: "main", requestedBy: "operator" });
    service.selectLocal({ root, branch: "feature", requestedBy: "operator" });
    expect(lifecycleEvidence).toHaveLength(2);
    expect(JSON.parse(lifecycleEvidence[1] ?? "null")).toMatchObject({
      outcome: "activated",
      event: { fromState: "active", toState: "active" },
    });
    expect(lifecycleEvidence.join("")).not.toContain("feature");
  });

  it("reports evidence persistence failure while preserving the successful checkout", () => {
    const sink = createBufferedServerLogSink();
    const service = fixture(sink, root, Date.now, {
      ...capturingEvidenceStore(),
      put: (): never => {
        throw new Error("evidence unavailable");
      },
    });
    const selected = service.selectLocal({
      root,
      branch: "feature",
      requestedBy: "operator",
      correlationId: "evidence-failed",
    });
    expect(service.getActive()?.instance.workspaceId).toBe(selected.instance.workspaceId);
    expect(git("branch", "--show-current")).toBe("feature");
    expect(
      sink.events.find((event) => event.extra?.evidencePersistence === "failed"),
    ).toMatchObject({ correlationId: "evidence-failed" });
    expect(sink.events.find((event) => event.extra?.outcome === "activated")).toMatchObject({
      correlationId: "evidence-failed",
    });
  });

  it("attributes a rejected branch selection to the existing checkout and previous state", () => {
    const service = fixture();
    const active = service.selectLocal({ root, branch: "main", requestedBy: "operator" });
    expect(() =>
      service.selectLocal({ root, branch: "missing", requestedBy: "operator" }),
    ).toThrow();
    expect(JSON.parse(lifecycleEvidence[1] ?? "null")).toMatchObject({
      outcome: "blocked",
      event: { workspaceId: active.instance.workspaceId, fromState: "active" },
    });
    expect(service.getActive()?.binding).toEqual(active.binding);
  });

  it.each(["activated", "blocked"] as const)(
    "pairs %s logs and durable evidence with measured duration",
    (outcome) => {
      const sink = createBufferedServerLogSink();
      const now = vi.fn().mockReturnValueOnce(1_800_000_000_000).mockReturnValue(1_800_000_000_125);
      const service = fixture(sink, root, now);
      const request = {
        root,
        branch: outcome === "activated" ? "feature" : "missing",
        requestedBy: "operator",
        correlationId: "local-evidence-regression",
      };
      if (outcome === "activated") service.selectLocal(request);
      else expect(() => service.selectLocal(request)).toThrow();
      expect(lifecycleEvidence).toHaveLength(1);
      const record = JSON.parse(lifecycleEvidence[0] ?? "null") as WorkspaceLifecycleEvidenceRecord;
      expect(record).toMatchObject({
        kind: "task-workspace-lifecycle",
        operation: "activate",
        outcome,
        durationMs: 125,
        worktreeCount: 0,
        event: {
          correlationId: request.correlationId,
          type: outcome === "activated" ? "activated" : "transition-rejected",
        },
      });
      const line = sink.events.find((event) => event.extra?.outcome === outcome);
      expect(line).toMatchObject({
        op: "task-workspace.lifecycle",
        correlationId: request.correlationId,
        durationMs: 125,
        extra: {
          operation: "activate",
          outcome,
          workspaceId: record.event.workspaceId,
        },
      });
      expect(line?.extra?.baseBranchDigest).toEqual(expect.any(String));
      expectActivityLogProof(
        "task-workspace.lifecycle.line",
        formatActivityLogProofLine(line ?? {}),
      );
      expect(lifecycleEvidence.join("")).not.toContain(root);
      expect(lifecycleEvidence.join("")).not.toContain(request.branch);
    },
  );
});

// #3907 (owner decision 2026-10-31): the checkout a run stands on can be moved onto a task branch
// by Keiko's own governed `keiko_git_branch`, without touching the run's immutable envelope.
describe("a governed task branch in a local checkout (#3907)", () => {
  it("admits only a Local checkout standing on its own base branch", () => {
    const service = fixture();
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    expect(service.admitTaskBranch(instance.workspaceId)).toBe("admitted");
    expect(service.admitTaskBranch("local:unknown")).toBe("not-local-checkout");
    expect(service.admitTaskBranch("managed-workspace")).toBe("not-local-checkout");
  });

  it("refuses a checkout with executable Git filters, as a branch switch always has", () => {
    const service = fixture();
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("config", "filter.keiko.clean", "cat");
    expect(service.admitTaskBranch(instance.workspaceId)).toBe("executable-filters");
  });

  it.each(["switched", "old branch deleted", "detached"] as const)(
    "keeps the checkout unchanged when History opens after an external %s",
    async (change) => {
      const service = fixture();
      const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
      if (change === "detached") git("switch", "--detach", "feature");
      else git("switch", "feature");
      if (change === "old branch deleted") git("branch", "-d", "main");
      const expected = git("branch", "--show-current");
      expect(service.getActive()).toBeUndefined();
      await expect(async () =>
        service.setActive({
          workspaceId: instance.workspaceId,
          requestedBy: "test",
          acquireLock: false,
          preserveCheckout: true,
        }),
      ).rejects.toMatchObject({ code: "PLACE_CHOICE_REQUIRED" });
      expect(git("branch", "--show-current")).toBe(expected);
      expect(service.getBoundWorkspace?.(instance.workspaceId)).toBeUndefined();
    },
  );

  it("adopts the branch Keiko created: the task branch moves, the base branch stays", () => {
    const service = fixture();
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("switch", "-c", "task/x");
    const adopted = service.adoptTaskBranch({
      workspaceId: instance.workspaceId,
      branch: "task/x",
      baseBranch: "main",
    });
    expect(adopted.instance).toMatchObject({
      workspaceId: instance.workspaceId,
      taskId: instance.taskId,
      taskBranch: "task/x",
      baseBranch: "main",
    });
    expect(service.getActive()?.instance.taskBranch).toBe("task/x");
    // A run that is already on its own task branch is not admitted for another.
    expect(service.admitTaskBranch(instance.workspaceId)).toBe("not-on-base");
  });

  it("re-proves and adopts the run's checkout after the Workbench selection is cleared", () => {
    const service = fixture();
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    service.clearActive();
    expect(service.getActive()).toBeUndefined();
    expect(service.getBoundWorkspace?.(instance.workspaceId)?.binding.activeRoot).toBe(root);
    git("switch", "-c", "task/x");
    expect(service.getBoundWorkspace?.(instance.workspaceId)).toBeUndefined();
    expect(
      service.adoptTaskBranch({
        workspaceId: instance.workspaceId,
        branch: "task/x",
        baseBranch: "main",
      }).instance.taskBranch,
    ).toBe("task/x");
    expect(service.getActive()).toBeUndefined();
  });

  it("keeps the base branch when the task's branch is selected again", async () => {
    const service = fixture();
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("switch", "-c", "task/x");
    service.adoptTaskBranch({
      workspaceId: instance.workspaceId,
      branch: "task/x",
      baseBranch: "main",
    });
    // The ordinary re-selection (a restore from history, a new run) must not make the base the head.
    const restored = await service.setActive({
      workspaceId: instance.workspaceId,
      requestedBy: "history",
      acquireLock: false,
    });
    expect(restored.instance).toMatchObject({ taskBranch: "task/x", baseBranch: "main" });
    const reselected = service.selectLocal({ root, branch: "task/x", requestedBy: "test" });
    expect(reselected.instance).toMatchObject({ taskBranch: "task/x", baseBranch: "main" });
    // Selecting another branch is a new task: base and head are that branch again.
    const other = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    expect(other.instance).toMatchObject({ taskBranch: "main", baseBranch: "main" });
  });

  it.each([
    ["a checkout that is not on the named branch", "task/x", "main", false],
    ["a base branch the instance does not have", "task/x", "feature", true],
    ["the base branch as the new branch", "main", "main", false],
  ] as const)("fails closed for %s", (_label, branch, baseBranch, switched) => {
    const service = fixture();
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    if (switched) git("switch", "-c", branch);
    expect(() =>
      service.adoptTaskBranch({ workspaceId: instance.workspaceId, branch, baseBranch }),
    ).toThrow();
    // Nothing was adopted: the record still says `main`, so a checkout that moved no longer binds.
    expect(service.getActive()?.instance.taskBranch).toBe(switched ? undefined : "main");
  });

  // #4170 review: an adoption whose binding cannot be verified afterwards leaves the record on
  // its base branch, so the rolled-back run can ask for its task branch again.
  it("restores the instance when the adopted checkout cannot be re-proven", () => {
    const instances = buildWorkspaceInstanceStoreOverDatabase(db);
    const service = fixture(undefined, root, Date.now, capturingEvidenceStore(), instances);
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("switch", "-c", "task/x");
    const getById = instances.getById.bind(instances);
    vi.spyOn(instances, "getById").mockImplementationOnce(getById).mockReturnValueOnce(undefined);
    expect(() =>
      service.adoptTaskBranch({
        workspaceId: instance.workspaceId,
        branch: "task/x",
        baseBranch: "main",
      }),
    ).toThrow(expect.objectContaining({ code: "POINTER_DRIFT" }));
    git("switch", "main");
    expect(service.admitTaskBranch(instance.workspaceId)).toBe("admitted");
  });

  it("restores the instance and rethrows when reading the adopted checkout fails", () => {
    const uiStore = createInMemoryUiStore();
    uiStore.createProject(root, "local-checkout-fixture");
    const instances = buildWorkspaceInstanceStoreOverDatabase(db);
    const pointer = buildActiveWorkspacePointerStoreOverDatabase(db);
    const failure = new Error("bound-read-failed");
    const managed = {
      list: (): readonly [] => [],
      listAll: (): readonly [] => [],
      getActive: (): undefined => undefined,
      clearActive: (): void => {
        pointer.clear();
      },
    } as unknown as WorkspaceLifecycleService;
    const service = withLocalCheckout(managed, pointer, uiStore, instances, {
      evidenceStore: capturingEvidenceStore(),
      redactString: (value): string => value,
      now: Date.now,
    });
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    git("switch", "-c", "task/x");
    const getById = instances.getById.bind(instances);
    vi.spyOn(instances, "getById")
      .mockImplementationOnce(getById)
      .mockImplementationOnce(() => {
        throw failure;
      });
    expect(() =>
      service.adoptTaskBranch({
        workspaceId: instance.workspaceId,
        branch: "task/x",
        baseBranch: "main",
      }),
    ).toThrow(failure);
    git("switch", "main");
    expect(service.admitTaskBranch(instance.workspaceId)).toBe("admitted");
  });

  it("refuses to adopt a branch in an unknown workspace", () => {
    const service = fixture();
    expect(() =>
      service.adoptTaskBranch({
        workspaceId: "local:unknown",
        branch: "task/x",
        baseBranch: "main",
      }),
    ).toThrow();
  });

  it("keeps the run's authority only through the record Keiko made for that run", () => {
    const service = fixture();
    const { instance } = service.selectLocal({ root, branch: "main", requestedBy: "test" });
    const runtime = (
      governedTaskBranch?: Parameters<typeof productionWorkspaceMatches>[0]["governedTaskBranch"],
    ): Parameters<typeof productionWorkspaceMatches>[0] => ({
      workspaceLifecycle: service,
      managedTaskWorkspaceRoot: root,
      deploymentCeiling: "autonomous-delivery",
      readWorkspaceHead: readProductionWorkspaceHead,
      ...(governedTaskBranch === undefined ? {} : { governedTaskBranch }),
    });
    const context = resolveProductionRuntimeContext(runtime(), {
      runId: "run-branch",
      requestId: "request-branch",
      taskIntent: "Change the project",
      requestedMode: "autonomous-delivery",
      workspaceId: instance.workspaceId,
      workspaceRoot: root,
      serverPrincipal: "test",
    });
    expect(productionWorkspaceMatches(runtime(), context)).toBe(true);

    git("switch", "-c", "task/x");
    service.adoptTaskBranch({
      workspaceId: instance.workspaceId,
      branch: "task/x",
      baseBranch: "main",
    });
    // The envelope names `main`; without Keiko's own record the run no longer matches its workspace.
    expect(productionWorkspaceMatches(runtime(), context)).toBe(false);
    const record = {
      runId: "run-branch",
      taskBranch: "task/x",
      baseBranch: "main",
      headSha: git("rev-parse", "HEAD"),
      workspaceDigest: createHash("sha256").update(root, "utf8").digest("hex"),
    };
    expect(
      productionWorkspaceMatches(
        runtime(() => record),
        context,
      ),
    ).toBe(true);
    // The record belongs to one run, one workspace, one branch and the base the run started from.
    expect(
      productionWorkspaceMatches(
        runtime(() => ({ ...record, runId: "another-run" })),
        context,
      ),
    ).toBe(false);
    expect(
      productionWorkspaceMatches(
        runtime(() => ({ ...record, workspaceDigest: "0".repeat(64) })),
        context,
      ),
    ).toBe(false);
    expect(
      productionWorkspaceMatches(
        runtime(() => ({ ...record, taskBranch: "task/y" })),
        context,
      ),
    ).toBe(false);
    expect(
      productionWorkspaceMatches(
        runtime(() => ({ ...record, baseBranch: "feature" })),
        context,
      ),
    ).toBe(false);
    // Once a record exists, the envelope's own branch never matches again: a checkout somebody
    // switched back to `main` is not the branch Keiko moved the run to.
    git("switch", "main");
    expect(service.getActive()).toBeUndefined();
    expect(
      productionWorkspaceMatches(
        runtime(() => record),
        context,
      ),
    ).toBe(false);
  });
});
