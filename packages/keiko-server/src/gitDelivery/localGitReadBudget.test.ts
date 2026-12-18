// A local Git read inside a sync shares the sync's own time. A fixed shorter limit ended healthy
// fetches as "plan unavailable" whenever the machine stalled for a moment.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGitProcessRunner,
  gitEnv,
  type GitProcessOptions,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { optionsWithDefaults } from "../gitRoutes.js";
import { prepareGitHubFetchNegotiation } from "./githubFetchNegotiation.js";
import { readGitHubFetchRefspecs } from "./githubFetchRefspecs.js";
import { configuredSyncRemote } from "./githubNativeSync.js";
import { readPullUpstream } from "./syncDestinationPin.js";

const SYNC_BUDGET_MS = 30_000;
const git = createGitProcessRunner(gitEnv);
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function repository(): Promise<string> {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "keiko-git-read-budget-"));
  directories.push(cwd);
  const run = async (...args: readonly string[]): Promise<void> => {
    const result = await git(args, { cwd, timeoutMs: SYNC_BUDGET_MS, maxBytes: 16_384 });
    expect(result.exitCode).toBe(0);
  };
  await run("init", "--quiet", "--initial-branch=main", "--template=");
  await run("remote", "add", "origin", "https://example.invalid/team/project.git");
  await run("config", "branch.main.remote", "origin");
  await run("config", "branch.main.merge", "refs/heads/main");
  return cwd;
}

type LocalRead = (read: GitProcessRunner, options: GitProcessOptions) => Promise<unknown>;

const READS: readonly (readonly [string, LocalRead])[] = [
  [
    "the plan of a fetch",
    (read, options): Promise<unknown> =>
      readGitHubFetchRefspecs(read, "origin", ["fetch", "origin"], options),
  ],
  [
    "the plan of a pull",
    (read, options): Promise<unknown> =>
      readGitHubFetchRefspecs(read, "origin", ["pull", "--ff-only"], options),
  ],
  [
    "the negotiation",
    (read, options): Promise<unknown> =>
      prepareGitHubFetchNegotiation(read, options.cwd, "origin", options),
  ],
  [
    "the remote of a branch",
    (read, options): Promise<unknown> => configuredSyncRemote("main", { read, options }),
  ],
  [
    "the upstream of a pull",
    (read, options): Promise<unknown> => readPullUpstream(read, "origin", "main", options),
  ],
];

describe("local Git reads of a sync", () => {
  it.each(READS)("give %s the sync's whole time", async (_name, readLocally) => {
    const budgets: number[] = [];
    const recording: GitProcessRunner = (args, options) => {
      budgets.push(options.timeoutMs);
      return git(args, options);
    };
    const answer = await readLocally(recording, {
      cwd: await repository(),
      timeoutMs: SYNC_BUDGET_MS,
      maxBytes: 16_384,
    });
    expect(answer).toBeDefined();
    expect(budgets.length).toBeGreaterThan(0);
    expect(new Set(budgets)).toEqual(new Set([SYNC_BUDGET_MS]));
  });
});

describe("local Git reads of the Git routes", () => {
  it("get the same time by default", () => {
    expect(optionsWithDefaults(undefined, undefined).timeoutMs).toBe(SYNC_BUDGET_MS);
  });
});
