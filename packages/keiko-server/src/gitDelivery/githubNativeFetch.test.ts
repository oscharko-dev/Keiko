import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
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
import type { SpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { CommandCancelledError } from "@oscharko-dev/keiko-security/errors/tools";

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

// The transfer succeeds (a stand-in process that exits cleanly), then the import configuration
// cannot be written because its file already exists: the cause must reach the log, not vanish.
it("records the cause when the import arguments cannot be prepared", async () => {
  const cwd = await fetchableRepository();
  const activityLog = captureActivityLog();
  const git = (args: readonly string[]): void => {
    execFileSync("git", args, { cwd, env: gitEnv(), stdio: "ignore" });
  };
  git(["config", "branch.main.remote", "origin"]);
  git(["config", "branch.main.merge", "refs/heads/main"]);
  const importFetched = vi.fn();
  try {
    const fetch = createGitHubNativeFetch({
      remoteAlias: "origin",
      remoteUrl: "https://example.invalid/team/project.git",
      credential: {
        configArgs: [],
        wrapSpawn: (spawn): SpawnFn => {
          return (_command, _args, options) => {
            writeFileSync(join(options.cwd, "keiko-import.config"), "");
            importFetched();
            return spawn(process.execPath, ["-e", ""], options);
          };
        },
      },
      fetchIsCurrent: () => true,
      importIsCurrent: () => Promise.resolve(true),
      activityLog: activityLog.sink,
      correlationId: "github-native-fetch-import",
    });
    await expect(
      fetch(["pull", "--ff-only"], { cwd, timeoutMs: 15_000, maxBytes: 16_384 }),
    ).resolves.toMatchObject({ exitCode: 128, stdout: "", stderr: "" });
    expect(importFetched).toHaveBeenCalledTimes(1);
    const events = activityLog.events.filter((line) => line.op === "github.fetch.stage-failed");
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      correlationId: "github-native-fetch-import",
      level: "warn",
      errorKind: "write-failed",
      extra: { stage: "scratch-unavailable", failureKind: expect.any(String) as unknown },
    });
    expectActivityLogProof(
      "github.fetch.stage-failed.body-free",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(JSON.stringify(event)).not.toContain(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
});
