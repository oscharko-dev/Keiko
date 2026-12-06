import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createGitHubNativeFetch } from "./githubNativeFetch.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";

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
