import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { readVerifiedCommitFacts } from "../gitDelivery/verifiedCommitFacts.js";
import {
  foreignOriginDigest,
  readVerifiedRepositoryIdentity,
} from "../gitDelivery/verifiedRepositoryIdentity.js";
import { connectedGitHubServer } from "../github/connectedServer.test-support.js";
import {
  createRuntimeGitPreparation,
  type RuntimeGitPreparation,
} from "./productionRuntimeGitPreparation.js";
import type { CodingRuntimeTrustedContext } from "./runtimeAuthorityService.js";
import {
  githubComOrigin,
  githubOriginDigest,
  githubRepositoryOrigin,
} from "../github/repositoryOrigin.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { CodingRuntimeLaunchRejectedError, refusedLaunch } from "./launchFailure.js";

let root: string;
let now: number;
let events: ServerLogEvent[];
let context: CodingRuntimeTrustedContext;
let preparation: RuntimeGitPreparation;
let workspace: WorkspaceInfo;

function git(args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
}
function request(): Parameters<RuntimeGitPreparation["prepare"]>[0] {
  return {
    runId: "run-1",
    requestId: "request-1",
    taskIntent: "private task",
    requestedMode: "supervised-coding",
    workspaceId: "workspace-1",
    workspaceRoot: root,
    serverPrincipal: "operator-1",
  };
}
function trustedContext(): CodingRuntimeTrustedContext {
  return {
    runId: "run-1",
    operatorId: "operator-1",
    taskId: "task-1",
    projectId: "repository-1",
    projectDigest: "a".repeat(64),
    workspaceId: privateWorkspaceId("workspace-1"),
    workspaceRoot: root,
    branchRef: "codex/task",
    branchHeadDigest: "b".repeat(64),
    branch: {
      baseRef: "dev",
      headRef: "codex/task",
      allowedPrefixes: ["codex/"],
      allowDetachedHead: false,
    },
    deploymentCeiling: "supervised-coding",
    runtimeSource: "keiko-sidecar",
    actionClasses: ["workspace-read", "workspace-write", "verification"],
    connectorScopes: [],
    modelProfile: {
      profileId: "profile-1",
      source: "keiko-model-gateway",
      supportsStreaming: true,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "governed",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 120_000,
      requirePerCommandApproval: true,
    },
    networkPolicy: { mode: "deny-all", connectorScopes: [], allowLoopback: false },
    gates: ["human-approval"],
    budget: {
      maxRuntimeMs: 60_000,
      maxToolCalls: 256,
      maxPatchBytes: 262_144,
    },
    expiresAt: new Date(now + 60_000).toISOString(),
  };
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-runtime-origin-")));
  now = Date.parse("2026-07-15T12:00:00.000Z");
  events = [];
  git(["init", "-qb", "dev"]);
  git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-qm",
    "initial",
  ]);
  git(["switch", "-qc", "codex/task"]);
  context = trustedContext();
  workspace = {
    root,
    selectedRoot: root,
    name: "fixture",
    version: undefined,
    testFramework: "vitest",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
  preparation = createRuntimeGitPreparation({
    deps: {
      resolveWorkspace: () => workspace,
      execution: {
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
      },
    },
    context: () => context,
    now: () => now,
  });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("repository identity before runtime confirmation", () => {
  it("captures a canonical origin in a server-owned one-use preparation", async () => {
    git(["remote", "add", "origin", "git@github.com:Owner/Repository.git"]);
    const input = request();
    await preparation.prepare(input);
    expect(() => preparation.consume({ ...input })).toThrow("preparation-unavailable");
    expect(preparation.consume(input).repositoryIdentity).toEqual({
      kind: "github-origin",
      digest: githubOriginDigest(githubComOrigin("owner/repository")),
    });
    expect(() => preparation.consume(input)).toThrow("preparation-unavailable");
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-identity",
        correlationId: UNKNOWN_CORRELATION_ID,
        extra: {
          completeness: "complete",
          loss: "none",
          runId: "run-1",
          state: "consumed",
        },
      }),
    );
    const consumedEvent = events.find(
      (event) => event.op === "git.runtime-identity" && event.extra?.state === "consumed",
    );
    if (consumedEvent === undefined) throw new Error("expected a consumed event");
    const persistedConsumed = expectActivityLogProof(
      "git.runtime-identity.emitted-line",
      formatActivityLogProofLine(consumedEvent),
    );
    expect(persistedConsumed).toMatchObject({ state: "consumed", runId: "run-1" });
    expect(JSON.stringify(events)).not.toMatch(
      /Owner|Repository|private task|git@|fixture@example/u,
    );
    expect(JSON.stringify(events)).not.toContain(root);
  });

  it("keeps a live start cancellation handle out of canonical request material", async () => {
    const client = new AbortController();
    const input = { ...request(), abandoned: client.signal };
    await expect(preparation.prepare(input)).resolves.toBeUndefined();
    expect(preparation.consume(input).repositoryIdentity?.kind).toBe("local");
    expect(input.abandoned).toBe(client.signal);
    expect(input.abandoned.aborted).toBe(false);
    client.abort();
    expect(input.abandoned.aborted).toBe(true);
    expect(() => preparation.consume(input)).toThrow("preparation-unavailable");
  });

  it("binds explicit no-origin identity and rejects an origin added after admission", async () => {
    const input = request();
    await preparation.prepare(input);
    const accepted = preparation.consume(input).repositoryIdentity;
    if (accepted === undefined) throw new Error("identity unavailable");
    expect(accepted.kind).toBe("local");
    const runContext = {
      runId: input.runId,
      envelopeDigest: "c".repeat(64),
      runtimeAuthorityDigest: "d".repeat(64),
      workspaceDigest: accepted.digest,
      repositoryDigest: accepted.digest,
      workspace,
      baseRef: "dev",
      headRef: "codex/task",
      correlationId: input.runId,
      buffersClean: (): boolean => true,
      stillAuthorized: (): boolean => true,
    };
    expect((await readVerifiedCommitFacts(runContext, {})).repositoryDigest).toBe(accepted.digest);
    git(["remote", "add", "origin", "https://github.com/other/repository.git"]);
    await expect(readVerifiedCommitFacts(runContext, {})).rejects.toThrow("repository-drift");
  });

  it.each(["expired", "request-drift", "workspace-drift", "head-drift"] as const)(
    "rejects %s before confirmation consume",
    async (failure) => {
      const input = { ...request(), abandoned: new AbortController().signal };
      await preparation.prepare(input);
      if (failure === "expired") now += 5_000;
      if (failure === "request-drift") Object.assign(input, { taskIntent: "different task" });
      if (failure === "workspace-drift") context = { ...context, workspaceRoot: `${root}/other` };
      if (failure === "head-drift") context = { ...context, branchHeadDigest: "f".repeat(64) };
      expect(() => preparation.consume(input)).toThrow("preparation-unavailable");
      expect(() => preparation.consume(input)).toThrow("preparation-unavailable");
    },
  );

  // #4520: on a loaded hosted runner the two `git` reads outlasted the five-second one-use window,
  // and the start was refused before any run existed. The window opens once the read has finished.
  it("keeps a preparation whose identity read outlasted the one-use window", async () => {
    let calls = 0;
    const slow = createRuntimeGitPreparation({
      deps: { resolveWorkspace: () => workspace },
      context: () => {
        calls += 1;
        if (calls === 2) now += 6_000;
        return context;
      },
      now: () => now,
    });
    const input = request();
    await expect(slow.prepare(input)).resolves.toBeUndefined();
    expect(slow.consume(input).repositoryIdentity?.kind).toBe("local");
  });

  it("logs a failed preparation when the identity read runs out of time", async () => {
    const bounded = createRuntimeGitPreparation({
      deps: {
        resolveWorkspace: () => workspace,
        execution: { activityLog: { write: (event): void => void events.push(event) } },
      },
      context: () => context,
      now: () => now,
      identityReadSignal: () => AbortSignal.abort(),
    });
    // A run id of the shape the server mints, so the line keeps it as its correlation.
    const input = { ...request(), runId: "run-identity-timeout-0001" };
    await expect(bounded.prepare(input)).rejects.toBeInstanceOf(Error);
    expect(events.at(-1)).toMatchObject({
      op: "git.runtime-identity",
      correlationId: "run-identity-timeout-0001",
      errorKind: "internal",
      extra: { state: "failed", runId: "run-identity-timeout-0001" },
    });
    const frames = events.at(-1)?.extra?.frames;
    expect(Array.isArray(frames) && frames.length > 0).toBe(true);
    expect(() => bounded.consume(input)).toThrow("preparation-unavailable");
  });

  it("names a Git that does not start instead of a generic authority refusal", async () => {
    const bounded = createRuntimeGitPreparation({
      deps: {
        resolveWorkspace: () => workspace,
        execution: { activityLog: { write: (event): void => void events.push(event) } },
      },
      context: () => context,
      now: () => now,
      spawn: () => {
        throw Object.assign(new Error("spawn refused"), { code: "EPERM" });
      },
    });
    const refusal = await bounded.prepare(request()).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CodingRuntimeLaunchRejectedError);
    expect(refusedLaunch(refusal).failureCode).toBe("git-unavailable");
    expect(events.at(-1)).toMatchObject({
      op: "git.runtime-identity",
      extra: {
        state: "failed",
        gitProbe: "version",
        gitFailure: "not-started",
        systemErrorCode: "EPERM",
      },
    });
  });

  it("names a Git that is not installed the same way", async () => {
    const input = request();
    vi.stubEnv("PATH", join(tmpdir(), "no-programs-here"));
    const refusal = await preparation.prepare(input).catch((error: unknown) => error);
    vi.unstubAllEnvs();
    expect(refusedLaunch(refusal).failureCode).toBe("git-unavailable");
    expect(events.at(-1)).toMatchObject({
      op: "git.runtime-identity",
      extra: { gitProbe: "read", gitFailure: "not-started", systemErrorCode: "ENOENT" },
    });
  });

  // #3565 Observation 18: the customer's repository lives on their own Git server. Its origin used
  // to be refused as `remote-unsupported`, which reached the Workbench as the generic authority
  // failure; a foreign origin now prepares as its own identity and the run can start.
  it("prepares a repository whose origin is not on GitHub as a foreign origin", async () => {
    git(["remote", "add", "origin", "https://private.example.invalid/customer/repo"]);
    const input = request();
    await expect(preparation.prepare(input)).resolves.toBeUndefined();
    const consumed = preparation.consume(input);
    expect(consumed.repositoryIdentity).toEqual({
      kind: "foreign-origin",
      digest: foreignOriginDigest("https://private.example.invalid/customer/repo"),
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-identity",
        correlationId: UNKNOWN_CORRELATION_ID,
        extra: expect.objectContaining({ state: "prepared" }) as unknown,
      }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ extra: expect.objectContaining({ state: "failed" }) as unknown }),
    );
    expect(JSON.stringify(events)).not.toMatch(/private.example|customer\/repo/u);
  });
});

