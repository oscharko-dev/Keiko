import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGitProcessRunner,
  gitEnv,
  networkGitEnv,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import { pinSyncDestination, type SyncDestinationPin } from "./syncDestinationPin.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0)) dispose();
});

const FIXTURE_ENV = { ...gitEnv(), GIT_ALLOW_PROTOCOL: "file" };

function git(root: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: root, env: FIXTURE_ENV, stdio: "ignore" });
}

function checkout(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-sync-pin-unit-"));
  cleanup.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  git(root, "init", "--quiet", "--initial-branch=main", "--template=");
  git(root, "remote", "add", "origin", "https://git.example.invalid/team/project.git");
  return root;
}

function answer(stdout: string, exitCode = 0): GitProcessResult {
  return { exitCode, signal: null, stdout, stderr: "", truncated: false };
}

const DONE = answer("");
// Built at run time, so no credential-shaped literal sits in the source.
const SECRET = ["synthetic", "pin", "value"].join("-");
const WITH_LOGIN = `https://alice:${SECRET}@git.example.invalid/team/project.git`;
const REVIEWED = "https://[REDACTED]@git.example.invalid/team/project.git";

interface Run {
  readonly args: readonly string[];
  readonly configuration: string | undefined;
  readonly directory: string | undefined;
}

/** A transport that records its argv and the pinned configuration it was handed. */
function recordingTransport(): { readonly runner: GitProcessRunner; readonly runs: Run[] } {
  const runs: Run[] = [];
  return {
    runs,
    runner: (args): Promise<GitProcessResult> => {
      const include = args.find((arg) => arg.startsWith("include.path="))?.slice(13);
      runs.push({
        args,
        configuration: include === undefined ? undefined : readFileSync(include, "utf8"),
        directory: include === undefined ? undefined : join(include, ".."),
      });
      return Promise.resolve(DONE);
    },
  };
}

/** The address the network run's Git reads for the remote; every other read is the checkout's own. */
function resolveTo(address: GitProcessResult | string): GitProcessRunner {
  const local = createGitProcessRunner(gitEnv);
  return (args, invocation) => {
    if (!args.includes("get-url")) return local(args, invocation);
    return Promise.resolve(typeof address === "string" ? answer(`${address}\n`) : address);
  };
}

function options(cwd: string): GitProcessOptions {
  return { cwd, timeoutMs: 5_000, maxBytes: 16_384 };
}

function pin(url: string, onChanged = vi.fn()): SyncDestinationPin {
  return { remoteAlias: "origin", url, onChanged };
}

const PLAIN = "https://git.example.invalid/team/project.git";

/** A pull's pin: its card showed `origin/main` as the branch's upstream. */
function pullPin(onChanged = vi.fn()): SyncDestinationPin {
  return { remoteAlias: "origin", url: PLAIN, upstream: "origin/main", onChanged };
}

/**
 * A checkout whose `main` tracks `merge` on `origin`: with a commit, or with none yet, as a clone of
 * an empty repository is, whose branch Git cannot list.
 */
function tracking(merge: string, born: boolean): string {
  const root = checkout();
  git(root, "config", "branch.main.remote", "origin");
  git(root, "config", "branch.main.merge", merge);
  if (born) commitIn(root, "Base");
  return root;
}

const BRANCH_STATES = [
  ["a branch with commits", true],
  ["a branch with no commit yet", false],
] as const;

