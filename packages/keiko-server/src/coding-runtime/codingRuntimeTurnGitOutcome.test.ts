import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const begin = async (turns: TurnGitOutcomeLedger, runId = "run-1"): Promise<void> => {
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

    await expect(turns.outcome("run-1")).resolves.toEqual({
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
    ).toMatchObject({ runId: "run-1", changed: true, committed: false, uncommittedCount: 3 });
  });

  it("names the commit Keiko recorded in this turn with its branch", async () => {
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);

    await expect(turns.outcome("run-1")).resolves.toEqual({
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

    await expect(turns.outcome("run-1")).resolves.not.toHaveProperty("commit");
  });

  it("does not count a HEAD that somebody else moved", async () => {
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    commit("feat: by the person");

    await expect(turns.outcome("run-1")).resolves.not.toHaveProperty("commit");
  });

  it("keeps the turn's commit after a branch switch, without naming the other branch", async () => {
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);
    git("checkout", "-q", "-b", "other", "HEAD^");

    await expect(turns.outcome("run-1")).resolves.toMatchObject({
      commit: { sha: sha.slice(0, 12) },
    });
    await expect(turns.outcome("run-1")).resolves.not.toHaveProperty("commit.branch");
  });

  it("does not show a branch name that carries a direction override", async () => {
    git("checkout", "-q", "-b", "feat/\u202egnp.exe");
    const turns = ledger();
    await begin(turns);
    write("a.txt", "two\n");
    receipt = recorded(commit("feat: two"));

    await expect(turns.outcome("run-1")).resolves.not.toHaveProperty("commit.branch");
  });

  it("says unknown, never no commit, when Git cannot say whether it holds the commit", async () => {
    const turns = ledger(stalling("merge-base"));
    await begin(turns);
    write("a.txt", "two\n");
    receipt = recorded(commit("feat: two"));

    await expect(turns.outcome("run-1")).resolves.toEqual({ state: "unreadable" });
  });

  it.each(["rev-parse", "status"])(
    "says unknown when %s did not answer before the turn",
    async (subcommand) => {
      const turns = ledger(stalling(subcommand));
      await begin(turns);

      await expect(turns.outcome("run-1")).resolves.toEqual({ state: "unreadable" });
      expect(log.events).toHaveLength(1);
      expect(log.events[0]).toMatchObject({
        errorKind: "timeout",
        extra: {
          reason: subcommand === "status" ? "baseline-status" : "baseline-repository",
          gitGap: "timed-out",
        },
      });
    },
  );

  it("counts only the folder the run works in", async () => {
    mkdirSync(join(root, "sub"));
    const turns = ledger(defaultGitProcessRunner, () => join(root, "sub"));
    await begin(turns);
    write("sub/inside.txt", "x\n");
    write("outside.txt", "y\n");

    await expect(turns.outcome("run-1")).resolves.toMatchObject({ uncommittedCount: 1 });
  });

  it("writes one log line for an answer that did not change", async () => {
    const turns = ledger();
    await begin(turns);
    await turns.outcome("run-1");
    await turns.outcome("run-1");

    expect(log.events).toHaveLength(1);
  });

  it("says so when Git no longer answers", async () => {
    const turns = ledger();
    await begin(turns);
    renameSync(join(root, ".git"), join(root, ".gone"));

    await expect(turns.outcome("run-1")).resolves.toEqual({ state: "unreadable" });
  });

  it("answers nothing for a plain folder or a turn it did not see begin", async () => {
    const turns = ledger();
    await expect(turns.outcome("run-1")).resolves.toBeUndefined();
    rmSync(join(root, ".git"), { recursive: true });
    await begin(turns);
    await expect(turns.outcome("run-1")).resolves.toBeUndefined();
    expect(log.events.map(({ extra }) => extra)).toEqual([
      expect.objectContaining({ runId: "run-1", state: "no-repository" }),
    ]);
  });

  it("forgets the earlier turn once its folder is no repository any more", async () => {
    const turns = ledger();
    await begin(turns);
    rmSync(join(root, ".git"), { recursive: true });
    await begin(turns);
    await expect(turns.outcome("run-1")).resolves.toBeUndefined();
  });

  it("says unknown for a repository Git refuses to read", async () => {
    write(".git/config", "[broken\n");
    const turns = ledger();
    await begin(turns);

    await expect(turns.outcome("run-1")).resolves.toEqual({ state: "unreadable" });
    expect(log.events.at(-1)?.extra).toMatchObject({
      reason: "baseline-repository",
      gitGap: "refused",
    });
  });

  it("decides at the end of the run whether the turn changed anything", async () => {
    const turns = ledger();
    await begin(turns);
    turns.settled("run-1");
    await vi.waitFor(() => {
      expect(log.events).toHaveLength(1);
    });
    write("a.txt", "the person's own\n");

    await expect(turns.outcome("run-1")).resolves.toMatchObject({
      changed: false,
      uncommittedCount: 1,
    });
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
    const first = turns.outcome("run-1");
    await vi.waitFor(() => {
      expect(listings).toBe(2);
    });
    write("a.txt", "the person's own\n");
    const second = turns.outcome("run-1");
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
    await expect(turns.outcome("run-1")).resolves.toEqual({ state: "uncounted" });
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);

    await expect(turns.outcome("run-1")).resolves.toEqual({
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

    await expect(turns.outcome("run-1")).resolves.toHaveProperty(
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
    await expect(turns.outcome("run-1")).resolves.toEqual({ state: "unreadable" });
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
    const request = { runId: "run-1", requestId: "r", expectedRevision: 1, taskIntent: "x" };

    await observed.dispatch(request);
    await observed.dispatch({ ...request, origin: "delivery-continuation" });
    await observed.dispatch({ ...request, origin: "verification-continuation" });
    await observed.dispatch({ ...request, origin: "schedule-wake" });

    expect(kept).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(4);
    expect(observed.replace).toBeUndefined();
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
      runId: "run-1",
      requestId: "r",
      expectedRevision: 1,
      taskIntent: "x",
    });

    expect(kept).toHaveBeenCalledExactlyOnceWith("run-1", expect.anything());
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
    const request = { runId: "run-1", requestId: "r", expectedRevision: 1, taskIntent: "x" };
    await observed.dispatch(request);
    write("a.txt", "two\n");
    const sha = commit("feat: two");
    receipt = recorded(sha);

    accepted = false;
    await observed.dispatch(request);

    await expect(turns.outcome("run-1")).resolves.toMatchObject({
      commit: { sha: sha.slice(0, 12) },
    });
  });

  it("does not take a later edit of the person for a change of the turn", async () => {
    const turns = ledger();
    await begin(turns);
    await expect(turns.outcome("run-1")).resolves.toMatchObject({ changed: false });

    write("a.txt", "the person's own\n");

    await expect(turns.outcome("run-1")).resolves.toMatchObject({
      changed: false,
      uncommittedCount: 1,
    });
  });

  it("counts an edit of an already uncommitted file as a change", async () => {
    write("older.txt", "x\n");
    const turns = ledger();
    await begin(turns);

    write("older.txt", "edited again\n");

    await expect(turns.outcome("run-1")).resolves.toMatchObject({
      changed: true,
      uncommittedCount: 1,
      uncommittedBeforeCount: 1,
    });
  });

  it("never stops a turn whose folder cannot be read", async () => {
    const turns = ledger(defaultGitProcessRunner, () => {
      throw new Error("store unavailable");
    });

    await begin(turns);

    await expect(turns.outcome("run-1")).resolves.toEqual({ state: "unreadable" });
    // One line when the capture failed, one when the answer was asked for.
    expect(log.events.map((event) => event.level)).toEqual(["warn", "warn"]);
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

    await expect(turns.outcome("run-1")).resolves.toHaveProperty("commit");
    expect(successful).toHaveBeenCalledWith("run-1");
  });

  it("answers for a dirty path whose folder was replaced by a file", async () => {
    mkdirSync(join(root, "d"));
    write("d/x.txt", "x\n");
    commit("chore: folder");
    rmSync(join(root, "d"), { recursive: true });
    write("d", "now a file\n");
    const turns = ledger();
    await begin(turns);

    await expect(turns.outcome("run-1")).resolves.toMatchObject({ state: "read", changed: false });
  });
});
