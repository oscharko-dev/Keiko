import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultGitNetworkProcessRunner,
  defaultGitProcessRunner,
  gitSubcommand,
  gitWorktreeWriteRunner,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { openNativeWriteGateEntries } from "../coding-runtime/nativeWriteGate.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import { createCodingRunAdmission } from "../coding-runtime/codingRunAdmission.js";
import { buildSyncPreview, runSyncExecute } from "./syncExecution.js";
import { JOIN_TIMEOUT_MS } from "./syncIntegration.js";
import { isolateGitConfiguration } from "./gitFixtureConfiguration.test-support.js";

// A merge or rebase pull that moved the branch is reported as it ended, never as a failure its
// output only resembles (#4659 review). Real Git on real temporary repositories.

const cleanup: (() => void)[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0)) dispose();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, encoding: "utf8" },
  ).trim();
}

function write(root: string, file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

interface Repositories {
  readonly root: string;
  readonly remote: string;
  readonly incoming: string;
}

function repositories(): Repositories {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "keiko-sync-joined-")));
  cleanup.push(() => {
    rmSync(state, { recursive: true, force: true });
  });
  isolateGitConfiguration(join(state, "home"));
  const seed = join(state, "seed");
  git(state, "init", "--quiet", "--initial-branch=main", seed);
  write(seed, "README.md", "base\n");
  git(seed, "add", "--all");
  git(seed, "commit", "--quiet", "-m", "Base");
  const remote = join(state, "remote.git");
  git(state, "clone", "--quiet", "--bare", seed, remote);
  const root = join(state, "repository");
  git(state, "clone", "--quiet", remote, root);
  const incoming = join(state, "incoming");
  git(state, "clone", "--quiet", remote, incoming);
  return { root, remote, incoming };
}

function pin(
  f: Repositories,
  pullStrategy: "merge" | "rebase",
  onChanged: () => void = () => undefined,
): Parameters<typeof runSyncExecute>[3] {
  return {
    destinationPin: {
      remoteAlias: "origin",
      url: f.remote,
      upstream: { name: "origin/main", ref: "refs/heads/main" },
      pullStrategy,
      onChanged,
    },
  };
}

function diverge(f: Repositories, incomingFiles: Readonly<Record<string, string>>): void {
  for (const [file, content] of Object.entries(incomingFiles)) write(f.incoming, file, content);
  git(f.incoming, "add", "--all");
  git(f.incoming, "commit", "--quiet", "-m", "Incoming");
  git(f.incoming, "push", "--quiet", "origin", "main");
  write(f.root, "local.txt", "local\n");
  git(f.root, "add", "--all");
  git(f.root, "commit", "--quiet", "-m", "Local");
}

it.each(["branch", "upstream"] as const)(
  "refuses a Pull whose %s changed before it could reserve the checkout",
  async (change) => {
    const f = repositories();
    const preview = await buildSyncPreview("pull", f.root, undefined);
    if (change === "branch") {
      git(f.root, "switch", "--quiet", "--track", "-c", "topic", "origin/main");
    } else {
      git(f.root, "update-ref", "refs/remotes/origin/topic", "HEAD");
      git(f.root, "branch", "--set-upstream-to", "origin/topic");
    }
    const head = git(f.root, "rev-parse", "HEAD");
    const admission = createCodingRunAdmission();
    const beforeRemoteDispatch = vi.fn(() => true);
    const result = await runSyncExecute(
      "pull",
      f.root,
      undefined,
      {
        beforeRemoteDispatch,
        reserveCheckoutMutation: (workspaceRoot): (() => void) | undefined =>
          admission.reserveBranchChange({ workspaceRoot, runId: "pull" }),
      },
      preview,
    );
    expect(result.outcome).toBe("checkout-busy");
    expect(beforeRemoteDispatch).not.toHaveBeenCalled();
    expect(git(f.root, "rev-parse", "HEAD")).toBe(head);
    expect(admission.branchChangeInProgress(f.root)).toBe(false);
  },
);