describe("a plain folder workspace (owner decision 2026-10-30)", () => {
  beforeEach(() => {
    // The fixture root is a plain directory now: no repository metadata at all.
    rmSync(join(root, ".git"), { recursive: true, force: true });
  });

  it("still refuses a repository launch whose directory is not a repository", async () => {
    await expect(preparation.prepare(request())).rejects.toBeInstanceOf(Error);
    expect(events.at(-1)).toMatchObject({
      op: "git.runtime-identity",
      extra: { state: "failed", runId: "run-1" },
    });
  });

  it("prepares and consumes a folder launch without any repository identity", async () => {
    context = { ...trustedContext(), workspaceKind: "folder" };
    const input = request();
    await preparation.prepare(input);
    const consumed = preparation.consume(input);
    expect(consumed.workspaceKind).toBe("folder");
    expect(consumed.repositoryIdentity).toBeUndefined();
    expect(() => preparation.consume(input)).toThrow("preparation-unavailable");
    const states = events
      .filter((event) => event.op === "git.runtime-identity")
      .map((event) => event.extra?.state);
    expect(states).toContain("prepared");
    expect(states).toContain("consumed");
  });
});

// Admission and every later read must agree with the digest the issue was bound to.
describe("a run on a connected GitHub server", () => {
  const SERVER = "https://git.example.test";
  const digest = githubOriginDigest({ webUrl: SERVER, ownerAndRepo: "acme/app" });

  function prepareWith(connected: boolean, issueBound: boolean): RuntimeGitPreparation {
    git(["remote", "add", "origin", `${SERVER}/acme/app.git`]);
    const owners = connected
      ? connectedGitHubServer(SERVER, ["acme/app"])
      : { githubPods: undefined, serverPrincipal: undefined };
    return createRuntimeGitPreparation({
      deps: {
        resolveWorkspace: () => workspace,
        execution: {
          activityLog: { write: (event) => events.push(event) },
          resolveOrigin: (remoteUrl, onUnrecognised) =>
            githubRepositoryOrigin(owners, remoteUrl, onUnrecognised),
        },
      },
      context: () =>
        issueBound
          ? ({ ...context, issueBinding: { remoteDigest: digest } } as CodingRuntimeTrustedContext)
          : context,
      now: () => now,
    });
  }

  it.each([true, false])("is admitted as a GitHub run (issue-bound: %s)", async (issueBound) => {
    const prepared = prepareWith(true, issueBound);
    const input = request();
    await prepared.prepare(input);
    expect(prepared.consume(input).repositoryIdentity).toEqual({
      kind: "github-origin",
      digest,
    });
  });

  it("is a plain Git run without the connection", async () => {
    const prepared = prepareWith(false, false);
    const input = { ...request(), runId: "run-00000001" };
    await prepared.prepare(input);
    expect(prepared.consume(input).repositoryIdentity?.kind).toBe("foreign-origin");
    expect(
      events.find((event) => event.op === "coding-context.github-remote.evaluated"),
    ).toMatchObject({
      correlationId: input.runId,
      extra: { outcome: "remote-not-github" },
    });
  });

  it.each([
    ["GitHub", "github-origin", digest],
    ["plain Git", "foreign-origin", foreignOriginDigest(`${SERVER}/acme/app.git`)],
  ] as const)("keeps a %s run what it was after the connection changed", async (_, kind, was) => {
    git(["remote", "add", "origin", `${SERVER}/acme/app.git`]);
    const owners = connectedGitHubServer(SERVER, ["acme/app"]);
    for (const resolveOrigin of [
      undefined,
      (remoteUrl: string): ReturnType<typeof githubRepositoryOrigin> =>
        githubRepositoryOrigin(owners, remoteUrl),
    ])
      expect(
        await readVerifiedRepositoryIdentity({ workspace }, "f".repeat(64), {
          admittedDigest: was,
          resolveOrigin,
        }),
      ).toEqual({ kind, digest: was });
  });
});
