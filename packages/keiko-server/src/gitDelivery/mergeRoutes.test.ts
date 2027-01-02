// Route tests for the governed merge preview + execute routes (Issue #478, Epic #470).
//
// Proves the #478 acceptance criteria at the BFF seam with a FAKE merge adapter (no `gh`, no network):
//   * AC1 — merge cannot execute until policy + final approval + readiness all pass; preview surfaces the
//           readiness blockers and whether approval is required.
//   * AC2 — the eligible merge strategies are derived from policy ∩ provider capability, not a UI default.
//   * AC3 — a blocked merge reports its precise readiness blocker codes; a rejected merge reports its
//           typed rejection reason + recovery disposition/hint.
//   * AC4 — merge execution cannot bypass the gateway: blocked/approval-required attempts execute nothing
//           yet still record content-free evidence.
//   * AC5 — a not-mergeable PR is blocked before the merge adapter is ever called.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Server, IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  createGitHubRepositoryScope,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitMergeCommand, GitWorktreeSnapshot } from "@oscharko-dev/keiko-tools";
import type {
  GitMergeAdapter,
  GitMergeExecRequest,
  GitMergeExecResult,
  GitMergeProviderReadiness,
  GitMergeReadinessRequest,
} from "@oscharko-dev/keiko-tools";
import type { NodeGitWorktreeReaderDeps } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import type {
  GitDeliveryApprovalClaim,
  GitDeliveryPullRequestState,
} from "@oscharko-dev/keiko-contracts";
import { UI_HOST } from "../server.js";
import { buildCspHeader } from "../csp.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "../index.js";
import { startUiTestServer } from "../ui-test-server/_support.js";
import { createInMemoryUiStore, type UiStore } from "../store/index.js";
import type { RouteContext } from "../routes.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { createGitHubConnectionRuntime } from "../github/wiring.js";
import { createGitHubPodRuntime } from "../github/podRuntime.js";

// The connector resolves the workspace remote through the native git reader. Preserve the F1
// regression at that subprocess boundary and delegate everywhere else.
const mergeRemoteReadCalls: NodeGitWorktreeReaderDeps[] = [];
vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>();
  return {
    ...actual,
    readGitRemoteUrl: (deps: NodeGitWorktreeReaderDeps, alias: string): Promise<string> => {
      if (deps.workspace.root !== "/nonexistent/keiko-gd-merge-wiring")
        return actual.readGitRemoteUrl(deps, alias);
      mergeRemoteReadCalls.push(deps);
      return Promise.resolve("https://github.com/oscharko-dev/Keiko.git");
    },
  };
});

const mergeProviderDigests: (string | undefined)[] = [];
vi.mock("./githubMergeProvider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./githubMergeProvider.js")>();
  return {
    ...actual,
    createGitHubMergeProvider: (
      ...args: Parameters<typeof actual.createGitHubMergeProvider>
    ): ReturnType<typeof actual.createGitHubMergeProvider> => {
      mergeProviderDigests.push(args[1].repositoryDigest);
      return actual.createGitHubMergeProvider(...args);
    },
  };
});

import type { CodingRuntimeSnapshotStore } from "../coding-runtime/codingRuntimeSnapshotStore.js";
import {
  createHandleMergeApprove,
  createHandleMergeExecute,
  createHandleMergePreview,
} from "./mergeRoutes.js";
import { createInMemoryGitDeliveryApprovalStore } from "./approvalStore.js";
import {
  readMergeProviderReadiness,
  type GitDeliveryMergeExecuteResponseBody,
  type GitDeliveryMergePreviewBody,
  type GitDeliveryMergeSeams,
} from "./mergeExecution.js";
import { permittedGitDeliveryAuthority } from "./runBoundAuthority.test-support.js";
import type { GitDeliveryRunAuthorityPort } from "./runBoundAuthority.js";
import { connectedGitHubServer } from "../github/connectedServer.test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { githubComOrigin, githubOriginDigest } from "../github/repositoryOrigin.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";

// The routes here are human routes: requests come from one paired browser (ADR-0141 D2).
const pairedBrowser = createPairedBrowserFixture();

const PREVIEW = "/api/git-delivery/merge/preview";
const APPROVE = "/api/git-delivery/merge/approve";
const EXECUTE = "/api/git-delivery/merge/execute";

const SNAPSHOT: GitWorktreeSnapshot = {
  headDetached: false,
  currentBranchName: "feat/x",
  stagedFileCount: 0,
  unstagedFileCount: 0,
  untrackedFileCount: 0,
  hasUpstream: true,
  aheadCount: 1,
  behindCount: 0,
  existingLocalBranchNames: ["feat/x", "main"],
  remoteAliases: ["origin"],
};

function prState(over: Partial<GitDeliveryPullRequestState> = {}): GitDeliveryPullRequestState {
  return {
    schemaVersion: "1",
    externalId: "42",
    status: "open",
    isDraft: false,
    headBranchName: "feat/x",
    baseBranchName: "main",
    mergeReadiness: { ready: true, requiredApprovalCount: 0, receivedApprovalCount: 0 },
    ...over,
  };
}

const READY_PROVIDER: GitMergeProviderReadiness = {
  pullRequest: prState(),
  providerCapableStrategies: ["squash", "merge-commit"],
};

interface RecordingMergeAdapter {
  readonly adapter: GitMergeAdapter;
  readonly merges: () => number;
}

function recordingMergeAdapter(
  provider: GitMergeProviderReadiness,
  mergeResult?: GitMergeExecResult,
): RecordingMergeAdapter {
  let m = 0;
  const r: GitMergeExecResult = mergeResult ?? {
    schemaVersion: "1",
    outcome: "succeeded",
    durationMs: 2,
    merged: true,
  };
  return {
    adapter: {
      readMergeReadiness: (_req: GitMergeReadinessRequest): Promise<GitMergeProviderReadiness> =>
        Promise.resolve(provider),
      mergePullRequest: (_req: GitMergeExecRequest): Promise<GitMergeExecResult> => {
        m += 1;
        return Promise.resolve(r);
      },
    },
    merges: (): number => m,
  };
}

function capturingEvidenceStore(): {
  store: EvidenceStore;
  count: () => number;
  raw: () => string;
} {
  const docs = new Map<string, string>();
  return {
    store: {
      put: (runId, json): string => {
        docs.set(runId, json);
        return runId;
      },
      list: () => [...docs.keys()],
      get: (runId) => docs.get(runId),
      delete: (runId) => docs.delete(runId),
    },
    count: (): number => {
      let n = 0;
      for (const json of docs.values()) {
        const doc = JSON.parse(json) as { records?: unknown[] };
        n += Array.isArray(doc.records) ? doc.records.length : 0;
      }
      return n;
    },
    raw: (): string => [...docs.values()].join("\n"),
  };
}

let server: Server;
let port: number;
let staticRoot: string;
let store: UiStore;
let projectId: string;

function deps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    gitDeliveryAuthority: permittedGitDeliveryAuthority(
      () => projectId,
      () => projectId,
      "autonomous-delivery",
      { headRef: "feat/x", baseRef: "main", allowDetachedHead: false, allowedPrefixes: ["feat/"] },
    ),
    ...overrides,
  };
}

function ctxFor(path: string, body: unknown): RouteContext {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw, "utf8")]) as IncomingMessage;
  req.method = "POST";
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  return {
    correlationId: undefined,
    req,
    res: {} as ServerResponse,
    params: {},
    url: new URL(`http://127.0.0.1${path}`),
  };
}

function seams(overrides: Partial<GitDeliveryMergeSeams> = {}): GitDeliveryMergeSeams {
  return {
    snapshotReader: () => Promise.resolve(SNAPSHOT),
    now: () => 1_700_000_000_000,
    newActionId: () => "action-merge-test-1",
    ...overrides,
  };
}

function mergeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "1",
    projectId,
    kind: "merge",
    ownerAndRepo: "oscharko-dev/Keiko",
    prExternalId: "42",
    baseBranchName: "main",
    headBranchName: "feat/x",
    mergeStrategy: "squash",
    deleteBranchAfterMerge: false,
    ...overrides,
  };
}

function mergeCommand(overrides: Record<string, unknown> = {}): GitMergeCommand {
  const body = mergeBody(overrides);
  return {
    kind: "merge",
    ownerAndRepo: body.ownerAndRepo as string,
    prExternalId: body.prExternalId as string,
    baseBranchName: body.baseBranchName as string,
    headBranchName: body.headBranchName as string,
    mergeStrategy: body.mergeStrategy as GitMergeCommand["mergeStrategy"],
    deleteBranchAfterMerge: body.deleteBranchAfterMerge as boolean,
    ...(typeof body.expectedHeadRefHash === "string"
      ? { expectedHeadRefHash: body.expectedHeadRefHash }
      : {}),
  };
}

function issueMergeApproval(
  approvalStore: ReturnType<typeof createInMemoryGitDeliveryApprovalStore>,
  overrides: Record<string, unknown> = {},
): GitDeliveryApprovalClaim {
  return approvalStore.issue({
    binding: {
      projectId,
      operation: "merge",
      command: mergeCommand(overrides),
      runId: "test-run",
      envelopeDigest: "c".repeat(64),
    },
    approvedByUserId: "u-1",
    nowMs: 1_700_000_000_000,
    ttlMs: 60_000,
  }).approval;
}

const CONNECTED_REPO = { id: 21, owner: "oscharko-dev", name: "Keiko" };
const CONFIRMED_HEAD = "a".repeat(40);
const CONNECTED_MERGE_COMMIT = "e".repeat(40);
const CONNECTED_POD: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Project",
  connection: { id: "stored-connection", generation: 1 },
  connectionCurrent: true,
  revision: 1,
  generation: 1,
  repositories: [],
  defaultRepositoryId: CONNECTED_REPO.id,
  templateSource: { kind: "repository" },
};

function providerResponse(body: unknown, status = 200): GitHubHttpReadResult {
  return { kind: "response", status, headers: new Headers(), body };
}

function connectedMergeReads(merged: boolean): Record<string, GitHubHttpReadResult> {
  return {
    "/repositories/21": providerResponse({
      allow_squash_merge: true,
      allow_rebase_merge: false,
      allow_merge_commit: false,
    }),
    "/repositories/21/pulls/42/reviews": providerResponse([]),
    "/repositories/21/branches/main/protection": providerResponse({}, 404),
    "/repositories/21/branches/main": providerResponse({ name: "main", protected: false }),
    "/repositories/21/pulls/42": providerResponse({
      number: 42,
      state: merged ? "closed" : "open",
      draft: false,
      mergeable_state: "clean",
      merged,
      ...(merged ? { merge_commit_sha: CONNECTED_MERGE_COMMIT } : {}),
      base: { ref: "main", repo: { id: CONNECTED_REPO.id } },
      head: { ref: "feat/x", sha: CONFIRMED_HEAD, repo: { id: CONNECTED_REPO.id } },
    }),
  };
}

type ConnectedRoutes = NonNullable<UiHandlerDeps["githubConnections"]>;

function mergeConnectorPorts(
  request: ConnectedRoutes["request"],
  write: NonNullable<ConnectedRoutes["write"]>,
): Pick<UiHandlerDeps, "githubConnections" | "githubPods" | "serverPrincipal"> {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new Error("Missing GitHub endpoint fixture");
  const configPath = join(staticRoot, "github-fixture.json");
  const connections = {
    ...createGitHubConnectionRuntime({
      configPath,
      env: { KEIKO_OS_KEYCHAIN: "off" },
      activityLog: { write: (): void => undefined },
      egress: () => undefined,
    }),
    request,
    write,
  };
  return {
    serverPrincipal: () => "local-principal",
    githubConnections: connections,
    githubPods: {
      ...createGitHubPodRuntime({ configPath, connections }),
      list: () => [CONNECTED_POD],
      resolve: () => ({
        pod: CONNECTED_POD,
        binding: {
          endpoints,
          scope: createGitHubRepositoryScope(
            [CONNECTED_REPO],
            CONNECTED_REPO.id,
            CONNECTED_POD.generation,
          ),
          accountId: 7,
        },
      }),
      isCurrent: () => true,
    },
  };
}

function switchMergeAuthorityAfter(
  stage: "merge-write" | "readback" | "missing-ack",
  baseAuthority: NonNullable<UiHandlerDeps["gitDeliveryAuthority"]>,
): {
  readonly ports: Partial<UiHandlerDeps>;
  readonly request: ReturnType<typeof vi.fn<ConnectedRoutes["request"]>>;
  readonly write: ReturnType<typeof vi.fn<NonNullable<ConnectedRoutes["write"]>>>;
} {
  let merged = false;
  let revoked = false;
  const request = vi.fn<ConnectedRoutes["request"]>((_identity, operation, context) => {
    if (!context.current()) return Promise.resolve({ kind: "stale-connection" });
    if (operation.kind !== "rest") throw new Error("Expected fixed REST path");
    const response = connectedMergeReads(merged)[operation.path] ?? providerResponse({}, 500);
    if (merged && stage === "readback") revoked = true;
    return Promise.resolve(response);
  });
  const write = vi.fn<NonNullable<ConnectedRoutes["write"]>>((_identity, operation, context) => {
    if (!context.current())
      return Promise.resolve({ kind: "stale-connection", notDispatched: true });
    if (operation.kind !== "merge-pull") throw new Error("Unexpected branch deletion");
    if (stage === "missing-ack") return Promise.resolve(providerResponse({}, 502));
    merged = true;
    if (stage === "merge-write") revoked = true;
    return Promise.resolve(providerResponse({ merged: true, sha: CONNECTED_MERGE_COMMIT }));
  });
  return {
    request,
    write,
    ports: {
      env: process.env,
      gitDeliveryAuthority: {
        current: (nowIso) => (revoked ? undefined : baseAuthority.current(nowIso)),
      },
      ...mergeConnectorPorts(request, write),
    },
  };
}

async function closeServer(): Promise<void> {
  await new Promise<void>((res) => {
    server.close(() => {
      res();
    });
  });
}

async function startBound(overrides: Partial<UiHandlerDeps> = {}): Promise<void> {
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: { ...deps(overrides), codingAppSessionChannel: pairedBrowser.channel },
  });
  server = started.server;
  port = started.port;
}

// #3384 B5-8: `prepareGitDeliveryRequest` now binds every request's `ownerAndRepo` to the resolved
// workspace's own `origin` remote before admitting it, so this fixture's project root must be a
// real checkout whose origin resolves to the SAME "oscharko-dev/Keiko" every test body in this file
// already names — mirrors the identical fixture repair in prRoutes.test.ts.
function initOriginFixture(root: string): void {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Keiko Test"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/oscharko-dev/Keiko.git"], {
    cwd: root,
  });
}

beforeEach(() => {
  staticRoot = mkdtempSync(join(tmpdir(), "keiko-gd-merge-static-"));
  store = createInMemoryUiStore();
  const projectRoot = mkdtempSync(join(tmpdir(), "keiko-gd-merge-proj-"));
  initOriginFixture(projectRoot);
  projectId = store.createProject(projectRoot).path;
});

afterEach(() => {
  store.close();
  rmSync(staticRoot, { recursive: true, force: true });
});

