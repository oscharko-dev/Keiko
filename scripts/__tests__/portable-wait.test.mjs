import { afterEach, expect, it, vi } from "vitest";
import { pendingDeadline } from "../lib/portable-wait.mjs";

vi.mock("@oscharko-dev/keiko-security/portable-release-trust", () => ({
  KEIKO_PORTABLE_RELEASE_TRUSTED_KEYS: [],
}));
vi.mock("../lib/portable-handoff.mjs", () => ({
  requirePredecessor: (prior) => prior,
  verifyHandoff: (receipt) => receipt,
}));

afterEach(() => vi.useRealTimers());

it("expires while the final registry read is in flight", () => {
  const waitUntil = "2026-12-01T10:00:00.000Z";
  const repository = "example/app";
  const commit = "a".repeat(40);
  const tag = "v2.0.0";
  const previous = { tag: "v1.0.0", id: 1 };
  const integrity = "sha512-" + "A".repeat(86) + "==";
  const packageName = "example";
  const publisher = { full_name: repository };
  const run = {
    id: 42,
    run_attempt: 1,
    head_branch: tag,
    head_sha: commit,
    event: "workflow_dispatch",
    status: "in_progress",
    conclusion: null,
    path: ".github/workflows/release.yml",
    repository: publisher,
    head_repository: publisher,
  };
  const job = {
    name: "Publish to npm",
    status: "in_progress",
    steps: [
      { name: "Publish package", conclusion: "success" },
      {
        name: "Wait for the independent portable tag build",
        status: "in_progress",
        conclusion: null,
      },
    ],
  };
  const reply = (value) => ({ status: 0, stdout: JSON.stringify(value) });
  const read = (finish) =>
    pendingDeadline({
      tag,
      repository,
      packageName,
      previous: previous.tag,
      deploymentSha: commit,
      runGit: () => ({ status: 0, stdout: commit }),
      runGh: ([, path]) => {
        if (path.includes("/workflows/")) return reply({ total_count: 1, workflow_runs: [run] });
        if (path.includes("/jobs?")) return reply({ total_count: 1, jobs: [job] });
        return reply(previous);
      },
      drafts: JSON.stringify([
        {
          id: 2,
          tag_name: tag,
          target_commitish: commit,
          draft: true,
          prerelease: false,
          assetCount: 0,
        },
      ]),
      readReceipt: () => ({
        tag,
        commit,
        repository,
        packageName,
        integrity,
        previous,
        waitUntil,
        runId: run.id,
        attempt: run.run_attempt,
        release: { releaseId: 2 },
      }),
      runNpm: () => {
        vi.setSystemTime(finish);
        return reply(integrity);
      },
    });
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(waitUntil) - 1);
  expect(read(Date.parse(waitUntil) - 1)).toBe(waitUntil);
  expect(() => read(Date.parse(waitUntil))).toThrow(/expired/u);
});
