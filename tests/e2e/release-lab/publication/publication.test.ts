// Local invariant checks only. These unit examples are never treated as Actions histories.
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
// Load the drivers with the suite. A first import inside a case would count against its time limit.
import {
  plumbing,
  publisherResult,
} from "../../../../scripts/testing/release-lab/publication/registry.mjs";
import {
  rejectRestagedRoot,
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

  it("LAB-0129 refuses a copied leg when a rerun is claimed", () => {
    expect(() => {
      requireAttemptMix([2]);
    }).not.toThrow();
    expect(() => {
      requireAttemptMix([1]);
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

// The stable tag build admits Windows on a hosted runner. Mac evidence arrives as signed statements.
const hostedTargets = ["windows-x64"];
const releaseCommit = "a".repeat(40);

type Capture = Record<string, object> & {
  run: object;
  jobs: { total_count: number; jobs: { id: number }[] };
  artifacts: { total_count: number; artifacts: { name: string }[] };
  "release-jobs": { total_count: number; jobs: object[] };
};

function releaseCapture(): Capture {
  const repository = { id: 7, full_name: "synthetic/keiko" };
  const run = {
    id: 101,
    run_attempt: 1,
    head_sha: releaseCommit,
    head_branch: "v1.6.0",
    repository,
    head_repository: repository,
    path: ".github/workflows/npm-qualification.yml",
    event: "push",
    status: "completed",
    conclusion: "success",
  };
  const jobs = (runId: number, names: readonly string[]): Capture["jobs"] => ({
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
  const artifact = (
    id: number,
    name: string,
  ): {
    id: number;
    name: string;
    expired: boolean;
    size_in_bytes: number;
    digest: string;
    workflow_run: object;
  } => ({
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
      ...hostedTargets.map(
        (target) =>
          `Qualify the selected npm runtimes on their native targets / Qualify fresh npm runtime admission on ${target}`,
      ),
    ]),
    artifacts: {
      total_count: 2,
      artifacts: [
        artifact(60, "npm-root-release-1"),
        ...hostedTargets.map((target, index) =>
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
      "Verify the three signed Mac release checks",
    ]),
  };
}

it("LAB-0129 rejects the original Windows receipt only for a newly staged artifact", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-restage-"));
  try {
    const capture = releaseCapture();
    const start = "2026-03-01T10:00:00Z";
    const retryStart = "2026-03-01T10:01:00Z";
    const run = {
      ...capture.run,
      run_attempt: 2,
      run_started_at: retryStart,
      updated_at: "2026-03-01T10:04:00Z",
    };
    const first = capture.jobs.jobs.map((job, index) => ({
      ...job,
      started_at: start,
      completed_at: "2026-03-01T10:00:59Z",
      conclusion: index === 2 ? "failure" : "success",
    }));
    const retry = first.map((job, index) => ({
      ...job,
      id: job.id + 10,
      run_attempt: 2,
      conclusion: "success",
      ...(index === 2 ? { started_at: retryStart, completed_at: run.updated_at } : {}),
    }));
    const jobs = { total_count: 6, jobs: [...first, ...retry] };
    const artifacts = {
      ...capture.artifacts,
      artifacts: capture.artifacts.artifacts.map((item) => ({
        ...item,
        name: item.name.replace("60-1-windows-x64", "60-2-windows-x64"),
      })),
    };
    for (const [file, value] of Object.entries({ ...capture, run, jobs, artifacts }))
      writeFileSync(join(root, file + ".json"), JSON.stringify(value));
    const release = await selectArtifacts(root, new Set());
    expect(() => rejectRestagedRoot(release)).not.toThrow();
    expect(() => rejectRestagedRoot({ ...release, resolve: () => release.selected })).toThrow(
      "old receipts accepted after restaging",
    );
    expect(() =>
      rejectRestagedRoot({
        ...release,
        resolve: () => {
          throw new Error("unrelated");
        },
      }),
    ).toThrow("stage control");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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
      hostedTargets.map((target) => `npm-runtime-release-60-1-${target}`),
    );
    // The receipt check must take the runs, artifacts and package that the driver hands over.
    const publication = {
      ...verifiedRelease(input, selected, "3".repeat(64)),
      producers: [2],
    };
    const proof = { status: "passed", negativeControl: "passed", publication };
    const receipt = await runCases(["LAB-0129"], {}, () => Promise.resolve(proof));
    expect(receipt.rows).toMatchObject([{ status: "passed" }]);
    const { jobs } = capture["release-jobs"];
    write({ "release-jobs": { total_count: 1, jobs: jobs.slice(1, 2) } });
    await expect(selectArtifacts(root, new Set())).rejects.toThrow("did not authorize the publish");
    write({ "release-jobs": { total_count: 2, jobs: jobs.slice(1) } });
    await expect(selectArtifacts(root, new Set())).rejects.toThrow("incomplete listing");
    write({ "release-jobs": { total_count: 1, jobs: jobs.slice(0, 1) } });
    await expect(selectArtifacts(root, new Set())).rejects.toThrow("signed Mac release checks");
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

const labPackage = { name: "keiko-lab-" + "0".repeat(24), version: "1.0.0" };
const publisherInput = (registry: string, attempts: number, delay = 0): object => ({
  registry,
  pkg: { ...labPackage, spec: labPackage.name + "@1.0.0" },
  policy: { attempts, delay },
  commit: "a".repeat(40),
});

it("refuses a publisher registry that is not exactly the loopback root", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "keiko-publisher-registry-"));
  try {
    await expect(
      publisherResult(cwd, publisherInput("http://127.0.0.1:1/other/", 1)),
    ).rejects.toThrow("npm process: loopback registry");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function answer(response: ServerResponse, body: object | undefined): void {
  const code = body === undefined ? 404 : 200;
  response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
}

// A registry on which the published version is visible at once.
async function eagerRegistry(
  onRead: () => Promise<void> = () => Promise.resolve(),
  missing = false,
): Promise<{ url: string; reads: () => number; close: () => Promise<void> }> {
  let stored: { versions: Record<string, object> } | undefined;
  let reads = 0;
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method === "PUT") {
      stored = JSON.parse(await text(request)) as typeof stored;
      response.writeHead(201).end("{}");
      return;
    }
    const version = request.url?.endsWith("/1.0.0") === true;
    if (version && stored) {
      reads += 1;
      await onRead();
    }
    const published = version ? stored?.versions["1.0.0"] : stored;
    answer(response, version && missing ? undefined : published);
  };
  const server = createServer((request, response) => void handle(request, response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${String(address.port)}/`,
    reads: () => reads,
    close: async (): Promise<void> => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

// The publisher needs npm and curl, and its version probe writes to /dev/null.
describe.skipIf(process.platform === "win32")("loopback publisher", { timeout: 120_000 }, () => {
  it("LAB-0130 runs its four short campaigns through the real client", async () => {
    await expect(plumbing()).resolves.toBeUndefined();
  });

  it("releases the reservation only after verification", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "keiko-publisher-release-"));
    const registry = await eagerRegistry();
    try {
      const input = publisherInput(registry.url, 1);
      await expect(publisherResult(cwd, input)).resolves.toMatchObject({ verified: true });
      // A second publisher is blocked only while the first claim is still held.
      await expect(publisherResult(cwd, { ...input, retry: true })).rejects.toThrow(
        "npm process: publisher error",
      );
    } finally {
      await registry.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses a campaign that verifies before its last probe", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "keiko-publisher-early-"));
    const registry = await eagerRegistry();
    try {
      await expect(publisherResult(cwd, publisherInput(registry.url, 3))).rejects.toThrow(
        "npm process: early verification",
      );
    } finally {
      await registry.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("stops polling once its lab parent is gone", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "keiko-publisher-orphan-"));
    let publisher = 0;
    let lab: ChildProcess | undefined;
    const registry = await eagerRegistry(() => killed(lab), true);
    try {
      const worker = pathToFileURL(
        join(process.cwd(), "scripts/testing/release-lab/publication/publisher.mjs"),
      );
      const script = `
        const { fork } = require("node:child_process");
        const child = fork(new URL(${JSON.stringify(worker.href)}), [], {
          execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        process.stdout.write(String(child.pid));
        child.send(${JSON.stringify(publisherInput(registry.url, 3))});
      `;
      lab = spawn(process.execPath, ["-e", script], {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
      });
      lab.stdout?.on("data", (chunk) => {
        publisher = Number(String(chunk));
      });
      await expect.poll(registry.reads, { timeout: 60_000 }).toBeGreaterThan(0);
      await expect.poll(() => running(publisher), { timeout: 60_000 }).toBe(false);
      expect(registry.reads()).toBe(1);
    } finally {
      lab?.kill("SIGKILL");
      if (running(publisher)) process.kill(publisher, "SIGKILL");
      await registry.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

async function killed(child: ChildProcess | undefined): Promise<void> {
  if (child?.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, "exit");
  child.kill("SIGKILL");
  await gone;
}

function running(pid: number): boolean {
  if (pid === 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
