import type { GitOperationInProgressKind } from "@oscharko-dev/keiko-workspace/internal/git-index";
import { describe, expect, it } from "vitest";
import type { GitProcessResult } from "../gitRoutes.js";
import {
  PULL_CONFLICT_FILES_MAX,
  readHeadCommit,
  recoverStoppedPull,
  stoppedPullReport,
  type PullRecoveryPorts,
} from "./syncPullRecovery.js";

const BEFORE = "a".repeat(40);
const AFTER = "b".repeat(40);

function result(stdout: string, exitCode = 0): GitProcessResult {
  return { exitCode, signal: null, stdout, stderr: "", truncated: false };
}

interface Script {
  readonly states: readonly (GitOperationInProgressKind | undefined | "throws")[];
  readonly conflicts?: string;
  readonly abortExit?: number;
  readonly head?: string;
}

function ports(script: Script): { readonly ports: PullRecoveryPorts; readonly ran: string[][] } {
  const ran: string[][] = [];
  const states = [...script.states];
  return {
    ran,
    ports: {
      run: (args): Promise<GitProcessResult> => {
        ran.push([...args]);
        if (args[0] === "diff") return Promise.resolve(result(script.conflicts ?? ""));
        if (args[0] === "rev-parse") return Promise.resolve(result(`${script.head ?? BEFORE}\n`));
        return Promise.resolve(result("", script.abortExit ?? 0));
      },
      operationInProgress: (): Promise<GitOperationInProgressKind | undefined> => {
        const next = states.shift();
        if (next === "throws") return Promise.reject(new Error("unreadable"));
        return Promise.resolve(next);
      },
      nameable: (path) => !path.startsWith(".env"),
    },
  };
}

describe("recoverStoppedPull", () => {
  it("reports nothing when the pull left no operation behind", async () => {
    const { ports: p, ran } = ports({ states: [undefined] });
    await expect(recoverStoppedPull(p, BEFORE)).resolves.toBeUndefined();
    expect(ran).toEqual([]);
  });

  it.each([
    ["merge", ["merge", "--abort"]],
    ["rebase", ["rebase", "--abort"]],
  ] as const)("aborts a %s and proves the head is back", async (kind, abort) => {
    const { ports: p, ran } = ports({
      states: [kind, undefined],
      conflicts: "docs/plan.md\0src/a.ts\0",
    });
    await expect(recoverStoppedPull(p, BEFORE)).resolves.toEqual({
      files: ["docs/plan.md", "src/a.ts"],
      fileCount: 2,
      restored: true,
    });
    expect(ran.map((args) => args.join(" "))).toContain(abort.join(" "));
  });

  it("runs the abort on the abort port, as the pull ran, and every read on the read port", async () => {
    const { ports: p, ran } = ports({ states: ["merge", undefined], conflicts: "a.ts\0" });
    const aborted: string[][] = [];
    const split: PullRecoveryPorts = {
      ...p,
      abort: (args) => {
        aborted.push([...args]);
        return Promise.resolve(result(""));
      },
    };
    await expect(recoverStoppedPull(split, BEFORE)).resolves.toMatchObject({ restored: true });
    expect(aborted).toEqual([["merge", "--abort"]]);
    expect(ran.map((args) => args[0])).not.toContain("merge");
  });

  it("does not claim a restore when the abort failed, the operation remains or the head moved", async () => {
    const failed = ports({ states: ["merge", undefined], abortExit: 1 });
    expect((await recoverStoppedPull(failed.ports, BEFORE))?.restored).toBe(false);
    const remains = ports({ states: ["rebase", "rebase"] });
    expect((await recoverStoppedPull(remains.ports, BEFORE))?.restored).toBe(false);
    const moved = ports({ states: ["merge", undefined], head: AFTER });
    expect((await recoverStoppedPull(moved.ports, BEFORE))?.restored).toBe(false);
  });

  it("never reports an unreadable state as clean: the read's failure reaches the caller", async () => {
    const first = ports({ states: ["throws"] });
    await expect(recoverStoppedPull(first.ports, BEFORE)).rejects.toThrow("unreadable");
    const later = ports({ states: ["merge", "throws"], conflicts: "a.txt\0" });
    await expect(recoverStoppedPull(later.ports, BEFORE)).rejects.toThrow("unreadable");
  });

  it("never proves a restore when the head before the pull was unreadable", async () => {
    const unknown = ports({ states: ["merge", undefined], conflicts: "a.txt\0" });
    expect((await recoverStoppedPull(unknown.ports, undefined))?.restored).toBe(false);
  });

  it("counts but never lists a file Keiko may not name, and bounds the list", async () => {
    const many = Array.from({ length: PULL_CONFLICT_FILES_MAX + 5 }, (_, i) => `f${String(i)}.txt`);
    const { ports: p } = ports({
      states: ["merge", undefined],
      conflicts: [".env", ...many].join("\0") + "\0",
    });
    const recovery = await recoverStoppedPull(p, BEFORE);
    expect(recovery?.files).toHaveLength(PULL_CONFLICT_FILES_MAX);
    expect(recovery?.files).not.toContain(".env");
    expect(recovery?.fileCount).toBe(many.length + 1);
  });
});

describe("stoppedPullReport", () => {
  const undone = { files: ["a.txt"], fileCount: 1, restored: true };

  it("reports conflicted files as a conflict once the pull was undone", () => {
    expect(stoppedPullReport(undone, "not-fast-forward")).toEqual({
      outcome: "blocked",
      reason: "pull-conflicts",
      paths: ["a.txt"],
    });
  });

  it("keeps a timeout or any other stop without conflicted files as its own outcome", () => {
    const stopped = { files: [], fileCount: 0, restored: true };
    expect(stoppedPullReport(stopped, "timeout")).toEqual({ outcome: "failed", reason: "timeout" });
  });

  it("fails with the files it found when the undo could not be proven", () => {
    expect(stoppedPullReport({ ...undone, restored: false }, "timeout")).toEqual({
      outcome: "failed",
      reason: "pull-abort-failed",
      paths: ["a.txt"],
    });
  });
});

describe("readHeadCommit", () => {
  it("accepts only a complete commit id", async () => {
    await expect(readHeadCommit(() => Promise.resolve(result(`${BEFORE}\n`)))).resolves.toBe(
      BEFORE,
    );
    await expect(readHeadCommit(() => Promise.resolve(result("--x\n")))).resolves.toBeUndefined();
    await expect(readHeadCommit(() => Promise.resolve(result("", 1)))).resolves.toBeUndefined();
  });
});