describe("merge routes — central enforcement", () => {
  beforeEach(async () => {
    await startBound();
  });
  afterEach(async () => {
    await closeServer();
  });

  it("does not require a deployment enable flag before project validation", async () => {
    await closeServer();
    await startBound({ env: {} });
    for (const path of [PREVIEW, APPROVE, EXECUTE]) {
      const res = await pairedBrowser.fetch(`http://${UI_HOST}:${String(port)}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
        body: JSON.stringify(mergeBody({ projectId: "/no/such/project" })),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({
        error: { code: "GIT_DELIVERY_MERGE_UNKNOWN_PROJECT" },
      });
    }
  });

  it("403s without the central CSRF header", async () => {
    const res = await pairedBrowser.fetch(`http://${UI_HOST}:${String(port)}${EXECUTE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(mergeBody()),
    });
    expect(res.status).toBe(403);
  });
});

describe("merge preview (read-only)", () => {
  it("surfaces eligible strategies (policy ∩ provider) and requires final approval (AC1/AC2)", async () => {
    const handler = createHandleMergePreview({
      execution: seams({
        mergeAdapterFactory: () => recordingMergeAdapter(READY_PROVIDER).adapter,
      }),
    });
    const res = await handler(ctxFor(PREVIEW, mergeBody()), deps());
    expect(res.status).toBe(200);
    const body = res.body as GitDeliveryMergePreviewBody;
    expect(body.readiness.mergeable).toBe(true);
    // squash ∈ policy(all) ∩ provider(squash, merge-commit); rebase is provider-incapable here.
    // provider-default is eligible because the policy permits it and a concrete strategy exists.
    expect(body.eligibleStrategies).toEqual(["squash", "merge-commit", "provider-default"]);
    expect(body.requestedStrategyEligible).toBe(true);
    expect(body.requiresApproval).toBe(true);
    expect(body.recommendation).toBe("needs-approval");
  });

  it("reports missing Code task authority before any approval or merge call", async () => {
    const adapter = recordingMergeAdapter({ ...READY_PROVIDER, headRefHash: "1".repeat(40) });
    const activity: ServerLogEvent[] = [];
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const issue = vi.spyOn(approvalStore, "issue");
    const handler = createHandleMergePreview({
      execution: seams({
        approvalStore,
        mergeAdapterFactory: () => adapter.adapter,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });

    const res = await handler(
      { ...ctxFor(PREVIEW, mergeBody()), correlationId: "merge-preview-no-task" },
      deps({ gitDeliveryAuthority: undefined }),
    );

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      mergeAuthority: "no-code-task",
      server: "https://github.com",
      readiness: { mergeable: true },
    });
    const observation = activity.find(({ op }) => op === "git.delivery.readiness.observed");
    expect(observation).toMatchObject({
      correlationId: "merge-preview-no-task",
      status: 200,
      extra: { state: "observed", mergeAuthority: "no-code-task" },
    });
    expect(observation?.errorKind).toBeUndefined();
    expect(activity.some(({ op }) => op === "git.delivery.authority.denied")).toBe(false);
    expect(
      expectActivityLogProof(
        "git.delivery.readiness.observed.emitted-line",
        formatActivityLogProofLine(observation ?? {}),
      ),
    ).toMatchObject({ mergeAuthority: "no-code-task" });
    expect(issue).not.toHaveBeenCalled();
    expect(adapter.merges()).toBe(0);
  });

  it("keeps the preview and link when the local authority record cannot be read", async () => {
    const adapter = recordingMergeAdapter({ ...READY_PROVIDER, headRefHash: "1".repeat(40) });
    const activity: ServerLogEvent[] = [];
    const current = vi.fn(() => {
      throw new Error("private authority store detail", {
        cause: new Error("private query detail"),
      });
    });
    const result = await createHandleMergePreview({
      execution: seams({
        mergeAdapterFactory: () => adapter.adapter,
        activityLog: { write: (event): void => void activity.push(event) },
      }),
    })(
      { ...ctxFor(PREVIEW, mergeBody()), correlationId: "merge-preview-authority-read" },
      deps({
        gitDeliveryAuthority: undefined,
        codingRuntimeSnapshotStore: {
          deliveredPullRequests: { current },
        } as unknown as CodingRuntimeSnapshotStore,
      }),
    );

    expect(current).toHaveBeenCalledOnce();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      mergeAuthority: "unavailable",
      server: "https://github.com",
      readiness: { mergeable: true },
    });
    const observed = activity.find(({ op }) => op === "git.delivery.readiness.observed");
    expect(observed).toMatchObject({
      status: 200,
      errorKind: "internal",
      correlationId: "merge-preview-authority-read",
      extra: {
        state: "observed",
        providerError: false,
        mergeAuthority: "unavailable",
        mergeAuthorityReadFailed: true,
      },
    });
    expect(Array.isArray(observed?.extra?.causeChain)).toBe(true);
    expect(JSON.stringify(activity)).not.toContain("private authority store detail");
    expect(adapter.merges()).toBe(0);
  });

  it.each([
    ["1", "available"],
    ["2", "no-code-task"],
  ] as const)(
    "checks the observed head against the delivered record (%s)",
    async (head, expected) => {
      const current = vi.fn(() => ({
        runId: "run-settled",
        envelopeDigest: "e".repeat(64),
        headSha: "1".repeat(40),
      }));
      const settled = deps({
        gitDeliveryAuthority: undefined,
        codingRuntimeSnapshotStore: {
          deliveredPullRequests: { current },
        } as unknown as CodingRuntimeSnapshotStore,
      });
      const adapter = recordingMergeAdapter({ ...READY_PROVIDER, headRefHash: head.repeat(40) });

      const result = await createHandleMergePreview({
        execution: seams({ mergeAdapterFactory: () => adapter.adapter }),
      })(ctxFor(PREVIEW, mergeBody({ expectedHeadRefHash: "1".repeat(40) })), settled);

      expect(result.body).toMatchObject({ mergeAuthority: expected, headRefHash: head.repeat(40) });
      expect(current).toHaveBeenCalledWith({
        remoteDigest: githubOriginDigest(githubComOrigin("oscharko-dev/Keiko")),
        prNumber: 42,
      });
      expect(adapter.merges()).toBe(0);
    },
  );

  it.each([
    { pullRequest: prState({ externalId: "43" }) },
    { pullRequest: prState({ baseBranchName: "another-base" }) },
    { pullRequest: prState({ headBranchName: "other/branch" }) },
    { headRefHash: "1111111" },
    { headRefHash: undefined },
    { providerError: true },
  ])("keeps an unverified merge target unavailable (%j)", async (unverified) => {
    const adapter = recordingMergeAdapter({
      ...READY_PROVIDER,
      headRefHash: "1".repeat(40),
      ...unverified,
    });
    const result = await createHandleMergePreview({
      execution: seams({ mergeAdapterFactory: () => adapter.adapter }),
    })(ctxFor(PREVIEW, mergeBody()), deps());

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ mergeAuthority: "unavailable" });
    expect(adapter.merges()).toBe(0);
  });

  it("reports the precise readiness blockers for a not-mergeable PR (AC3)", async () => {
    const blocked = recordingMergeAdapter({
      pullRequest: prState({
        mergeReadiness: {
          ready: false,
          blockingReason: "conflicts",
          requiredApprovalCount: 0,
          receivedApprovalCount: 0,
        },
      }),
      providerCapableStrategies: ["squash"],
    });
    const handler = createHandleMergePreview({
      execution: seams({ mergeAdapterFactory: () => blocked.adapter }),
    });
    const res = await handler(ctxFor(PREVIEW, mergeBody()), deps());
    const body = res.body as GitDeliveryMergePreviewBody;
    expect(body.readiness.mergeable).toBe(false);
    expect(body.readiness.blockers.map((b) => b.code)).toContain("conflicts");
    // AC3: each readiness blocker carries its recovery information (remediation + action hint).
    const conflictsBlocker = body.readiness.blockers.find((b) => b.code === "conflicts");
    expect(conflictsBlocker?.remediation).toBe("user-actionable");
    expect(conflictsBlocker?.actionHint).toBe("resolve-conflicts");
    expect(body.recommendation).toBe("blocked");
  });

  it("records an observed empty strategy list as a known refusal", async () => {
    const activity: ServerLogEvent[] = [];
    const handler = createHandleMergePreview({
      execution: seams({
        mergeAdapterFactory: () =>
          recordingMergeAdapter({
            ...READY_PROVIDER,
            providerCapableStrategies: [],
          }).adapter,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });
    const res = await handler(
      { ...ctxFor(PREVIEW, mergeBody()), correlationId: "merge-strategies-empty" },
      deps(),
    );
    expect(res.body).toMatchObject({
      requestedStrategyEligible: false,
      eligibleStrategies: [],
      readiness: { blockers: [expect.objectContaining({ code: "strategy-unavailable" })] },
    });
    expect(activity.find(({ op }) => op === "git.delivery.readiness.observed")).toMatchObject({
      correlationId: "merge-strategies-empty",
      extra: { state: "observed", strategyCount: 0 },
    });
  });

  it("reports unreadable strategy eligibility separately from a verified policy refusal", async () => {
    const activity: ServerLogEvent[] = [];
    const handler = createHandleMergePreview({
      execution: seams({
        mergeAdapterFactory: () =>
          recordingMergeAdapter({
            ...READY_PROVIDER,
            providerError: true,
          }).adapter,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });
    const res = await handler(
      { ...ctxFor(PREVIEW, mergeBody()), correlationId: "merge-strategies-unavailable" },
      deps(),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      requestedStrategyEligible: null,
      eligibleStrategies: [],
      readiness: {
        mergeable: false,
        blockers: [expect.objectContaining({ code: "provider-error" })],
      },
    });
    expect(res.body).not.toHaveProperty("selectedDefaultStrategy");
    const readiness = activity.filter(({ op }) => op === "git.delivery.readiness.observed");
    expect(readiness).toHaveLength(1);
    expect(readiness[0]?.extra).not.toHaveProperty("strategyCount");
    expect(readiness[0]).toMatchObject({
      correlationId: "merge-strategies-unavailable",
      extra: { state: "unknown", providerError: true },
    });
  });

  it("marks a provider-incapable strategy as not eligible (AC2)", async () => {
    const handler = createHandleMergePreview({
      execution: seams({
        mergeAdapterFactory: () =>
          recordingMergeAdapter({
            pullRequest: prState(),
            providerCapableStrategies: ["merge-commit"],
          }).adapter,
      }),
    });
    const res = await handler(ctxFor(PREVIEW, mergeBody({ mergeStrategy: "squash" })), deps());
    const body = res.body as GitDeliveryMergePreviewBody;
    expect(body.requestedStrategyEligible).toBe(false);
    expect(body.eligibleStrategies).toEqual(["merge-commit", "provider-default"]);
    expect(body.readiness.blockers.map((b) => b.code)).toContain("strategy-unavailable");
  });
});

describe("merge execute (governed)", () => {
  it("returns approval-required and executes NOTHING without an approval token, still recording evidence (AC1/AC4)", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const evidence = capturingEvidenceStore();
    const activity: ServerLogEvent[] = [];
    const handler = createHandleMergeExecute({
      execution: seams({
        mergeAdapterFactory: () => adapter.adapter,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });
    const res = await handler(
      {
        ...ctxFor(EXECUTE, mergeBody()),
        correlationId: "request-correlation-merge-approval-held",
      },
      deps({ evidenceStore: evidence.store }),
    );
    const body = res.body as GitDeliveryMergeExecuteResponseBody;
    expect(body.status).toBe("approval-required");
    expect(adapter.merges()).toBe(0);
    expect(evidence.count()).toBeGreaterThan(0);
    const completed = activity.find((event) => event.op === "git.delivery.mutation.completed");
    expect(completed).toMatchObject({ correlationId: "request-correlation-merge-approval-held" });
    expect(completed?.extra).toMatchObject({ status: "approval-required" });
  });

  it("rejects a forged browser-supplied approval object before merge execution", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const handler = createHandleMergeExecute({
      execution: seams({ mergeAdapterFactory: () => adapter.adapter }),
    });
    const res = await handler(
      ctxFor(
        EXECUTE,
        mergeBody({
          approval: {
            required: true,
            approvalTokenHash: "a".repeat(64),
            approvedByUserId: "u-1",
            approvedAtMs: 1_700_000_000_000,
          },
        }),
      ),
      deps(),
    );
    expect(res.status).toBe(400);
    expect(adapter.merges()).toBe(0);
  });

  it("rejects a server-issued approval claim replayed against a different merge binding", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approval = issueMergeApproval(approvalStore, { headBranchName: "feat/other" });
    const handler = createHandleMergeExecute({
      execution: seams({ mergeAdapterFactory: () => adapter.adapter, approvalStore }),
    });
    const res = await handler(ctxFor(EXECUTE, mergeBody({ approval })), deps());
    expect(res.status).toBe(400);
    expect(adapter.merges()).toBe(0);
  });

  it("blocks a not-mergeable PR BEFORE calling merge, still recording evidence (AC1/AC5)", async () => {
    const adapter = recordingMergeAdapter({
      pullRequest: prState({
        mergeReadiness: {
          ready: false,
          blockingReason: "conflicts",
          requiredApprovalCount: 0,
          receivedApprovalCount: 0,
        },
      }),
      providerCapableStrategies: ["squash"],
    });
    const evidence = capturingEvidenceStore();
    const activity: ServerLogEvent[] = [];
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approval = issueMergeApproval(approvalStore);
    const handler = createHandleMergeExecute({
      execution: seams({
        mergeAdapterFactory: () => adapter.adapter,
        approvalStore,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });
    const res = await handler(
      {
        ...ctxFor(EXECUTE, mergeBody({ approval })),
        correlationId: "request-correlation-merge-blocked",
      },
      deps({ evidenceStore: evidence.store }),
    );
    const body = res.body as GitDeliveryMergeExecuteResponseBody;
    expect(body.status).toBe("blocked");
    expect((body.readinessBlockers ?? []).map((b) => b.code)).toContain("conflicts");
    expect(adapter.merges()).toBe(0);
    expect(evidence.count()).toBeGreaterThan(0);
    const completed = activity.find((event) => event.op === "git.delivery.mutation.completed");
    expect(completed).toMatchObject({ correlationId: "request-correlation-merge-blocked" });
    expect(completed?.extra).toMatchObject({ status: "blocked" });
  });

  it("executes the merge when policy, approval, and readiness all pass (AC1)", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approval = issueMergeApproval(approvalStore);
    const activity: ServerLogEvent[] = [];
    const handler = createHandleMergeExecute({
      execution: seams({
        mergeAdapterFactory: () => adapter.adapter,
        approvalStore,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });
    const res = await handler(
      {
        ...ctxFor(EXECUTE, mergeBody({ approval })),
        correlationId: "request-correlation-merge-success",
      },
      deps(),
    );
    const body = res.body as GitDeliveryMergeExecuteResponseBody;
    expect(body.status).toBe("succeeded");
    expect(body.merged).toBe(true);
    expect(adapter.merges()).toBe(1);
    const completed = activity.find((event) => event.op === "git.delivery.mutation.completed");
    expect(completed).toMatchObject({ correlationId: "request-correlation-merge-success" });
    expect(completed?.extra).toMatchObject({ actionKind: "merge", status: "succeeded" });
  });

  // The continuity guard re-checks authority right before remote dispatch (a TOCTOU gap: policy/preflight
  // evaluation takes time, and the admitted authority can change or be revoked while that runs). Before
  // this fix, a denial here fell through to a misleading 200 body — `status: "failed"`,
  // `executionErrorCode: "internal-error"` — telling the client an internal fault happened and is safe to
  // retry, and persisted the SAME misleading record to the evidence ledger, even though the F4 no-spawn
  // marker (git.delivery.dispatch.no-spawn, proven in the next test) and the authority-denial security
  // line had already correctly recorded a refusal. Proven red against the pre-fix code: this test
  // asserted `status).toBe("failed")` and passed with no HTTP-status or evidence assertion at all.
  it("returns the SAME 403 authority-denied response the up-front gate returns, not a misleading internal failure (#3350)", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approval = issueMergeApproval(approvalStore);
    const evidence = capturingEvidenceStore();
    const activity: ServerLogEvent[] = [];
    const baseAuthority = permittedGitDeliveryAuthority(
      () => projectId,
      () => projectId,
      "autonomous-delivery",
      { headRef: "feat/x", baseRef: "main", allowDetachedHead: false, allowedPrefixes: ["feat/"] },
    );
    let reads = 0;
    const authority = {
      current: (nowIso: string): ReturnType<typeof baseAuthority.current> => {
        reads += 1;
        const active = baseAuthority.current(nowIso);
        if (active === undefined || reads === 1) return active;
        return { ...active, runId: "replacement-run", envelopeDigest: "d".repeat(64) };
      },
    };
    const handler = createHandleMergeExecute({
      execution: seams({
        mergeAdapterFactory: () => adapter.adapter,
        approvalStore,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });

    const res = await handler(
      {
        ...ctxFor(EXECUTE, mergeBody({ approval })),
        correlationId: "request-correlation-merge-continuity",
      },
      deps({ gitDeliveryAuthority: authority, evidenceStore: evidence.store }),
    );

    // HTTP contract: the SAME 403 envelope the up-front admission gate returns — never a 200 claiming an
    // internal, retryable failure for a request that was refused before anything was dispatched.
    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: {
        code: "GIT_DELIVERY_AUTHORITY_DENIED",
        message: "The accepted runtime authority does not admit this Git delivery operation.",
        correlationId: "request-correlation-merge-continuity",
      },
    });
    expect(res.headers).toEqual({
      "X-Keiko-Correlation-Id": "request-correlation-merge-continuity",
    });
    expect(reads).toBe(2);
    expect(adapter.merges()).toBe(0);
    expect(evidence.count()).toBe(1);
    expect(evidence.raw()).toContain('"outcomeClass":"blocked"');
    expect(evidence.raw()).toContain('"blockReason":"authority-denied"');
    expect(evidence.raw()).toContain('"disposition":"policy-forbidden"');
    expect(evidence.raw()).not.toContain('"execution":');
    expect(
      activity
        .filter((event) => event.op.startsWith("git.delivery.authority."))
        .map((event) => event.extra?.phase),
    ).toEqual(["admission", "continuity"]);
    const completed = activity.find((event) => event.op === "git.delivery.mutation.completed");
    expect(completed).toMatchObject({ correlationId: "request-correlation-merge-continuity" });
    expect(completed?.extra).toMatchObject({
      status: "blocked",
      phaseReached: "execute",
      blockReason: "authority-denied",
    });
  });

  // F4: the SAME mid-flight authority-replacement scenario as the previous test, but asserting the
  // activity-log shape rather than just the response status. The continuity guard's refusal never
  // reaches the real merge adapter (adapter.merges() stays 0, proven above) — the kernel still gets
  // SOME result back from the adapter wrapper (a synthetic { outcome: "aborted" }), and without an
  // explicit marker that synthetic, never-spawned result is indistinguishable in the evidence stream
  // from a genuine `gh api` merge call that was itself cancelled mid-flight. This line is that marker.
  it("logs git.delivery.dispatch.no-spawn when authority replacement stops the merge before dispatch", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approval = issueMergeApproval(approvalStore);
    const baseAuthority = permittedGitDeliveryAuthority(
      () => projectId,
      () => projectId,
      "autonomous-delivery",
      { headRef: "feat/x", baseRef: "main", allowDetachedHead: false, allowedPrefixes: ["feat/"] },
    );
    let reads = 0;
    const authority = {
      current: (nowIso: string): ReturnType<typeof baseAuthority.current> => {
        reads += 1;
        const active = baseAuthority.current(nowIso);
        if (active === undefined || reads === 1) return active;
        return { ...active, runId: "replacement-run", envelopeDigest: "d".repeat(64) };
      },
    };
    const activity: ServerLogEvent[] = [];
    const handler = createHandleMergeExecute({
      execution: seams({
        mergeAdapterFactory: () => adapter.adapter,
        approvalStore,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });

    const res = await handler(
      {
        ...ctxFor(EXECUTE, mergeBody({ approval })),
        correlationId: "request-correlation-merge-no-spawn",
      },
      deps({ gitDeliveryAuthority: authority }),
    );

    // The route now answers this refusal with the SAME 403 the up-front admission gate returns (see the
    // previous test); the F4 marker below is logged on the SAME path regardless, since it fires inside
    // the adapter wrapper before the route ever sees a result to project.
    expect(res.status).toBe(403);
    expect(adapter.merges()).toBe(0);
    const marker = activity.find((event) => event.op === "git.delivery.dispatch.no-spawn");
    expect(marker).toBeDefined();
    expect(marker?.correlationId).toBe("request-correlation-merge-no-spawn");
    expect(marker?.extra?.operation).toBe("merge");
    expect(marker?.status).toBe(403);
    expect(marker?.errorKind).toBe("authority-denied");
  });

  it.each([
    ["merge-write", "recovery-required", { mergeConfirmation: "unconfirmed" }, 0],
    ["readback", "succeeded", { merged: true, branchDeleted: false }, 1],
  ] as const)(
    "preserves the merge outcome when authority is lost after %s",
    async (stage, status, result, observedPulls) => {
      const evidence = capturingEvidenceStore();
      const activity: ServerLogEvent[] = [];
      const baseline = deps();
      if (baseline.gitDeliveryAuthority === undefined) throw new Error("Missing authority fixture");
      const { ports, request, write } = switchMergeAuthorityAfter(
        stage,
        baseline.gitDeliveryAuthority,
      );
      const approvalStore = createInMemoryGitDeliveryApprovalStore();
      const target = { expectedHeadRefHash: CONFIRMED_HEAD, deleteBranchAfterMerge: true };
      const approval = issueMergeApproval(approvalStore, target);
      const handler = createHandleMergeExecute({
        execution: seams({
          approvalStore,
          activityLog: {
            write: (event): void => {
              activity.push(event);
            },
          },
        }),
      });
      const res = await handler(
        {
          ...ctxFor(EXECUTE, mergeBody({ ...target, approval })),
          correlationId: "merge-follow-up",
        },
        deps({ ...ports, evidenceStore: evidence.store }),
      );
      expect(res.status).toBe(200);
      expect(
        res.body,
        JSON.stringify(request.mock.calls.map(([, operation]) => operation)),
      ).toMatchObject({ status, ...result });
      expect(res.body).not.toHaveProperty("mergeRejectionReason");
      expect(write).toHaveBeenCalledTimes(1);
      const writeOrder = write.mock.invocationCallOrder[0] ?? Number.NaN;
      const pullReads = request.mock.calls.flatMap(([, operation], index) =>
        operation.kind === "rest" && operation.path === "/repositories/21/pulls/42"
          ? [request.mock.invocationCallOrder[index] ?? Number.NaN]
          : [],
      );
      // The readiness observation and the dispatch-target verification precede the write; a lost
      // authority stops every read after it except the one that already confirmed the merge.
      expect(pullReads.filter((order) => order < writeOrder)).toHaveLength(2);
      expect(pullReads.filter((order) => order > writeOrder)).toHaveLength(observedPulls);
      expect(activity.find((entry) => entry.op === "git.delivery.authority.denied")).toMatchObject({
        correlationId: "merge-follow-up",
      });
      expect(
        activity.find((entry) => entry.op === "git.delivery.mutation.completed"),
      ).toMatchObject({
        extra: { status },
      });
      expect(evidence.count()).toBe(1);
      expect(evidence.raw()).toContain(`"outcomeClass":"${status}"`);
    },
  );

  it("reports an indeterminate merge through the normal route and writes body-free evidence", async () => {
    const evidence = capturingEvidenceStore();
    const activity: ServerLogEvent[] = [];
    const baseline = deps();
    if (baseline.gitDeliveryAuthority === undefined) throw new Error("Missing authority fixture");
    const { ports, write } = switchMergeAuthorityAfter(
      "missing-ack",
      baseline.gitDeliveryAuthority,
    );
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const target = { expectedHeadRefHash: CONFIRMED_HEAD, deleteBranchAfterMerge: true };
    const handler = createHandleMergeExecute({
      execution: seams({
        approvalStore,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });
    const res = await handler(
      {
        ...ctxFor(
          EXECUTE,
          mergeBody({ ...target, approval: issueMergeApproval(approvalStore, target) }),
        ),
        correlationId: "merge-ack-unknown",
      },
      deps({ ...ports, evidenceStore: evidence.store }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "recovery-required", mergeConfirmation: "unknown" });
    expect(res.body).not.toHaveProperty("mergeRejectionReason");
    expect(res.body).not.toHaveProperty("merged");
    expect(write).toHaveBeenCalledTimes(1);
    expect(activity.find((entry) => entry.op === "git.delivery.mutation.completed")).toMatchObject({
      extra: { status: "recovery-required", mergeConfirmation: "unknown" },
    });
    expect(evidence.count()).toBe(1);
    expect(evidence.raw()).toContain('"succeededUnitCount":0');
  });

  it("normalizes a provider rejection into a typed reason + recovery disposition (AC3/AC4)", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER, {
      schemaVersion: "1",
      outcome: "failed",
      durationMs: 3,
      errorCode: "conflict",
      rejectionReason: "conflict",
    });
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approval = issueMergeApproval(approvalStore);
    const activity: ServerLogEvent[] = [];
    const handler = createHandleMergeExecute({
      execution: seams({
        mergeAdapterFactory: () => adapter.adapter,
        approvalStore,
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });
    const res = await handler(
      {
        ...ctxFor(EXECUTE, mergeBody({ approval })),
        correlationId: "request-correlation-merge-rejected",
      },
      deps(),
    );
    const body = res.body as GitDeliveryMergeExecuteResponseBody;
    expect(body.mergeRejectionReason).toBe("conflict");
    expect(body.recoveryDisposition).toBe("user-fixable");
    expect(body.recoveryActionHint).toBe("resolve-conflicts");
    const completed = activity.find((event) => event.op === "git.delivery.mutation.completed");
    expect(completed).toMatchObject({
      level: "warn",
      correlationId: "request-correlation-merge-rejected",
      errorKind: "conflict",
    });
    expect(completed?.extra).toMatchObject({ status: "recovery-required" });
  });

  it("logs a snapshot precondition throw with the request correlation id", async () => {
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approval = issueMergeApproval(approvalStore);
    const activity: ServerLogEvent[] = [];
    const handler = createHandleMergeExecute({
      execution: seams({
        approvalStore,
        snapshotReader: () => Promise.reject(new Error("host path must stay private")),
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      }),
    });

    const res = await handler(
      {
        ...ctxFor(EXECUTE, mergeBody({ approval })),
        correlationId: "request-correlation-merge-snapshot",
      },
      deps(),
    );

    expect(res.status).toBe(409);
    const failed = activity.find((event) => event.op === "git.delivery.mutation.failed");
    expect(failed).toMatchObject({
      level: "error",
      correlationId: "request-correlation-merge-snapshot",
    });
    expect(failed?.errorKind).toBe("internal");
    expect(failed?.extra).toEqual({
      // The structure says which read failed; no message, path or file name is in it.
      frames: expect.any(Array) as unknown,
      completeness: "complete",
      loss: "none",
      actionKind: "merge",
      phaseReached: "snapshot",
      failureKind: "Error",
    });
    expect(JSON.stringify(activity)).not.toContain("host path must stay private");
  });
});

describe("merge approve (mints the approval execute consumes)", () => {
  // Before this route existed, `GitDeliveryApprovalStore.issue()` had no HTTP caller anywhere in the
  // product: the default merge policy pack is approval-gated (KEIKO_DEFAULT_MERGE_POLICY_PACK) and no
  // route could ever produce a claim satisfying it, so every merge execute call fell through to
  // "approval-required" forever — merge was unreachable by construction from any UI path. These tests
  // prove the mint route closes that gap end-to-end: mint, then redeem via execute.
  it("mints a claim that execute accepts for the exact same target, letting a previously-unreachable merge proceed", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approveHandler = createHandleMergeApprove({
      execution: seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter }),
    });
    const approveRes = await approveHandler(ctxFor(APPROVE, mergeBody()), deps());
    expect(approveRes.status).toBe(200);
    const approveBody = approveRes.body as {
      approval: GitDeliveryApprovalClaim;
      expiresAt: string;
    };
    expect(approveBody.approval.approvalId).toBeTruthy();
    expect(approveBody.approval.approvalToken).toBeTruthy();
    expect(new Date(approveBody.expiresAt).getTime()).toBeGreaterThan(1_700_000_000_000);

    const executeHandler = createHandleMergeExecute({
      execution: seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter }),
    });
    const executeRes = await executeHandler(
      ctxFor(EXECUTE, mergeBody({ approval: approveBody.approval })),
      deps(),
    );
    const executeBody = executeRes.body as GitDeliveryMergeExecuteResponseBody;
    expect(executeBody.status).toBe("succeeded");
    expect(executeBody.merged).toBe(true);
    expect(adapter.merges()).toBe(1);
  });

  // #3390: the merge follows a human review that may take days, long after the delivering Code task
  // run has settled and its run-bound authority has ended. The route then admits over the settled
  // run's durable delivery record for exactly this pull request -- and binds the one-use approval to
  // THAT run's identity, so mint and execute agree without any run alive.
  it("admits the merge after the delivering run has settled, over its durable delivery record", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const current = vi.fn(() => ({
      runId: "run-settled",
      envelopeDigest: "e".repeat(64),
      headSha: "1".repeat(40),
    }));
    const settled = deps({
      gitDeliveryAuthority: undefined,
      codingRuntimeSnapshotStore: {
        deliveredPullRequests: { current },
      } as unknown as CodingRuntimeSnapshotStore,
    });
    const approveRes = await createHandleMergeApprove({
      execution: seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter }),
    })(ctxFor(APPROVE, mergeBody()), settled);
    expect(approveRes.status).toBe(200);
    expect(current).toHaveBeenCalledWith({
      remoteDigest: githubOriginDigest(githubComOrigin("oscharko-dev/Keiko")),
      prNumber: 42,
    });
    const approval = (approveRes.body as { approval: GitDeliveryApprovalClaim }).approval;

    const executeRes = await createHandleMergeExecute({
      execution: seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter }),
    })(ctxFor(EXECUTE, mergeBody({ approval })), settled);
    expect((executeRes.body as GitDeliveryMergeExecuteResponseBody).status).toBe("succeeded");
    expect(adapter.merges()).toBe(1);
  });

  it("still refuses the merge with no run alive when no settled run delivered the pull request", async () => {
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const res = await createHandleMergeApprove({ execution: seams({ approvalStore }) })(
      ctxFor(APPROVE, mergeBody()),
      deps({
        gitDeliveryAuthority: undefined,
        codingRuntimeSnapshotStore: {
          deliveredPullRequests: { current: () => undefined },
        } as unknown as CodingRuntimeSnapshotStore,
      }),
    );
    expect(res.status).toBe(403);
  });

  it("mints a claim redeemable only for the exact merge target it was issued against", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approveHandler = createHandleMergeApprove({ execution: seams({ approvalStore }) });
    const approveRes = await approveHandler(ctxFor(APPROVE, mergeBody()), deps());
    const approveBody = approveRes.body as { approval: GitDeliveryApprovalClaim };

    const executeHandler = createHandleMergeExecute({
      execution: seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter }),
    });
    const executeRes = await executeHandler(
      ctxFor(EXECUTE, mergeBody({ prExternalId: "99", approval: approveBody.approval })),
      deps(),
    );
    expect(executeRes.status).toBe(400);
    expect(adapter.merges()).toBe(0);
  });

  it("rejects a claim when a different runtime Authority Envelope is active at execute", async () => {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const baseAuthority = permittedGitDeliveryAuthority(
      () => projectId,
      () => projectId,
      "autonomous-delivery",
      { headRef: "feat/x", baseRef: "main", allowDetachedHead: false, allowedPrefixes: ["feat/"] },
    );
    let runId = "run-a";
    let envelopeDigest = "a".repeat(64);
    const authority = {
      current: (nowIso: string): ReturnType<typeof baseAuthority.current> => {
        const active = baseAuthority.current(nowIso);
        return active === undefined ? undefined : { ...active, runId, envelopeDigest };
      },
    };
    const approveHandler = createHandleMergeApprove({ execution: seams({ approvalStore }) });
    const approveRes = await approveHandler(
      ctxFor(APPROVE, mergeBody()),
      deps({ gitDeliveryAuthority: authority }),
    );
    const approveBody = approveRes.body as { approval: GitDeliveryApprovalClaim };

    runId = "run-b";
    envelopeDigest = "b".repeat(64);
    const executeHandler = createHandleMergeExecute({
      execution: seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter }),
    });
    const executeRes = await executeHandler(
      ctxFor(EXECUTE, mergeBody({ approval: approveBody.approval })),
      deps({ gitDeliveryAuthority: authority }),
    );

    expect(executeRes.status).toBe(400);
    expect(adapter.merges()).toBe(0);
  });

  it("404s for an unknown project instead of minting an approval", async () => {
    const approveHandler = createHandleMergeApprove({ execution: seams() });
    const res = await approveHandler(
      ctxFor(APPROVE, mergeBody({ projectId: "/no/such/project" })),
      deps(),
    );
    expect(res.status).toBe(404);
  });

  // Final-audit F2/#3390 (ADR-0138 D2): before this fix, the coarse admission gate hard-denied both
  // merge/approve and merge/execute with "approval-required" below `autonomous-delivery` and no
  // production path ever redeemed it — every test above only ever exercised the fixture default
  // (autonomous-delivery). FAILING BEFORE THE FIX: `modeDeps()`'s approve call returned 403
  // GIT_DELIVERY_AUTHORITY_DENIED at the `gitDeliveryAuthorityGate` call inside
  // `createHandleMergeApprove`, never reaching `store.issue()`.
  it.each(["governed-assist", "supervised-coding"] as const)(
    "mints and consumes a merge approval end to end at %s",
    async (mode) => {
      const modeDeps = deps({
        gitDeliveryAuthority: permittedGitDeliveryAuthority(
          () => projectId,
          () => projectId,
          mode,
          {
            headRef: "feat/x",
            baseRef: "main",
            allowDetachedHead: false,
            allowedPrefixes: ["feat/"],
          },
        ),
      });
      const adapter = recordingMergeAdapter(READY_PROVIDER);
      const approvalStore = createInMemoryGitDeliveryApprovalStore();
      const approveHandler = createHandleMergeApprove({
        execution: seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter }),
      });
      const approveRes = await approveHandler(ctxFor(APPROVE, mergeBody()), modeDeps);
      expect(approveRes.status).toBe(200);
      const approveBody = approveRes.body as { approval: GitDeliveryApprovalClaim };

      const executeHandler = createHandleMergeExecute({
        execution: seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter }),
      });
      const executeRes = await executeHandler(
        ctxFor(EXECUTE, mergeBody({ approval: approveBody.approval })),
        modeDeps,
      );
      const executeBody = executeRes.body as GitDeliveryMergeExecuteResponseBody;
      expect(executeBody.status).toBe("succeeded");
      expect(adapter.merges()).toBe(1);
    },
  );

  it.each(["governed-assist", "supervised-coding"] as const)(
    "still returns approval-required (never mode-denied) at %s when execute carries no approval",
    async (mode) => {
      const modeDeps = deps({
        gitDeliveryAuthority: permittedGitDeliveryAuthority(
          () => projectId,
          () => projectId,
          mode,
          {
            headRef: "feat/x",
            baseRef: "main",
            allowDetachedHead: false,
            allowedPrefixes: ["feat/"],
          },
        ),
      });
      const adapter = recordingMergeAdapter(READY_PROVIDER);
      const executeHandler = createHandleMergeExecute({
        execution: seams({ mergeAdapterFactory: () => adapter.adapter }),
      });
      const res = await executeHandler(ctxFor(EXECUTE, mergeBody()), modeDeps);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "approval-required" });
      expect(adapter.merges()).toBe(0);
    },
  );
});