describe("a merge or rebase pull that joined", () => {
  it.each(["merge", "rebase"] as const)(
    "is not an authentication failure because a %s names `publickey` in its files",
    async (strategy) => {
      const f = repositories();
      diverge(f, { "src/auth/publickey.ts": "export {};\n", "docs/permission denied.md": "x\n" });
      const result = await runSyncExecute("pull", f.root, undefined, pin(f, strategy));
      expect(result.outcome).toBe("succeeded");
      expect(git(f.root, "status", "--porcelain")).toBe("");
      expect(git(f.root, "log", "--format=%s", "-3")).toContain("Incoming");
    },
  );

  it("is a success when the output cap ended the run after the merge was made", async () => {
    const f = repositories();
    const files = Object.fromEntries(
      Array.from({ length: 400 }, (_unused, at) => [
        `generated/a-rather-long-directory-name/and-a-long-file-name-number-${String(at)}.txt`,
        `${String(at)}\n`,
      ]),
    );
    diverge(f, files);
    const result = await runSyncExecute("pull", f.root, undefined, {
      ...pin(f, "merge"),
      maxBytes: 4096,
    });
    expect(result.outcome).toBe("succeeded");
    expect(git(f.root, "rev-list", "--parents", "--max-count=1", "HEAD").split(" ")).toHaveLength(
      3,
    );
    expect(git(f.root, "status", "--porcelain")).toBe("");
  });

  it("still fails a pull whose fetch failed while the person committed", async () => {
    const f = repositories();
    diverge(f, { "remote.txt": "remote\n" });
    // The remote's upload-pack, wrapped: the person commits while the fetch runs, then it fails.
    const script = join(dirname(f.root), "failing-upload-pack.sh");
    writeFileSync(
      script,
      [
        "#!/bin/sh",
        `cd '${f.root}' || exit 1`,
        "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX",
        "git -c user.name=Person -c user.email=person@example.invalid commit --quiet --allow-empty -m Person",
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    git(f.root, "config", "remote.origin.uploadpack", script);
    const result = await runSyncExecute("pull", f.root, undefined, pin(f, "merge"));
    expect(result.outcome).not.toBe("succeeded");
    expect(git(f.root, "log", "--format=%s", "-1")).toBe("Person");
    expect(git(f.root, "log", "--format=%s", "-3")).not.toContain("Incoming");
  });

  it("still fails a pull that did not move the branch", async () => {
    const f = repositories();
    write(f.root, "README.md", "local edit\n");
    diverge(f, { "README.md": "remote edit\n" });
    const before = git(f.root, "rev-parse", "HEAD");
    const result = await runSyncExecute("pull", f.root, undefined, pin(f, "merge"));
    expect(result.outcome).not.toBe("succeeded");
    expect(git(f.root, "rev-parse", "HEAD")).toBe(before);
  });
});

// The undo of a strategy pull that stopped in the middle of a merge runs inside the hold the pull
// took, so a runtime write never starts between the stop and the undo (#4659 review).
describe("the undo of a stopped pull", () => {
  it("runs inside the workspace write gate and checkout reservation the pull holds", async () => {
    const f = repositories();
    write(f.incoming, "conflict.txt", "theirs\n");
    git(f.incoming, "add", "--all");
    git(f.incoming, "commit", "--quiet", "-m", "Incoming");
    git(f.incoming, "push", "--quiet", "origin", "main");
    write(f.root, "conflict.txt", "ours\n");
    git(f.root, "add", "--all");
    git(f.root, "commit", "--quiet", "-m", "Local");
    const gateOpenDuring: Record<string, boolean> = {};
    const admission = createCodingRunAdmission();
    const reserveCheckoutMutation = (workspaceRoot: string): (() => void) | undefined =>
      admission.reserveBranchChange({ runId: "", workspaceRoot });
    const runner: GitProcessRunner = (args, options) => {
      const command = gitSubcommand(args) ?? "";
      if (args.includes("--abort")) {
        gateOpenDuring.abort = openNativeWriteGateEntries() > 0;
        gateOpenDuring.checkout = admission.branchChangeInProgress(f.root);
      }
      if (["merge", "rebase", "diff", "ls-files", "update-ref"].includes(command))
        return gitWorktreeWriteRunner(args, options);
      return ["fetch", "ls-remote"].includes(command)
        ? defaultGitNetworkProcessRunner(args, options)
        : defaultGitProcessRunner(args, options);
    };
    const result = await runSyncExecute("pull", f.root, undefined, {
      ...pin(f, "merge"),
      runner,
      reserveCheckoutMutation,
    });
    expect(result.conflict).toMatchObject({ restored: true, files: ["conflict.txt"] });
    expect(gateOpenDuring).toEqual({ abort: true, checkout: true });
    expect(admission.branchChangeInProgress(f.root)).toBe(false);
  });
});

// What a conflicted pull's undo runs with and records (#4659 review).
describe("the undo of a pull's conflicted join", () => {
  function conflicted(): Repositories {
    const f = repositories();
    write(f.incoming, "conflict.txt", "theirs\n");
    git(f.incoming, "add", "--all");
    git(f.incoming, "commit", "--quiet", "-m", "Incoming");
    git(f.incoming, "push", "--quiet", "origin", "main");
    write(f.root, "conflict.txt", "ours\n");
    git(f.root, "add", "--all");
    git(f.root, "commit", "--quiet", "-m", "Local");
    return f;
  }

  function routing(seen: { command: string; timeoutMs: number }[]): GitProcessRunner {
    return (args, options) => {
      const command = gitSubcommand(args) ?? "";
      if (args.includes("--abort")) seen.push({ command, timeoutMs: options.timeoutMs });
      if (["merge", "rebase", "diff", "ls-files", "update-ref"].includes(command))
        return gitWorktreeWriteRunner(args, options);
      return ["fetch", "ls-remote"].includes(command)
        ? defaultGitNetworkProcessRunner(args, options)
        : defaultGitProcessRunner(args, options);
    };
  }

  it.each(["merge", "rebase"] as const)(
    "gives the %s abort the join's own time, not the sync bound, and records that it was undone",
    async (strategy) => {
      const f = conflicted();
      const seen: { command: string; timeoutMs: number }[] = [];
      const activity = captureActivityLog();
      const result = await runSyncExecute("pull", f.root, undefined, {
        ...pin(f, strategy),
        runner: routing(seen),
        timeoutMs: 3_000,
        activityLog: activity.sink,
        correlationId: "synthetic-undo-pull",
      });
      expect(result.conflict).toMatchObject({ restored: true, files: ["conflict.txt"] });
      expect(seen.map(({ command }) => command)).toEqual([strategy]);
      expect(seen[0]?.timeoutMs).toBeGreaterThanOrEqual(JOIN_TIMEOUT_MS);
      const undone = activity.events.find(
        (event) => event.op === "git.sync.destination-pin.stopped",
      );
      expect(undone).toMatchObject({
        correlationId: "synthetic-undo-pull",
        errorKind: "conflict",
        extra: { stage: "join-undone", undone: `${strategy}-aborted` },
      });
    },
  );
});

// A branch switched while the fetch runs is not the branch the card reviewed (#4659 review).
describe("a pull whose branch is switched while the fetch runs", () => {
  it.each(["merge", "rebase"] as const)(
    "joins nothing into the other branch and stops as changed since the review (%s)",
    async (strategy) => {
      const f = repositories();
      write(f.incoming, "incoming.txt", "incoming\n");
      git(f.incoming, "add", "--all");
      git(f.incoming, "commit", "--quiet", "-m", "Incoming");
      git(f.incoming, "push", "--quiet", "origin", "main");
      write(f.root, "local.txt", "local\n");
      git(f.root, "add", "--all");
      git(f.root, "commit", "--quiet", "-m", "Local");
      git(f.root, "branch", "release");
      const mainBefore = git(f.root, "rev-parse", "main");
      const releaseBefore = git(f.root, "rev-parse", "release");
      const runner: GitProcessRunner = async (args, options) => {
        const command = gitSubcommand(args) ?? "";
        if (["merge", "rebase", "diff", "ls-files", "update-ref"].includes(command))
          return gitWorktreeWriteRunner(args, options);
        if (!["fetch", "ls-remote"].includes(command))
          return defaultGitProcessRunner(args, options);
        const fetched = await defaultGitNetworkProcessRunner(args, options);
        if (command === "fetch") git(f.root, "switch", "--quiet", "release");
        return fetched;
      };
      let changed = 0;
      const result = await runSyncExecute("pull", f.root, undefined, {
        ...pin(f, strategy, () => {
          changed += 1;
        }),
        runner,
      });
      expect(changed).toBe(1);
      expect(result.outcome).not.toBe("succeeded");
      expect(git(f.root, "rev-parse", "main")).toBe(mainBefore);
      expect(git(f.root, "rev-parse", "release")).toBe(releaseBefore);
    },
  );
});

describe("a pull no card reviewed", () => {
  it("is a success when the diffstat of a fast-forward would fill the output cap", async () => {
    const f = repositories();
    const files = Object.fromEntries(
      Array.from({ length: 400 }, (_unused, at) => [
        `generated/a-rather-long-directory-name/and-a-long-file-name-number-${String(at)}.txt`,
        `${String(at)}\n`,
      ]),
    );
    for (const [file, content] of Object.entries(files)) write(f.incoming, file, content);
    git(f.incoming, "add", "--all");
    git(f.incoming, "commit", "--quiet", "-m", "Incoming");
    git(f.incoming, "push", "--quiet", "origin", "main");
    const result = await runSyncExecute("pull", f.root, undefined, { maxBytes: 4096 });
    expect(result.outcome).toBe("succeeded");
    expect(git(f.root, "log", "--format=%s", "-1")).toBe("Incoming");
  });

  it("names an ordinary untracked file in the way as such, never as a file Git ignores", async () => {
    const f = repositories();
    write(f.incoming, "notes.txt", "from the remote\n");
    git(f.incoming, "add", "--all");
    git(f.incoming, "commit", "--quiet", "-m", "Incoming");
    git(f.incoming, "push", "--quiet", "origin", "main");
    // What a pull killed half-way leaves behind: a file of the incoming commit, untracked.
    write(f.root, "notes.txt", "left by the killed pull\n");
    const result = await runSyncExecute("pull", f.root, undefined, {});
    expect(result.outcome).toBe("dirty-worktree");
    expect(git(f.root, "log", "--format=%s", "-1")).toBe("Base");
  });

  it("refuses a remote that is not the branch's upstream, without fetching it or moving the branch", async () => {
    const f = repositories();
    const other = join(dirname(f.root), "other.git");
    git(dirname(f.root), "clone", "--quiet", "--bare", f.remote, other);
    git(f.root, "remote", "add", "other", other);
    const before = git(f.root, "rev-parse", "HEAD");
    const log = captureActivityLog();
    const result = await runSyncExecute("pull", f.root, "other", {
      activityLog: log.sink,
      correlationId: "unreviewed-other-remote",
    });
    expect(result.outcome).not.toBe("up-to-date");
    expect(result.outcome).not.toBe("succeeded");
    expect(git(f.root, "rev-parse", "HEAD")).toBe(before);
    expect(git(f.root, "for-each-ref", "refs/remotes/other")).toBe("");
    // The refusal is said on the sync's own log line, under the sync's correlation.
    const stopped = log.withOp("git.sync.destination-pin.stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({
      correlationId: "unreviewed-other-remote",
      errorKind: "invalid-request",
      extra: { stage: "other-remote" },
    });
  });
});
