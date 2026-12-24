// Local invariant checks only. These unit examples are never treated as Actions histories.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import { publisherResult } from "../../../../scripts/testing/release-lab/publication/registry.mjs";
import {
  selectArtifacts,
  verifiedRelease,
} from "../../../../scripts/testing/release-lab/publication/archives.mjs";
import {
  assertDesktopPlatformEvidence,
  desktopPlatformEvidence,
  rejectDesktopPlatformMutations,
  requireActionCounts,
  requireActionTiming,
  requireAdvanceConcurrency,
  requireAttemptMix,
  requireLegs,
  requireObservation,
  requireProofLoss,
  run,
} from "../../../../scripts/testing/release-lab/publication/index.mjs";
import { runCases } from "../../../../scripts/testing/release-lab/qualification/dispatch.mjs";

describe("publication input discrimination", () => {
  it("LAB-0128 requires one shared group for active release evaluations", () => {
    const active =
      "github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'workflow_dispatch'";
    const group = `\${{ (${active}) && 'release-advance' || format('release-advance-ignored-{0}', github.run_id) }}`;
    const concurrency = { group, "cancel-in-progress": false };
    expect(() => {
      requireAdvanceConcurrency(concurrency, active);
    }).not.toThrow();
    expect(() => {
      requireAdvanceConcurrency(
        { ...concurrency, group: "${{ format('release-advance-{0}', github.run_id) }}" },
        active,
      );
    }).toThrow("advance concurrency");
    expect(() => {
      requireAdvanceConcurrency(concurrency, "always()");
    }).toThrow("advance concurrency");
  });

  it("LAB-0128 anchors accepted actions to the lifetime of the emitting runner", () => {
    const runner = { started_at: "2026-03-01T10:00:00Z", completed_at: "2026-03-01T10:00:20Z" };
    const observer = {
      observedAt: "2026-03-01T10:00:38Z",
      step: {
        started_at: "2026-03-01T10:00:21Z",
        completed_at: "2026-03-01T10:00:40Z",
      },
    };
    const action = { accepted_at: "2026-03-01T10:00:10Z", visible_at: "2026-03-01T10:00:30Z" };
    expect(() => {
      requireActionTiming(action, runner, observer);
      requireActionTiming({ ...action, visible_at: action.accepted_at }, runner, observer);
    }).not.toThrow();
    expect(() => {
      requireActionTiming({ ...action, accepted_at: "2026-03-01T09:59:59Z" }, runner, observer);
    }).toThrow("action outside runner");
    expect(() => {
      requireActionTiming({ ...action, visible_at: "2026-03-01T10:00:39Z" }, runner, observer);
    }).toThrow("action visibility");
    expect(() => {
      requireActionTiming(action, runner, { ...observer, observedAt: "2026-03-01T10:00:41Z" });
    }).toThrow("publish read outside runner");
  });

  it("LAB-0128 refuses a duplicate dispatch or an extra retry", () => {
    expect(() => {
      requireActionCounts(["dispatch", "rerun"]);
    }).not.toThrow();
    expect(() => {
      requireActionCounts(["dispatch", "dispatch", "rerun"]);
    }).toThrow("dispatch");
    expect(() => {
      requireActionCounts(["dispatch", "rerun", "rerun"]);
    }).toThrow("retry");
  });

  it("LAB-0129 refuses three copied legs when a rerun is claimed", () => {
    expect(() => {
      requireAttemptMix([1, 2, 1]);
    }).not.toThrow();
    expect(() => {
      requireAttemptMix([1, 1, 1]);
    }).toThrow("executing attempt");
  });

  it("LAB-0130 refuses short polling and repeat writes", () => {
    const counts = { writes: 1, tags: 80, versions: 80 };
    expect(() => {
      requireObservation(counts, 80);
    }).not.toThrow();
    expect(() => {
      requireObservation({ ...counts, writes: 2 }, 80);
    }).toThrow("write");
    expect(() => {
      requireObservation({ ...counts, tags: 79 }, 80);
    }).toThrow("poll");
  });

  it("reports only a completed pair of in-budget registry probes", async () => {
    const { reportRegistryProbe } =
      (await import("../../../../scripts/testing/release-lab/publication/registry.mjs")) as unknown as {
        reportRegistryProbe: (
          response: EventEmitter,
          counts: { tags: number; versions: number },
          attempts: number,
          onProbe: (round: number) => void,
        ) => void;
      };
    const response = new EventEmitter();
    const rounds: number[] = [];
    const record = (round: number): void => {
      rounds.push(round);
    };
    reportRegistryProbe(response, { tags: 1, versions: 0 }, 80, record);
    reportRegistryProbe(response, { tags: 81, versions: 81 }, 80, record);
    reportRegistryProbe(response, { tags: 1, versions: 1 }, 80, record);
    expect(rounds).toEqual([]);
    response.emit("finish");
    response.emit("finish");
    expect(rounds).toEqual([1]);
  });

  it("LAB-0131 cannot use a skipped leg as a fresh native execution", () => {
    expect(() => {
      requireLegs([], 7, false);
    }).toThrow("native leg");
  });

  it("LAB-0132 requires independent proof at publication", () => {
    expect(() => {
      requireProofLoss(new Set(["a", "b"]), new Set(["a", "b"]));
    }).toThrow("loss");
  });

  it("does not promote a missing trace to a nonpublishing success", async () => {
    await expect(run({ id: "LAB-0129", root: "" })).rejects.toThrow();
  });
});

