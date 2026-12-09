import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createGitHubNativeFetch } from "./githubNativeFetch.js";
import { ownedPullRequestRef, pullRequestRefspec } from "./pullRequestFetchHead.js";
import type { PullMerge } from "./syncDestinationPin.js";
import { createPullJoinWitness } from "./syncPullRecovery.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import {
  gitEnv,
  gitFileOnlySyncRunner,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import type { SpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { CommandCancelledError } from "@oscharko-dev/keiko-security/errors/tools";
import { isolateGitConfiguration } from "./gitFixtureConfiguration.test-support.js";

// Runs a test's hook once the import into the checkout settled, before the join is set up: the one
// point a transport deadline can lapse between the two.
const afterImport = vi.hoisted((): { run: (() => void) | undefined } => ({ run: undefined }));
vi.mock("../gitProcessActivity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gitProcessActivity.js")>();
  return {
    ...actual,
    observedGitRunner: (...args: Parameters<typeof actual.observedGitRunner>): GitProcessRunner => {
      const run = actual.observedGitRunner(...args);
      if (args[0] !== gitFileOnlySyncRunner) return run;
      return async (gitArgs, options) => {
        const result = await run(gitArgs, options);
        afterImport.run?.();
        return result;
      };
    },
  };
});

it("keeps an unusable pull plan observable and leaves the credential channel untouched", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "keiko-native-fetch-proof-"));
  const destination = "https://example.invalid/team/project.git";
  const activityLog = captureActivityLog();
  const wrapSpawn =
    vi.fn<Parameters<typeof createGitHubNativeFetch>[0]["credential"]["wrapSpawn"]>();
  try {
    const fetch = createGitHubNativeFetch({
      remoteAlias: "origin",
      remoteUrl: destination,
      credential: { configArgs: [], wrapSpawn },
      fetchIsCurrent: () => true,
      importIsCurrent: () => Promise.resolve(true),
      activityLog: activityLog.sink,
      correlationId: "github-native-fetch-proof",
    });
    await expect(
      fetch(["pull", "--ff-only"], { cwd, timeoutMs: 5_000, maxBytes: 16_384 }),
    ).resolves.toMatchObject({ exitCode: 128, stdout: "", stderr: "" });
    expect(wrapSpawn).not.toHaveBeenCalled();
    const event = activityLog.events.find((line) => line.op === "github.fetch.stage-failed");
    expect(event).toMatchObject({
      correlationId: "github-native-fetch-proof",
      errorKind: "unavailable",
      extra: { stage: "plan-unavailable" },
    });
    expectActivityLogProof(
      "github.fetch.stage-failed.body-free",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(JSON.stringify(event)).not.toContain(cwd);
    expect(JSON.stringify(event)).not.toContain(destination);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});

// A repository whose fetch plan is complete, so the fetch reaches its scratch and its transport.
async function fetchableRepository(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "keiko-native-fetch-fault-"));
  const git = (args: readonly string[]): void => {
    execFileSync("git", args, { cwd, env: gitEnv(), stdio: "ignore" });
  };
  git(["init", "--quiet", "--initial-branch=main"]);
  git(["remote", "add", "origin", "https://example.invalid/team/project.git"]);
  return cwd;
}

