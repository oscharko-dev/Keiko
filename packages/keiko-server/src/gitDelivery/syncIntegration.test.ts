import { execFileSync } from "node:child_process";
import {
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
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultGitProcessRunner,
  GIT_BASE_ARGS,
  gitFileOnlySyncRunner,
  gitWorktreeWriteRunner,
  type GitProcessOptions,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import {
  LINEAR_RATIO_MAX,
  measureScaling,
  scalingRatio,
} from "../../../../tests/support/property-testing.js";
import {
  headChangedBeforeJoin,
  ignoredFileCheckUnavailable,
  ignoredFileWouldBeWritten,
  integrateTracking,
  meetIncoming,
  UNTRACKED_OVERWRITE_PHRASE,
  type PullIntegration,
} from "./syncIntegration.js";
import { BRANCH_UPSTREAM, pullInTwoSteps } from "./syncUnreviewedPull.js";
import { createPullJoinWitness, type PullJoinWitness } from "./syncPullRecovery.js";
import { isolateGitConfiguration } from "./gitFixtureConfiguration.test-support.js";

// How a pull joins what its fetch brought in, on real Git and real temporary repositories: never
// over a file Git ignores, never through a hook the incoming commits bring along.

const cleanup: (() => void)[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0)) dispose();
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-sync-integration-")));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Git as the person runs it, on an empty home: no developer configuration, no commit signer. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, encoding: "utf8" },
  ).trim();
}

function write(root: string, file: string, content: string, mode = 0o644): void {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
}

function commit(root: string, file: string, content: string, message: string): void {
  write(root, file, content);
  git(root, "add", "--force", file);
  git(root, "commit", "--quiet", "-m", message);
}

interface Fixture {
  readonly root: string;
  /** A second clone that publishes to the remote. */
  readonly incoming: string;
}

function fixture(files: Readonly<Record<string, string>> = { "README.md": "base\n" }): Fixture {
  const state = scratch();
  isolateGitConfiguration(join(state, "home"));
  const seed = join(state, "seed");
  git(state, "init", "--quiet", "--initial-branch=main", seed);
  for (const [file, content] of Object.entries(files)) write(seed, file, content);
  git(seed, "add", "--all");
  git(seed, "commit", "--quiet", "-m", "Base");
  const remote = join(state, "remote.git");
  git(state, "clone", "--quiet", "--bare", seed, remote);
  const root = join(state, "repository");
  git(state, "clone", "--quiet", remote, root);
  const incoming = join(state, "incoming");
  git(state, "clone", "--quiet", remote, incoming);
  return { root, incoming };
}

function publish(incoming: string): void {
  git(incoming, "push", "--quiet", "origin", "main");
}

function options(cwd: string): GitProcessOptions {
  return { cwd, maxBytes: 1_048_576, timeoutMs: 30_000 };
}

async function pull(root: string, cwd = root): ReturnType<typeof gitWorktreeWriteRunner> {
  const join_ = pullInTwoSteps(
    gitFileOnlySyncRunner,
    gitWorktreeWriteRunner,
    defaultGitProcessRunner,
  );
  return join_([...GIT_BASE_ARGS, "-C", cwd, "pull", "--ff-only", "--no-edit"], options(cwd));
}

async function integrate(
  root: string,
  integration: PullIntegration,
  cwd = root,
): ReturnType<typeof gitWorktreeWriteRunner> {
  git(root, "fetch", "--quiet", "origin");
  return integrateTracking(
    gitWorktreeWriteRunner,
    integration,
    "refs/remotes/origin/main",
    { ...options(cwd) },
    { read: defaultGitProcessRunner },
  );
}

