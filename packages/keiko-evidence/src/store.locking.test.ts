// GEN-PERF-PERSISTENCE-007 regression: the EvidenceStore.update critical section is synchronous, so
// a poll wait cannot yield the event loop. Rather than busy-wait (Atomics.wait) up to the 5s lock
// timeout on a lock that will never release on its own, acquireManifestLock now records the holder
// PID and reclaims without polling when that PID is not alive (a crashed writer, or a fresh/ownerless
// lock file) — so a fresh, non-stale, ownerless lock no longer blocks the loop for seconds.
//
// PRE-FIX: a freshly-created lock file (current mtime, no live owner) forces a 5s busy-wait and then
// throws (deadline exceeded). POST-FIX: it is reclaimed and the update succeeds.

import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeEvidenceStore } from "./store.js";

const dirs: string[] = [];
const STAGING_PATH = [".keiko", "manifest-lock-staging"] as const;

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "keiko-evidence-lock-"));
  dirs.push(dir);
  return dir;
}

// Pause the actual writer immediately before unlinking the stale canonical lock, then again
// inside its own update. The parent decides whether the first process proceeds or dies.
const REAPER_FIXTURE = String.raw`
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { join } from "node:path";
  const [module, dir, inspectReaders] = process.argv.slice(1);
  const { PathDeniedError, readWorkspaceFile } = await import("@oscharko-dev/keiko-workspace");
  const { createNodeEvidenceStore } = await import(module);
  const workspace = {
    root: dir, selectedRoot: dir, testFramework: "unknown",
    sourceDirs: [], testDirs: [], languages: [], ignoreLines: [],
  };
  const privateGuard = ".keiko/guards/.manifest-reclaim.sqlite";
  const store = createNodeEvidenceStore(dir);
  function inspectSameProcessReaders() {
    const path = fs.existsSync(join(dir, privateGuard)) ? privateGuard : ".manifest-reclaim.sqlite";
    if (store.get("run-1") !== "[1]" || store.list().join() !== "run-1") process.exit(3);
    try {
      readWorkspaceFile(workspace, path);
    } catch (error) {
      if (error instanceof PathDeniedError) return;
      throw error;
    }
    fs.writeSync(1, "guard-was-readable\n");
  }
  const lockPath = join(fs.realpathSync(dir), "run-1.lock");
  const rm = fs.rmSync;
  let reaping = true;
  function wait(phase) {
    fs.writeSync(1, phase + "\n");
    if (fs.readSync(0, Buffer.alloc(1)) !== 1) process.exit(2);
  }
  fs.rmSync = (path, ...args) => {
    if (reaping && path === lockPath) {
      reaping = false;
      if (inspectReaders === "inspect-readers") inspectSameProcessReaders();
      wait("reaping");
    }
    return rm(path, ...args);
  };
  syncBuiltinESMExports();
  store.update("run-1", (existing) => {
    wait("writing");
    return existing + "a";
  });
`;

// Keep the first writer alive but idle after its update. Clearing the fault is only an IPC action,
// and deliberately performs no other evidence operation in that process.
const IDLE_RELEASE_FIXTURE = String.raw`
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { join } from "node:path";
  const [module, dir, mode] = process.argv.slice(1);
  const { createNodeEvidenceStore } = await import(module);
  const lock = join(fs.realpathSync(dir), "run-1.lock");
  const rm = fs.rmSync;
  let unavailable = true;
  fs.rmSync = (path, ...args) => {
    if (path === lock && unavailable) throw Object.assign(new Error("synthetic EIO"), { code: "EIO" });
    return rm(path, ...args);
  };
  syncBuiltinESMExports();
  const store = createNodeEvidenceStore(dir);
  store.update("run-1", (existing) => existing + "a");
  fs.writeSync(1, "committed\n");
  if (mode === "exit") {
    const keepsTimer = process.getActiveResourcesInfo().includes("Timeout");
    fs.writeSync(1, keepsTimer ? "referenced-timer\n" : "no-referenced-timer\n");
  } else {
    process.stdin.once("data", () => {
      unavailable = false;
      fs.writeSync(1, "readable\n");
    });
    process.stdin.resume();
  }
`;

