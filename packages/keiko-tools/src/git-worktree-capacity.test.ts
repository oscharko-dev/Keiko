// A read that Keiko's own command bound refused must reach its caller as that refusal: wrapped as a
// repository read failure, the person is told that their repository is broken.

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CommandCapacityError } from "./errors.js";
import { nodeSpawnFn, type SpawnFn } from "./exec.js";
import {
  readGitPushRemoteUrls,
  readGitWorktreeSnapshot,
  readStagedConflictMarkerFileCount,
} from "./git-worktree-snapshot-node.js";

let root: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-capacity-")));
  execFileSync("git", ["init", "-q"], { cwd: root });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function refusing(subcommand: string): SpawnFn {
  return (command, args, options) => {
    if (args.includes(subcommand))
      throw new CommandCapacityError("Windows termination capacity exhausted", command);
    return nodeSpawnFn(command, args, options);
  };
}

function deps(spawn: SpawnFn): Parameters<typeof readGitWorktreeSnapshot>[0] {
  return {
    workspace: {
      root,
      selectedRoot: root,
      name: "demo",
      version: undefined,
      testFramework: "vitest",
      sourceDirs: [],
      testDirs: [],
      languages: [],
      ignoreLines: [],
    },
    processEnv: { PATH: process.env.PATH ?? "" },
    spawn,
  };
}

describe("a Git read refused because the command bound is full", () => {
  it("stays that refusal for the worktree snapshot", async () => {
    await expect(readGitWorktreeSnapshot(deps(refusing("status")))).rejects.toBeInstanceOf(
      CommandCapacityError,
    );
  });

  it("stays that refusal for the push destinations", async () => {
    await expect(readGitPushRemoteUrls(deps(refusing("remote")), "origin")).rejects.toBeInstanceOf(
      CommandCapacityError,
    );
  });

  it("stays that refusal for the conflict marker check", async () => {
    await expect(
      readStagedConflictMarkerFileCount(deps(refusing("--check"))),
    ).rejects.toBeInstanceOf(CommandCapacityError);
  });
});