describe("a pull no card reviewed", () => {
  it("fast-forwards the branch's upstream in two steps", async () => {
    const f = fixture();
    commit(f.incoming, "new.txt", "new\n", "Incoming");
    publish(f.incoming);
    const result = await pull(f.root);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(f.root, "new.txt"), "utf8")).toBe("new\n");
    expect(BRANCH_UPSTREAM).toBe("@{upstream}");
  });

  it("reports an up-to-date branch as Git does", async () => {
    const f = fixture();
    const result = await pull(f.root);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toLowerCase()).toContain("already up to date");
  });

  it("never replaces a file Git ignores, and keeps HEAD where it was", async () => {
    const f = fixture({ ".gitignore": ".env\n", "README.md": "base\n" });
    commit(f.incoming, ".env", "from the remote\n", "Incoming");
    publish(f.incoming);
    write(f.root, ".env", "the person's own settings\n");
    const before = git(f.root, "rev-parse", "HEAD");
    const result = await pull(f.root);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
    expect(readFileSync(join(f.root, ".env"), "utf8")).toBe("the person's own settings\n");
    expect(git(f.root, "rev-parse", "HEAD")).toBe(before);
  });

  it("stops when the remote deleted the branch's upstream, as git pull does, instead of reporting up to date", async () => {
    const f = fixture();
    git(f.root, "switch", "--quiet", "--create", "feature");
    commit(f.root, "f.txt", "feature\n", "Feature");
    git(f.root, "push", "--quiet", "--set-upstream", "origin", "feature");
    // The branch was merged and deleted on the remote; the checkout still has its tracking ref.
    git(f.incoming, "push", "--quiet", "origin", "--delete", "feature");
    expect(git(f.root, "rev-parse", "--verify", "refs/remotes/origin/feature")).toMatch(
      /^[0-9a-f]{40}$/u,
    );
    const before = git(f.root, "rev-parse", "HEAD");
    const result = await pull(f.root);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toLowerCase()).toContain("couldn't find remote ref");
    expect(git(f.root, "rev-parse", "HEAD")).toBe(before);
  });

  it("runs any other command as given", async () => {
    const f = fixture();
    const result = await pullInTwoSteps(
      gitFileOnlySyncRunner,
      gitWorktreeWriteRunner,
      defaultGitProcessRunner,
    )([...GIT_BASE_ARGS, "-C", f.root, "fetch", "--no-tags"], options(f.root));
    expect(result.exitCode).toBe(0);
  });
});