const EXIT_WITH_STAGED_LINK_FIXTURE = String.raw`
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const [module, dir] = process.argv.slice(1);
  const remove = fs.rmSync;
  fs.rmSync = (path, ...args) => {
    if (path.endsWith(".pidtmp"))
      throw Object.assign(new Error("synthetic staged path EBUSY"), { code: "EBUSY" });
    return remove(path, ...args);
  };
  syncBuiltinESMExports();
  const { createNodeEvidenceStore } = await import(module);
  const store = createNodeEvidenceStore(dir);
  store.update("run-1", (existing) => existing + "a");
  fs.writeSync(1, "committed\n");
`;

interface RunningLockFixture {
  readonly reach: (phase: string) => Promise<void>;
  readonly advance: () => void;
  readonly running: () => boolean;
  readonly exited: Promise<readonly [number | null, NodeJS.Signals | null]>;
  readonly stop: () => Promise<void>;
}

function startLockFixture(program: string, dir: string, option?: string): RunningLockFixture {
  const moduleUrl = new URL("../dist/store.js", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      program,
      moduleUrl,
      dir,
      ...(option === undefined ? [] : [option]),
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const phases = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = new Promise<readonly [number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.once("exit", (code, signal) => {
      resolve([code, signal]);
    });
    child.once("error", reject);
  });
  return {
    reach: async (phase): Promise<void> => {
      expect(await phases.next()).toEqual({ value: phase, done: false });
    },
    advance: (): void => {
      child.stdin.write("x");
    },
    running: (): boolean => child.exitCode === null && child.signalCode === null,
    exited,
    stop: async (): Promise<void> => {
      child.kill("SIGKILL");
      await exited;
      await phases.return?.();
    },
  };
}

function startReaper(dir: string, inspectReaders = false): RunningLockFixture {
  return startLockFixture(REAPER_FIXTURE, dir, inspectReaders ? "inspect-readers" : undefined);
}

function pastLockDeadline<T>(action: () => T): T {
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(5_000);
  try {
    return action();
  } finally {
    clock.mockRestore();
  }
}

type ReleaseFault = "stamp" | "unlink";

async function faultedRelease(dir: string): Promise<{
  readonly lockPath: string;
  readonly store: ReturnType<typeof createNodeEvidenceStore>;
  readonly reopen: () => ReturnType<typeof createNodeEvidenceStore>;
  readonly fail: (kind: ReleaseFault, times: number) => void;
  readonly attempted: () => number;
}> {
  const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const lockPath = join(actualFs.realpathSync(dir), "run-1.lock");
  let fault: ReleaseFault | undefined;
  let remaining = 0;
  let attempts = 0;
  const deny = (kind: ReleaseFault, path: unknown): void => {
    if (path !== lockPath || fault !== kind || remaining <= 0) return;
    remaining -= 1;
    attempts += 1;
    throw Object.assign(new Error(`synthetic EIO at ${lockPath}`), { code: "EIO" });
  };
  vi.resetModules();
  vi.doMock("node:fs", () => ({
    ...actualFs,
    default: actualFs,
    readFileSync: (...args: readonly unknown[]): ReturnType<typeof readFileSync> => {
      deny("stamp", args[0]);
      return (
        actualFs.readFileSync as (...values: readonly unknown[]) => ReturnType<typeof readFileSync>
      )(...args);
    },
    rmSync: (path: Parameters<typeof rmSync>[0], options?: Parameters<typeof rmSync>[1]): void => {
      deny("unlink", path);
      actualFs.rmSync(path, options);
    },
  }));
  const { createNodeEvidenceStore: createStore } = await import("./store.js");
  const reopen = (): ReturnType<typeof createStore> => createStore(dir);
  const store = reopen();
  store.put("run-1", "[1]");
  return {
    lockPath,
    store,
    reopen,
    attempted: (): number => attempts,
    fail: (kind, times): void => {
      fault = kind;
      remaining = times;
    },
  };
}

