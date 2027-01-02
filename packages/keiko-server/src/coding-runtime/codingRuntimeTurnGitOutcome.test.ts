import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lstat } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VerifiedCommitResult } from "@oscharko-dev/keiko-contracts";
import { defaultGitProcessRunner, type GitProcessRunner } from "@oscharko-dev/keiko-git";
import {
  createRunTurnGitLedger,
  porcelainPaths,
  TurnGitOutcomeLedger,
  withTurnGitOutcome,
} from "./codingRuntimeTurnGitOutcome.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import type { CodingRuntimeTaskDispatcher } from "./productionCodingRuntimeHost.js";

vi.mock("node:fs/promises", { spy: true });

let root: string;
let receipt: VerifiedCommitResult | undefined;
let log = createBufferedServerLogSink();

const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const write = (name: string, text: string): void => {
  writeFileSync(join(root, name), text);
};
const commit = (message: string): string => {
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", message);
  return git("rev-parse", "HEAD");
};
// Only the two fields the ledger reads; Keiko's commit service writes the full record.
const recorded = (sha: string): VerifiedCommitResult =>
  ({ status: "succeeded", headSha: sha }) as VerifiedCommitResult;

const ledger = (
  runner: GitProcessRunner = defaultGitProcessRunner,
  folder: () => string = () => root,
): TurnGitOutcomeLedger =>
  new TurnGitOutcomeLedger({
    root: folder,
    commitReceipt: () => receipt,
    git: runner,
    activityLog: log,
  });

const FAILED_CALL_THEN_OUTCOME = ["git.process.failed", "coding-runtime.turn-git-outcome"];
const failedCalls = (): readonly unknown[] =>
  log.events.filter((event) => event.op === "git.process.failed");

const begin = async (turns: TurnGitOutcomeLedger, runId = "run-00000001"): Promise<void> => {
  turns.keep(runId, await turns.capture(runId));
};