describe("merge request validation", () => {
  it("rejects an unknown merge strategy", async () => {
    const handler = createHandleMergePreview({ execution: seams() });
    const res = await handler(
      ctxFor(PREVIEW, mergeBody({ mergeStrategy: "fast-forward" })),
      deps(),
    );
    expect(res.status).toBe(400);
  });

  it("rejects a malformed PR number and owner/repo", async () => {
    const handler = createHandleMergePreview({ execution: seams() });
    expect((await handler(ctxFor(PREVIEW, mergeBody({ prExternalId: "0" })), deps())).status).toBe(
      400,
    );
    expect(
      (await handler(ctxFor(PREVIEW, mergeBody({ ownerAndRepo: "no-slash" })), deps())).status,
    ).toBe(400);
    expect(
      (await handler(ctxFor(PREVIEW, mergeBody({ prExternalId: "１２" })), deps())).status,
    ).toBe(400);
  });

  it("rejects a malformed expected head sha", async () => {
    const handler = createHandleMergePreview({ execution: seams() });
    const res = await handler(ctxFor(PREVIEW, mergeBody({ expectedHeadRefHash: "zz" })), deps());
    expect(res.status).toBe(400);
  });

  it("404s when the project is unknown", async () => {
    const handler = createHandleMergePreview({ execution: seams() });
    const res = await handler(ctxFor(PREVIEW, mergeBody({ projectId: "/nope" })), deps());
    expect(res.status).toBe(404);
  });

  // #3384 B5-8: a client-supplied `ownerAndRepo` naming a repository other than the resolved
  // workspace's OWN `origin` remote (fork, upstream, or an entirely unrelated repository) is refused
  // — the workspace's live remote is the only repository this route may ever mutate. The workspace's
  // real origin is "oscharko-dev/Keiko" (this file's shared beforeEach); "someone-else/other-repo" is
  // format-valid but not that remote.
  it("refuses a well-formed ownerAndRepo that does not match this project's own Git remote", async () => {
    const handler = createHandleMergePreview({ execution: seams() });
    const res = await handler(
      ctxFor(PREVIEW, mergeBody({ ownerAndRepo: "someone-else/other-repo" })),
      deps(),
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_MERGE_REPOSITORY_MISMATCH" } });
  });
});

// ─── F1: the default merge adapter (no mergeAdapterFactory seam) — audit finding: this branch
// previously hard-coded UNKNOWN_CORRELATION_ID and an uninjectable processServerLogSink(),
// silently dropping BOTH the caller's real correlationId and its activityLog seam. Exercises
// readMergeProviderReadiness directly (bypassing HTTP): it wraps the adapter's real
// `.readMergeReadiness()` call in its own try/catch and reports a provider-error readiness on any
// failure, so no policy-block trick is needed here — the only fact under test is what deps object
// the default factory receives. ─────────────────────────────────────────────────────────────

function testWorkspace(root: string): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

const WIRING_COMMAND: GitMergeCommand = {
  kind: "merge",
  ownerAndRepo: "oscharko-dev/Keiko",
  prExternalId: "42",
  baseBranchName: "dev",
  headBranchName: "feat/x",
  mergeStrategy: "squash",
  deleteBranchAfterMerge: false,
};

describe("readMergeProviderReadiness — default merge-adapter termination wiring (F1)", () => {
  beforeEach(() => {
    mergeRemoteReadCalls.length = 0;
  });

  it.each([false, true])("records a structured provider throw (preview: %s)", async (preview) => {
    const events: ServerLogEvent[] = [];
    const result = await readMergeProviderReadiness(
      WIRING_COMMAND,
      testWorkspace("/repo"),
      {
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
        mergeAdapterFactory: () => ({
          readMergeReadiness: (): Promise<never> =>
            Promise.reject(new Error("private provider body")),
          mergePullRequest: (): Promise<never> => Promise.reject(new Error("must not merge")),
        }),
        ...(preview ? { inspectAuthority: () => "unavailable" as const } : {}),
      },
      "readiness-correlation",
    );
    expect(result.providerError).toBe(true);
    expect(result.mergeAuthority).toBe(preview ? "unavailable" : undefined);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "git.delivery.readiness.observed",
      correlationId: "readiness-correlation",
      errorKind: "internal",
      extra: { state: "unknown", providerError: true },
    });
    if (preview) {
      expect(events[0]).toMatchObject({ status: 200, extra: { mergeAuthority: "unavailable" } });
    }
    expect(JSON.stringify(events)).not.toContain("private provider body");
    const persisted = expectActivityLogProof(
      "git.delivery.readiness.observed.emitted-line",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expect(persisted).toMatchObject({ state: "unknown", providerError: true });
  });

  it("classifies a returned provider error as a structured failure", async () => {
    const events: ServerLogEvent[] = [];
    await readMergeProviderReadiness(
      WIRING_COMMAND,
      testWorkspace("/repo"),
      {
        activityLog: { write: (event): void => void events.push(event) },
        mergeAdapterFactory: () => ({
          readMergeReadiness: (): Promise<GitMergeProviderReadiness> =>
            Promise.resolve({ providerCapableStrategies: [], providerError: true }),
          mergePullRequest: (): Promise<GitMergeExecResult> =>
            Promise.reject(new Error("must not merge")),
        }),
      },
      "readiness-returned-provider-error",
    );

    expect(events[0]).toMatchObject({
      op: "git.delivery.readiness.observed",
      level: "warn",
      correlationId: "readiness-returned-provider-error",
      errorKind: "unavailable",
      extra: {
        state: "unknown",
        providerError: true,
        errorClass: "ProviderReadinessError",
        code: "provider-error",
      },
    });
  });

  it("wires the caller's activityLog + correlationId into the native workspace remote lookup", async () => {
    const activity: ServerLogEvent[] = [];
    await readMergeProviderReadiness(
      WIRING_COMMAND,
      testWorkspace("/nonexistent/keiko-gd-merge-wiring"),
      {
        activityLog: {
          write: (event): void => {
            activity.push(event);
          },
        },
      },
      "request-correlation-merge-wiring",
      { serverPrincipal: () => "local-principal" },
    );
    expect(mergeRemoteReadCalls).toHaveLength(1);
    const onTerminated = mergeRemoteReadCalls[0]?.onTerminated;
    expect(onTerminated).toBeTypeOf("function");
    onTerminated?.({
      reason: "spawn-callback-error",
      childPid: 9012,
      windowsTreeKill: "not-attempted",
    });
    const terminated = activity.filter((event) => event.op === "command.terminated");
    expect(terminated).toHaveLength(1);
    expect(terminated[0]?.correlationId).toBe("request-correlation-merge-wiring");
    expect(terminated[0]?.extra?.childPid).toBe(9012);
  });
});