describe("the check for an ignored file in the way of a merge or rebase", () => {
  it.each(["merge", "rebase"] as const)(
    "refuses a %s that would write an ignored file, run from a subdirectory",
    async (integration) => {
      const f = fixture({ ".gitignore": ".env\n", "sub/keep.txt": "keep\n" });
      commit(f.incoming, ".env", "from the remote\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      write(f.root, ".env", "the person's own settings\n");
      const result = await integrate(f.root, integration, join(f.root, "sub"));
      expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
      expect(readFileSync(join(f.root, ".env"), "utf8")).toBe("the person's own settings\n");
    },
  );

  it.each(["merge", "rebase"] as const)(
    "refuses a %s that would write over an ignored file inside the subdirectory it runs in",
    async (integration) => {
      const f = fixture({ ".gitignore": ".env\n", "sub/keep.txt": "keep\n" });
      commit(f.incoming, "sub/.env", "from the remote\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      write(f.root, "sub/.env", "the person's own settings\n");
      const result = await integrate(f.root, integration, join(f.root, "sub"));
      expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
      expect(readFileSync(join(f.root, "sub", ".env"), "utf8")).toBe("the person's own settings\n");
    },
  );

  it.each(["merge", "rebase"] as const)(
    "refuses a %s whose incoming directory meets an ignored file of the same name",
    async (integration) => {
      const f = fixture({ ".gitignore": "a\n", "README.md": "base\n" });
      commit(f.incoming, "a/b.txt", "incoming\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      write(f.root, "a", "the person's own file\n");
      const result = await integrate(f.root, integration, f.root);
      expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
      expect(readFileSync(join(f.root, "a"), "utf8")).toBe("the person's own file\n");
    },
  );

  it.each(["merge", "rebase"] as const)(
    "refuses a %s whose incoming file meets an ignored directory of the same name",
    async (integration) => {
      const f = fixture({ ".gitignore": "a/\n", "README.md": "base\n" });
      commit(f.incoming, "a", "incoming\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      write(f.root, "a/mine.txt", "the person's own file\n");
      const result = await integrate(f.root, integration, f.root);
      expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
      expect(readFileSync(join(f.root, "a", "mine.txt"), "utf8")).toBe("the person's own file\n");
    },
  );

  it.each(["merge", "rebase"] as const)(
    "stops a %s whose ignored-file listing is not whole, without running Git",
    async (integration) => {
      const f = fixture({ ".gitignore": ".env\n", "README.md": "base\n" });
      commit(f.incoming, ".env", "from the remote\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      git(f.root, "fetch", "--quiet", "origin");
      // The read of the ignored files fails, as when its output is cut by the byte cap.
      const unreadable: typeof gitWorktreeWriteRunner = (args, runOptions) =>
        args.includes("ls-files")
          ? Promise.resolve({
              exitCode: 128,
              signal: null,
              stdout: "",
              stderr: "",
              truncated: true,
            })
          : gitWorktreeWriteRunner(args, runOptions);
      const result = await integrateTracking(
        unreadable,
        integration,
        "refs/remotes/origin/main",
        options(f.root),
        { read: defaultGitProcessRunner },
      );
      expect(result.exitCode).not.toBe(0);
      expect(ignoredFileCheckUnavailable(result)).toBe(true);
    },
  );

  it("refuses a rebase that replays a commit adding a file Git now ignores and no longer tracks", async () => {
    const f = fixture({ ".gitignore": "local.env\n", "README.md": "base\n" });
    commit(f.incoming, "new.txt", "incoming\n", "Incoming");
    publish(f.incoming);
    commit(f.root, "local.env", "tracked for a moment\n", "Add local.env");
    git(f.root, "rm", "--quiet", "--cached", "local.env");
    git(f.root, "commit", "--quiet", "-m", "Stop tracking local.env");
    write(f.root, "local.env", "the person's own settings\n");
    const result = await integrate(f.root, "rebase");
    expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
    expect(readFileSync(join(f.root, "local.env"), "utf8")).toBe("the person's own settings\n");
    expect(existsSync(join(f.root, ".git", "rebase-merge"))).toBe(false);
  });

  it.each(["merge", "rebase"] as const)(
    "refuses a %s whose incoming file differs from an ignored one only in case when Git ignores case",
    async (integration) => {
      const f = fixture({ ".gitignore": "*.cfg\n", "README.md": "base\n" });
      commit(f.incoming, "local.cfg", "from the remote\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      git(f.root, "config", "core.ignorecase", "true");
      write(f.root, "Local.cfg", "the person's own settings\n");
      const result = await integrate(f.root, integration);
      expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
      expect(readFileSync(join(f.root, "Local.cfg"), "utf8")).toBe("the person's own settings\n");
    },
  );

  // Git's own `icase` folds ASCII letters only; these names are met by Keiko's folding (#4659 review).
  it.each([
    ["merge", "Übergabe.env", "Übergabe.env"],
    ["rebase", "Übergabe.env", "Übergabe.env"],
    ["rebase", "Ärzte/zugang.env", "Ärzte/zugang.env"],
    ["merge", "übergabe.env", "Übergabe.env"],
    ["rebase", "ärzte/zugang.env", "Ärzte/zugang.env"],
  ] as const)(
    "refuses a %s writing %s over the ignored %s when Git ignores case",
    async (integration, incoming, own) => {
      const f = fixture({ ".gitignore": "*.env\n", "README.md": "base\n" });
      commit(f.incoming, incoming, "from the remote\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      git(f.root, "config", "core.ignorecase", "true");
      write(f.root, own, "the person's own settings\n");
      const result = await integrate(f.root, integration);
      expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
      expect(readFileSync(join(f.root, own), "utf8")).toBe("the person's own settings\n");
    },
  );

  it.each(["merge", "rebase"] as const)(
    "refuses a %s whose incoming file in an ignored directory differs from the file there only in a non-ASCII letter's case",
    async (integration) => {
      const f = fixture({ ".gitignore": ".idea/\n", "README.md": "base\n" });
      commit(f.incoming, ".idea/ärzte.xml", "from the remote\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      git(f.root, "config", "core.ignorecase", "true");
      write(f.root, ".idea/Ärzte.xml", "the person's own settings\n");
      const result = await integrate(f.root, integration);
      expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
      expect(readFileSync(join(f.root, ".idea", "Ärzte.xml"), "utf8")).toBe(
        "the person's own settings\n",
      );
    },
  );

  it.each([
    ["a non-ASCII letter's case", "übergabe.env", "Übergabe.env\0"],
    ["the decomposed form of a name", "Übergabe.env".normalize("NFD"), "Übergabe.env\0"],
    ["a letter a file system folds to ASCII", "ſecret.env", "secret.env\0"],
    ["a non-ASCII directory's case", "ärzte/zugang.env", "Ärzte/zugang.env\0"],
  ])("meets a path differing only in %s when Git ignores case", (_case, incoming, listing) => {
    expect(meetIncoming([incoming], listing, true).inTheWay).toBe(true);
    // Positive control: where Git compares names byte for byte, they are different files.
    expect(meetIncoming([incoming], listing, false).inTheWay).toBe(false);
  });

  it.each(["merge", "rebase"] as const)(
    "joins a %s whose incoming file sits in an ignored directory that does not hold that file",
    async (integration) => {
      const f = fixture({ ".gitignore": ".idea/\n", "README.md": "base\n" });
      commit(f.incoming, ".idea/shared.xml", "from the remote\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      write(f.root, ".idea/workspace.xml", "the person's own settings\n");
      const result = await integrate(f.root, integration);
      expect(result.exitCode).toBe(0);
      expect(readFileSync(join(f.root, ".idea", "workspace.xml"), "utf8")).toBe(
        "the person's own settings\n",
      );
      expect(readFileSync(join(f.root, ".idea", "shared.xml"), "utf8")).toBe("from the remote\n");
    },
  );

  it.each(["merge", "rebase"] as const)(
    "refuses a %s whose incoming file is the very file an ignored directory holds",
    async (integration) => {
      const f = fixture({ ".gitignore": ".idea/\n", "README.md": "base\n" });
      commit(f.incoming, ".idea/shared.xml", "from the remote\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      write(f.root, ".idea/shared.xml", "the person's own settings\n");
      const result = await integrate(f.root, integration);
      expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
      expect(readFileSync(join(f.root, ".idea", "shared.xml"), "utf8")).toBe(
        "the person's own settings\n",
      );
    },
  );

  /** Adds, in one local commit, more files than one listing of their names holds within 1 MiB. */
  function commitManyFiles(root: string): void {
    const stem = "a".repeat(200);
    const names: string[] = [];
    for (let index = 0; index < 6000; index += 1) {
      const name = `many/${stem}-${String(index).padStart(5, "0")}.txt`;
      names.push(name);
      write(root, name, "x\n");
    }
    // Positive control: the names alone no longer fit the byte bound of one read.
    expect(names.reduce((bytes, name) => bytes + name.length + 1, 0)).toBeGreaterThan(1_048_576);
    git(root, "add", "--all");
    git(root, "commit", "--quiet", "-m", "Many files");
  }

  it("rebases a branch whose unpushed commits add more files than one listing holds", async () => {
    const f = fixture({ ".gitignore": ".env\n", "README.md": "base\n" });
    commit(f.incoming, "new.txt", "incoming\n", "Incoming");
    publish(f.incoming);
    commitManyFiles(f.root);
    write(f.root, ".env", "the person's own settings\n");
    const result = await integrate(f.root, "rebase");
    expect(result.exitCode).toBe(0);
    expect(git(f.root, "log", "--format=%s", "-2").split("\n")).toEqual(["Many files", "Incoming"]);
    expect(readFileSync(join(f.root, ".env"), "utf8")).toBe("the person's own settings\n");
  });

  it("still refuses that rebase when one incoming file meets an ignored file", async () => {
    const f = fixture({ ".gitignore": ".env\n", "README.md": "base\n" });
    commit(f.incoming, ".env", "from the remote\n", "Incoming");
    publish(f.incoming);
    commitManyFiles(f.root);
    write(f.root, ".env", "the person's own settings\n");
    const before = git(f.root, "rev-parse", "HEAD");
    const result = await integrate(f.root, "rebase");
    expect(result.stderr.toLowerCase()).toContain(UNTRACKED_OVERWRITE_PHRASE);
    expect(git(f.root, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(f.root, ".env"), "utf8")).toBe("the person's own settings\n");
  });

  it("meets thousands of incoming paths with thousands of ignored entries in linear time", () => {
    const scaling = measureScaling({
      size: 1_500,
      // From 24,000 to 96,000 paths the linear rule measured 7.3, too close to the limit of 8.
      maximumSize: 6_000,
      build: (size: number) => ({
        incoming: Array.from(
          { length: size },
          (_unused, at) => `src/d${String(at % 97)}/f${String(at)}.ts`,
        ),
        listing: Array.from(
          { length: size },
          (_unused, at) => `cache/d${String(at % 89)}/g${String(at)}`,
        )
          .map((entry) => `${entry}\0`)
          .join(""),
      }),
      run: (input) => meetIncoming(input.incoming, input.listing, false),
    });
    expect(scalingRatio(scaling)).toBeLessThanOrEqual(LINEAR_RATIO_MAX);
  });

  it.each(["merge", "rebase"] as const)(
    "gives the %s join its own time, not what is left of the pull's fetch",
    async (integration) => {
      const f = fixture();
      commit(f.incoming, "new.txt", "incoming\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      git(f.root, "fetch", "--quiet", "origin");
      const seen: number[] = [];
      const recording: typeof gitWorktreeWriteRunner = (args, runOptions) => {
        if (args.includes(integration)) seen.push(runOptions.timeoutMs);
        return gitWorktreeWriteRunner(args, runOptions);
      };
      await integrateTracking(
        recording,
        integration,
        "refs/remotes/origin/main",
        { ...options(f.root), timeoutMs: 30_000 },
        { read: defaultGitProcessRunner },
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBeGreaterThan(30_000);
    },
  );

  it("joins when no ignored file is in the way", async () => {
    const f = fixture({ ".gitignore": ".env\n", "README.md": "base\n" });
    commit(f.incoming, "new.txt", "incoming\n", "Incoming");
    publish(f.incoming);
    commit(f.root, "local.txt", "local\n", "Local");
    const result = await integrate(f.root, "merge");
    expect(result.exitCode).toBe(0);
    expect(git(f.root, "rev-list", "--parents", "--max-count=1", "HEAD").split(" ")).toHaveLength(
      3,
    );
  });
});

// A pull request checkout switches to the fetched commit with `--no-overwrite-ignore`, and Git says the
// same words for an ignored and an untracked file in the way; this check tells them apart.
describe("the check whether a switch writes over an ignored file", () => {
  it("is true for an ignored file the target adds, false for an untracked one", async () => {
    const f = fixture({ ".gitignore": "secret.env\n", "README.md": "base\n" });
    write(f.incoming, "secret.env", "tracked there\n");
    write(f.incoming, "notes.txt", "incoming\n");
    git(f.incoming, "add", "--force", "secret.env", "notes.txt");
    git(f.incoming, "commit", "--quiet", "-m", "Adds both");
    publish(f.incoming);
    git(f.root, "fetch", "--quiet", "origin");
    const target = "refs/remotes/origin/main";
    write(f.root, "notes.txt", "mine\n");
    expect(await ignoredFileWouldBeWritten(defaultGitProcessRunner, target, options(f.root))).toBe(
      false,
    );
    write(f.root, "secret.env", "mine\n");
    expect(await ignoredFileWouldBeWritten(defaultGitProcessRunner, target, options(f.root))).toBe(
      true,
    );
  });
});

// The person may begin their own merge or rebase of the same branch after Keiko checked that none is
// in progress and before Keiko's join runs. Git then refuses Keiko's join, and the witness must not
// claim the person's operation as Keiko's, or a recovery would abort it.
describe("a join Git refuses to start because the person began one first", () => {
  it.each(["merge", "rebase"] as const)(
    "leaves the person's %s to them and records no join of Keiko's",
    async (integration) => {
      const f = fixture({ "shared.txt": "base\n" });
      commit(f.incoming, "shared.txt", "theirs\n", "Theirs");
      publish(f.incoming);
      commit(f.root, "shared.txt", "ours\n", "Ours");
      git(f.root, "fetch", "--quiet", "origin");
      const persons = (): void => {
        try {
          git(f.root, integration, "refs/remotes/origin/main");
        } catch {
          // The person's own join stops in the conflict, as it should.
        }
      };
      let raced = false;
      const racing: GitProcessRunner = (args, runOptions) => {
        const join_ = args.includes("--no-overwrite-ignore") || args.includes("--fork-point");
        if (join_ && !raced) {
          raced = true;
          persons();
        }
        return gitWorktreeWriteRunner(args, runOptions);
      };
      const witness = createPullJoinWitness();
      const result = await integrateTracking(
        racing,
        integration,
        "refs/remotes/origin/main",
        options(f.root),
        { read: defaultGitProcessRunner, witness },
      );
      expect(raced).toBe(true);
      expect(result.exitCode).toBe(128);
      expect(witness.started()).toBe(false);
      const state = integration === "merge" ? "MERGE_HEAD" : "rebase-merge";
      expect(existsSync(join(f.root, ".git", state))).toBe(true);
    },
  );
});

// The join's own flags and bounds: no output a person's configuration can inflate, no stash a
// person's configuration can reapply over conflict markers, no path listing capped below real work.
describe("a join under the person's own Git configuration", () => {
  it("passes a rebase through with rebase.stat on and more incoming files than the output holds", async () => {
    const f = fixture();
    for (let at = 0; at < 6; at += 1) {
      for (let file = 0; file < 400; file += 1)
        write(
          f.incoming,
          `incoming/directory-${String(at)}/file-number-${String(file)}.txt`,
          "x\n",
        );
    }
    git(f.incoming, "add", "--all");
    git(f.incoming, "commit", "--quiet", "-m", "Many incoming files");
    publish(f.incoming);
    commit(f.root, "local.txt", "local\n", "Local");
    git(f.root, "config", "rebase.stat", "true");
    git(f.root, "fetch", "--quiet", "origin");
    // An output cap far below the diffstat of 2,400 incoming files: only `--no-stat` stays within it.
    const result = await integrateTracking(
      gitWorktreeWriteRunner,
      "rebase",
      "refs/remotes/origin/main",
      { ...options(f.root), maxBytes: 16_384 },
      { read: defaultGitProcessRunner },
    );
    expect(result.truncated).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(git(f.root, "log", "--format=%s", "-2").split("\n")).toEqual([
      "Local",
      "Many incoming files",
    ]);
  });

  it("does not report a merge over conflict markers when merge.autostash is on", async () => {
    const f = fixture({ "shared.txt": "base\n" });
    commit(f.incoming, "shared.txt", "theirs\n", "Theirs");
    publish(f.incoming);
    commit(f.root, "other.txt", "local\n", "Local");
    write(f.root, "shared.txt", "the person's edit\n");
    git(f.root, "config", "merge.autostash", "true");
    const result = await integrate(f.root, "merge");
    expect(result.exitCode).not.toBe(0);
    expect(readFileSync(join(f.root, "shared.txt"), "utf8")).toBe("the person's edit\n");
    expect(git(f.root, "stash", "list")).toBe("");
  });

  it.each(["merge", "rebase"] as const)(
    "joins a %s beside tens of thousands of ignored build products",
    async (integration) => {
      const f = fixture({ ".gitignore": "*.o\n", "src/main.c": "int main(void);\n" });
      commit(f.incoming, "src/incoming.c", "int incoming(void);\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      for (let at = 0; at < 30_000; at += 1)
        write(f.root, `src/compiled-object-file-with-a-long-name-${String(at)}.o`, "");
      const result = await integrate(f.root, integration);
      expect(result.stderr).not.toContain("ignored file");
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(f.root, "src", "incoming.c"))).toBe(true);
    },
    120_000,
  );
});

describe("a join after HEAD left the branch the pull was reviewed for", () => {
  it.each(["merge", "rebase"] as const)("runs no %s and tells the witness", async (integration) => {
    const f = fixture();
    commit(f.incoming, "new.txt", "incoming\n", "Incoming");
    publish(f.incoming);
    commit(f.root, "local.txt", "local\n", "Local");
    git(f.root, "branch", "release");
    git(f.root, "fetch", "--quiet", "origin");
    git(f.root, "switch", "--quiet", "release");
    const before = git(f.root, "rev-parse", "release");
    let told = 0;
    const witness = createPullJoinWitness({
      reviewedBranch: "main",
      onHeadChanged: () => {
        told += 1;
      },
    });
    const result = await integrateTracking(
      gitWorktreeWriteRunner,
      integration,
      "refs/remotes/origin/main",
      options(f.root),
      { read: defaultGitProcessRunner, witness },
    );
    expect(headChangedBeforeJoin(result)).toBe(true);
    expect(told).toBe(1);
    expect(witness.started()).toBe(false);
    expect(git(f.root, "rev-parse", "release")).toBe(before);
  });

  it("joins while HEAD is the reviewed branch although a tag carries the branch's name", async () => {
    const f = fixture();
    commit(f.incoming, "new.txt", "incoming\n", "Incoming");
    publish(f.incoming);
    commit(f.root, "local.txt", "local\n", "Local");
    git(f.root, "tag", "main");
    git(f.root, "fetch", "--quiet", "origin");
    const result = await integrateTracking(
      gitWorktreeWriteRunner,
      "merge",
      "refs/remotes/origin/main",
      options(f.root),
      { read: defaultGitProcessRunner, witness: createPullJoinWitness({ reviewedBranch: "main" }) },
    );
    expect(headChangedBeforeJoin(result)).toBe(false);
    expect(result.exitCode).toBe(0);
  });

  it.each(["merge", "rebase"] as const)(
    "runs no %s when HEAD moves to another branch while the join is being prepared",
    async (integration) => {
      const f = fixture();
      commit(f.incoming, "new.txt", "incoming\n", "Incoming");
      publish(f.incoming);
      commit(f.root, "local.txt", "local\n", "Local");
      git(f.root, "branch", "release");
      git(f.root, "fetch", "--quiet", "origin");
      const before = git(f.root, "rev-parse", "release");
      let told = 0;
      const inner = createPullJoinWitness({
        reviewedBranch: "main",
        onHeadChanged: () => {
          told += 1;
        },
      });
      // The person switches branch in the window the ignored-file reads leave open.
      const witness: PullJoinWitness = {
        ...inner,
        beforeJoin: async (inProgress) => {
          const may = await inner.beforeJoin(inProgress);
          git(f.root, "switch", "--quiet", "release");
          return may;
        },
      };
      const result = await integrateTracking(
        gitWorktreeWriteRunner,
        integration,
        "refs/remotes/origin/main",
        options(f.root),
        { read: defaultGitProcessRunner, witness },
      );
      expect(headChangedBeforeJoin(result)).toBe(true);
      expect(told).toBe(1);
      expect(witness.started()).toBe(false);
      expect(git(f.root, "rev-parse", "release")).toBe(before);
    },
  );

  it("joins as before while HEAD is still the reviewed branch", async () => {
    const f = fixture();
    commit(f.incoming, "new.txt", "incoming\n", "Incoming");
    publish(f.incoming);
    commit(f.root, "local.txt", "local\n", "Local");
    git(f.root, "fetch", "--quiet", "origin");
    const result = await integrateTracking(
      gitWorktreeWriteRunner,
      "rebase",
      "refs/remotes/origin/main",
      options(f.root),
      { read: defaultGitProcessRunner, witness: createPullJoinWitness({ reviewedBranch: "main" }) },
    );
    expect(result.exitCode).toBe(0);
  });
});

describe("what cancels a join", () => {
  it("is the person's own cancel, not the transport deadline merged into the abort signal", async () => {
    const f = fixture();
    commit(f.incoming, "new.txt", "incoming\n", "Incoming");
    publish(f.incoming);
    git(f.root, "fetch", "--quiet", "origin");
    const deadline = AbortSignal.abort();
    const seen: (AbortSignal | undefined)[] = [];
    const recording: GitProcessRunner = (args, runOptions) => {
      if (args.includes("merge")) seen.push(runOptions.abortSignal);
      return gitWorktreeWriteRunner(args, runOptions);
    };
    const joinable = { ...options(f.root), abortSignal: deadline, joinAbortSignal: undefined };
    const result = await integrateTracking(
      recording,
      "fast-forward",
      "refs/remotes/origin/main",
      joinable,
      { read: defaultGitProcessRunner },
    );
    expect(seen).toEqual([undefined]);
    expect(result.exitCode).toBe(0);
  });
});

// A hook the incoming commits bring along (a tracked hooks directory the repository points to) never
// runs, on the join and on the undo of one that stopped. Each hook first proves it can run.
describe("a hook the incoming commits bring along", () => {
  const HOOKS = ["post-merge", "post-checkout", "pre-rebase", "post-rewrite"] as const;

  function plant(f: Fixture): void {
    for (const hook of HOOKS)
      write(
        f.incoming,
        `.githooks/${hook}`,
        `#!/bin/sh\ntouch "$(git rev-parse --git-dir)/ran-${hook}"\n`,
        0o755,
      );
    git(f.incoming, "add", "--force", "--all");
    git(f.incoming, "commit", "--quiet", "-m", "Hooks");
    publish(f.incoming);
    git(f.root, "config", "core.hooksPath", ".githooks");
  }

  function ranHooks(root: string): string[] {
    return HOOKS.filter((hook) => existsSync(join(root, ".git", `ran-${hook}`)));
  }

  it("runs when Git joins plainly, which is what the runner turns off", () => {
    const f = fixture();
    plant(f);
    git(f.root, "pull", "--quiet", "--no-rebase", "--no-edit");
    expect(ranHooks(f.root)).toContain("post-merge");
  });

  it.each(["fast-forward", "merge", "rebase"] as const)(
    "never runs on a %s join",
    async (integration) => {
      const f = fixture();
      plant(f);
      if (integration !== "fast-forward") commit(f.root, "local.txt", "local\n", "Local");
      const result = await integrate(f.root, integration);
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(f.root, ".githooks", "post-merge"))).toBe(true);
      expect(ranHooks(f.root)).toEqual([]);
    },
  );

  it.each(["merge", "rebase"] as const)("never runs on the undo of a stopped %s", async (kind) => {
    const f = fixture({ "README.md": "base\n", "c.txt": "base\n" });
    plant(f);
    commit(f.incoming, "c.txt", "theirs\n", "Theirs");
    publish(f.incoming);
    commit(f.root, "c.txt", "ours\n", "Ours");
    git(f.root, "fetch", "--quiet", "origin");
    // The stop itself is made without hooks, as the pull's own join would.
    git(f.root, "config", "--unset", "core.hooksPath");
    expect(() =>
      git(f.root, kind, ...(kind === "merge" ? ["--no-edit"] : []), "refs/remotes/origin/main"),
    ).toThrow();
    git(f.root, "config", "core.hooksPath", ".githooks");
    const aborted = await gitWorktreeWriteRunner(
      [...GIT_BASE_ARGS, "-C", f.root, kind, "--abort"],
      options(f.root),
    );
    expect(aborted.exitCode).toBe(0);
    expect(ranHooks(f.root)).toEqual([]);
  });
});