// The real Git, except that one subcommand runs out of time.
const stalling =
  (subcommand: string): GitProcessRunner =>
  async (args, options) => {
    const result = await defaultGitProcessRunner(args, options);
    return args.includes(subcommand) ? { ...result, exitCode: 1, timedOut: true } : result;
  };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-turn-git-"));
  receipt = undefined;
  log = createBufferedServerLogSink();
  git("init", "-q", "-b", "keiko/task/demo");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "--local", "tag.gpgSign", "false");
  write("a.txt", "one\n");
  commit("chore: start");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("TurnGitOutcomeLedger", () => {
  it("states that nothing was committed and tells older uncommitted files apart", async () => {
    write("older.txt", "x\n");
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    write("new file.txt", "n\n");

    await expect(turns.outcome("run-00000001")).resolves.toEqual({
      state: "read",
      changed: true,
      uncommittedCount: 3,
      uncommittedBeforeCount: 1,
    });
    const [line] = log.events;
    if (line === undefined) throw new Error("expected a line");
    expect(
      expectActivityLogProof(
        "coding-runtime.turn-git-outcome.emitted-line",
        formatActivityLogProofLine(line),
      ),
    ).toMatchObject({
      runId: "run-00000001",
      changed: true,
      committed: false,
      uncommittedCount: 3,
    });
  });

  it("names the commit Keiko recorded in this turn with its branch", async () => {
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);

    await expect(turns.outcome("run-00000001")).resolves.toEqual({
      state: "read",
      changed: true,
      commit: { sha: sha.slice(0, 12), branch: "keiko/task/demo" },
      uncommittedCount: 0,
      uncommittedBeforeCount: 0,
    });
  });

  it("does not count a commit of an earlier turn", async () => {
    write("a.txt", "two\n");
    receipt = recorded(commit("feat: two"));
    const turns = ledger();
    await begin(turns);

    await expect(turns.outcome("run-00000001")).resolves.not.toHaveProperty("commit");
  });

  it("does not count a HEAD that somebody else moved", async () => {
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    commit("feat: by the person");

    await expect(turns.outcome("run-00000001")).resolves.not.toHaveProperty("commit");
  });

  it("keeps the turn's commit after a branch switch, without naming the other branch", async () => {
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);
    git("checkout", "-q", "-b", "other", "HEAD^");

    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({
      commit: { sha: sha.slice(0, 12) },
    });
    await expect(turns.outcome("run-00000001")).resolves.not.toHaveProperty("commit.branch");
  });

  it("does not show a branch name that carries a direction override", async () => {
    git("checkout", "-q", "-b", "feat/\u202egnp.exe");
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    receipt = recorded(commit("feat: two"));

    await expect(turns.outcome("run-00000001")).resolves.not.toHaveProperty("commit.branch");
  });

  it("says unknown, never no commit, when Git cannot say whether it holds the commit", async () => {
    const turns = ledger(stalling("merge-base"));
    await begin(turns);
    write("a.txt", "two\n");
    receipt = recorded(commit("feat: two"));

    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
    expect(log.events.at(-1)).toMatchObject({
      op: "coding-runtime.turn-git-outcome",
      level: "warn",
      correlationId: "run-00000001",
      errorKind: "timeout",
      extra: { runId: "run-00000001", reason: "commit", gitGap: "timed-out" },
    });
  });

  it("names no branch for a commit on a detached HEAD", async () => {
    git("checkout", "-q", "--detach");
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);

    const outcome = await turns.outcome("run-00000001");
    expect(outcome).toHaveProperty("commit", { sha: sha.slice(0, 12) });
  });

  it.each(["rev-parse", "status"])(
    "says unknown when %s did not answer before the turn",
    async (subcommand) => {
      const turns = ledger(stalling(subcommand));
      await begin(turns);

      await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
      expect(log.events.map((event) => event.op)).toEqual(FAILED_CALL_THEN_OUTCOME);
      expect(log.events[0]).toMatchObject({ correlationId: "run-00000001", errorKind: "timeout" });
      expect(log.events[1]).toMatchObject({
        correlationId: "run-00000001",
        errorKind: "timeout",
        extra: {
          reason: subcommand === "status" ? "baseline-status" : "baseline-repository",
          gitGap: "timed-out",
        },
      });
    },
  );

  it("reads 5000 changes without exhausting simultaneous metadata requests", async () => {
    const listing = Array.from(
      { length: 5000 },
      (_, index) => " M entry-" + String(index) + "\0",
    ).join("");
    const turns = ledger(async (args, options) => {
      const result = await defaultGitProcessRunner(args, options);
      return args.includes("status") ? { ...result, stdout: listing } : result;
    });
    let pending = 0;
    let reads = 0;
    const fileStat = await lstat(root);
    const metadata = vi.mocked(lstat).mockImplementation(async () => {
      reads += 1;
      pending += 1;
      const overloaded = pending > 16;
      await Promise.resolve();
      pending -= 1;
      if (overloaded) throw Object.assign(new Error("resource unavailable"), { code: "EMFILE" });
      return fileStat;
    });
    try {
      await begin(turns);
      await expect(turns.outcome("run-00000001")).resolves.toMatchObject({
        state: "read",
        uncommittedCount: 5000,
        uncommittedBeforeCount: 5000,
        changed: false,
      });
      expect(reads).toBe(10000);
    } finally {
      metadata.mockRestore();
    }
  });

  it("counts only the folder the run works in", async () => {
    mkdirSync(join(root, "sub"));
    const turns = ledger(defaultGitProcessRunner, () => join(root, "sub"));
    await begin(turns);
    write("sub/inside.txt", "x\n");
    write("outside.txt", "y\n");

    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({ uncommittedCount: 1 });
  });

  it("writes one log line for an answer that did not change", async () => {
    const turns = ledger();
    await begin(turns);
    await turns.outcome("run-00000001");
    await turns.outcome("run-00000001");

    expect(log.events).toHaveLength(1);
  });

  it("says so when Git no longer answers", async () => {
    const turns = ledger();
    await begin(turns);
    renameSync(join(root, ".git"), join(root, ".gone"));

    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
  });

  it("says unknown when a Git call throws before it returns a promise", async () => {
    let broken = false;
    const turns = ledger((args, options) => {
      if (broken) throw new Error("no process", { cause: new TypeError("closed") });
      return defaultGitProcessRunner(args, options);
    });
    await begin(turns);
    broken = true;
    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
    const captured = await turns.capture("run-00000002");
    expect(captured?.root).toBe(root);
    expect(captured?.before).toBeUndefined();
  });

  it("answers nothing for a plain folder or a turn it did not see begin", async () => {
    const turns = ledger();
    await expect(turns.outcome("run-00000001")).resolves.toBeUndefined();
    rmSync(join(root, ".git"), { recursive: true });
    await begin(turns);
    await expect(turns.outcome("run-00000001")).resolves.toBeUndefined();
    expect(log.events.map(({ extra }) => extra)).toEqual([
      expect.objectContaining({ runId: "run-00000001", state: "no-repository" }),
    ]);
  });

  it("forgets the earlier turn once its folder is no repository any more", async () => {
    const turns = ledger();
    await begin(turns);
    rmSync(join(root, ".git"), { recursive: true });
    await begin(turns);
    await expect(turns.outcome("run-00000001")).resolves.toBeUndefined();
  });

  it("says unknown for a repository Git refuses to read", async () => {
    write(".git/config", "[broken\n");
    const turns = ledger();
    await begin(turns);

    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
    expect(log.events.at(-1)?.extra).toMatchObject({
      reason: "baseline-repository",
      gitGap: "refused",
    });
  });

  // Git names the lost place then, and does not say that it looked through the parents.
  it("says unknown for a linked worktree whose Git data is gone", async () => {
    const linked = join(root, "linked");
    git("worktree", "add", "-q", "-b", "keiko/task/linked", linked);
    rmSync(join(root, ".git", "worktrees"), { recursive: true });
    const turns = ledger(defaultGitProcessRunner, () => linked);
    await begin(turns);

    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
    expect(log.events.at(-1)?.extra).toMatchObject({
      reason: "baseline-repository",
      gitGap: "refused",
    });
  });

  it("decides at the end of the run whether the turn changed anything", async () => {
    const turns = ledger();
    await begin(turns);
    turns.settled("run-00000001");
    await vi.waitFor(() => {
      expect(log.events).toHaveLength(1);
    });
    write("a.txt", "the person's own\n");

    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({
      changed: false,
      uncommittedCount: 1,
    });
  });

  // The person may have edited since: what is dirty then says nothing about the turn.
  it.each(["timed-out", "too-long"] as const)(
    "counts no files once the read at the end of the run gave no answer (%s)",
    async (gap) => {
      let listings = 0;
      const turns = ledger(async (args, options) => {
        const result = await defaultGitProcessRunner(args, options);
        if (!args.includes("status") || ++listings !== 2) return result;
        return gap === "timed-out"
          ? { ...result, exitCode: 1, timedOut: true }
          : { ...result, truncated: true };
      });
      await begin(turns);
      turns.settled("run-00000001");
      await vi.waitFor(() => {
        // A listing that is too long is a handled answer; a Git that ran out of time is a failure.
        expect(log.events.map((event) => event.op)).toEqual(
          gap === "too-long" ? ["coding-runtime.turn-git-outcome"] : FAILED_CALL_THEN_OUTCOME,
        );
      });
      write("a.txt", "the person's own\n");

      await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "uncounted" });
      // The next turn starts over.
      await begin(turns);
      await expect(turns.outcome("run-00000001")).resolves.toMatchObject({ changed: false });
    },
  );

  it("counts no files when the decision of an overlapping read fails after the end of the run", async () => {
    mkdirSync(join(root, "folder"));
    write("folder/new.txt", "one\n");
    let listings = 0;
    const turns = ledger(async (args, options) => {
      if (args.includes("status") && ++listings === 3) {
        // The read at the end of the run gets no answer while the other one still looks at the file.
        // Only settled promises pass until then, so that look cannot have come back.
        for (let step = 0; step < 100; step += 1) await Promise.resolve();
        return {
          stdout: "",
          stderr: "",
          exitCode: 1,
          signal: null,
          truncated: false,
          timedOut: true,
        };
      }
      const result = await defaultGitProcessRunner(args, options);
      if (listings === 2) {
        rmSync(join(root, "folder"), { recursive: true });
        // A link to itself: a file below it can neither be read nor be told absent.
        symlinkSync("folder", join(root, "folder"));
        turns.settled("run-00000001");
      }
      return result;
    });
    await begin(turns);
    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
    expect(listings).toBe(3);
    rmSync(join(root, "folder"));
    mkdirSync(join(root, "folder"));
    write("folder/new.txt", "the person's own\n");

    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "uncounted" });
  });

  it("keeps the first of two overlapping answers", async () => {
    const held = deferred();
    let listings = 0;
    const turns = ledger(async (args, options) => {
      const result = await defaultGitProcessRunner(args, options);
      // The second read after the turn gets its listing late.
      if (args.includes("status") && ++listings === 3) await held.promise;
      return result;
    });
    await begin(turns);
    const first = turns.outcome("run-00000001");
    await vi.waitFor(() => {
      expect(listings).toBe(2);
    });
    write("a.txt", "the person's own\n");
    const second = turns.outcome("run-00000001");
    await expect(first).resolves.toMatchObject({ changed: false });
    held.resolve();
    await expect(second).resolves.toMatchObject({ changed: false, uncommittedCount: 1 });
  });

  it("still names the commit when the files are too many to list", async () => {
    const turns = ledger(async (args, options) => {
      const result = await defaultGitProcessRunner(args, options);
      return args.includes("status") ? { ...result, exitCode: null, truncated: true } : result;
    });
    await begin(turns);
    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "uncounted" });
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);

    await expect(turns.outcome("run-00000001")).resolves.toEqual({
      state: "uncounted",
      commit: { sha: sha.slice(0, 12), branch: "keiko/task/demo" },
    });
  });

  it("names a branch that shares its name with a tag as it is called", async () => {
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    receipt = recorded(commit("feat: two"));
    git("tag", "keiko/task/demo");

    await expect(turns.outcome("run-00000001")).resolves.toHaveProperty(
      "commit.branch",
      "keiko/task/demo",
    );
  });

  it("says unknown when the commit record cannot be read", async () => {
    let broken = false;
    const turns = new TurnGitOutcomeLedger({
      root: (): string => root,
      commitReceipt: (): undefined => {
        if (broken) throw new Error("store unavailable");
        return undefined;
      },
      git: defaultGitProcessRunner,
      activityLog: log,
    });
    await begin(turns);
    broken = true;
    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
  });

  it("forgets the oldest of more than 64 remembered runs", async () => {
    const turns = ledger();
    const baseline = await turns.capture("run-0");
    for (let run = 0; run <= 64; run += 1) turns.keep(`run-${String(run)}`, baseline);
    await expect(turns.outcome("run-0")).resolves.toBeUndefined();
    await expect(turns.outcome("run-1")).resolves.toMatchObject({ state: "read" });
  });

  it("counts a rename once", () => {
    expect([...porcelainPaths("R  new.txt\0old.txt\0?? other.txt\0")]).toEqual([
      "new.txt",
      "other.txt",
    ]);
  });

  it("notes the folder before every turn but Keiko's own continuations", async () => {
    const turns = ledger();
    const kept = vi.spyOn(turns, "keep");
    const dispatch = vi.fn(() => Promise.resolve({ ok: true as const }));
    const observed = withTurnGitOutcome(
      { dispatch } as unknown as CodingRuntimeTaskDispatcher,
      turns,
    );
    const request = { runId: "run-00000001", requestId: "r", expectedRevision: 1, taskIntent: "x" };

    await observed.dispatch(request);
    await observed.dispatch({ ...request, origin: "delivery-continuation" });
    await observed.dispatch({ ...request, origin: "verification-continuation" });
    await observed.dispatch({ ...request, origin: "schedule-wake" });

    expect(kept).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(observed.replace).toBeUndefined();
  });

  // The turn writes and commits while its request is still being sent: all of it is the turn's.
  it.each(["dispatch", "replace"] as const)("notes the folder before the %s", async (entry) => {
    const turns = ledger();
    let sha = "";
    const send = vi.fn(() => {
      write("a.txt", "two\n");
      sha = commit("feat: two");
      receipt = recorded(sha);
      write("b.txt", "b\n");
      return Promise.resolve({ ok: true as const });
    });
    const observed = withTurnGitOutcome(
      { dispatch: send, replace: send } as unknown as CodingRuntimeTaskDispatcher,
      turns,
    );
    const request = { runId: "run-00000001", requestId: "r", expectedRevision: 1, taskIntent: "x" };
    await observed[entry]?.(request);

    await expect(turns.outcome("run-00000001")).resolves.toEqual({
      state: "read",
      changed: true,
      commit: { sha: sha.slice(0, 12), branch: "keiko/task/demo" },
      uncommittedCount: 1,
      uncommittedBeforeCount: 0,
    });
  });

  it("notes the folder before a replaced turn too", async () => {
    const turns = ledger();
    const kept = vi.spyOn(turns, "keep");
    const replace = vi.fn(() => Promise.resolve({ ok: true as const }));
    const observed = withTurnGitOutcome(
      { dispatch: replace, replace } as unknown as CodingRuntimeTaskDispatcher,
      turns,
    );

    await observed.replace?.({
      runId: "run-00000001",
      requestId: "r",
      expectedRevision: 1,
      taskIntent: "x",
    });

    expect(kept).toHaveBeenCalledExactlyOnceWith("run-00000001", expect.anything());
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("keeps the earlier turn's answer when a later request is refused", async () => {
    const turns = ledger();
    let accepted = true;
    const observed = withTurnGitOutcome(
      {
        dispatch: () => Promise.resolve({ ok: accepted }),
      } as unknown as CodingRuntimeTaskDispatcher,
      turns,
    );
    const request = { runId: "run-00000001", requestId: "r", expectedRevision: 1, taskIntent: "x" };
    await observed.dispatch(request);
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);

    accepted = false;
    await observed.dispatch(request);

    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({
      commit: { sha: sha.slice(0, 12) },
    });
  });

  it("does not take a later edit of the person for a change of the turn", async () => {
    const turns = ledger();
    await begin(turns);
    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({ changed: false });

    write("a.txt", "the person's own\n");

    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({
      changed: false,
      uncommittedCount: 1,
    });
  });

  it("counts an edit of an already uncommitted file as a change", async () => {
    write("older.txt", "x\n");
    const turns = ledger();
    await begin(turns);

    write("older.txt", "edited again\n");

    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({
      changed: true,
      uncommittedCount: 1,
      uncommittedBeforeCount: 1,
    });
  });

  it("counts an edit that leaves the size of an already uncommitted file as a change", async () => {
    write("older.txt", "x\n");
    const turns = ledger();
    await begin(turns);
    write("older.txt", "y\n");
    utimesSync(join(root, "older.txt"), 1_800_000_000, 1_800_000_000);

    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({ changed: true });
  });

  it("never stops a turn whose folder cannot be read", async () => {
    const turns = ledger(defaultGitProcessRunner, () => {
      throw new Error("store unavailable", { cause: new TypeError("closed") });
    });

    await begin(turns);

    await expect(turns.outcome("run-00000001")).resolves.toEqual({ state: "unreadable" });
    // One line when the capture failed, one when the answer was asked for.
    expect(log.events.map((event) => event.level)).toEqual(["warn", "warn"]);
    expect(log.events[0]).toMatchObject({
      correlationId: "run-00000001",
      errorKind: "internal",
      extra: {
        reason: "failed",
        causeChain: ["TypeError"],
        frames: expect.arrayContaining([expect.any(String)]) as unknown,
      },
    });
  });

  it("reads the last successful commit, not the latest proposal", async () => {
    const successful = vi.fn(() => receipt);
    const turns = createRunTurnGitLedger({
      workspaceRoot: () => root,
      snapshots: { getLastSuccessfulVerifiedCommit: successful },
    });
    await begin(turns);
    write("a.txt", "two\n");
    receipt = recorded(commit("feat: two"));

    await expect(turns.outcome("run-00000001")).resolves.toHaveProperty("commit");
    expect(successful).toHaveBeenCalledWith("run-00000001");
  });

  it("writes the line of a failed Git call with the correlation id of its run", async () => {
    // A damaged index: the folder is still a repository, and Git refuses to list its files.
    write(".git/index", "damaged");
    const turns = ledger();

    await begin(turns, "run-00000002");

    expect(failedCalls()).toEqual([
      expect.objectContaining({
        level: "warn",
        correlationId: "run-00000002",
        extra: expect.objectContaining({ subcommand: "status", exitCode: 128 }) as unknown,
      }),
    ]);
  });

  it("writes no Git failure for a folder that is no repository or a commit HEAD left", async () => {
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    receipt = recorded(commit("feat: two"));
    git("checkout", "-q", "--detach", "HEAD~1");
    await expect(turns.outcome("run-00000001")).resolves.toHaveProperty("commit");
    rmSync(join(root, ".git"), { recursive: true });

    await expect(turns.capture("run-00000001")).resolves.toBeUndefined();

    expect(failedCalls()).toEqual([]);
  });

  // Git ends with 128 for each of them, as it does for a folder that is no repository.
  it.each([
    ["a broken configuration", "git-error"],
    ["lost worktree data", "not-a-repository"],
    ["a folder of another owner", "unsafe-repository"],
  ])("writes the cause of a refused repository probe: %s", async (state, failureKind) => {
    const linked = join(root, "linked");
    if (state === "lost worktree data") {
      git("worktree", "add", "-q", "-b", "keiko/task/linked", linked);
      rmSync(join(root, ".git", "worktrees"), { recursive: true });
    }
    if (state === "a broken configuration") write(".git/config", "[broken\n");
    const foreign: GitProcessRunner = () =>
      Promise.resolve({
        stdout: "",
        stderr: `fatal: detected dubious ownership in repository at '${root}'\n`,
        exitCode: 128,
        signal: null,
        truncated: false,
      });
    const turns = ledger(
      state === "a folder of another owner" ? foreign : defaultGitProcessRunner,
      () => (state === "lost worktree data" ? linked : root),
    );

    await begin(turns);

    expect(failedCalls()).toEqual([
      expect.objectContaining({
        correlationId: "run-00000001",
        extra: expect.objectContaining({
          subcommand: "rev-parse",
          exitCode: 128,
          failureKind,
        }) as unknown,
      }),
    ]);
  });

  it("writes one failure line per turn and cause, however often a window asks again", async () => {
    const turns = ledger();
    await begin(turns);
    write(".git/index", "damaged");
    for (let read = 0; read < 3; read += 1) await turns.outcome("run-00000001");
    expect(log.events.map((event) => event.op)).toEqual(FAILED_CALL_THEN_OUTCOME);

    rmSync(join(root, ".git"), { recursive: true });
    for (let read = 0; read < 2; read += 1) await turns.outcome("run-00000001");
    // Another cause is told once more.
    expect(failedCalls()).toHaveLength(2);

    git("init", "-q");
    write(".git/index", "damaged");
    await begin(turns);
    expect(failedCalls()).toHaveLength(3);
  });

  it("answers for a dirty path whose folder was replaced by a file", async () => {
    mkdirSync(join(root, "d"));
    write("d/x.txt", "x\n");
    commit("chore: folder");
    rmSync(join(root, "d"), { recursive: true });
    write("d", "now a file\n");
    const turns = ledger();
    await begin(turns);

    await expect(turns.outcome("run-00000001")).resolves.toMatchObject({
      state: "read",
      changed: false,
    });
  });
});
