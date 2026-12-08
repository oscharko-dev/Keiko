import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGitProcessRunner,
  gitEnv,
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

function git(root: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: root, env: gitEnv(), stdio: "ignore" });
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

function options(cwd: string): GitProcessOptions {
  return { cwd, timeoutMs: 5_000, maxBytes: 16_384 };
}

function pin(url: string, onChanged = vi.fn()): SyncDestinationPin {
  return { remoteAlias: "origin", url, onChanged };
}

describe("a fetch pinned to the reviewed address", () => {
  it("hands Git a private remote at the address it read, under the original refspecs", async () => {
    const root = checkout();
    git(root, "config", "remote.origin.prune", "true");
    const log = captureActivityLog();
    const transport = recordingTransport();
    const pinned = pinSyncDestination(pin(REVIEWED), {
      read: createGitProcessRunner(gitEnv),
      resolve: () => Promise.resolve(answer(`${WITH_LOGIN}\n`)),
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
        `\turl = "${WITH_LOGIN}"`,
        '\tfetch = "+refs/heads/*:refs/remotes/origin/*"',
        '\tprune = "true"',
        `[url "${WITH_LOGIN}"]`,
        `\tinsteadOf = "${WITH_LOGIN}"`,
        "",
      ].join("\n"),
    );
    // The configuration, and the credential it carries, left the disk with the run.
    expect(existsSync(run?.directory ?? root)).toBe(false);
    expect(log.events).toEqual([]);
    expect(pinned.admits("origin", WITH_LOGIN)).toBe(true);
    expect(pinned.admits("upstream", WITH_LOGIN)).toBe(false);
  });

  it("keeps a pull's own branch reading its upstream from the private remote", async () => {
    const root = checkout();
    git(root, "config", "branch.main.remote", "origin");
    git(root, "config", "branch.main.merge", "refs/heads/main");
    git(root, "config", "remote.origin.tagopt", "--no-tags");
    const transport = recordingTransport();
    const pinned = pinSyncDestination(pin("https://git.example.invalid/team/project.git"), {
      read: createGitProcessRunner(gitEnv),
      resolve: () => Promise.resolve(answer("https://git.example.invalid/team/project.git\n")),
      activityLog: captureActivityLog().sink,
      correlationId: "pin-unit",
    });
    await pinned.wrap(transport.runner)(["pull", "--ff-only", "--no-edit"], options(root));
    const [run] = transport.runs;
    const remote = run?.args.at(-1) ?? "";
    expect(run?.args.slice(-6)).toEqual([
      "pull",
      "--ff-only",
      "--no-edit",
      "--no-tags",
      "--",
      remote,
    ]);
    expect(run?.configuration).toContain(`[branch "main"]\n\tremote = ${remote}\n`);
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
    const read: GitProcessRunner = (args, invocation) =>
      args.includes("remote.origin.fetch") && config.exitCode !== 0
        ? Promise.resolve(config)
        : createGitProcessRunner(gitEnv)(args, invocation);
    const pinned = pinSyncDestination(pin("https://a.invalid/x"), {
      read,
      resolve: () => Promise.resolve(address),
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
      read: createGitProcessRunner(gitEnv),
      resolve: () => Promise.resolve(answer("https://git.example.invalid/team/project.git\n")),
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
        read: createGitProcessRunner(gitEnv),
        resolve: () => Promise.resolve(answer("https://elsewhere.invalid/team/project.git\n")),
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
    vi.stubEnv("TMPDIR", join(root, "missing", "deeper"));
    const log = captureActivityLog();
    const transport = recordingTransport();
    const pinned = pinSyncDestination(pin("https://git.example.invalid/team/project.git"), {
      read: createGitProcessRunner(gitEnv),
      resolve: () => Promise.resolve(answer("https://git.example.invalid/team/project.git\n")),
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
      read: createGitProcessRunner(gitEnv),
      resolve: () => Promise.resolve(answer("https://git.example.invalid/team/project.git\n")),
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
