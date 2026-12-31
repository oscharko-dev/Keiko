import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { leaveAbandonedGitLock } from "@oscharko-dev/keiko-workspace/testing";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import type { GitProcessResult } from "../gitRoutes.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { releaseAbandonedLocksBefore } from "./abandonedGitLocks.js";
import { switchToPullRequestBranch } from "./pullRequestSwitch.js";
import { runSyncExecute } from "./syncExecution.js";

let root: string;
let lock: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-abandoned-locks-")));
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  lock = join(root, ".git", "index.lock");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ok = (stdout = ""): GitProcessResult => ({
  exitCode: 0,
  signal: null,
  stdout,
  stderr: "",
  truncated: false,
});
const RELEASED = "git.abandoned-lock.released";

describe("locks a crashed Keiko left before a Git write outside the mutation adapter", () => {
  it("are released and recorded without a path", () => {
    const activity = captureActivityLog();
    leaveAbandonedGitLock(lock);
    releaseAbandonedLocksBefore("turn-index", root, activity.sink, "corr-released-1");
    releaseAbandonedLocksBefore("turn-index", root, activity.sink, "corr-released-2");

    expect(activity.events).toHaveLength(1);
    const line = formatActivityLogProofLine(activity.events[0] ?? {});
    expect(expectActivityLogProof("git.abandoned-lock.released.emitted-line", line)).toMatchObject({
      op: RELEASED,
      correlationId: "corr-released-1",
      caller: "turn-index",
      lockCount: 1,
    });
    expect(line).not.toContain(root);
  });

  it("stay, unrecorded, when Git itself holds them", () => {
    const activity = captureActivityLog();
    writeFileSync(lock, "");
    releaseAbandonedLocksBefore("turn-index", root, activity.sink, undefined);
    expect({ held: existsSync(lock), lines: activity.events.length }).toEqual({
      held: true,
      lines: 0,
    });
  });

  it("no longer stop a pull, while a fetch leaves them alone", async () => {
    const activity = captureActivityLog();
    const heldAt: Record<string, boolean> = {};
    const seams = {
      runner: (args: readonly string[]): Promise<GitProcessResult> => {
        const command = ["fetch", "merge"].find((name) => args.includes(name));
        if (command !== undefined) heldAt[command] = existsSync(lock);
        if (args.includes("status"))
          return Promise.resolve(
            ok(
              "# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +0 -1\0",
            ),
          );
        return Promise.resolve(ok(args.includes("remote") ? "origin\n" : ""));
      },
      activityLog: activity.sink,
      correlationId: "corr-pull",
    };
    leaveAbandonedGitLock(lock);
    await runSyncExecute("fetch", root, undefined, seams);
    expect({ heldAt, lines: activity.withOp(RELEASED).length }).toEqual({
      heldAt: { fetch: true },
      lines: 0,
    });

    await runSyncExecute("pull", root, undefined, seams);
    expect(heldAt).toEqual({ fetch: false, merge: false });
    expect(activity.withOp(RELEASED)).toMatchObject([
      { correlationId: "corr-pull", extra: { caller: "pull", lockCount: 1 } },
    ]);
  });

  it("no longer stop the switch to a pull request", async () => {
    const activity = captureActivityLog();
    let heldAtSwitch: boolean | undefined;
    leaveAbandonedGitLock(lock);
    await switchToPullRequestBranch({
      root,
      branch: "pull/7",
      sha: "a".repeat(40),
      activityLog: activity.sink,
      correlationId: "corr-switch",
      run: () => {
        heldAtSwitch = existsSync(lock);
        return Promise.resolve(ok());
      },
      ignoredInTheWay: () => Promise.resolve(false),
    });
    expect(heldAtSwitch).toBe(false);
    expect(activity.withOp(RELEASED)).toMatchObject([
      { correlationId: "corr-switch", extra: { caller: "pull-request-switch" } },
    ]);
  });
});
