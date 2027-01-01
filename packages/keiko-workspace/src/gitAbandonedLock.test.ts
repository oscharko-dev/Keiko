import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  forgetGitLock,
  keepGitLockRecordsIn,
  openSignedGitLock,
  releaseAbandonedGitLocks,
  type GitLockSystem,
} from "./gitAbandonedLock.js";
import { nodeWorkspaceFs } from "./fs.js";
import { repointSymbolicHead, withGitIndexTransaction } from "./gitIndexTransaction.js";

let root: string;
let records: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-abandoned-lock-")));
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  records = join(root, ".git", "records");
  keepGitLockRecordsIn(records);
});
afterEach(() => {
  keepGitLockRecordsIn(undefined);
  rmSync(root, { recursive: true, force: true });
});

const CRASHED = 4001;
const ID = "00000000-0000-4000-8000-000000000000";
const system = (overrides: Partial<GitLockSystem> = {}): GitLockSystem => ({
  records,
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
    expect(readdirSync(records)).toEqual([]);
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

describe("a Keiko that dies while it takes a lock", () => {
  it("leaves a lock that carries its whole signature from its first moment", () => {
    const path = inGit("index.lock");
    let first: string | undefined;
    closeSync(
      openSignedGitLock(
        path,
        system({
          pid: CRASHED,
          link: (from, to) => {
            linkSync(from, to);
            first = readFileSync(path, "utf8");
          },
        }),
      ),
    );
    expect(first).toMatch(/^keiko-git-lock 1 [0-9a-f-]{36} a{64} 4001 10000\n$/u);
    expect(readdirSync(inGit("")).filter((name) => name.includes("lock"))).toEqual(["index.lock"]);
  });

  it("is proved gone also when the private file is still linked", () => {
    const path = leaveLock("index.lock");
    const [id] = readdirSync(records);
    linkSync(path, inGit(`.keiko-${id ?? ""}.lock`));
    expect(releaseAbandonedGitLocks(root, { system: system() })).toBe(1);
    expect(readdirSync(inGit("")).filter((name) => name.includes("lock"))).toEqual([]);
    expect(readdirSync(records)).toEqual([]);
  });

  it("leaves nothing behind when another holder has the lock", () => {
    writeFileSync(inGit("index.lock"), "");
    expect(() => openSignedGitLock(inGit("index.lock"), system())).toThrow(
      expect.objectContaining({ code: "EEXIST" }) as Error,
    );
    expect(readdirSync(inGit("")).filter((name) => name.includes("lock"))).toEqual(["index.lock"]);
    expect(readdirSync(records)).toEqual([]);
  });

  it("takes the lock back when its private file cannot be removed", () => {
    expect(() => openSignedGitLock(inGit("index.lock"), system({ remove: () => false }))).toThrow(
      "git-lock-second-name-stayed",
    );
    expect(existsSync(inGit("index.lock"))).toBe(false);
    expect(readdirSync(records)).toEqual([]);
  });

  it("still says that the lock is held when its private file cannot be removed", () => {
    writeFileSync(inGit("index.lock"), "");
    expect(() => openSignedGitLock(inGit("index.lock"), system({ remove: () => false }))).toThrow(
      expect.objectContaining({ code: "EEXIST" }) as Error,
    );
    expect(readFileSync(inGit("index.lock"), "utf8")).toBe("");
  });

  it("locks a branch whose name is as long as a file name may be", () => {
    const path = leaveLock(`refs/heads/${"b".repeat(250)}.lock`);
    expect(existsSync(path)).toBe(true);
  });

  it("still signs the lock on a drive without hard links", () => {
    const unsupported = (): void => {
      throw Object.assign(new Error("no links here"), { code: "EPERM" });
    };
    leaveLock("index.lock", { link: unsupported });
    expect(releaseAbandonedGitLocks(root, { system: system() })).toBe(1);
    expect(readdirSync(inGit("")).filter((name) => name.includes("lock"))).toEqual([]);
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
  it("when a computer of the same name on a shared drive holds it", () => {
    // Its state folder is another one: only the lock itself is shared. It runs longer than this one.
    kept({ records: join(root, "other-home"), uptimeSeconds: () => 90_000 });
  });
  it("when Keiko knows no state folder", () => {
    kept({}, { records: undefined });
  });
  it("when the uptime only wavered", () => {
    kept({ uptimeSeconds: () => 10_030 }, { processExists: () => true });
  });

  it.each([
    ["an empty lock, as Git and an older Keiko create it", ""],
    ["a lock that already holds Git's new index", "DIRC\0\0\0\u0002"],
    ["a signature with something behind it", `keiko-git-lock 1 ${ID} ${"a".repeat(64)} 4001 9\nx`],
    ["an oversized file", `keiko-git-lock 1 ${ID} ${"a".repeat(64)} 4001 9\n`.padEnd(400, "x")],
  ])("%s", (_name, content) => {
    mkdirSync(records);
    writeFileSync(join(records, ID), "");
    writeFileSync(inGit("index.lock"), content);
    expect(releaseAbandonedGitLocks(root, { system: system() })).toBe(0);
    expect(readFileSync(inGit("index.lock"), "latin1")).toBe(content);
  });

  it("when the file has another name that is not Keiko's own", () => {
    const path = leaveLock("index.lock");
    linkSync(path, join(root, "elsewhere"));
    expect(releaseAbandonedGitLocks(root, { system: system() })).toBe(0);
    expect(existsSync(path)).toBe(true);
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
    expect(seen.lock).toMatch(/^keiko-git-lock 1 [0-9a-f-]{36} [0-9a-f]{64} \d+ \d+\n$/u);
    expect(existsSync(inGit("index.lock"))).toBe(false);
    expect(readdirSync(records)).toEqual([]);
  });

  it("stay empty without a state folder, as Git creates them", () => {
    keepGitLockRecordsIn(undefined);
    closeSync(openSignedGitLock(inGit("index.lock")));
    expect(readFileSync(inGit("index.lock"), "utf8")).toBe("");
  });

  it("report a record that could not be removed instead of failing the write", async () => {
    const descriptor = openSignedGitLock(inGit("index.lock"));
    const [record] = readdirSync(records);
    rmSync(join(records, record ?? ""));
    mkdirSync(join(records, record ?? ""));
    const warned = new Promise<Error>((resolve) => process.once("warning", resolve));
    forgetGitLock(descriptor);
    closeSync(descriptor);
    expect((await warned).message).toBe("A Git lock record was not removed");
  });

  it("keep their record when the lock itself could not be removed", async () => {
    await withGitIndexTransaction(
      root,
      () => Promise.resolve(false),
      () => false,
      undefined,
      {
        removePath: (path) => {
          if (path.endsWith("index.lock")) throw new Error("busy");
          rmSync(path, { force: true });
        },
        onCleanupFailure: () => undefined,
      },
    );
    const lock = readFileSync(inGit("index.lock"), "utf8");
    expect(readdirSync(records)).toEqual([lock.split(" ")[2]]);
  });

  it("keep their record when HEAD.lock could not be removed", async () => {
    await expect(
      repointSymbolicHead(root, "other", "next", nodeWorkspaceFs, {
        removePath: () => {
          throw new Error("busy");
        },
        onCleanupFailure: () => undefined,
      }),
    ).rejects.toThrow("git-head-changed");
    const lock = readFileSync(inGit("HEAD.lock"), "utf8");
    expect(readdirSync(records)).toEqual([lock.split(" ")[2]]);
  });

  it("leave only the new value in HEAD", async () => {
    await repointSymbolicHead(root, "main", "next");
    expect(readFileSync(inGit("HEAD"), "utf8")).toBe("ref: refs/heads/next\n");
    expect(readdirSync(records)).toEqual([]);
  });

  it("hold unsigned, and say so, when the state folder is gone", async () => {
    keepGitLockRecordsIn(join(root, "gone", "git-locks"));
    const warned = new Promise<Error>((resolve) => process.once("warning", resolve));
    closeSync(openSignedGitLock(inGit("index.lock")));
    expect((await warned).message).toBe("A Git lock could not be signed");
    expect(readFileSync(inGit("index.lock"), "utf8")).toBe("");
  });
});