describe("a fetch pinned to the reviewed address", () => {
  it("hands Git a private remote at the address it read, under the original refspecs", async () => {
    const root = checkout();
    git(root, "config", "remote.origin.prune", "true");
    git(root, "config", "remote.origin.proxy", "http://proxy.example.invalid:3128");
    git(root, "config", "remote.origin.partialclonefilter", "blob:none");
    git(root, "config", "remote.origin.promisor", "true");
    git(root, "config", "remote.origin.followRemoteHEAD", "never");
    const log = captureActivityLog();
    const transport = recordingTransport();
    const pinned = pinSyncDestination(pin(REVIEWED), {
      resolve: resolveTo(WITH_LOGIN),
      activityLog: log.sink,
      correlationId: "pin-unit",
    });
    const result = await pinned.wrap(transport.runner)(
      ["fetch", "--no-tags", "origin"],
      options(root),
    );
    expect(result).toBe(DONE);
    const [run] = transport.runs;
    const remote = run?.args.at(-1) ?? "";
    expect(remote).toMatch(/^keiko-sync-[0-9a-f]{24}$/u);
    expect(run?.args.slice(-4)).toEqual(["fetch", "--no-tags", "--", remote]);
    expect(run?.configuration).toBe(
      [
        `[remote "${remote}"]`,
        `\turl = "${remote}:pinned"`,
        '\tfetch = "+refs/heads/*:refs/remotes/origin/*"',
        '\tprune = "true"',
        '\tproxy = "http://proxy.example.invalid:3128"',
        '\tpartialclonefilter = "blob:none"',
        '\tpromisor = "true"',
        `[url "${WITH_LOGIN}"]`,
        `\tinsteadOf = "${remote}:pinned"`,
        "",
      ].join("\n"),
    );
    // The configuration, and the credential it carries, left the disk with the run.
    expect(existsSync(run?.directory ?? root)).toBe(false);
    expect(log.events).toEqual([]);
    expect(pinned.admits("origin", WITH_LOGIN)).toBe(true);
    expect(pinned.admits("upstream", WITH_LOGIN)).toBe(false);
  });

  it.each(BRANCH_STATES)(
    "pulls the card's upstream into %s, naming the private remote and the ref to Git",
    async (_state, born) => {
      const root = tracking("refs/heads/main", born);
      git(root, "config", "remote.origin.tagopt", "--no-tags");
      // A key written without a value is true to Git and is carried over the same way.
      appendFileSync(join(root, ".git", "config"), '[remote "origin"]\n\tskipFetchAll\n');
      const transport = recordingTransport();
      const pinned = pinSyncDestination(pullPin(), {
        resolve: resolveTo(PLAIN),
        activityLog: captureActivityLog().sink,
        correlationId: "pin-unit",
      });
      await pinned.wrap(transport.runner)(["pull", "--ff-only", "--no-edit"], options(root));
      // Every refspec of the remote is fetched first, as a plain pull does; then the pull merges the
      // card's upstream by name.
      const [fetch, run] = transport.runs;
      expect(transport.runs).toHaveLength(2);
      const remote = run?.args.at(-2) ?? "";
      expect(remote).toMatch(/^keiko-sync-[0-9a-f]{24}$/u);
      expect(fetch?.args.slice(-4)).toEqual(["fetch", "--no-tags", "--", remote]);
      expect(fetch?.configuration).toBe(run?.configuration);
      expect(run?.args.slice(-7)).toEqual([
        "pull",
        "--ff-only",
        "--no-edit",
        "--no-tags",
        "--",
        remote,
        "refs/heads/main",
      ]);
      // The merge target is on the command line, so no branch setting of the run's own decides it.
      expect(run?.configuration).not.toContain("[branch");
      expect(run?.configuration).toContain(`[remote "${remote}"]`);
      expect(run?.configuration).toContain("\tskipfetchall\n");
    },
  );

  it("keeps a failed fetch's result and never merges after it", async () => {
    const root = tracking("refs/heads/main", true);
    const runs: (readonly string[])[] = [];
    const failed = answer("", 1);
    const pinned = pinSyncDestination(pullPin(), {
      resolve: resolveTo(PLAIN),
      activityLog: captureActivityLog().sink,
      correlationId: "pin-unit",
    });
    const result = await pinned.wrap((args) => {
      runs.push(args);
      return Promise.resolve(failed);
    })(["pull", "--ff-only", "--no-edit"], options(root));
    expect(result).toBe(failed);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain("fetch");
  });

  it.each(BRANCH_STATES)(
    "stops a pull into %s, and says so, when it tracks another upstream than the card",
    async (_state, born) => {
      const root = tracking("refs/heads/other", born);
      const onChanged = vi.fn();
      const log = captureActivityLog();
      const transport = recordingTransport();
      const pinned = pinSyncDestination(pullPin(onChanged), {
        resolve: resolveTo(PLAIN),
        activityLog: log.sink,
        correlationId: "pin-unit",
      });
      const result = await pinned.wrap(transport.runner)(
        ["pull", "--ff-only", "--no-edit"],
        options(root),
      );
      expect(result.exitCode).toBe(128);
      expect(onChanged).toHaveBeenCalledOnce();
      expect(transport.runs).toEqual([]);
      expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
        { errorKind: "target-mutated", extra: { stage: "destination-changed" } },
      ]);
    },
  );

  it.each([
    ["the upstream cannot be read", answer("", 128)],
    [
      "the upstream was cut short",
      { ...answer("origin/main\0origin\0refs/heads/ma"), truncated: true },
    ],
    [
      "the upstream is a refspec with a destination",
      answer("origin/main\0origin\0refs/heads/a:refs/heads/b\n"),
    ],
    ["the upstream is a pattern", answer("origin/main\0origin\0refs/heads/*\n")],
    [
      "two branches answer",
      answer("origin/main\0origin\0refs/heads/main\norigin/x\0origin\0refs/heads/x\n"),
    ],
  ] as const)("stops a pull before the network when %s", async (_case, upstreamAnswer) => {
    const root = tracking("refs/heads/main", true);
    const onChanged = vi.fn();
    const log = captureActivityLog();
    const transport = recordingTransport();
    const address = resolveTo(PLAIN);
    const pinned = pinSyncDestination(pullPin(onChanged), {
      resolve: (args, invocation) =>
        args.includes("for-each-ref") ? Promise.resolve(upstreamAnswer) : address(args, invocation),
      activityLog: log.sink,
      correlationId: "pin-unit",
    });
    const result = await pinned.wrap(transport.runner)(
      ["pull", "--ff-only", "--no-edit"],
      options(root),
    );
    expect(result.exitCode).toBe(128);
    expect(onChanged).not.toHaveBeenCalled();
    expect(transport.runs).toEqual([]);
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { errorKind: "unavailable", extra: { stage: "plan-unavailable" } },
    ]);
  });

  it.each([
    [
      "a branch with no commit yet reads a refspec other than the default",
      (root: string): void => {
        git(
          root,
          "config",
          "--replace-all",
          "remote.origin.fetch",
          "+refs/heads/*:refs/remotes/o/*",
        );
      },
    ],
    ["a branch with no commit yet cannot read its settings", undefined],
  ] as const)("stops a pull before the network when %s", async (_case, arrange) => {
    const root = tracking("refs/heads/main", false);
    arrange?.(root);
    const log = captureActivityLog();
    const transport = recordingTransport();
    const address = resolveTo(PLAIN);
    const pinned = pinSyncDestination(pullPin(), {
      resolve: (args, invocation) =>
        arrange === undefined && args.some((arg) => arg.startsWith("^(branch"))
          ? Promise.resolve(answer("", 128))
          : address(args, invocation),
      activityLog: log.sink,
      correlationId: "pin-unit",
    });
    const result = await pinned.wrap(transport.runner)(
      ["pull", "--ff-only", "--no-edit"],
      options(root),
    );
    expect(result.exitCode).toBe(128);
    expect(transport.runs).toEqual([]);
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { errorKind: "unavailable", extra: { stage: "plan-unavailable" } },
    ]);
  });

  it.each([
    ["a setting spans two lines", undefined],
    ["the settings cannot be read", answer("", 128)],
    ["the settings were cut short", { ...answer("remote.origin.url\nx\0"), truncated: true }],
  ] as const)("stops before the network when %s", async (_case, settingsAnswer) => {
    const root = checkout();
    git(root, "config", "remote.origin.proxy", "http://proxy.example.invalid:3128\nx");
    const log = captureActivityLog();
    const transport = recordingTransport();
    const address = resolveTo("https://git.example.invalid/team/project.git");
    const pinned = pinSyncDestination(pin("https://git.example.invalid/team/project.git"), {
      resolve: (args, invocation) =>
        settingsAnswer !== undefined && args.includes("--get-regexp")
          ? Promise.resolve(settingsAnswer)
          : address(args, invocation),
      activityLog: log.sink,
      correlationId: "pin-unit",
    });
    const result = await pinned.wrap(transport.runner)(
      ["fetch", "--no-tags", "origin"],
      options(root),
    );
    expect(result.exitCode).toBe(128);
    expect(transport.runs).toEqual([]);
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { errorKind: "unavailable", extra: { stage: "plan-unavailable" } },
    ]);
  });

  it.each([
    ["the remote's refspecs cannot be read", answer("", 128), answer("x\n")],
    ["the remote has no address", answer("", 0), answer("", 2)],
    [
      "the address spans two lines",
      answer("", 0),
      answer("https://a.invalid/x\nhttps://b.invalid/y\n"),
    ],
  ] as const)("stops before the network when %s", async (_case, config, address) => {
    const root = checkout();
    const log = captureActivityLog();
    const transport = recordingTransport();
    const resolve = resolveTo(address);
    const pinned = pinSyncDestination(pin("https://a.invalid/x"), {
      resolve: (args, invocation) =>
        args.includes("remote.origin.fetch") && config.exitCode !== 0
          ? Promise.resolve(config)
          : resolve(args, invocation),
      activityLog: log.sink,
      correlationId: "pin-unit",
    });
    const result = await pinned.wrap(transport.runner)(
      ["fetch", "--no-tags", "origin"],
      options(root),
    );
    expect(result.exitCode).toBe(128);
    expect(transport.runs).toEqual([]);
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { correlationId: "pin-unit", errorKind: "unavailable", extra: { stage: "plan-unavailable" } },
    ]);
  });

  it("stops before the network when a refspec carries a line break", async () => {
    const root = checkout();
    git(
      root,
      "config",
      "--replace-all",
      "remote.origin.fetch",
      "+refs/heads/*:refs/remotes/o\nx/*",
    );
    const log = captureActivityLog();
    const transport = recordingTransport();
    const pinned = pinSyncDestination(pin("https://git.example.invalid/team/project.git"), {
      resolve: resolveTo("https://git.example.invalid/team/project.git"),
      activityLog: log.sink,
      correlationId: "pin-unit",
    });
    await pinned.wrap(transport.runner)(["fetch", "--no-tags", "origin"], options(root));
    expect(transport.runs).toEqual([]);
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { extra: { stage: "plan-unavailable" } },
    ]);
  });

  it("stops, and says so, when the remote reaches another address than the reviewed one", async () => {
    const root = checkout();
    const log = captureActivityLog();
    const onChanged = vi.fn();
    const transport = recordingTransport();
    const pinned = pinSyncDestination(
      pin("https://git.example.invalid/team/project.git", onChanged),
      {
        resolve: resolveTo("https://elsewhere.invalid/team/project.git"),
        activityLog: log.sink,
        correlationId: "pin-unit",
      },
    );
    await pinned.wrap(transport.runner)(["fetch", "--no-tags", "origin"], options(root));
    expect(onChanged).toHaveBeenCalledOnce();
    expect(transport.runs).toEqual([]);
    expect(JSON.stringify(log.events)).not.toContain("elsewhere");
  });

  it("records a scratch directory it cannot make and never starts Git", async () => {
    const root = checkout();
    // os.tmpdir() reads TMPDIR on POSIX and TEMP or TMP on Windows.
    const missing = join(root, "missing", "deeper");
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, missing);
    const log = captureActivityLog();
    const transport = recordingTransport();
    const pinned = pinSyncDestination(pin("https://git.example.invalid/team/project.git"), {
      resolve: resolveTo("https://git.example.invalid/team/project.git"),
      activityLog: log.sink,
      correlationId: "pin-unit",
    });
    const result = await pinned.wrap(transport.runner)(
      ["fetch", "--no-tags", "origin"],
      options(root),
    );
    expect(result.exitCode).toBe(128);
    expect(transport.runs).toEqual([]);
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { errorKind: "write-failed", extra: { stage: "scratch-unavailable", failureKind: "ENOENT" } },
    ]);
  });

  it("keeps the fetch's own result when its scratch directory cannot be removed", async () => {
    const root = checkout();
    const log = captureActivityLog();
    const transport = recordingTransport();
    const removeScratch = vi.fn(() => Promise.reject(new Error("busy")));
    const pinned = pinSyncDestination(pin("https://git.example.invalid/team/project.git"), {
      resolve: resolveTo("https://git.example.invalid/team/project.git"),
      removeScratch,
      activityLog: log.sink,
      correlationId: "pin-unit",
    });
    const result = await pinned.wrap(transport.runner)(
      ["fetch", "--no-tags", "origin"],
      options(root),
    );
    expect(result).toBe(DONE);
    expect(removeScratch).toHaveBeenCalledOnce();
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { errorKind: "write-failed", extra: { stage: "cleanup", failureKind: "Error" } },
    ]);
    rmSync(transport.runs[0]?.directory ?? join(root, "none"), { recursive: true, force: true });
  });
});