afterEach(() => {
  vi.doUnmock("node:fs");
  vi.resetModules();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("acquireManifestLock — non-blocking reclaim (GEN-PERF-PERSISTENCE-007)", () => {
  it("reclaims a fresh, ownerless lock instead of failing after the 5s timeout", () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");

    // A FRESH lock file (current mtime => NOT mtime-stale) with no PID inside — i.e. no live owner.
    const lockPath = join(dir, "run-1.lock");
    writeFileSync(lockPath, "");

    expect(store.update?.("run-1", (existing) => `${existing ?? "[]"},2`)).toMatch(/run-1\.json$/);

    expect(store.get("run-1")).toBe("[1],2");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reclaims a fresh lock whose recorded PID is not alive", () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");

    // A dead PID that is extremely unlikely to be live (max 32-bit pid range sentinel).
    const lockPath = join(dir, "run-1.lock");
    writeFileSync(lockPath, "2147483646\n");

    expect(store.update?.("run-1", (existing) => `${existing ?? "[]"},2`)).toMatch(/run-1\.json$/);
    expect(store.get("run-1")).toBe("[1],2");
    expect(readdirSync(dir).sort()).toEqual([".keiko", "run-1.json"]);
    expect(readdirSync(join(dir, ".keiko", "guards"))).toEqual([".manifest-reclaim.sqlite"]);
  });

  it("reports an unreadable lock without treating it as an abandoned owner", () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");
    mkdirSync(join(dir, "run-1.lock"));
    const update = vi.fn(() => "[2]");
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(5_000);
    try {
      expect(() => store.update?.("run-1", update)).toThrow(
        "evidence update lock owner could not be read",
      );
      expect(update).not.toHaveBeenCalled();
      expect(readdirSync(dir).sort()).toEqual([".keiko", "run-1.json", "run-1.lock"]);
      expect(store.get("run-1")).toBe("[1]");
    } finally {
      clock.mockRestore();
    }
  });

  it("returns a committed update when a transient owner-stamp read fails during release", async () => {
    const { fail, lockPath, store } = await faultedRelease(freshDir());

    expect(
      store.update?.("run-1", () => {
        fail("stamp", 1);
        return "[2]";
      }),
    ).toMatch(/run-1\.json$/u);
    expect(store.get("run-1")).toBe("[2]");
    expect(existsSync(lockPath)).toBe(false);
  });

  it.each(["stamp", "unlink"] as const)(
    "releases its exact completed generation on a later update after %s cleanup failed",
    async (kind) => {
      const fixture = await faultedRelease(freshDir());
      const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      try {
        expect(
          fixture.store.update?.("run-1", () => {
            fixture.fail(kind, Number.POSITIVE_INFINITY);
            return "[2]";
          }),
        ).toMatch(/run-1\.json$/u);
        expect(fixture.store.get("run-1")).toBe("[2]");
        expect(readFileSync(fixture.lockPath, "utf8").split("\n")[0]).toBe(String(process.pid));
        expect(warn).toHaveBeenCalledExactlyOnceWith("Evidence update lock cleanup is pending.", {
          code: "KEIKO_EVIDENCE_LOCK_RELEASE_PENDING",
        });

        fixture.fail(kind, 0);
        const reopened = fixture.reopen();
        pastLockDeadline(() =>
          reopened.update?.("run-1", (existing) => {
            expect(existing).toBe("[2]");
            return "[3]";
          }),
        );
        expect(reopened.get("run-1")).toBe("[3]");
        expect(existsSync(fixture.lockPath)).toBe(false);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("never removes a different live generation when retrying a completed release", async () => {
    const fixture = await faultedRelease(freshDir());
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      expect(
        fixture.store.update?.("run-1", () => {
          fixture.fail("stamp", Number.POSITIVE_INFINITY);
          return "[2]";
        }),
      ).toMatch(/run-1\.json$/u);
      const replacement = `${String(process.pid)}\nreplacement-generation\n`;
      rmSync(fixture.lockPath);
      writeFileSync(fixture.lockPath, replacement, { mode: 0o600 });
      fixture.fail("stamp", 0);
      await vi.advanceTimersByTimeAsync(50);
      expect(readFileSync(fixture.lockPath, "utf8")).toBe(replacement);
      vi.useRealTimers();
      const update = vi.fn(() => "[3]");
      expect(() => pastLockDeadline(() => fixture.reopen().update?.("run-1", update))).toThrow(
        /^evidence update lock is busy$/u,
      );
      expect(update).not.toHaveBeenCalled();
      expect(readFileSync(fixture.lockPath, "utf8")).toBe(replacement);
      expect(fixture.store.get("run-1")).toBe("[2]");
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it("releases the completed lock for a separate process while its owner stays idle", async () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");
    const lockPath = join(dir, "run-1.lock");
    const owner = startLockFixture(IDLE_RELEASE_FIXTURE, dir);
    try {
      await owner.reach("committed");
      expect(store.get("run-1")).toBe("[1]a");
      expect(existsSync(lockPath)).toBe(true);
      owner.advance();
      await owner.reach("readable");

      expect(store.update?.("run-1", (existing) => `${existing ?? "[]"}b`)).toMatch(
        /run-1\.json$/u,
      );
      expect(store.get("run-1")).toBe("[1]ab");
      expect(owner.running()).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      await owner.stop();
    }
  }, 12_000);

  it("does not keep the process alive for a pending release", async () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");
    const owner = startLockFixture(IDLE_RELEASE_FIXTURE, dir, "exit");
    try {
      await owner.reach("committed");
      await owner.reach("no-referenced-timer");
      expect(await owner.exited).toEqual([0, null]);
      expect(store.get("run-1")).toBe("[1]a");
    } finally {
      await owner.stop();
    }
  });

  it("bounds its idle retries and preserves exact local recovery through a persistent outage", async () => {
    const fixture = await faultedRelease(freshDir());
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      fixture.store.update?.("run-1", () => {
        fixture.fail("unlink", Number.POSITIVE_INFINITY);
        return "[2]";
      });
      const inlineAttempts = fixture.attempted();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fixture.attempted()).toBeGreaterThan(inlineAttempts);
      expect(vi.getTimerCount()).toBe(0);
      expect(warn).toHaveBeenCalledOnce();
      expect(fixture.store.get("run-1")).toBe("[2]");
      expect(existsSync(fixture.lockPath)).toBe(true);

      fixture.fail("unlink", 0);
      fixture.reopen().update?.("run-1", (existing) => {
        expect(existing).toBe("[2]");
        return "[3]";
      });
      expect(existsSync(fixture.lockPath)).toBe(false);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it("preserves a precommit failure while keeping the completed lock release recoverable", async () => {
    const fixture = await faultedRelease(freshDir());
    const failure = new Error("synthetic transform refusal");
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {
      throw new Error("synthetic warning channel failure");
    });
    try {
      expect(() =>
        fixture.store.update?.("run-1", () => {
          fixture.fail("stamp", Number.POSITIVE_INFINITY);
          throw failure;
        }),
      ).toThrow(failure);
      expect(warn).toHaveBeenCalledExactlyOnceWith("Evidence update lock cleanup is pending.", {
        code: "KEIKO_EVIDENCE_LOCK_RELEASE_PENDING",
      });
      expect(fixture.store.get("run-1")).toBe("[1]");
      expect(existsSync(fixture.lockPath)).toBe(true);
      fixture.fail("stamp", 0);
      pastLockDeadline(() => fixture.reopen().update?.("run-1", () => "[3]"));
      expect(fixture.store.get("run-1")).toBe("[3]");
      expect(existsSync(fixture.lockPath)).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("stamps the acquiring process PID into the lock during the critical section", () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");

    let pidInsideCriticalSection: string | undefined;
    store.update?.("run-1", (existing) => {
      // The lock is held while this callback runs — read its stamped owner.
      pidInsideCriticalSection = readFileSync(join(dir, "run-1.lock"), "utf8");
      return `${existing ?? "[]"},2`;
    });

    expect(pidInsideCriticalSection?.split("\n")).toEqual([
      String(process.pid),
      expect.stringMatching(/^[a-f0-9-]{36}$/u),
      "",
    ]);
    // Lock removed after release.
    expect(existsSync(join(dir, "run-1.lock"))).toBe(false);
  });
});

// KEIKO-0119 / KEIKO-1029: the fast reclaim above reads "lock file present but carrying no live
// owner" as "abandoned". A lock created empty and stamped afterwards is indistinguishable from
// that state for as long as the stamp is outstanding, so a concurrent acquirer can delete a lock
// its live owner is still forming and both processes enter the critical section. The window is
// closed by never publishing an unstamped lock, and by releasing only the file we still own.
describe("acquireManifestLock — mutual exclusion across processes", () => {
  it.each([
    { name: "live foreign owner", pid: process.pid + 1, code: undefined },
    { name: "live same-process owner", pid: process.pid, code: undefined },
    { name: "owner whose liveness cannot be checked", pid: process.pid + 1, code: "EIO" },
  ])("keeps an aged lock held by a $name", ({ pid, code }) => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");
    const lockPath = join(dir, "run-1.lock");
    const now = Date.now();
    const old = new Date(now - 10_000);
    const stamp = `${String(pid)}\n`;
    writeFileSync(lockPath, stamp);
    utimesSync(lockPath, old, old);
    const update = vi.fn(() => "[2]");
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      if (code !== undefined) throw Object.assign(new Error("liveness check failed"), { code });
      return true;
    });
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(5_000);
    try {
      expect(() => store.update?.("run-1", update)).toThrow(/^evidence update lock is busy$/u);
      expect(update).not.toHaveBeenCalled();
      expect(store.get("run-1")).toBe("[1]");
      expect(readFileSync(lockPath, "utf8")).toBe(stamp);
    } finally {
      kill.mockRestore();
      clock.mockRestore();
    }
  });

  it("leaves a replacement lock alone when another process reclaims the observed owner", () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");
    const lockPath = join(dir, "run-1.lock");
    const retired = 2147483646;
    const replacement = `${String(process.pid + 1)}\nreplacement-owner\n`;
    writeFileSync(lockPath, `${String(retired)}\n`);
    const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(5_000);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid !== retired) return true;
      // The first liveness probe saw the abandoned generation. Another reaper wins before
      // this contender can remove it and leaves a new writer holding the canonical lock.
      rmSync(lockPath);
      writeFileSync(lockPath, replacement);
      store.put("run-1", "[2]");
      throw Object.assign(new Error("retired owner"), { code: "ESRCH" });
    });
    const update = vi.fn(() => "[3]");
    try {
      expect(() => store.update?.("run-1", update)).toThrow(/^evidence update lock is busy$/u);
      expect(update).not.toHaveBeenCalled();
      expect(store.get("run-1")).toBe("[2]");
      expect(readFileSync(lockPath, "utf8")).toBe(replacement);
    } finally {
      kill.mockRestore();
      clock.mockRestore();
    }
  });

  it("reclaims the same abandoned owner after its reaper process dies", async () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    const lockPath = join(dir, "run-1.lock");
    const stamp = "2147483646\n";
    store.put("run-1", "[1]");
    writeFileSync(lockPath, stamp);
    const reaper = startReaper(dir);
    try {
      await reaper.reach("reaping");
      await reaper.stop();
      expect(readFileSync(lockPath, "utf8")).toBe(stamp);
      pastLockDeadline(() => store.update?.("run-1", (existing) => `${existing ?? "[]"}b`));
      expect(store.get("run-1")).toBe("[1]b");
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      await reaper.stop();
    }
  });

  it.each(["nonempty", "hardlinked", "journal"] as const)(
    "preserves the manifest when the recovery guard is %s",
    (kind) => {
      const dir = freshDir();
      const store = createNodeEvidenceStore(dir);
      store.put("run-1", "[1]");
      const lockPath = join(dir, "run-1.lock");
      const stamp = "2147483646\n";
      writeFileSync(lockPath, stamp);
      const guardRoot = join(dir, ".keiko", "guards");
      mkdirSync(guardRoot, { recursive: true, mode: 0o700 });
      const guard = join(guardRoot, ".manifest-reclaim.sqlite");
      const other = join(dir, ".kept");
      if (kind === "hardlinked") {
        writeFileSync(other, "", { mode: 0o600 });
        linkSync(other, guard);
      } else {
        writeFileSync(kind === "journal" ? `${guard}-journal` : guard, "fixture", { mode: 0o600 });
      }
      const append = vi.fn(() => "[2]");
      expect(() => store.update?.("run-1", append)).toThrow(
        /^evidence update lock recovery is unavailable$/u,
      );
      expect(append).not.toHaveBeenCalled();
      expect(readFileSync(lockPath, "utf8")).toBe(stamp);
      expect(store.get("run-1")).toBe("[1]");
      if (kind === "hardlinked") expect(readFileSync(other, "utf8")).toBe("");
    },
  );

  it("keeps readers from releasing recovery and excludes another writer through replacement", async () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    const lockPath = join(dir, "run-1.lock");
    const stamp = "2147483646\n";
    store.put("run-1", "[1]");
    writeFileSync(lockPath, stamp);
    const reaper = startReaper(dir, true);
    const append = vi.fn((existing: string | undefined) => `${existing ?? "[]"}b`);
    try {
      await reaper.reach("reaping");
      expect(() => pastLockDeadline(() => store.update?.("run-1", append))).toThrow(
        /^evidence update lock is busy$/u,
      );
      expect(readFileSync(lockPath, "utf8")).toBe(stamp);
      reaper.advance();
      await reaper.reach("writing");
      expect(() => pastLockDeadline(() => store.update?.("run-1", append))).toThrow(
        /^evidence update lock is busy$/u,
      );
      expect(append).not.toHaveBeenCalled();
      reaper.advance();
      expect(await reaper.exited).toEqual([0, null]);
      store.update?.("run-1", append);
      expect(store.get("run-1")).toBe("[1]ab");
    } finally {
      await reaper.stop();
    }
  });

  it("writes the owner stamp before the lock is observable at its canonical path", async () => {
    // The window is entirely inside one synchronous acquisition, so it cannot be observed from
    // another task. Observe it at the stamp itself instead: when the owner PID is written, the
    // canonical lock path must not exist yet. Creating the lock first and stamping it afterwards
    // — the shape this pins against — makes that assertion false.
    const dir = freshDir();
    const lockPath = join(dir, "run-1.lock");
    const pidLine = `${String(process.pid)}\n`;
    const lockExistedAtStamp: boolean[] = [];

    vi.resetModules();
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.doMock("node:fs", () => ({
      ...actualFs,
      default: actualFs,
      writeSync: (...args: readonly unknown[]): number => {
        if (typeof args[1] === "string" && args[1].startsWith(pidLine))
          lockExistedAtStamp.push(actualFs.existsSync(lockPath));
        return (actualFs.writeSync as (...forwarded: readonly unknown[]) => number)(...args);
      },
    }));
    const { createNodeEvidenceStore: createStore } = await import("./store.js");

    const store = createStore(dir);
    store.put("run-1", "[1]");
    store.update?.("run-1", (existing) => `${existing ?? "[]"},2`);

    expect(lockExistedAtStamp).toEqual([false]);
    expect(store.get("run-1")).toBe("[1],2");
    expect(existsSync(lockPath)).toBe(false);
    // Neither temporary stamp nor reclaim marker remains after a completed update.
    expect(readdirSync(dir).sort()).toEqual([".keiko", "run-1.json"]);
    expect(readdirSync(join(dir, ...STAGING_PATH))).toEqual([]);
  });

  it.each(["new lock", "dead owner"])(
    "keeps the published lock after a staged cleanup fault (%s)",
    async (priorLock) => {
      const dir = freshDir();
      const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
      const lockPath = join(actualFs.realpathSync(dir), "run-1.lock");
      let publishedStage: Parameters<typeof linkSync>[0] | undefined;
      let cleanupFailed = false;
      vi.resetModules();
      vi.doMock("node:fs", () => ({
        ...actualFs,
        default: actualFs,
        linkSync: (...args: Parameters<typeof linkSync>): void => {
          actualFs.linkSync(...args);
          if (args[1] === lockPath) publishedStage = args[0];
        },
        rmSync: (
          path: Parameters<typeof rmSync>[0],
          options?: Parameters<typeof rmSync>[1],
        ): void => {
          if (path === publishedStage && !cleanupFailed) {
            cleanupFailed = true;
            throw Object.assign(new Error("synthetic staged path EBUSY"), { code: "EBUSY" });
          }
          actualFs.rmSync(path, options);
        },
      }));
      const { createNodeEvidenceStore: createStore } = await import("./store.js");
      const store = createStore(dir);
      store.put("run-1", "[1]");
      if (priorLock === "dead owner") writeFileSync(lockPath, "2147483646\n");

      expect(store.update?.("run-1", (existing) => `${existing ?? "[]"}a`)).toMatch(
        /run-1\.json$/u,
      );
      expect(cleanupFailed).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
      expect(readdirSync(join(dir, ...STAGING_PATH))).toEqual([]);

      createStore(dir).update?.("run-1", (existing) => `${existing ?? "[]"}b`);
      expect(store.get("run-1")).toBe("[1]ab");
    },
  );

  it("reclaims a previous process's staged link without touching unrelated files", async () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");
    const writer = startLockFixture(EXIT_WITH_STAGED_LINK_FIXTURE, dir);
    try {
      await writer.reach("committed");
      expect(await writer.exited).toEqual([0, null]);
      const staging = join(dir, ...STAGING_PATH);
      expect(readdirSync(staging)).toHaveLength(1);
      const other = join(staging, ".55555555-5555-4555-8555-555555555555.pidtmp");
      writeFileSync(other, "unrelated");
      store.update?.("run-2", () => "[2]");
      expect(store.get("run-1")).toBe("[1]a");
      expect(store.get("run-2")).toBe("[2]");
      expect(readdirSync(staging)).toEqual([other.split(/[\\/]/u).at(-1)]);
      expect(readFileSync(other, "utf8")).toBe("unrelated");
    } finally {
      await writer.stop();
    }
  });

  it("continues bounded staging recovery beyond retained entries", () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    const staging = join(dir, ...STAGING_PATH);
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    for (let index = 0; index <= 8; index += 1) {
      const suffix = String(index).padStart(12, "0");
      writeFileSync(join(staging, `.00000000-0000-4000-8000-${suffix}.pidtmp`), "unconfirmed");
    }
    const scan = opendirSync(staging, { bufferSize: 8 });
    let name: string | undefined;
    try {
      for (let entry = scan.readSync(); entry !== null; entry = scan.readSync()) name = entry.name;
    } finally {
      scan.closeSync();
    }
    if (name === undefined) throw new Error("Missing staging fixture");
    const nonce = name.slice(1, -".pidtmp".length);
    const abandoned = join(staging, name);
    writeFileSync(abandoned, `2147483646\n${nonce}\n`);

    store.update?.("run-1", () => "[1]");
    expect(existsSync(abandoned)).toBe(true);
    store.update?.("run-2", () => "[2]");
    expect(existsSync(abandoned)).toBe(false);
    expect(readdirSync(staging)).toHaveLength(8);
  });

  it("waits for a new update to admit a staging directory replaced during idle recovery", () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    const staging = join(dir, ...STAGING_PATH);
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    for (let index = 0; index < 8; index += 1) {
      const suffix = String(index).padStart(12, "0");
      writeFileSync(join(staging, `.00000000-0000-4000-8000-${suffix}.pidtmp`), "unconfirmed");
    }

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      store.update?.("run-1", () => "[1]");
      expect(vi.getTimerCount()).toBe(1);
      renameSync(staging, join(dir, ".keiko", "retained-staging"));
      mkdirSync(staging, { mode: 0o700 });
      const nonce = "ffffffff-ffff-4fff-8fff-ffffffffffff";
      const moved = join(staging, `.${nonce}.pidtmp`);
      writeFileSync(moved, `2147483646\n${nonce}\n`);

      vi.advanceTimersByTime(25);
      expect(existsSync(moved)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      store.update?.("run-2", () => "[2]");
      expect(existsSync(moved)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["new lock", "dead owner"])(
    "reclaims its settled staging link on a later update after idle retries expire (%s)",
    async (priorLock) => {
      const dir = freshDir();
      const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
      const lockPath = join(actualFs.realpathSync(dir), "run-1.lock");
      let failedStage: Parameters<typeof linkSync>[0] | undefined;
      let unavailable = true;
      vi.resetModules();
      vi.doMock("node:fs", () => ({
        ...actualFs,
        default: actualFs,
        linkSync: (...args: Parameters<typeof linkSync>): void => {
          actualFs.linkSync(...args);
          if (args[1] === lockPath && unavailable) failedStage = args[0];
        },
        rmSync: (
          path: Parameters<typeof rmSync>[0],
          options?: Parameters<typeof rmSync>[1],
        ): void => {
          if (unavailable && path === failedStage)
            throw Object.assign(new Error("synthetic staged path EBUSY"), { code: "EBUSY" });
          actualFs.rmSync(path, options);
        },
      }));
      const { createNodeEvidenceStore: createStore } = await import("./store.js");
      const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const store = createStore(dir);
        store.put("run-1", "[1]");
        if (priorLock === "dead owner") writeFileSync(lockPath, "2147483646\n");
        store.update?.("run-1", (existing) => `${existing ?? "[]"}a`);
        vi.advanceTimersByTime(5_100);
        expect(vi.getTimerCount()).toBe(0);
        if (failedStage === undefined) throw new Error("Missing failed staging path");
        expect(existsSync(failedStage)).toBe(true);
        expect(store.get("run-1")).toBe("[1]a");
        unavailable = false;
        const reopened = createStore(dir);
        reopened.update?.("run-2", () => "[2]");
        expect(reopened.get("run-1")).toBe("[1]a");
        expect(reopened.get("run-2")).toBe("[2]");
        expect(existsSync(failedStage)).toBe(false);
      } finally {
        vi.useRealTimers();
        warn.mockRestore();
      }
    },
  );

  it("wraps a staging failure as EvidenceWriteError and leaves no temp file behind", async () => {
    // Staging the owner stamp can fail for reasons unrelated to contention (disk full, EACCES, a
    // transient fs fault). That throw must not escape the evidence boundary raw: a Node fs error
    // carries the absolute evidence path in its message (CWE-209), and the half-created .pidtmp
    // must still be cleaned up.
    const dir = freshDir();

    vi.resetModules();
    const actualFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.doMock("node:fs", () => ({
      ...actualFs,
      default: actualFs,
      fsyncSync: (): void => {
        throw Object.assign(new Error(`ENOSPC: no space left on device, fsync '${dir}/x.pidtmp'`), {
          code: "ENOSPC",
        });
      },
    }));
    const { createNodeEvidenceStore: createStore } = await import("./store.js");
    const { EvidenceWriteError } = await import("./errors.js");

    const store = createStore(dir);
    expect(() => {
      store.update?.("run-1", (existing) => `${existing ?? "[]"},2`);
    }).toThrow(EvidenceWriteError);
    expect(readdirSync(join(dir, ...STAGING_PATH))).toEqual([]);
  });

  it("does not remove a lock that another process reclaimed and now holds", () => {
    const dir = freshDir();
    const store = createNodeEvidenceStore(dir);
    store.put("run-1", "[1]");
    const lockPath = join(dir, "run-1.lock");

    store.update?.("run-1", (existing) => {
      // Simulate a concurrent process reclaiming this lock (as stale or ownerless) and taking
      // ownership: same path, different file. Releasing by path alone would drop that holder out
      // of its own critical section.
      rmSync(lockPath, { force: true });
      writeFileSync(lockPath, "2147483646\n");
      return `${existing ?? "[]"},2`;
    });

    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8").trim()).toBe("2147483646");
  });
});
