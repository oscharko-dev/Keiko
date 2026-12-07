import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createGitHubNativeFetch } from "./githubNativeFetch.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import { gitEnv } from "@oscharko-dev/keiko-git";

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