// Two connected servers hold a repository of the same name. Only the first is the approved one.
describe("merge on a connected GitHub server", () => {
  const FIRST = "https://git.example.test";
  const SECOND = "https://other.example.test";

  function pointOriginAt(webUrl: string): Partial<UiHandlerDeps> {
    execFileSync("git", ["remote", "set-url", "origin", `${webUrl}/oscharko-dev/Keiko.git`], {
      cwd: projectId,
    });
    return connectedGitHubServer(webUrl, ["oscharko-dev/Keiko"]) as Partial<UiHandlerDeps>;
  }

  function admittedOn(webUrl: string): GitDeliveryRunAuthorityPort {
    const active = deps().gitDeliveryAuthority?.current(new Date().toISOString());
    if (active === undefined) throw new Error("the fixture needs an active run");
    const repositoryDigest = githubOriginDigest({ webUrl, ownerAndRepo: "oscharko-dev/Keiko" });
    return { current: () => ({ ...active, repositoryDigest }) };
  }

  async function approveThenExecute(second: string): Promise<number> {
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const execution = seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter });
    const approved = await createHandleMergeApprove({ execution })(
      ctxFor(APPROVE, mergeBody()),
      deps(pointOriginAt(FIRST)),
    );
    expect(approved.status).toBe(200);
    const { approval } = approved.body as { approval: GitDeliveryApprovalClaim };
    await createHandleMergeExecute({ execution })(
      ctxFor(EXECUTE, mergeBody({ approval })),
      deps(pointOriginAt(second)),
    );
    return adapter.merges();
  }

  it("merges with the approval given for the same server", async () => {
    expect(await approveThenExecute(FIRST)).toBe(1);
  });

  it("refuses to mint approval after origin moves away from the reviewed server", async () => {
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const issue = vi.spyOn(approvalStore, "issue");
    const adapter = recordingMergeAdapter(READY_PROVIDER);
    const execution = seams({ approvalStore, mergeAdapterFactory: () => adapter.adapter });
    const preview = await createHandleMergePreview({ execution })(
      ctxFor(PREVIEW, mergeBody()),
      deps(pointOriginAt(FIRST)),
    );
    expect(preview.body).toMatchObject({
      server: FIRST,
      repositoryDigest: githubOriginDigest({ webUrl: FIRST, ownerAndRepo: "oscharko-dev/Keiko" }),
    });
    const { repositoryDigest } = preview.body as { repositoryDigest: string };
    const approved = await createHandleMergeApprove({ execution })(
      ctxFor(APPROVE, mergeBody({ expectedRepositoryDigest: repositoryDigest })),
      deps(pointOriginAt(SECOND)),
    );
    expect(approved).toMatchObject({
      status: 403,
      body: { error: { code: "GIT_DELIVERY_MERGE_REPOSITORY_MISMATCH" } },
    });
    expect(issue).not.toHaveBeenCalled();
  });

  it("refuses the approval after origin moved to another server", async () => {
    expect(await approveThenExecute(SECOND)).toBe(0);
  });

  it("hands the approved repository to the provider that merges", async () => {
    mergeProviderDigests.length = 0;
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const { mergeAdapterFactory: _stub, ...execution } = seams({ approvalStore });
    const connected = deps(pointOriginAt(FIRST));
    const approved = await createHandleMergeApprove({ execution })(
      ctxFor(APPROVE, mergeBody()),
      connected,
    );
    const { approval } = approved.body as { approval: GitDeliveryApprovalClaim };
    await createHandleMergeExecute({ execution })(
      ctxFor(EXECUTE, mergeBody({ approval })),
      connected,
    );
    const digest = githubOriginDigest({ webUrl: FIRST, ownerAndRepo: "oscharko-dev/Keiko" });
    expect(new Set(mergeProviderDigests)).toEqual(new Set([digest]));
  });

  it("refuses a run admitted for another server", async () => {
    const approve = createHandleMergeApprove({ execution: seams() });
    const connected = pointOriginAt(SECOND);
    const request = (webUrl: string): ReturnType<typeof approve> =>
      approve(
        ctxFor(APPROVE, mergeBody()),
        deps({ ...connected, gitDeliveryAuthority: admittedOn(webUrl) }),
      );
    expect((await request(SECOND)).status).toBe(200);
    expect((await request(FIRST)).status).toBe(403);
  });
});
