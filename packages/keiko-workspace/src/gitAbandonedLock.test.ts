import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  openSignedGitLock,
  releaseAbandonedGitLocks,
  type GitLockSystem,
} from "./gitAbandonedLock.js";
import { repointSymbolicHead, withGitIndexTransaction } from "./gitIndexTransaction.js";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-abandoned-lock-")));
  execFileSync("git", ["init", "-q", "-b", "main", root]);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const CRASHED = 4001;
const system = (overrides: Partial<GitLockSystem> = {}): GitLockSystem => ({
  machine: "a".repeat(64),
  pid: 5002,
  uptimeSeconds: () => 10_000,
  processExists: () => false,
  ...overrides,
});
const inGit = (name: string): string => join(root, ".git", name);

function leaveLock(name: string, holder: Partial<GitLockSystem> = {}): string {
  const path = inGit(name);
  mkdirSync(dirname(path), { recursive: true });
  closeSync(openSignedGitLock(path, system({ pid: CRASHED, ...holder })));
  return path;
}

describe("a lock a crashed Keiko left", () => {
  it("is released for the index, HEAD, the current branch and a named branch", () => {
    const left = [
      "index.lock",
      "HEAD.lock",
      "refs/heads/main.lock",
      "refs/heads/feature/new.lock",
    ].map((name) => leaveLock(name));

    expect(releaseAbandonedGitLocks(root, { system: system(), branches: ["feature/new"] })).toBe(4);
    expect(left.filter((path) => existsSync(path))).toEqual([]);
    expect(existsSync(inGit("index.lock.keiko.lock"))).toBe(false);
  });

  it("lets Git write again once the process that signed it is gone", () => {
    const path = inGit("index.lock");
    closeSync(openSignedGitLock(path));
    // The real signature of this machine, with the id of a process that really ended.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(` ${String(process.pid)} `, ` ${String(gone)} `),
    );
    writeFileSync(join(root, "a.txt"), "a\n");
    const add = (): number | null => spawnSync("git", ["add", "a.txt"], { cwd: root }).status;
    expect(add()).toBe(128);

    expect(releaseAbandonedGitLocks(root)).toBe(1);
    expect(add()).toBe(0);
  });

  it("is released after a restart although another process has its id now", () => {
    leaveLock("index.lock", { uptimeSeconds: () => 90_000 });
    const alive = system({ processExists: () => true });
    expect(releaseAbandonedGitLocks(root, { system: alive })).toBe(1);
  });
});

describe("a lock that is not proved abandoned stays", () => {
  const kept = (holder: Partial<GitLockSystem>, now: Partial<GitLockSystem> = {}): void => {
    const path = leaveLock("index.lock", holder);
    expect(releaseAbandonedGitLocks(root, { system: system(now) })).toBe(0);
    expect(existsSync(path)).toBe(true);
  };

  it("while its process lives", () => {
    kept({}, { processExists: (pid) => pid === CRASHED });
  });
  it("while this very process holds it", () => {
    kept({ pid: 5002 });
  });
  it("when another machine or process namespace signed it", () => {
    kept({ machine: "b".repeat(64) });
  });
  it("when the uptime only wavered", () => {
    kept({ uptimeSeconds: () => 10_030 }, { processExists: () => true });
  });

  it.each([
    ["an empty lock, as Git and an older Keiko create it", ""],
    ["a lock that already holds Git's new index", "DIRC\0\0\0\u0002"],
    ["a signature with something behind it", `keiko-git-lock 1 ${"a".repeat(64)} 4001 9\nx`],
    ["an oversized file", `keiko-git-lock 1 ${"a".repeat(64)} 4001 9\n`.padEnd(400, "x")],
  ])("%s", (_name, content) => {
    writeFileSync(inGit("index.lock"), content);
    expect(releaseAbandonedGitLocks(root, { system: system() })).toBe(0);
    expect(readFileSync(inGit("index.lock"), "latin1")).toBe(content);
  });

  it("while another Keiko is releasing it", () => {
    const path = leaveLock("index.lock");
    writeFileSync(`${path}.keiko.lock`, "");
    expect(releaseAbandonedGitLocks(root, { system: system() })).toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it("when a new holder took it between the proof and the removal", () => {
    const path = leaveLock("index.lock");
    let asked = 0;
    const racing = system({
      processExists: () => {
        asked += 1;
        if (asked === 1) {
          rmSync(path);
          writeFileSync(path, "");
        }
        return false;
      },
    });
    expect(releaseAbandonedGitLocks(root, { system: racing })).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("");
  });

  it("outside the branch directory, whatever a branch name says", () => {
    leaveLock("escape.lock");
    expect(releaseAbandonedGitLocks(root, { system: system(), branches: ["../../escape"] })).toBe(
      0,
    );
  });

  it("in a folder without Git", () => {
    rmSync(inGit(""), { recursive: true, force: true });
    expect(releaseAbandonedGitLocks(root, { system: system() })).toBe(0);
  });
});

describe("the locks Keiko takes", () => {
  it("are signed while an index transaction holds them, and never released by itself", async () => {
    const seen = await withGitIndexTransaction(
      root,
      () =>
        Promise.resolve({
          released: releaseAbandonedGitLocks(root),
          lock: readFileSync(inGit("index.lock"), "utf8"),
        }),
      () => false,
    );
    expect(seen.released).toBe(0);
    expect(seen.lock).toMatch(/^keiko-git-lock 1 [0-9a-f]{64} \d+ \d+\n$/u);
    expect(existsSync(inGit("index.lock"))).toBe(false);
  });

  it("leave only the new value in HEAD", async () => {
    await repointSymbolicHead(root, "main", "next");
    expect(readFileSync(inGit("HEAD"), "utf8")).toBe("ref: refs/heads/next\n");
  });

  it("are taken back when they cannot be signed", () => {
    const failing = system({
      uptimeSeconds: () => {
        throw new Error("no uptime");
      },
    });
    expect(() => openSignedGitLock(inGit("index.lock"), failing)).toThrow("no uptime");
    expect(existsSync(inGit("index.lock"))).toBe(false);
  });
});