it.each([
  [
    "a credential channel that refuses to attach",
    "transport-unavailable",
    "unavailable",
    (): (() => never) => () => {
      throw new Error("GitHub push credential channel unavailable");
    },
    undefined,
  ],
  [
    "a scratch directory that cannot be made",
    "scratch-unavailable",
    "write-failed",
    undefined,
    "occupied",
  ],
] as const)(
  "stops a fetch with %s as a classified failure",
  async (_, stage, errorKind, failingSpawn, scratch) => {
    const cwd = await fetchableRepository();
    const activityLog = captureActivityLog();
    const occupied = join(cwd, "occupied-by-a-file");
    await writeFile(occupied, "");
    const wrapSpawn = vi.fn<
      Parameters<typeof createGitHubNativeFetch>[0]["credential"]["wrapSpawn"]
    >((spawn) => failingSpawn?.() ?? spawn);
    try {
      const fetch = createGitHubNativeFetch({
        remoteAlias: "origin",
        remoteUrl: "https://example.invalid/team/project.git",
        credential: { configArgs: [], wrapSpawn },
        ...(scratch === undefined ? {} : { scratchRoot: occupied }),
        fetchIsCurrent: () => true,
        importIsCurrent: () => Promise.resolve(true),
        activityLog: activityLog.sink,
        correlationId: "github-native-fetch-fault",
      });
      await expect(
        fetch(["fetch", "origin"], { cwd, timeoutMs: 15_000, maxBytes: 16_384 }),
      ).resolves.toMatchObject({ exitCode: 128, stdout: "", stderr: "" });
      expect(wrapSpawn).toHaveBeenCalledTimes(scratch === undefined ? 1 : 0);
      const event = activityLog.events.find((line) => line.op === "github.fetch.stage-failed");
      expect(event).toMatchObject({
        correlationId: "github-native-fetch-fault",
        level: "warn",
        errorKind,
        extra: { stage, failureKind: expect.any(String) as unknown },
      });
      expectActivityLogProof(
        "github.fetch.stage-failed.body-free",
        formatActivityLogProofLine(event ?? {}),
      );
      expect(
        activityLog.events.filter((line) => line.op === "github.fetch.stage-failed"),
      ).toHaveLength(1);
      expect(JSON.stringify(event)).not.toContain(cwd);
      expect(JSON.stringify(event)).not.toContain("credential channel unavailable");
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);

// The governed proxy reaches the connected Git process itself, never only its caller (ADR-0128).
it("starts the connected fetch through the governed proxy", async () => {
  const cwd = await fetchableRepository();
  const started: { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv }[] = [];
  const wrapSpawn = vi.fn<Parameters<typeof createGitHubNativeFetch>[0]["credential"]["wrapSpawn"]>(
    () =>
      (_command, args, options): never => {
        started.push({ args, env: options.env });
        throw new Error("synthetic stop once the start is recorded");
      },
  );
  try {
    const fetch = createGitHubNativeFetch({
      remoteAlias: "origin",
      remoteUrl: "https://example.invalid/team/project.git",
      credential: { configArgs: [], wrapSpawn },
      transport: { httpsProxy: "http://proxy.example:3128", noProxy: ["intranet.example"] },
      fetchIsCurrent: () => true,
      importIsCurrent: () => Promise.resolve(true),
      activityLog: captureActivityLog().sink,
      correlationId: "github-native-fetch-proxy",
    });
    await fetch(["fetch", "origin"], { cwd, timeoutMs: 15_000, maxBytes: 16_384 });
    expect(started).toHaveLength(1);
    const [start] = started;
    expect(start?.args.join(" ")).toContain("-c http.proxy=http://proxy.example:3128");
    expect(start?.env).toMatchObject({
      NO_PROXY: "intranet.example",
      no_proxy: "intranet.example",
    });
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});

// The authority is revoked as Git is about to start: the channel refuses the attachment (and records
// `authorization-changed` on its own line), and the fetch stops as cancelled with the one stage line
// `authority-changed`, never a second `transport-unavailable` line.
it("stops a fetch whose authority was revoked at the channel as authority-changed only", async () => {
  const cwd = await fetchableRepository();
  const activityLog = captureActivityLog();
  let current = true;
  const wrapSpawn = vi.fn<Parameters<typeof createGitHubNativeFetch>[0]["credential"]["wrapSpawn"]>(
    () => {
      current = false;
      throw new CommandCancelledError("GitHub push authority changed before Git started");
    },
  );
  try {
    const fetch = createGitHubNativeFetch({
      remoteAlias: "origin",
      remoteUrl: "https://example.invalid/team/project.git",
      credential: { configArgs: [], wrapSpawn },
      fetchIsCurrent: () => current,
      importIsCurrent: () => Promise.resolve(true),
      activityLog: activityLog.sink,
      correlationId: "github-native-fetch-revoked",
    });
    await expect(
      fetch(["fetch", "origin"], { cwd, timeoutMs: 15_000, maxBytes: 16_384 }),
    ).resolves.toMatchObject({ exitCode: 128, aborted: true });
    const lines = activityLog.events.filter((line) => line.op === "github.fetch.stage-failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      correlationId: "github-native-fetch-revoked",
      errorKind: "authority-denied",
      extra: { stage: "authority-changed" },
    });
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const REMOTE_URL = "https://example.invalid/team/project.git";

interface ImportFixture {
  readonly state: string;
  readonly root: string;
  readonly base: string;
  readonly mainHead: string;
  readonly otherHead: string;
  readonly bare: string;
}

function gitIn(cwd: string, ...args: string[]): string {
  const env = { ...gitEnv(), GIT_ALLOW_PROTOCOL: "file" };
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

function commitIn(cwd: string, message: string): string {
  gitIn(
    cwd,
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
  return gitIn(cwd, "rev-parse", "HEAD");
}

/**
 * A checkout of the connected repository at its base, whose `main` now tracks the remote's `other`,
 * and a local stand-in for the repository: `main` and `other` both moved on from the base.
 */
async function importFixture(): Promise<ImportFixture> {
  const state = await mkdtemp(join(realpathSync(tmpdir()), "keiko-native-fetch-merge-"));
  // The join under test commits with the person's configuration: the fixture identity (#4659).
  isolateGitConfiguration(join(state, "home"));
  const work = join(state, "work");
  gitIn(state, "init", "--quiet", "--initial-branch=main", work);
  const base = commitIn(work, "Base");
  const bare = join(state, "connected.git");
  gitIn(state, "clone", "--quiet", "--bare", work, bare);
  const root = join(state, "repository");
  gitIn(state, "clone", "--quiet", bare, root);
  const mainHead = commitIn(work, "Main");
  gitIn(work, "push", "--quiet", bare, "main");
  gitIn(work, "reset", "--quiet", "--hard", base);
  const otherHead = commitIn(work, "Other");
  gitIn(work, "push", "--quiet", bare, "HEAD:refs/heads/other");
  gitIn(root, "remote", "set-url", "origin", REMOTE_URL);
  gitIn(root, "config", "branch.main.merge", "refs/heads/other");
  return { state, root, base, mainHead, otherHead, bare };
}

function stopResult(): GitProcessResult {
  return { exitCode: 128, signal: null, stdout: "", stderr: "", truncated: false };
}

/** A connected pull whose transfer reads the local stand-in instead of the connected repository. */
function connectedPull(
  fixture: ImportFixture,
  merge: PullMerge,
  activityLog: ReturnType<typeof captureActivityLog>,
  pullStrategy?: "rebase" | "merge",
): {
  readonly run: () => Promise<GitProcessResult>;
  readonly pullMerge: ReturnType<typeof vi.fn>;
  readonly stop: ReturnType<typeof vi.fn>;
} {
  const pullMerge = vi.fn(() => Promise.resolve(merge));
  const stop = vi.fn(stopResult);
  const fetch = createGitHubNativeFetch({
    remoteAlias: "origin",
    remoteUrl: REMOTE_URL,
    credential: {
      configArgs: [],
      wrapSpawn:
        (spawn): SpawnFn =>
        (command, args, options) =>
          spawn(
            command,
            args.map((arg) => (arg === REMOTE_URL ? fixture.bare : arg)),
            { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } },
          ),
    },
    fetchIsCurrent: () => true,
    importIsCurrent: () => Promise.resolve(true),
    reviewed: { pullMerge, stop, pullStrategy },
    activityLog: activityLog.sink,
    correlationId: "github-native-fetch-merge",
  });
  return {
    run: () =>
      fetch(["pull", "--ff-only", "--no-edit"], {
        cwd: fixture.root,
        timeoutMs: 30_000,
        maxBytes: 65_536,
      }),
    pullMerge,
    stop,
  };
}

it("imports a connected pull of the card's upstream by name, whatever the branch's merge setting says", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    const pull = connectedPull(
      fixture,
      { ref: "refs/heads/main", tracking: "refs/remotes/origin/main" },
      activityLog,
    );
    await expect(pull.run()).resolves.toMatchObject({ exitCode: 0 });
    expect(pull.pullMerge).toHaveBeenCalledWith(
      "main",
      expect.objectContaining({ cwd: fixture.root }),
    );
    expect(pull.stop).not.toHaveBeenCalled();
    expect(gitIn(fixture.root, "rev-parse", "HEAD")).toBe(fixture.mainHead);
    // Every refspec was imported first, as a plain pull does.
    expect(gitIn(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(fixture.mainHead);
    expect(gitIn(fixture.root, "rev-parse", "refs/remotes/origin/other")).toBe(fixture.otherHead);
    expect(gitIn(fixture.root, "remote")).toBe("origin");
    // The private remote left no remote-tracking ref of its own, its HEAD included.
    expect(gitIn(fixture.root, "for-each-ref", "--format=%(refname)", "refs/remotes/")).toBe(
      ["HEAD", "main", "other"].map((name) => `refs/remotes/origin/${name}`).join("\n"),
    );
    expect(gitIn(fixture.root, "config", "--get", "branch.main.remote")).toBe("origin");
    expect(activityLog.events.filter((line) => line.op === "github.fetch.stage-failed")).toEqual(
      [],
    );
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

// Relocated from "records the cause when the import arguments cannot be prepared" (#4659 retired the
// import configuration file): a failure after a successful transfer must reach the log, not vanish,
// and nothing may be joined after it.
it("records the cause when the import fails after the transfer, and never joins", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  // The import cannot update the remote-tracking branch: another Git holds its lock.
  writeFileSync(join(fixture.root, ".git", "refs", "remotes", "origin", "main.lock"), "");
  try {
    const pull = connectedPull(
      fixture,
      { ref: "refs/heads/main", tracking: "refs/remotes/origin/main" },
      activityLog,
    );
    const result = await pull.run();
    expect(result.exitCode).not.toBe(0);
    expect(gitIn(fixture.root, "rev-parse", "HEAD")).toBe(fixture.base);
    const failures = activityLog.events.filter((line) => line.op === "git.process.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      correlationId: "github-native-fetch-merge",
      level: "warn",
      errorKind: expect.any(String) as unknown,
    });
    expect(JSON.stringify(activityLog.events)).not.toContain(fixture.state);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("refuses a connected pull of a remote that is not its branch's upstream remote, with one logged reason", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    const before = gitIn(fixture.root, "rev-parse", "HEAD");
    const fetch = createGitHubNativeFetch({
      remoteAlias: "mirror",
      remoteUrl: REMOTE_URL,
      credential: {
        configArgs: [],
        wrapSpawn:
          (spawn): SpawnFn =>
          (command, args, options) =>
            spawn(
              command,
              args.map((arg) => (arg === REMOTE_URL ? fixture.bare : arg)),
              { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } },
            ),
      },
      fetchIsCurrent: () => true,
      importIsCurrent: () => Promise.resolve(true),
      activityLog: activityLog.sink,
      correlationId: "github-native-fetch-other-remote",
    });
    const result = await fetch(["pull", "--ff-only", "--no-edit", "mirror"], {
      cwd: fixture.root,
      timeoutMs: 30_000,
      maxBytes: 65_536,
    });
    expect(result.exitCode).not.toBe(0);
    expect(gitIn(fixture.root, "rev-parse", "HEAD")).toBe(before);
    const [stopped] = activityLog.events.filter(
      (line) => line.op === "git.sync.destination-pin.stopped",
    );
    expect(stopped).toMatchObject({
      correlationId: "github-native-fetch-other-remote",
      errorKind: "invalid-request",
      extra: { stage: "other-remote" },
    });
    expect(JSON.stringify(stopped)).not.toContain(fixture.state);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

/** The wrap of the fixture's stand-in repository for the connected address, as `connectedPull` has. */
function standIn(fixture: ImportFixture): (spawn: SpawnFn) => SpawnFn {
  return (spawn) => (command, args, options) =>
    spawn(
      command,
      args.map((arg) => (arg === REMOTE_URL ? fixture.bare : arg)),
      { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } },
    );
}

it("stops the connected join with the one destination-changed line when HEAD left the reviewed branch", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    gitIn(fixture.root, "branch", "release");
    gitIn(fixture.root, "switch", "--quiet", "release");
    const before = gitIn(fixture.root, "rev-parse", "release");
    const fetch = createGitHubNativeFetch({
      remoteAlias: "origin",
      remoteUrl: REMOTE_URL,
      credential: { configArgs: [], wrapSpawn: standIn(fixture) },
      fetchIsCurrent: () => true,
      importIsCurrent: () => Promise.resolve(true),
      reviewed: {
        pullMerge: () =>
          Promise.resolve({ ref: "refs/heads/main", tracking: "refs/remotes/origin/main" }),
        stop: stopResult,
        pullStrategy: "merge",
        joinWitness: createPullJoinWitness({ reviewedBranch: "main" }),
      },
      activityLog: activityLog.sink,
      correlationId: "github-native-fetch-head-changed",
    });
    const result = await fetch(["pull", "--ff-only", "--no-edit"], {
      cwd: fixture.root,
      timeoutMs: 30_000,
      maxBytes: 65_536,
    });
    expect(result.exitCode).not.toBe(0);
    expect(gitIn(fixture.root, "rev-parse", "release")).toBe(before);
    const lines = activityLog.events.filter(
      (line) => line.op === "git.sync.destination-pin.stopped",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      correlationId: "github-native-fetch-head-changed",
      errorKind: "target-mutated",
      extra: { stage: "destination-changed" },
    });
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("starts the join although the transport's whole time was spent by the import", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  const realNow = performance.now.bind(performance);
  let spentMs = 0;
  vi.spyOn(performance, "now").mockImplementation(() => realNow() + spentMs);
  afterImport.run = (): void => {
    spentMs = 60_000;
  };
  try {
    divergedFixture(fixture);
    const fetch = createGitHubNativeFetch({
      remoteAlias: "origin",
      remoteUrl: REMOTE_URL,
      credential: { configArgs: [], wrapSpawn: standIn(fixture) },
      fetchIsCurrent: () => spentMs === 0,
      joinIsCurrent: () => true,
      importIsCurrent: () => Promise.resolve(true),
      reviewed: {
        pullMerge: (): Promise<PullMerge> =>
          Promise.resolve({ ref: "refs/heads/main", tracking: "refs/remotes/origin/main" }),
        stop: stopResult,
        pullStrategy: "merge",
      },
      activityLog: activityLog.sink,
      correlationId: "github-native-fetch-join-time-spent",
    });
    const result = await fetch(["pull", "--ff-only", "--no-edit"], {
      cwd: fixture.root,
      timeoutMs: 30_000,
      maxBytes: 65_536,
    });
    expect(spentMs).toBe(60_000);
    expect(result).toMatchObject({ exitCode: 0 });
    expect(gitIn(fixture.root, "rev-parse", "HEAD^2")).toBe(fixture.mainHead);
  } finally {
    afterImport.run = undefined;
    vi.restoreAllMocks();
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("starts the join although the transport deadline ran out before it, and still honours the join's own check", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    divergedFixture(fixture);
    let deadlineExpired = false;
    let joinCurrent = true;
    const reviewed = {
      pullMerge: (): Promise<PullMerge> =>
        Promise.resolve({ ref: "refs/heads/main", tracking: "refs/remotes/origin/main" }),
      stop: stopResult,
      // Read once the import is done and the join is about to be set up: the deadline passes here.
      get pullStrategy(): "merge" {
        deadlineExpired = true;
        return "merge";
      },
    };
    const fetch = createGitHubNativeFetch({
      remoteAlias: "origin",
      remoteUrl: REMOTE_URL,
      credential: { configArgs: [], wrapSpawn: standIn(fixture) },
      fetchIsCurrent: () => !deadlineExpired,
      joinIsCurrent: () => joinCurrent,
      importIsCurrent: () => Promise.resolve(true),
      reviewed,
      activityLog: activityLog.sink,
      correlationId: "github-native-fetch-join-deadline",
    });
    const run = (): Promise<GitProcessResult> =>
      fetch(["pull", "--ff-only", "--no-edit"], {
        cwd: fixture.root,
        timeoutMs: 30_000,
        maxBytes: 65_536,
      });
    await expect(run()).resolves.toMatchObject({ exitCode: 0 });
    expect(gitIn(fixture.root, "rev-parse", "HEAD^2")).toBe(fixture.mainHead);
    expect(activityLog.events.filter((line) => line.op === "github.fetch.stage-failed")).toEqual(
      [],
    );
    // The person's cancel (or a revoked connection) still stops the join.
    gitIn(fixture.root, "reset", "--quiet", "--hard", "HEAD^");
    deadlineExpired = false;
    joinCurrent = false;
    const stopped = await run();
    expect(stopped.exitCode).not.toBe(0);
    expect(gitIn(fixture.root, "log", "--format=%s", "-1")).toBe("Local");
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

/** The checkout moved on from the base by a commit of its own, so the connected `main` diverges. */
function divergedFixture(fixture: ImportFixture): void {
  writeFileSync(join(fixture.root, "local.txt"), "local\n");
  gitIn(fixture.root, "add", "local.txt");
  commitIn(fixture.root, "Local");
}

it("carries the card's merge strategy through a connected pull, and records no scratch address", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    divergedFixture(fixture);
    const pull = connectedPull(
      fixture,
      { ref: "refs/heads/main", tracking: "refs/remotes/origin/main" },
      activityLog,
      "merge",
    );
    await expect(pull.run()).resolves.toMatchObject({ exitCode: 0 });
    expect(gitIn(fixture.root, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(
      3,
    );
    expect(gitIn(fixture.root, "rev-parse", "HEAD^2")).toBe(fixture.mainHead);
    // The merge commit names no address of the import's private scratch repository.
    const message = gitIn(fixture.root, "log", "-1", "--format=%B");
    expect(message).toBe("Merge remote-tracking branch 'origin/main'");
    expect(message).not.toMatch(/file:|keiko-github-fetch/u);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("carries the card's rebase strategy through a connected pull", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    divergedFixture(fixture);
    const pull = connectedPull(
      fixture,
      { ref: "refs/heads/main", tracking: "refs/remotes/origin/main" },
      activityLog,
      "rebase",
    );
    await expect(pull.run()).resolves.toMatchObject({ exitCode: 0 });
    expect(gitIn(fixture.root, "log", "--format=%s", "HEAD")).toBe("Local\nMain\nBase");
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("leaves a conflicting merge in progress for the caller's undo, as a pull's own run does", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    const work = join(fixture.state, "work");
    writeFileSync(join(work, "same.txt"), "remote\n");
    gitIn(work, "checkout", "--quiet", "main");
    gitIn(work, "reset", "--quiet", "--hard", fixture.mainHead);
    gitIn(work, "add", "same.txt");
    commitIn(work, "Remote edit");
    gitIn(work, "push", "--quiet", fixture.bare, "main");
    writeFileSync(join(fixture.root, "same.txt"), "local\n");
    gitIn(fixture.root, "add", "same.txt");
    commitIn(fixture.root, "Local edit");
    const pull = connectedPull(
      fixture,
      { ref: "refs/heads/main", tracking: "refs/remotes/origin/main" },
      activityLog,
      "merge",
    );
    const result = await pull.run();
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(join(fixture.root, ".git", "MERGE_HEAD"))).toBe(true);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("stops a connected pull that would overwrite a file Git ignores, and says so in the log", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    const work = join(fixture.state, "work");
    gitIn(work, "reset", "--quiet", "--hard", fixture.mainHead);
    writeFileSync(join(work, ".env"), "remote\n");
    gitIn(work, "add", ".env");
    commitIn(work, "Tracked env");
    gitIn(work, "push", "--quiet", fixture.bare, "main");
    writeFileSync(join(fixture.root, ".git", "info", "exclude"), ".env\n");
    writeFileSync(join(fixture.root, ".env"), "mine\n");
    for (const strategy of [undefined, "merge", "rebase"] as const) {
      const pull = connectedPull(
        fixture,
        { ref: "refs/heads/main", tracking: "refs/remotes/origin/main" },
        activityLog,
        strategy,
      );
      const result = await pull.run();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("untracked working tree files would be overwritten");
      expect(readFileSync(join(fixture.root, ".env"), "utf8")).toBe("mine\n");
    }
    expect(
      activityLog.events.filter(
        (line) =>
          line.op === "github.fetch.stage-failed" &&
          (line.extra as { stage?: string } | undefined)?.stage === "ignored-file-overwrite",
      ),
    ).toHaveLength(3);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("stops a connected pull before the import when its branch tracks another upstream than the card", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    const pull = connectedPull(fixture, "changed", activityLog);
    await expect(pull.run()).resolves.toMatchObject({ exitCode: 128 });
    expect(pull.stop).toHaveBeenCalledOnce();
    expect(gitIn(fixture.root, "rev-parse", "HEAD")).toBe(fixture.base);
    expect(gitIn(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(fixture.base);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("stops a connected pull before the import when its upstream cannot be read", async () => {
  const fixture = await importFixture();
  const activityLog = captureActivityLog();
  try {
    const pull = connectedPull(fixture, undefined, activityLog);
    await expect(pull.run()).resolves.toMatchObject({ exitCode: 128 });
    expect(pull.stop).not.toHaveBeenCalled();
    expect(gitIn(fixture.root, "rev-parse", "HEAD")).toBe(fixture.base);
    expect(gitIn(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(fixture.base);
    expect(
      activityLog.events.filter((line) => line.op === "github.fetch.stage-failed"),
    ).toMatchObject([
      {
        correlationId: "github-native-fetch-merge",
        errorKind: "unavailable",
        extra: { stage: "plan-unavailable" },
      },
    ]);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

/** The connected stand-in also serves pull request #7's head beside its branches. */
async function pullRequestFixture(): Promise<ImportFixture & { readonly pullHead: string }> {
  const fixture = await importFixture();
  const work = join(fixture.state, "work");
  gitIn(work, "reset", "--quiet", "--hard", fixture.base);
  const pullHead = commitIn(work, "Pull request");
  gitIn(work, "push", "--quiet", fixture.bare, "HEAD:refs/pull/7/head");
  return { ...fixture, pullHead };
}

/** A pull request checkout's connected fetch of one explicit refspec, counting network transfers. */
function connectedPullRequestFetch(
  fixture: ImportFixture,
  explicitRefspec: string,
  activityLog: ReturnType<typeof captureActivityLog>,
): { readonly run: () => Promise<GitProcessResult>; readonly transfers: () => number } {
  let transfers = 0;
  const fetch = createGitHubNativeFetch({
    remoteAlias: "origin",
    remoteUrl: REMOTE_URL,
    credential: {
      configArgs: [],
      wrapSpawn:
        (spawn): SpawnFn =>
        (command, args, options) => {
          transfers += 1;
          return spawn(
            command,
            args.map((arg) => (arg === REMOTE_URL ? fixture.bare : arg)),
            { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } },
          );
        },
    },
    fetchIsCurrent: () => true,
    importIsCurrent: () => Promise.resolve(true),
    explicitRefspec,
    activityLog: activityLog.sink,
    correlationId: "github-native-fetch-pull-request",
  });
  return {
    run: () =>
      fetch(["fetch", "--no-tags", "origin", explicitRefspec], {
        cwd: fixture.root,
        timeoutMs: 30_000,
        maxBytes: 65_536,
      }),
    transfers: () => transfers,
  };
}

it("fetches one pull request head through the connection into the ref the checkout owns", async () => {
  const fixture = await pullRequestFixture();
  const activityLog = captureActivityLog();
  try {
    const owned = ownedPullRequestRef();
    const fetch = connectedPullRequestFetch(fixture, pullRequestRefspec(7, owned), activityLog);
    await expect(fetch.run()).resolves.toMatchObject({ exitCode: 0 });
    expect(fetch.transfers()).toBe(1);
    expect(gitIn(fixture.root, "rev-parse", owned)).toBe(fixture.pullHead);
    expect(gitIn(fixture.root, "for-each-ref", "--format=%(refname)", "refs/keiko/")).toBe(owned);
    // Nothing else moved: no tracking ref, no pull request ref, no remote, HEAD where it was.
    expect(gitIn(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(fixture.base);
    expect(gitIn(fixture.root, "for-each-ref", "--format=%(refname)", "refs/pull/")).toBe("");
    expect(gitIn(fixture.root, "remote")).toBe("origin");
    expect(gitIn(fixture.root, "rev-parse", "HEAD")).toBe(fixture.base);
    expect(activityLog.events.filter((line) => line.op === "github.fetch.stage-failed")).toEqual(
      [],
    );
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it.each([
  "refs/heads/main",
  "refs/pull/7/head:refs/heads/main",
  "refs/pull/7/head:refs/keiko/pr-checkout/zz",
  "refs/pull/7/head:refs/keiko/pr-checkout/0123456789abcdef01234567/x",
  "+refs/pull/7/head:refs/keiko/pr-checkout/0123456789abcdef01234567",
  "+refs/pull/7/head",
  "refs/pull/0/head",
  "refs/pull/7/merge",
  "refs/pull/07/head",
  "refs/pull/7/head ",
])("refuses the explicit refspec %j before anything reaches GitHub", async (refspec) => {
  const fixture = await pullRequestFixture();
  const activityLog = captureActivityLog();
  try {
    const fetch = connectedPullRequestFetch(fixture, refspec, activityLog);
    await expect(fetch.run()).resolves.toMatchObject({ exitCode: 128 });
    expect(fetch.transfers()).toBe(0);
    expect(gitIn(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(fixture.base);
    expect(
      activityLog.events.filter((line) => line.op === "github.fetch.stage-failed"),
    ).toMatchObject([{ errorKind: "unavailable", extra: { stage: "plan-unavailable" } }]);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("reports a pull request the repository does not have as Git does, and imports nothing", async () => {
  const fixture = await pullRequestFixture();
  const activityLog = captureActivityLog();
  try {
    const fetch = connectedPullRequestFetch(fixture, "refs/pull/8/head", activityLog);
    const result = await fetch.run();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/couldn't find remote ref/iu);
    expect(fetch.transfers()).toBe(1);
    expect(gitIn(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(fixture.base);
    expect(gitIn(fixture.root, "rev-parse", "HEAD")).toBe(fixture.base);
  } finally {
    await rm(fixture.state, { recursive: true, force: true, maxRetries: 3 });
  }
});