const releaseTargets = ["macos-arm64", "macos-x64", "windows-x64"];
const releaseCommit = "a".repeat(40);

function releaseCapture(): Record<string, object> {
  const repository = { id: 7, full_name: "synthetic/keiko" };
  const run = {
    id: 101,
    run_attempt: 1,
    head_sha: releaseCommit,
    head_branch: "v1.6.0",
    repository,
    head_repository: repository,
    path: ".github/workflows/portable-assets.yml",
    event: "push",
    status: "completed",
    conclusion: "success",
  };
  const jobs = (runId: number, names: readonly string[]): object => ({
    total_count: names.length,
    jobs: names.map((name, index) => ({
      id: runId * 100 + index,
      name,
      run_id: runId,
      run_attempt: 1,
      head_sha: releaseCommit,
      status: "completed",
      conclusion: "success",
    })),
  });
  const artifact = (id: number, name: string): object => ({
    id,
    name,
    expired: false,
    size_in_bytes: 1000,
    digest: "sha256:" + "c".repeat(64),
    workflow_run: {
      id: run.id,
      head_sha: releaseCommit,
      head_branch: run.head_branch,
      repository_id: repository.id,
      head_repository_id: repository.id,
    },
  });
  return {
    run,
    jobs: jobs(run.id, [
      "Validate the release inputs once",
      "Stage the single root npm tarball",
      ...releaseTargets.map(
        (target) =>
          `Qualify the selected npm runtimes on their native targets / Qualify fresh npm runtime admission on ${target}`,
      ),
    ]),
    artifacts: {
      total_count: 4,
      artifacts: [
        artifact(60, "npm-root-release-1"),
        ...releaseTargets.map((target, index) =>
          artifact(61 + index, `npm-runtime-release-60-1-${target}`),
        ),
      ],
    },
    "release-run": {
      ...run,
      id: 202,
      path: ".github/workflows/release.yml",
      event: "workflow_dispatch",
    },
    "release-jobs": jobs(202, [
      "Authorize the publish of this tag",
      "Qualify staged Coding Workbench on customer shape",
      "Prove the macOS native boundary / macOS native boundary from the model's shell",
    ]),
  };
}

it("LAB-0129 selects the published artifacts from the tag build and its release dispatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-release-capture-"));
  const write = (capture: Record<string, object>): void => {
    for (const [name, value] of Object.entries(capture))
      writeFileSync(join(root, name + ".json"), JSON.stringify(value));
  };
  try {
    const capture = releaseCapture();
    write(capture);
    const { input, selected } = await selectArtifacts(root, new Set());
    expect(selected.receipts.map(({ artifact }) => artifact.name)).toEqual(
      releaseTargets.map((target) => `npm-runtime-release-60-1-${target}`),
    );
    // The receipt check must take the runs, artifacts and package that the driver hands over.
    const publication = {
      ...verifiedRelease(input, selected, "3".repeat(64)),
      producers: [1, 1, 2],
    };
    const proof = { status: "passed", negativeControl: "passed", publication };
    const receipt = await runCases(["LAB-0129"], {}, () => Promise.resolve(proof));
    expect(receipt.rows).toMatchObject([{ status: "passed" }]);
    const { jobs } = capture["release-jobs"] as { jobs: object[] };
    write({ "release-jobs": { total_count: 1, jobs: jobs.slice(1, 2) } });
    await expect(selectArtifacts(root, new Set())).rejects.toThrow("did not authorize the publish");
    write({ "release-jobs": { total_count: 3, jobs: jobs.slice(1) } });
    await expect(selectArtifacts(root, new Set())).rejects.toThrow("incomplete listing");
    write({ "release-jobs": capture["release-jobs"] ?? {}, "release-run": capture.run ?? {} });
    await expect(selectArtifacts(root, new Set())).rejects.toThrow("authorized release workflow");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("carries the publisher's own reason to its parent", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "keiko-publisher-reason-"));
  try {
    const input = { pkg: { name: "not-a-lab-package", version: "1.0.0" }, retry: false };
    await expect(publisherResult(cwd, input)).rejects.toThrow("npm process: local package");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("declares the desktop platform evidence exports", () => {
  for (const exported of [
    assertDesktopPlatformEvidence,
    desktopPlatformEvidence,
    rejectDesktopPlatformMutations,
  ])
    expect(exported).toBeTypeOf("function");
});