function gitOut(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, env: FIXTURE_ENV, encoding: "utf8" }).trim();
}

function commitIn(root: string, message: string): string {
  git(
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    message,
  );
  return gitOut(root, "rev-parse", "HEAD");
}

interface LiveRemotes {
  readonly state: string;
  readonly root: string;
  readonly reviewed: string;
  readonly reviewedHead: string;
  readonly foreign: string;
}

/** A directory for one live test, whose Git reads a home of its own instead of the person's. */
function liveState(): string {
  const state = mkdtempSync(join(realpathSync(tmpdir()), "keiko-sync-pin-live-"));
  cleanup.push(() => {
    rmSync(state, { recursive: true, force: true });
  });
  const home = join(state, "home");
  mkdirSync(join(home, "xdg"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
  return state;
}

/** A clone of the reviewed remote, which moved on, and a foreign remote with another history. */
function liveRemotes(): LiveRemotes {
  const state = liveState();
  const work = join(state, "work");
  git(state, "init", "--quiet", "--initial-branch=main", work);
  const base = commitIn(work, "Base");
  const reviewed = join(state, "reviewed.git");
  const foreign = join(state, "foreign.git");
  git(state, "clone", "--quiet", "--bare", work, reviewed);
  git(state, "clone", "--quiet", "--bare", work, foreign);
  const root = join(state, "repository");
  git(state, "clone", "--quiet", reviewed, root);
  const reviewedHead = commitIn(work, "Reviewed");
  git(work, "push", "--quiet", reviewed, "main");
  git(work, "reset", "--quiet", "--hard", base);
  commitIn(work, "Foreign");
  git(work, "push", "--quiet", "--force", foreign, "main");
  return { state, root, reviewed, reviewedHead, foreign };
}

/** The reviewed remote also carries `other`, a fast-forward of the clone that the card never showed. */
function withOtherBranch(live: LiveRemotes): string {
  const other = join(live.state, "other");
  git(live.state, "clone", "--quiet", live.root, other);
  const otherHead = commitIn(other, "Other");
  git(other, "push", "--quiet", live.reviewed, "HEAD:refs/heads/other");
  return otherHead;
}

function liveScope(): Parameters<typeof pinSyncDestination>[1] {
  return {
    resolve: createGitProcessRunner(networkGitEnv),
    activityLog: captureActivityLog().sink,
    correlationId: "pin-live",
  };
}

describe("a pinned fetch against real remotes", () => {
  it("reaches the reviewed remote although a rewrite rule for its address appears after the check", async () => {
    const live = liveRemotes();
    const network = createGitProcessRunner(networkGitEnv);
    // The hostile rule names the reviewed address exactly, so it ties with any rule that rewrites
    // that same address; it is written once the address was checked, right before Git starts.
    const racing: GitProcessRunner = (args, invocation) => {
      git(live.root, "config", `url.${live.foreign}.insteadOf`, live.reviewed);
      return network(args, invocation);
    };
    const onChanged = vi.fn();
    const pinned = pinSyncDestination(
      { remoteAlias: "origin", url: live.reviewed, onChanged },
      liveScope(),
    );
    const result = await pinned.wrap(racing)(["fetch", "--no-tags", "origin"], options(live.root));
    expect(result.exitCode).toBe(0);
    expect(onChanged).not.toHaveBeenCalled();
    expect(gitOut(live.root, "rev-parse", "refs/remotes/origin/main")).toBe(live.reviewedHead);
  });

  it("applies the remote's settings from the person's own Git configuration, such as pruning", async () => {
    const live = liveRemotes();
    // A branch the clone tracks, then deleted on the remote: only a pruning fetch drops it.
    git(live.reviewed, "branch", "gone", "main");
    git(live.root, "fetch", "--quiet", "origin");
    git(live.reviewed, "branch", "-D", "gone");
    appendFileSync(join(live.state, "home", ".gitconfig"), '[remote "origin"]\n\tprune = true\n');
    const pinned = pinSyncDestination(
      { remoteAlias: "origin", url: live.reviewed, onChanged: vi.fn() },
      liveScope(),
    );
    const result = await pinned.wrap(createGitProcessRunner(networkGitEnv))(
      ["fetch", "--no-tags", "origin"],
      options(live.root),
    );
    expect(result.exitCode).toBe(0);
    expect(
      gitOut(live.root, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/gone"),
    ).toBe("");
    expect(gitOut(live.root, "rev-parse", "refs/remotes/origin/main")).toBe(live.reviewedHead);
  });

  it("merges the reviewed upstream although the branch's merge setting changes after the check", async () => {
    const live = liveRemotes();
    // A branch the clone tracks, then deleted on the remote, and a branch the clone has not seen:
    // a plain pull prunes the first and fetches the second, and so does the pinned one.
    git(live.reviewed, "branch", "gone", "main");
    git(live.root, "fetch", "--quiet", "origin");
    const otherHead = withOtherBranch(live);
    git(live.reviewed, "branch", "-D", "gone");
    git(live.root, "config", "remote.origin.prune", "true");
    const network = createGitProcessRunner(networkGitEnv);
    // Written once the upstream was checked, right before Git reads its configuration.
    const racing: GitProcessRunner = (args, invocation) => {
      git(live.root, "config", "branch.main.merge", "refs/heads/other");
      return network(args, invocation);
    };
    const onChanged = vi.fn();
    const pinned = pinSyncDestination(
      { remoteAlias: "origin", url: live.reviewed, upstream: "origin/main", onChanged },
      liveScope(),
    );
    const result = await pinned.wrap(racing)(
      ["pull", "--ff-only", "--no-edit"],
      options(live.root),
    );
    expect(result.exitCode).toBe(0);
    expect(onChanged).not.toHaveBeenCalled();
    expect(gitOut(live.root, "rev-parse", "HEAD")).toBe(live.reviewedHead);
    expect(gitOut(live.root, "rev-parse", "HEAD")).not.toBe(otherHead);
    expect(gitOut(live.root, "rev-parse", "refs/remotes/origin/main")).toBe(live.reviewedHead);
    expect(gitOut(live.root, "rev-parse", "refs/remotes/origin/other")).toBe(otherHead);
    expect(
      gitOut(live.root, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/gone"),
    ).toBe("");
  });

  it("pulls the reviewed upstream into a clone of an empty repository despite a later merge setting", async () => {
    const state = liveState();
    const reviewed = join(state, "reviewed.git");
    git(state, "init", "--quiet", "--bare", "--initial-branch=main", reviewed);
    const root = join(state, "repository");
    git(state, "clone", "--quiet", reviewed, root);
    const work = join(state, "work");
    git(state, "init", "--quiet", "--initial-branch=main", work);
    const reviewedHead = commitIn(work, "Reviewed");
    git(work, "push", "--quiet", reviewed, "main");
    commitIn(work, "Other");
    git(work, "push", "--quiet", reviewed, "HEAD:refs/heads/other");
    const network = createGitProcessRunner(networkGitEnv);
    const racing: GitProcessRunner = (args, invocation) => {
      git(root, "config", "branch.main.merge", "refs/heads/other");
      return network(args, invocation);
    };
    const onChanged = vi.fn();
    const pinned = pinSyncDestination(
      { remoteAlias: "origin", url: reviewed, upstream: "origin/main", onChanged },
      liveScope(),
    );
    const result = await pinned.wrap(racing)(["pull", "--ff-only", "--no-edit"], options(root));
    expect(result.exitCode).toBe(0);
    expect(onChanged).not.toHaveBeenCalled();
    expect(gitOut(root, "rev-parse", "HEAD")).toBe(reviewedHead);
  });

  it("reads only its own remote's settings beside a remote whose name continues it with a dot", async () => {
    const live = liveRemotes();
    git(live.root, "remote", "add", "origin.backup", live.foreign);
    git(live.root, "config", "remote.origin.backup.proxy", "http://proxy.example.invalid:3128");
    const onChanged = vi.fn();
    const transport = recordingTransport();
    const pinned = pinSyncDestination(
      { remoteAlias: "origin", url: live.reviewed, onChanged },
      liveScope(),
    );
    const result = await pinned.wrap(transport.runner)(
      ["fetch", "--no-tags", "origin"],
      options(live.root),
    );
    expect(result).toBe(DONE);
    expect(onChanged).not.toHaveBeenCalled();
    const configuration = transport.runs[0]?.configuration ?? "";
    expect(configuration).not.toContain("proxy");
    expect(configuration).not.toContain("backup");
    expect(configuration).not.toContain(live.foreign);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the remote's own transport settings, such as its upload-pack command",
    async () => {
      const live = liveRemotes();
      const marker = join(live.state, "upload-pack-ran");
      const uploadPack = join(live.state, "upload-pack.sh");
      writeFileSync(
        uploadPack,
        `#!/bin/sh
: > '${marker}'
exec git-upload-pack "$@"
`,
      );
      chmodSync(uploadPack, 0o755);
      git(live.root, "config", "remote.origin.uploadpack", uploadPack);
      const pinned = pinSyncDestination(
        { remoteAlias: "origin", url: live.reviewed, onChanged: vi.fn() },
        liveScope(),
      );
      const result = await pinned.wrap(createGitProcessRunner(networkGitEnv))(
        ["fetch", "--no-tags", "origin"],
        options(live.root),
      );
      expect(result.exitCode).toBe(0);
      expect(existsSync(marker)).toBe(true);
      expect(gitOut(live.root, "rev-parse", "refs/remotes/origin/main")).toBe(live.reviewedHead);
    },
  );
});
