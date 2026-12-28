import { privateWorkspaceId } from "../coding-runtime/runtimeIdentifiers.js";
// Route tests for the governed PR-description application routes (#3399, epic #3384 correction 4).
//
// Proves the acceptance criteria at the BFF seam:
//   * The route group did not exist before this change — the mount assertion below documents that.
//   * A preview -> approve -> apply round trip succeeds against a fake GitHub adapter (via the
//     already-proven DescriptionFixture) while an unauthorized or expired-authority request is
//     denied with a typed reason before the service is ever reached.
//   * A stale snapshot / changed PR body performs no write (proven through the fixture's own
//     protected-content-drift detection).
//   * A request smuggling an extra operation-shaped field is rejected before any adapter call.
//   * The apply-lifecycle op literals are emitted with correlation, body-free.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { githubIssueReaderRepositoryId } from "../coding-context/githubIssueReaderAuthorization.js";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultChatCapability } from "@oscharko-dev/keiko-model-gateway";
import type { PrDescriptionArtifact } from "@oscharko-dev/keiko-contracts";
import type { GitPullRequestBodyAdapter } from "@oscharko-dev/keiko-tools";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import type { ServerLogEvent } from "../observability/index.js";
import {
  buildRedactor,
  buildUiHandlerDeps,
  createRunRegistry,
  type UiHandlerDeps,
} from "../index.js";
import { createInMemoryUiStore, type UiStore } from "../store/index.js";
import type { RouteContext } from "../routes.js";
import { permittedGitDeliveryAuthority } from "./runBoundAuthority.test-support.js";
import { createInMemoryGitDeliveryApprovalStore } from "./approvalStore.js";
import type {
  ActiveGitDeliveryDescriptionAuthority,
  ActiveGitDeliveryRunAuthority,
  GitDeliveryDescriptionAuthorityPort,
  GitDeliveryDescriptionAuthorityScope,
  GitDeliveryRunAuthorityPort,
} from "./runBoundAuthority.js";
import { descriptionAuthorityEnvelopeDigest } from "./runBoundAuthority.js";
import { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import {
  CodingRuntimeAuthorityService,
  type CodingRuntimeTrustedContext,
} from "../coding-runtime/runtimeAuthorityService.js";
import {
  createCodingRuntimeControlPlane,
  type CodingRuntimeHost,
} from "../coding-runtime/codingRuntimeControlPlane.js";
import {
  clearPrDescriptionServiceCache,
  createGitDeliveryPrDescriptionRouteGroup,
  createHandlePrDescriptionApply,
  createHandlePrDescriptionApprove,
  createHandlePrDescriptionPreview,
  createHandlePrDescriptionReview,
  createHandlePrDescriptionStatus,
  reconcileDescriptionStatusAsReader,
  resolvePrDescriptionApplicationServiceForContext,
  resolvePrDescriptionApplicationServiceForRequest,
  type PrDescriptionRouteOptions,
} from "./prDescriptionRoutes.js";
import { resolveProjectWorkspace } from "./execution.js";
import { withMarkdownSkillRequestAuthority } from "../markdown-skill-authority.js";
import { DescriptionFixture } from "./prDescriptionTestSupport.js";
import { createPrDescriptionApplicationService } from "./prDescriptionService.js";
import type {
  PrDescriptionApplicationService,
  PrDescriptionContext,
  PrDescriptionPreview,
} from "./prDescriptionTypes.js";
import type { ActiveWorkspaceView } from "../task-workspace/types.js";
import { githubComOrigin, githubOriginDigest } from "../github/repositoryOrigin.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

const OWNER_REPO_DIGEST = githubOriginDigest(githubComOrigin("owner/repo"));

const PREVIEW = "/api/git-delivery/pr-description/preview";
const REVIEW = "/api/git-delivery/pr-description/review";
const APPROVE = "/api/git-delivery/pr-description/approve";
const APPLY = "/api/git-delivery/pr-description/apply";
const STATUS = "/api/git-delivery/pr-description/status";

let fixture: DescriptionFixture;
let store: UiStore;
let projectId: string;

beforeEach(() => {
  fixture = new DescriptionFixture();
  store = createInMemoryUiStore();
  projectId = store.createProject(fixture.root).path;
  clearPrDescriptionServiceCache();
});
afterEach(() => {
  clearPrDescriptionServiceCache();
  fixture.close();
  store.close();
});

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
      () => fixture.root,
      "autonomous-delivery",
      {
        headRef: "feature",
        baseRef: "main",
        allowDetachedHead: false,
        allowedPrefixes: ["feature"],
      },
    ),
    ...overrides,
  };
}

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "1",
    projectId,
    ownerAndRepo: "owner/repo",
    prNumber: 123,
    ...overrides,
  };
}

function bindDescriptionWorkbench(deps: UiHandlerDeps, root: string): ActiveWorkspaceView {
  const instance = deps.workspaceLifecycle?.selectLocal?.({
    root,
    branch: "feature",
    requestedBy: "test-operator",
  });
  if (instance?.binding.activeRoot !== root) throw new Error("Expected a bound Workbench");
  return instance;
}

function primaryAuthorityContext(
  active: ActiveWorkspaceView,
  nowMs: number,
): CodingRuntimeTrustedContext {
  const root = active.binding.activeRoot;
  return {
    operatorId: "test-operator",
    taskId: "primary-task",
    projectId: root,
    projectDigest: sha256Hex(root),
    workspaceId: privateWorkspaceId(active.instance.workspaceId),
    workspaceRoot: root,
    branchRef: "feature",
    branchHeadDigest: sha256Hex(active.instance.lastVerifiedHead ?? "unborn"),
    branch: {
      headRef: "feature",
      baseRef: "main",
      allowDetachedHead: false,
      allowedPrefixes: ["feature"],
    },
    deploymentCeiling: "autonomous-delivery",
    runtimeSource: "keiko-sidecar",
    actionClasses: ["workspace-read", "workspace-write"],
    connectorScopes: [],
    modelProfile: {
      profileId: "local-model",
      source: "keiko-model-gateway",
      supportsStreaming: true,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "deny",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 1,
      requirePerCommandApproval: true,
    },
    networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    gates: ["human-approval"],
    budget: { maxRuntimeMs: 60_000, maxToolCalls: 10, maxPatchBytes: 65_536 },
    expiresAt: new Date(nowMs + 60_000).toISOString(),
  };
}

function executingPrimaryAuthority(active: ActiveWorkspaceView): CodingRuntimeAuthorityService {
  const authority = new CodingRuntimeAuthorityService(new EditorAgentAuthorityRegistry());
  const runId = "run-1001";
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const minted = authority.mintConfirmedStartForRun(
    runId,
    {
      schemaVersion: "1",
      command: "start",
      requestId: "request-primary",
      taskIntent: "Work on the primary repository",
      requestedMode: "supervised-coding",
      modelSource: "keiko-model-gateway",
    },
    primaryAuthorityContext(active, nowMs),
    sha256Hex("approved-primary-intent"),
    nowIso,
  );
  expect(minted).toMatchObject({ ok: true });
  authority.transition(runId, "ready", nowIso);
  authority.transition(runId, "running", nowIso);
  expect(authority.gitDeliveryAuthorityPort().current(nowIso)?.workspaceRoot).toBe(
    active.binding.activeRoot,
  );
  return authority;
}

interface HeldSecondaryDescription {
  readonly request: Record<string, unknown>;
  readonly held: PrDescriptionPreview;
  readonly scope: GitDeliveryDescriptionAuthorityScope;
}

async function holdSecondaryDescription(
  deps: UiHandlerDeps,
  active: ActiveWorkspaceView,
  authority: CodingRuntimeAuthorityService,
  options: PrDescriptionRouteOptions,
): Promise<HeldSecondaryDescription> {
  const artifact = await fixture.generateArtifact();
  const { snapshotDigest } = artifact.binding;
  const runId = "run-1002";
  const scope: GitDeliveryDescriptionAuthorityScope = {
    remoteDigest: githubOriginDigest(githubComOrigin("owner/repo")),
    pr: { ownerAndRepo: "owner/repo", prNumber: 123 },
    snapshotDigest,
    originatingRunId: runId,
  };
  const port = authority.gitDeliveryDescriptionAuthorityPort();
  authority.mintGitDeliveryDescriptionAuthority({
    scope,
    requestedMode: "supervised-coding",
    deploymentCeiling: "autonomous-delivery",
    nowIso: new Date().toISOString(),
  });
  const stillAuthorized = (): boolean =>
    deps.workspaceLifecycle?.getBoundWorkspace?.(active.instance.workspaceId, runId)?.binding
      .activeRoot === fixture.root && port.current(scope, new Date().toISOString()) !== undefined;
  const request = { projectId, ownerAndRepo: "owner/repo", prNumber: 123, snapshotDigest };
  const context: PrDescriptionContext = {
    ...fixture.context,
    accessScope: {},
    authorityDigest: descriptionAuthorityEnvelopeDigest(scope),
    correlationId: runId,
    originatingRunId: runId,
    stillAuthorized,
  };
  const resolved = resolvePrDescriptionApplicationServiceForContext(
    deps,
    { ...request, remoteDigest: OWNER_REPO_DIGEST },
    () => (stillAuthorized() ? context : undefined),
    options,
    scope,
  );
  if (!resolved.ok) throw new Error("Expected description holder for the secondary run");
  const result = await resolved.service.previewArtifact(artifact);
  expect(result).toMatchObject({ outcome: "preview" });
  if (result.outcome !== "preview") throw new Error("Expected a held description preview");
  return {
    request: body({ snapshotDigest, proposalId: result.preview.proposalId }),
    held: result.preview,
    scope,
  };
}

async function reviewAndApproveHeldDescription(
  deps: UiHandlerDeps,
  options: PrDescriptionRouteOptions,
  { request, held }: HeldSecondaryDescription,
): Promise<void> {
  await expect(
    createHandlePrDescriptionReview(options)(ctxFor(REVIEW, request), deps),
  ).resolves.toEqual({
    status: 200,
    body: { outcome: "preview", preview: held },
  });
  await expect(
    createHandlePrDescriptionApprove(options)(ctxFor(APPROVE, request), deps),
  ).resolves.toMatchObject({ status: 200 });
}

async function expectHeldDescriptionDenied(
  deps: UiHandlerDeps,
  options: PrDescriptionRouteOptions,
  request: Record<string, unknown>,
): Promise<void> {
  await expect(
    createHandlePrDescriptionReview(options)(ctxFor(REVIEW, request), deps),
  ).resolves.toMatchObject({
    status: 403,
    body: { error: { code: "GIT_DELIVERY_AUTHORITY_DENIED" } },
  });
  await expect(
    createHandlePrDescriptionApply(options)(ctxFor(APPLY, request), deps),
  ).resolves.toMatchObject({
    status: 403,
    body: { error: { code: "GIT_DELIVERY_AUTHORITY_DENIED" } },
  });
  expect(fixture.writes).toEqual([]);
}

async function applyHeldDescription(
  deps: UiHandlerDeps,
  options: PrDescriptionRouteOptions,
  { request }: HeldSecondaryDescription,
): Promise<void> {
  await expectHeldDescriptionDenied(deps, options, {
    ...request,
    snapshotDigest: sha256Hex("different snapshot"),
  });
  const apply = await createHandlePrDescriptionApply(options)(ctxFor(APPLY, request), deps);
  expect(apply).toMatchObject({ status: 200, body: { outcome: "observed" } });
  expect(fixture.writes).toHaveLength(1);
  expect(fixture.status?.state).toBe("current");
}

async function retainDescriptionForOrigin(
  deps: UiHandlerDeps,
  artifact: PrDescriptionArtifact,
  scope: GitDeliveryDescriptionAuthorityScope,
  current: () => boolean,
): Promise<{ service: PrDescriptionApplicationService; request: Record<string, unknown> }> {
  const { snapshotDigest, originatingRunId } = scope;
  if (originatingRunId === undefined) throw new Error("Missing originating run");
  const target = { projectId, ownerAndRepo: "owner/repo", prNumber: 123, snapshotDigest };
  const context: PrDescriptionContext = {
    ...fixture.context,
    accessScope: {},
    authorityDigest: descriptionAuthorityEnvelopeDigest(scope),
    correlationId: originatingRunId,
    originatingRunId,
    stillAuthorized: (): boolean =>
      current() &&
      deps.gitDeliveryDescriptionAuthority?.current(scope, new Date().toISOString()) !== undefined,
  };
  const resolution = resolvePrDescriptionApplicationServiceForContext(
    deps,
    { ...target, remoteDigest: OWNER_REPO_DIGEST },
    () => (context.stillAuthorized() ? context : undefined),
    {
      serviceFactory: (current) =>
        createPrDescriptionApplicationService({ ...fixture.options, context: current }),
    },
    scope,
  );
  if (!resolution.ok) throw new Error("Expected description holder for the originating run");
  const retained = await resolution.service.previewArtifact(artifact);
  if (retained.outcome !== "preview")
    throw new Error("Expected a held description for the originating run");
  return {
    service: resolution.service,
    request: body({ snapshotDigest, proposalId: retained.preview.proposalId }),
  };
}

// Minimal server-owned lifecycle surface for a `CodingRuntimeControlPlane` composition test that
// never exercises the manager/launch resolver itself — only `gitDeliveryDescriptionAuthority`'s
// threading through `createCodingRuntimeControlPlane` matters here (the manager/lifecycle wiring
// is proven by codingRuntimeControlPlane.test.ts's own fixtures).
function unqualifiedControlPlaneRuntimeHost(
  gitDeliveryDescriptionAuthority: CodingRuntimeHost["gitDeliveryDescriptionAuthority"],
): CodingRuntimeHost {
  const stopped = (): ReturnType<ReturnType<CodingRuntimeHost["createManager"]>["stop"]> =>
    Promise.resolve({ ok: false, failureCode: "runtime-run-mismatch", retryable: false });
  return {
    createManager: () => ({
      start: () => ({ ok: false, failureCode: "runtime-unqualified", retryable: false }),
      issueApproval: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
      pause: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
      resume: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
      stop: stopped,
      takeover: stopped,
      reconcile: stopped,
      health: () => ({ status: "stopped" }),
      releaseApprovalReview: () => undefined,
      pendingApprovalReview: () => undefined,
      result: () => undefined,
    }),
    launchResolver: {
      resolve: (): never => {
        throw new Error("not exercised by this test");
      },
    },
    approvalAuthority: {
      issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
    },
    cancellationRegistry: { signalFor: () => undefined },
    gitDeliveryDescriptionAuthority,
  };
}

// The fixture's own service is a real, already-proven `PrDescriptionApplicationService`
// (prDescriptionService.test.ts) bound to `fixture.context`. Injecting it via `serviceFactory`
// isolates what THIS file must prove — the HTTP route layer's own validation, admission, dispatch,
// response shape, and body-free logging — from the service's own snapshot/generation/write behavior,
// which is proven elsewhere and would otherwise be re-tested here at a cost with no new coverage.
function optionsWithFixtureService(
  execution: PrDescriptionRouteOptions["execution"] = {},
): PrDescriptionRouteOptions {
  return { execution, serviceFactory: () => fixture.service };
}

describe("pr-description routes — mount (#3399)", () => {
  it("exposes the five governed description lifecycle patterns", () => {
    const patterns = createGitDeliveryPrDescriptionRouteGroup().map((route) => route.pattern);
    expect(patterns).toEqual([PREVIEW, REVIEW, APPROVE, APPLY, STATUS]);
  });

  it("reviews the exact held preview without invoking generation again", async () => {
    const wiredDeps = deps();
    const options = optionsWithFixtureService();
    const preview = await createHandlePrDescriptionPreview(options)(
      ctxFor(PREVIEW, body({ language: "en" })),
      wiredDeps,
    );
    const held = (preview.body as { preview: { proposalId: string } }).preview;

    const review = await createHandlePrDescriptionReview(options)(
      ctxFor(REVIEW, body({ proposalId: held.proposalId })),
      wiredDeps,
    );

    expect(review).toEqual({ status: 200, body: { outcome: "preview", preview: held } });
  });

  it.each(["current", "revoked"] as const)(
    "uses the secondary run's %s description grant while the primary runs in another repository",
    async (grant) => {
      const state = mkdtempSync(join(tmpdir(), "keiko-description-workbench-"));
      const primaryRepository = new DescriptionFixture({ ownerAndRepo: "owner/primary" });
      const graph = buildUiHandlerDeps({
        configPath: undefined,
        uiDbPath: join(state, "keiko-ui.db"),
        evidenceDir: join(state, "evidence"),
        env: { KEIKO_PARALLEL_SESSION_LIMIT: "2" },
      });
      try {
        graph.store.createProject(primaryRepository.root);
        graph.store.createProject(fixture.root);
        const second = graph.workbenchSelection?.(1);
        if (second === undefined) throw new Error("Expected a second Workbench");
        const primary = executingPrimaryAuthority(
          bindDescriptionWorkbench(graph, primaryRepository.root),
        );
        const secondary = bindDescriptionWorkbench(second, fixture.root);
        const retention = new CodingRuntimeAuthorityService(new EditorAgentAuthorityRegistry());
        const gitDeliveryAuthority = primary.gitDeliveryAuthorityPort();
        Object.assign(graph, {
          gitDeliveryAuthority,
          gitDeliveryDescriptionAuthority: retention.gitDeliveryDescriptionAuthorityPort(),
        });
        const serviceFactory = vi.fn((context: () => PrDescriptionContext | undefined) =>
          createPrDescriptionApplicationService({ ...fixture.options, context }),
        );
        const options = { serviceFactory };
        const held = await holdSecondaryDescription(second, secondary, retention, options);
        await reviewAndApproveHeldDescription(graph, options, held);
        if (grant === "revoked") {
          retention.revokeGitDeliveryDescriptionAuthority(held.scope);
          await expectHeldDescriptionDenied(graph, options, held.request);
        } else {
          await applyHeldDescription(graph, options, held);
        }
        expect(serviceFactory).toHaveBeenCalledOnce();
        expect(gitDeliveryAuthority.current(new Date().toISOString())?.runId).toBe("run-1001");
      } finally {
        await graph.dispose?.();
        primaryRepository.close();
        rmSync(state, { recursive: true, force: true });
      }
    },
  );

  it("requires each background proposal's originating grant for the same PR snapshot", async () => {
    const artifact = await fixture.generateArtifact();
    const scope: GitDeliveryDescriptionAuthorityScope = {
      remoteDigest: githubOriginDigest(githubComOrigin("owner/repo")),
      pr: { ownerAndRepo: "owner/repo", prNumber: 123 },
      snapshotDigest: artifact.binding.snapshotDigest,
    };
    const retention = new CodingRuntimeAuthorityService(new EditorAgentAuthorityRegistry());
    const firstScope = { ...scope, originatingRunId: "run-1001" };
    const secondScope = { ...scope, originatingRunId: "run-1002" };
    for (const grant of [scope, firstScope, secondScope]) {
      retention.mintGitDeliveryDescriptionAuthority({
        scope: grant,
        requestedMode: "supervised-coding",
        deploymentCeiling: "autonomous-delivery",
        nowIso: new Date().toISOString(),
      });
    }
    const graph = deps({
      gitDeliveryAuthority: undefined,
      gitDeliveryDescriptionAuthority: retention.gitDeliveryDescriptionAuthorityPort(),
    });
    let firstCurrent = true;
    const first = await retainDescriptionForOrigin(graph, artifact, firstScope, () => firstCurrent);
    const second = await retainDescriptionForOrigin(graph, artifact, secondScope, () => true);
    const approve = createHandlePrDescriptionApprove();
    const review = createHandlePrDescriptionReview();
    await expect(approve(ctxFor(APPROVE, first.request), graph)).resolves.toMatchObject({
      status: 200,
    });
    expect(second.service).not.toBe(first.service);
    expect(first.service.matchesApproval(String(first.request.proposalId))).toBe(true);
    expect(second.service.matchesApproval(String(second.request.proposalId))).toBe(false);
    await expect(approve(ctxFor(APPROVE, second.request), graph)).resolves.toMatchObject({
      status: 200,
    });
    firstCurrent = false;
    await expect(review(ctxFor(REVIEW, first.request), graph)).resolves.toMatchObject({
      status: 409,
    });
    retention.revokeGitDeliveryDescriptionAuthority(firstScope);
    await expectHeldDescriptionDenied(graph, {}, first.request);
    await expect(review(ctxFor(REVIEW, second.request), graph)).resolves.toMatchObject({
      status: 200,
    });
    expect(second.service.matchesApproval(String(second.request.proposalId))).toBe(true);
    await expect(
      createHandlePrDescriptionApply()(ctxFor(APPLY, second.request), graph),
    ).resolves.toMatchObject({ status: 200, body: { outcome: "observed" } });
  });

  it("returns the closed unknown-proposal result when no matching preview is held", async () => {
    const review = await createHandlePrDescriptionReview(optionsWithFixtureService())(
      ctxFor(REVIEW, body({ proposalId: "missing" })),
      deps(),
    );
    expect(review).toMatchObject({
      status: 409,
      body: { error: { code: "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROPOSAL" } },
    });
  });

  it("isolates proposal holders by dependency scope and immutable snapshot", () => {
    const factory = vi.fn(() => fixture.service);
    const firstDeps = deps();
    const firstRequest = {
      projectId,
      ownerAndRepo: "owner/repo",
      prNumber: 123,
      snapshotDigest: "a".repeat(64),
    };
    const first = resolvePrDescriptionApplicationServiceForRequest(
      firstDeps,
      ctxFor(PREVIEW, firstRequest),
      { ...firstRequest, remoteDigest: OWNER_REPO_DIGEST },
      "cache-1",
      { serviceFactory: factory },
    );
    const repeated = resolvePrDescriptionApplicationServiceForRequest(
      firstDeps,
      ctxFor(PREVIEW, firstRequest),
      { ...firstRequest, remoteDigest: OWNER_REPO_DIGEST },
      "cache-2",
      { serviceFactory: factory },
    );
    const refreshedRequest = { ...firstRequest, snapshotDigest: "b".repeat(64) };
    resolvePrDescriptionApplicationServiceForRequest(
      firstDeps,
      ctxFor(PREVIEW, refreshedRequest),
      { ...refreshedRequest, remoteDigest: OWNER_REPO_DIGEST },
      "cache-3",
      { serviceFactory: factory },
    );
    resolvePrDescriptionApplicationServiceForRequest(
      deps(),
      ctxFor(PREVIEW, firstRequest),
      { ...firstRequest, remoteDigest: OWNER_REPO_DIGEST },
      "cache-4",
      { serviceFactory: factory },
    );
    expect(first.ok && repeated.ok && first.service).toBe(repeated.ok && repeated.service);
    expect(factory).toHaveBeenCalledTimes(3);
    // The same owner/repo on another server holds its own proposals.
    resolvePrDescriptionApplicationServiceForRequest(
      firstDeps,
      ctxFor(PREVIEW, firstRequest),
      { ...firstRequest, remoteDigest: "e".repeat(64) },
      "cache-5",
      { serviceFactory: factory },
    );
    expect(factory).toHaveBeenCalledTimes(4);
  });

  // A Chat turn runs on a request-scoped copy of the dependencies (withMarkdownSkillRequestAuthority)
  // and holds its generated proposal on the service it resolves there. The review, approval and apply
  // routes that follow resolve against the composed graph itself, so the copy must not own a holder
  // of its own: the proposal the turn retained was reported unknown to every later request.
  it("keeps one proposal holder for the composed graph and its request-scoped copies", () => {
    const factory = vi.fn(() => fixture.service);
    const graph = deps();
    const request = {
      projectId,
      ownerAndRepo: "owner/repo",
      prNumber: 123,
      snapshotDigest: "a".repeat(64),
    };
    const context = ctxFor(PREVIEW, request);
    const turnCopy = withMarkdownSkillRequestAuthority(graph, context.req);
    const copyOfCopy = withMarkdownSkillRequestAuthority(turnCopy, context.req);
    expect(turnCopy).not.toBe(graph);
    const held = [turnCopy, graph, copyOfCopy].map((candidate, index) =>
      resolvePrDescriptionApplicationServiceForRequest(
        candidate,
        context,
        { ...request, remoteDigest: OWNER_REPO_DIGEST },
        `request-copy-${String(index)}`,
        { serviceFactory: factory },
      ),
    );
    const services = held.map((resolution) => (resolution.ok ? resolution.service : undefined));
    expect(services[0]).toBeDefined();
    expect(services[1]).toBe(services[0]);
    expect(services[2]).toBe(services[0]);
    expect(factory).toHaveBeenCalledOnce();
    // A separately composed graph still owns its own holder.
    const other = resolvePrDescriptionApplicationServiceForRequest(
      withMarkdownSkillRequestAuthority(deps(), context.req),
      context,
      { ...request, remoteDigest: OWNER_REPO_DIGEST },
      "request-copy-other",
      { serviceFactory: factory },
    );
    expect(other.ok && other.service).toBe(fixture.service);
    expect(factory).toHaveBeenCalledTimes(2);
  });
});

describe("pr-description routes — admission (#3399)", () => {
  it("denies with a typed reason when no accepted run and no description authority admit the request", async () => {
    const handler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const res = await handler(
      ctxFor(PREVIEW, body({ language: "en" })),
      deps({ gitDeliveryAuthority: undefined }),
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_AUTHORITY_DENIED" } });
  });

  it("denies with a typed reason when the accepted run's authority has expired", async () => {
    const expired = permittedGitDeliveryAuthority(
      () => projectId,
      () => fixture.root,
      "autonomous-delivery",
      {
        headRef: "feature",
        baseRef: "main",
        allowDetachedHead: false,
        allowedPrefixes: ["feature"],
      },
    );
    const handler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const res = await handler(
      ctxFor(PREVIEW, body({ language: "en" })),
      deps({
        gitDeliveryAuthority: {
          current: (nowIso) => {
            const active = expired.current(nowIso);
            return active === undefined
              ? undefined
              : {
                  ...active,
                  authority: { ...active.authority, expiresAt: "1970-01-01T00:00:00.000Z" },
                };
          },
        },
      }),
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_AUTHORITY_DENIED" } });
  });

  it("admits through the description authority for the exact scope when no run is active", async () => {
    const scope: GitDeliveryDescriptionAuthorityScope = {
      remoteDigest: "d".repeat(64),
      pr: { ownerAndRepo: "owner/repo", prNumber: 123 },
      snapshotDigest: "e".repeat(64),
    };
    const active: ActiveGitDeliveryDescriptionAuthority = {
      scope,
      effectiveMode: "supervised-coding",
      expiresAt: "2999-01-01T00:00:00.000Z",
    };
    const port: GitDeliveryDescriptionAuthorityPort = { current: () => active };
    const handler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const res = await handler(
      ctxFor(PREVIEW, body({ language: "en", snapshotDigest: scope.snapshotDigest })),
      deps({ gitDeliveryAuthority: undefined, gitDeliveryDescriptionAuthority: port }),
    );
    expect(res.status).toBe(200);
    expect((res.body as { outcome: string }).outcome).toBe("preview");
  });

  it("never admits through the description authority for a scope that does not match", async () => {
    const port: GitDeliveryDescriptionAuthorityPort = { current: () => undefined };
    const handler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const res = await handler(
      ctxFor(PREVIEW, body({ language: "en", snapshotDigest: "f".repeat(64) })),
      deps({ gitDeliveryAuthority: undefined, gitDeliveryDescriptionAuthority: port }),
    );
    expect(res.status).toBe(403);
  });

  // #3384 B1-3/B1-13: an active run's own authority admits model egress only for the PR it is
  // actually bound to. Same repository as the request ("owner/repo"), but bound to a different PR
  // number (999, not the request's 123) — must be refused, not silently widened to cover it.
  it("denies model egress when the active run's authority is bound to a different pull request", async () => {
    const bound = permittedGitDeliveryAuthority(
      () => projectId,
      () => fixture.root,
      "autonomous-delivery",
      {
        headRef: "feature",
        baseRef: "main",
        allowDetachedHead: false,
        allowedPrefixes: ["feature"],
      },
    );
    const boundToOtherPr: GitDeliveryRunAuthorityPort = {
      current: (nowIso) => {
        const active = bound.current(nowIso);
        return active === undefined
          ? undefined
          : { ...active, pullRequest: { ownerAndRepo: "owner/repo", prNumber: 999 } };
      },
    };
    const handler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const res = await handler(
      ctxFor(PREVIEW, body({ language: "en" })),
      deps({ gitDeliveryAuthority: boundToOtherPr }),
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PR_DESCRIPTION_MODEL_EGRESS_DENIED" },
    });
  });

  // #3399 (epic #3384 correction 4): a production-composition test spanning the FULL chain a live
  // server actually uses — mints through a real `CodingRuntimeAuthorityService`, threads the port
  // through a real `createCodingRuntimeControlPlane` (never a hand-rolled port passed straight into
  // `deps`, since that would prove nothing about the wiring in `codingRuntimeControlPlane.ts` /
  // `productionCodingRuntimeHost.ts` / `productionCodingRuntimeResolver.ts` this change adds), and
  // only then reaches `deps.gitDeliveryDescriptionAuthority`. Before this change,
  // `CodingRuntimeControlPlane` exposed no `gitDeliveryDescriptionAuthority` field at all: the value
  // handed to `deps` below would be `undefined`, and every apply from a Chat/post-terminal caller
  // with no running run answered `GIT_DELIVERY_AUTHORITY_DENIED` (403) rather than admitting.
  it("admits a full preview -> approve -> apply round trip through the REAL composed control-plane chain", async () => {
    const authority = new CodingRuntimeAuthorityService(new EditorAgentAuthorityRegistry());
    const snapshotDigest = "e".repeat(64);
    const scope: GitDeliveryDescriptionAuthorityScope = {
      remoteDigest: githubOriginDigest(githubComOrigin("owner/repo")),
      pr: { ownerAndRepo: "owner/repo", prNumber: 123 },
      snapshotDigest,
    };
    authority.mintGitDeliveryDescriptionAuthority({
      scope,
      requestedMode: "supervised-coding",
      deploymentCeiling: "autonomous-delivery",
      nowIso: new Date().toISOString(),
    });
    const controlPlane = createCodingRuntimeControlPlane({
      snapshots: {
        create: vi.fn(),
        recordVerifiedCommit: vi.fn(),
        recordDraftDelivery: vi.fn(),
        adoptDraftDeliveryFromPredecessor: vi.fn(),
        transition: vi.fn(),
        get: vi.fn(),
        listRecentActive: vi.fn(() => []),
        listAll: vi.fn(() => []),
        closeInterruptedRuns: vi.fn(() => []),
        delete: vi.fn(),
        listPrunableSettled: vi.fn(() => []),
        deletePruned: vi.fn(),
      },
      evidence: { observe: vi.fn(), settle: vi.fn(), deletePruned: vi.fn() },
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost: unqualifiedControlPlaneRuntimeHost(
        authority.gitDeliveryDescriptionAuthorityPort(),
      ),
    });
    const noRun = deps({
      gitDeliveryAuthority: undefined,
      gitDeliveryDescriptionAuthority: controlPlane.gitDeliveryDescriptionAuthority,
    });
    const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const approveHandler = createHandlePrDescriptionApprove(optionsWithFixtureService());
    const applyHandler = createHandlePrDescriptionApply(optionsWithFixtureService());

    const previewRes = await previewHandler(
      ctxFor(PREVIEW, body({ language: "en", snapshotDigest })),
      noRun,
    );
    expect(previewRes.status).toBe(200);
    const proposalId = (previewRes.body as { preview: { proposalId: string } }).preview.proposalId;

    const approveRes = await approveHandler(
      ctxFor(APPROVE, body({ proposalId, snapshotDigest })),
      noRun,
    );
    expect(approveRes.status).toBe(200);

    const applyRes = await applyHandler(ctxFor(APPLY, body({ proposalId, snapshotDigest })), noRun);
    expect(applyRes.status).toBe(200);
    expect((applyRes.body as { outcome: string }).outcome).toBe("observed");
  });
});

describe("pr-description routes — validation (#3399)", () => {
  it("rejects a request smuggling an extra operation-shaped field before any service call", async () => {
    const spy = vi.fn<() => PrDescriptionApplicationService>(() => fixture.service);
    const handler = createHandlePrDescriptionApply({ serviceFactory: spy });
    const res = await handler(
      ctxFor(APPLY, body({ proposalId: "p-1", mergeMethod: "squash", closeIssue: true })),
      deps(),
    );
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it("400s a malformed owner/repo, a non-positive PR number, and an unsupported language", async () => {
    const handler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    expect(
      (await handler(ctxFor(PREVIEW, body({ ownerAndRepo: "noslash", language: "en" })), deps()))
        .status,
    ).toBe(400);
    expect(
      (await handler(ctxFor(PREVIEW, body({ prNumber: 0, language: "en" })), deps())).status,
    ).toBe(400);
    expect((await handler(ctxFor(PREVIEW, body({ language: "fr" })), deps())).status).toBe(400);
  });

  // Owner audit of PR #3394, finding b2-13: three different PR-number ceilings existed across this
  // feature (route: unbounded; context: 2_147_483_647; binding contract: GITHUB_ISSUE_NUMBER_MAX =
  // 1_000_000_000), so a value strictly between the last two used to pass preview and only fail
  // once it reached the binding contract at apply time. This value sat in exactly that gap before
  // the route was bounded by the same GITHUB_ISSUE_NUMBER_MAX constant every other layer uses.
  it("400s a PR number above GITHUB_ISSUE_NUMBER_MAX instead of admitting it into preview", async () => {
    const handler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const res = await handler(
      ctxFor(PREVIEW, body({ prNumber: 1_500_000_000, language: "en" })),
      deps(),
    );
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST" },
    });
  });

  // #3390: the status refresh is a READ -- it re-observes the remote body and persists the
  // observation -- so it is admitted by the per-checkout GitHub-reader grant alone, like the Issue
  // handoff's refresh, never by the delivery authority. Routing it through the mutation gate refused
  // every refresh once the run had settled (rehearsal run-08: 403 `accepted-run-unavailable` on the
  // reconcile after ready-for-review), which is exactly when an operator reconciles the description.
  it("admits the status refresh through the GitHub reader grant when no run is active", async () => {
    const repositoryId = githubIssueReaderRepositoryId(projectId);
    if (repositoryId === undefined) throw new Error("fixture project must resolve a repository id");
    store.updateGitHubIssueReaderAuthorization(repositoryId, true, 0);
    const handler = createHandlePrDescriptionStatus(optionsWithFixtureService());
    const res = await handler(ctxFor(STATUS, body()), deps({ gitDeliveryAuthority: undefined }));
    expect(res.status).toBe(200);
  });

  it("refuses the status refresh without the GitHub reader grant, whatever run is active", async () => {
    const handler = createHandlePrDescriptionStatus(optionsWithFixtureService());
    const res = await handler(ctxFor(STATUS, body()), deps());
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PR_DESCRIPTION_READER_UNAUTHORIZED" },
    });
  });

  it("404s for an unknown project", async () => {
    const handler = createHandlePrDescriptionStatus(optionsWithFixtureService());
    const res = await handler(ctxFor(STATUS, body({ projectId: "/no/such/project" })), deps());
    expect(res.status).toBe(404);
  });

  // #3384 B5-8: a client-supplied `ownerAndRepo` naming a repository other than the resolved
  // workspace's OWN `origin` remote (the fixture's real remote is "owner/repo") is refused before
  // the description authority is even consulted — the workspace's live remote is the only
  // repository this route may ever generate a description for or mutate.
  it("refuses a well-formed ownerAndRepo that does not match this project's own Git remote", async () => {
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };
    const handler = createHandlePrDescriptionPreview(optionsWithFixtureService({ activityLog }));
    const res = await handler(
      {
        ...ctxFor(PREVIEW, body({ ownerAndRepo: "someone-else/other-repo", language: "en" })),
        correlationId: "corr-pr-description-repository-mismatch",
      },
      deps(),
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PR_DESCRIPTION_REPOSITORY_MISMATCH" },
    });
    const mismatch = events.find((event) => event.op === "pr-description.repository.mismatch");
    expect(mismatch).toMatchObject({
      correlationId: "corr-pr-description-repository-mismatch",
      errorKind: "permission-denied",
    });
    const persisted = expectActivityLogProof(
      "pr-description.repository.mismatch.emitted-line",
      formatActivityLogProofLine(mismatch ?? {}),
    );
    expect(persisted).toMatchObject({ op: "pr-description.repository.mismatch" });
  });
});

describe("pr-description routes — preview/approve/apply round trip (#3399)", () => {
  it("succeeds end to end against the fixture's fake GitHub adapter and never leaks body text into the response envelope's typed fields", async () => {
    const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const approveHandler = createHandlePrDescriptionApprove(optionsWithFixtureService());
    const applyHandler = createHandlePrDescriptionApply(optionsWithFixtureService());

    const previewRes = await previewHandler(ctxFor(PREVIEW, body({ language: "en" })), deps());
    expect(previewRes.status).toBe(200);
    const previewBody = previewRes.body as { outcome: string; preview: { proposalId: string } };
    expect(previewBody.outcome).toBe("preview");
    const proposalId = previewBody.preview.proposalId;

    const approveRes = await approveHandler(ctxFor(APPROVE, body({ proposalId })), deps());
    expect(approveRes.status).toBe(200);
    expect((approveRes.body as { proposalId: string }).proposalId).toBe(proposalId);

    const applyRes = await applyHandler(ctxFor(APPLY, body({ proposalId })), deps());
    expect(applyRes.status).toBe(200);
    expect((applyRes.body as { outcome: string }).outcome).toBe("observed");
    expect(fixture.writes).toHaveLength(1);
    expect(fixture.status?.state).toBe("current");
  });

  // #3384 T37: the one-use description-apply approval this route's own docstring claims
  // ("Mints the one-use description-apply approval claim `apply` consumes") is proven end to end
  // through the actual route handlers — not just generically at the approval-store layer
  // (approvalStore.test.ts) — by consuming a real claim once, then presenting the SAME already-
  // applied proposalId a second time and asserting the production guard rejects the replay.
  it("rejects a second apply against the same already-consumed proposalId (one-use guard)", async () => {
    const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const approveHandler = createHandlePrDescriptionApprove(optionsWithFixtureService());
    const applyHandler = createHandlePrDescriptionApply(optionsWithFixtureService());

    const previewRes = await previewHandler(ctxFor(PREVIEW, body({ language: "en" })), deps());
    const proposalId = (previewRes.body as { preview: { proposalId: string } }).preview.proposalId;
    await approveHandler(ctxFor(APPROVE, body({ proposalId })), deps());

    const firstApply = await applyHandler(ctxFor(APPLY, body({ proposalId })), deps());
    expect(firstApply.status).toBe(200);
    expect((firstApply.body as { outcome: string }).outcome).toBe("observed");
    expect(fixture.writes).toHaveLength(1);

    const secondApply = await applyHandler(ctxFor(APPLY, body({ proposalId })), deps());
    expect(secondApply.status).toBe(409);
    expect(secondApply.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROPOSAL" },
    });
    // The replay performed no second write — the one-use guard fired before any PATCH.
    expect(fixture.writes).toHaveLength(1);
  });

  it("apply fails closed with an unknown-proposal reason when the approval was never issued", async () => {
    const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const applyHandler = createHandlePrDescriptionApply(optionsWithFixtureService());
    const previewRes = await previewHandler(ctxFor(PREVIEW, body({ language: "en" })), deps());
    const proposalId = (previewRes.body as { preview: { proposalId: string } }).preview.proposalId;

    const res = await applyHandler(ctxFor(APPLY, body({ proposalId })), deps());
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROPOSAL" },
    });
    expect(fixture.writes).toHaveLength(0);
  });

  // Final-audit F2/#3390 (ADR-0138 D2): before this fix, `admitDescription`'s coarse admission
  // gate hard-denied preview/approve/apply with "approval-required" below `autonomous-delivery` and
  // no production path ever redeemed it — every round trip above only ever exercised the fixture
  // default (autonomous-delivery). FAILING BEFORE THE FIX: `modeDeps()`'s preview call returned 403
  // GIT_DELIVERY_AUTHORITY_DENIED at `admitDescription`'s `gitDeliveryAuthorityGate` call, never
  // reaching the service.
  it("keeps model egress bound to the run admitted before authority selection changes", async () => {
    const base = permittedGitDeliveryAuthority(
      () => projectId,
      () => fixture.root,
      "autonomous-delivery",
      {
        headRef: "feature",
        baseRef: "main",
        allowDetachedHead: false,
        allowedPrefixes: ["feature"],
      },
    ).current(new Date().toISOString());
    if (base === undefined) throw new Error("expected a live run authority fixture");
    const admittedRun: ActiveGitDeliveryRunAuthority = {
      ...base,
      runId: "run-a",
      pullRequest: { ownerAndRepo: "owner/repo", prNumber: 123 },
    };
    const newlySelectedRun: ActiveGitDeliveryRunAuthority = {
      ...base,
      runId: "run-b",
      envelopeDigest: sha256Hex("run-b-authority"),
      pullRequest: { ownerAndRepo: "owner/repo", prNumber: 456 },
    };
    let implicitLookups = 0;
    const lookupRunIds: (string | undefined)[] = [];
    const authority: GitDeliveryRunAuthorityPort = {
      current: (_nowIso, runId) => {
        lookupRunIds.push(runId);
        if (runId !== undefined) return runId === admittedRun.runId ? admittedRun : undefined;
        return implicitLookups++ === 0 ? admittedRun : newlySelectedRun;
      },
    };
    const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());

    const result = await previewHandler(
      ctxFor(PREVIEW, body({ language: "en" })),
      deps({ gitDeliveryAuthority: authority }),
    );

    expect(result.status).toBe(200);
    expect(lookupRunIds).toContain("run-a");
  });

  it("refuses a run admitted for the same repository on another server", async () => {
    const port = deps().gitDeliveryAuthority;
    const active = port?.current(new Date().toISOString());
    if (active === undefined) throw new Error("expected a live run authority fixture");
    const preview = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const request = (webUrl: string): ReturnType<typeof preview> => {
      const repositoryDigest = githubOriginDigest({ webUrl, ownerAndRepo: "owner/repo" });
      return preview(
        ctxFor(PREVIEW, body({ language: "en" })),
        deps({ gitDeliveryAuthority: { current: () => ({ ...active, repositoryDigest }) } }),
      );
    };
    expect((await request("https://github.com")).status).toBe(200);
    expect((await request("https://git.example.test")).status).toBe(403);
  });

  it.each(["governed-assist", "supervised-coding"] as const)(
    "completes a preview -> approve -> apply round trip at %s",
    async (mode) => {
      const modeDeps = deps({
        gitDeliveryAuthority: permittedGitDeliveryAuthority(
          () => projectId,
          () => fixture.root,
          mode,
          {
            headRef: "feature",
            baseRef: "main",
            allowDetachedHead: false,
            allowedPrefixes: ["feature"],
          },
        ),
      });
      const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());
      const approveHandler = createHandlePrDescriptionApprove(optionsWithFixtureService());
      const applyHandler = createHandlePrDescriptionApply(optionsWithFixtureService());

      const previewRes = await previewHandler(ctxFor(PREVIEW, body({ language: "en" })), modeDeps);
      expect(previewRes.status).toBe(200);
      const proposalId = (previewRes.body as { preview: { proposalId: string } }).preview
        .proposalId;

      const approveRes = await approveHandler(ctxFor(APPROVE, body({ proposalId })), modeDeps);
      expect(approveRes.status).toBe(200);

      const applyRes = await applyHandler(ctxFor(APPLY, body({ proposalId })), modeDeps);
      expect(applyRes.status).toBe(200);
      expect((applyRes.body as { outcome: string }).outcome).toBe("observed");
    },
  );
});

// Review repair (description-production-wiring item): every test above injects a fully fake
// `PrDescriptionApplicationService` via `serviceFactory`, which bypasses `buildServiceOptions`
// entirely (by this file's own stated design — see `optionsWithFixtureService`'s comment). That
// isolates the route layer, but it also means nothing proved that a real `deps.prDescriptionGeneration`
// (the #3398/#3399 production Model Gateway composition, mounted onto `deps` by
// prDescriptionGeneration.ts + deps.ts) actually reaches a live `service.preview()` call, or that
// the 503 `GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE` fallback fires ONLY when no such composition
// exists. These tests build the route handlers with NO `serviceFactory`, so `buildServiceOptions`'s
// own `seams.generation ?? deps.prDescriptionGeneration` / `seams.snapshots ?? deps.gitChangeSnapshotService`
// fallbacks are the only path a description can take here.
describe("pr-description routes — real composition through deps.prDescriptionGeneration, no serviceFactory seam", () => {
  function productionCompositionOptions(): PrDescriptionRouteOptions {
    return {
      execution: {
        approvalStore: createInMemoryGitDeliveryApprovalStore(),
        activityLog: { write: (): undefined => undefined },
        now: () => fixture.now,
        // The fixture's fake GitHub adapter, not the real git/network-backed default — every other
        // piece of the composition (`generation`, `snapshots`) is real. `options.adapter` ignores
        // the context it is given (see prDescriptionTestSupport.ts's `adapter: () => this.adapter()`)
        // and always returns the fixture's fake adapter, so passing `fixture.context` here — rather
        // than the `workspace` this seam is actually invoked with in production — is safe.
        adapterFactory: (): GitPullRequestBodyAdapter => {
          const adapter = fixture.options.adapter(fixture.context);
          if (adapter === undefined) {
            throw new Error("expected the fixture's fake adapter to be defined");
          }
          return adapter;
        },
      },
    };
  }

  it("answers 503 unavailable when the deployment has no configured model profile", async () => {
    const handler = createHandlePrDescriptionPreview(productionCompositionOptions());

    const res = await handler(
      ctxFor(PREVIEW, body({ language: "en" })),
      deps({ gitChangeSnapshotService: fixture.snapshots, prDescriptionGeneration: undefined }),
    );

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE" } });
  });

  it("reaches a live, real model call through deps.prDescriptionGeneration and mints an approval for it", async () => {
    const composedDeps = deps({
      gitChangeSnapshotService: fixture.snapshots,
      prDescriptionGeneration: fixture.options.generation,
    });
    const previewHandler = createHandlePrDescriptionPreview(productionCompositionOptions());
    const approveHandler = createHandlePrDescriptionApprove(productionCompositionOptions());

    const previewRes = await previewHandler(
      ctxFor(PREVIEW, body({ language: "en" })),
      composedDeps,
    );
    expect(previewRes.status).toBe(200);
    const previewBody = previewRes.body as { outcome: string; preview: { proposalId: string } };
    expect(previewBody.outcome).toBe("preview");
    const proposalId = previewBody.preview.proposalId;

    // Proves the description actually came from the composed `generation` (fixture's fake Model
    // Gateway `gateway.chat`, reached only through `deps.prDescriptionGeneration`), not a
    // fabricated or unvalidated fallback: the fake gateway's fixed reply text below.
    expect(JSON.stringify(previewBody)).toContain("Change the exported value.");

    const approveRes = await approveHandler(ctxFor(APPROVE, body({ proposalId })), composedDeps);
    expect(approveRes.status).toBe(200);
    expect((approveRes.body as { proposalId: string }).proposalId).toBe(proposalId);
  });

  // description-composition-closeout (task 5): the tests above inject `fixture.options.generation`
  // directly, proving the ROUTE reaches whatever `deps.prDescriptionGeneration` holds -- not that
  // `assembleUiHandlerDeps`'s OWN production composition (`createProductionPrDescriptionGeneration`,
  // deps.ts) is what actually lands there. This test builds a real `buildUiHandlerDeps()` graph with
  // a configured model profile and threads its OWN `prDescriptionGeneration` field through, so the
  // 503 GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE fallback is proven unreachable once a model profile
  // is configured -- not merely typed as compatible.
  it("reaches a live model call through assembleUiHandlerDeps's OWN composed prDescriptionGeneration", async () => {
    const evidenceDir = mkdtempSync(join(tmpdir(), "keiko-pr-description-deps-"));
    const configPath = join(evidenceDir, "keiko.config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: [
          {
            modelId: "pr-description-model",
            baseUrl: "https://gateway.example.com/v1",
            apiKey: "fake-test-key",
            timeoutMs: 30000,
            maxRetries: 2,
            retryBaseDelayMs: 500,
          },
        ],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30000, halfOpenProbes: 2 },
        capabilities: [
          {
            ...createDefaultChatCapability("pr-description-model"),
            contextWindow: 32_768,
            maxOutputTokens: 2048,
          },
        ],
      }),
      "utf8",
    );
    const composedStore = createInMemoryUiStore();
    const composed = buildUiHandlerDeps({
      configPath,
      evidenceDir,
      env: {},
      store: composedStore,
    });
    try {
      expect(composed.prDescriptionGeneration).toBeDefined();
      const composedGeneration = composed.prDescriptionGeneration;
      if (composedGeneration === undefined) {
        throw new Error("expected buildUiHandlerDeps to compose prDescriptionGeneration");
      }
      const fetchSpy = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const serialized = JSON.stringify(JSON.parse(rawBody));
        // Same nested-escaping reasoning as prDescriptionGeneration.test.ts's own fake transport:
        // the evidenceId is inside the request's stringified "content" field.
        const evidenceId = /([a-f0-9]{64})/u.exec(serialized)?.[1] ?? "";
        const statement = {
          text: "Reaches deps.prDescriptionGeneration.",
          evidenceIds: [evidenceId],
        };
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    summary: [statement],
                    keyChanges: [statement],
                    risks: [],
                    reviewerFocus: [],
                  }),
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 20 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      vi.stubGlobal("fetch", fetchSpy);
      const composedDeps = deps({
        gitChangeSnapshotService: fixture.snapshots,
        // The clock override is test-only plumbing (`fixture.snapshots` stamps captures with its
        // own fixed clock, and `createProductionPrDescriptionGeneration` composes no `now` of its
        // own) -- gateway, config, branding and log all come from the REAL composition unchanged.
        prDescriptionGeneration: { ...composedGeneration, now: () => fixture.now },
      });
      const previewHandler = createHandlePrDescriptionPreview(productionCompositionOptions());
      const res = await previewHandler(ctxFor(PREVIEW, body({ language: "en" })), composedDeps);
      expect(fetchSpy).toHaveBeenCalled();
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain("Reaches deps.prDescriptionGeneration.");
    } finally {
      vi.unstubAllGlobals();
      await composed.dispose?.();
      composedStore.close();
      rmSync(evidenceDir, { recursive: true, force: true });
    }
  });
});

describe("pr-description routes — protected-content drift performs no write (#3399)", () => {
  it("a PR body changed on the remote between preview and apply is detected and blocks the write", async () => {
    const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const approveHandler = createHandlePrDescriptionApprove(optionsWithFixtureService());
    const applyHandler = createHandlePrDescriptionApply(optionsWithFixtureService());

    const previewRes = await previewHandler(ctxFor(PREVIEW, body({ language: "en" })), deps());
    const proposalId = (previewRes.body as { preview: { proposalId: string } }).preview.proposalId;
    await approveHandler(ctxFor(APPROVE, body({ proposalId })), deps());

    // A third party edits the remote body between approval and apply.
    fixture.remote = { ...fixture.remote, body: "# Human template\r\n\r\nCloses #42\r\nedited" };

    const res = await applyHandler(ctxFor(APPLY, body({ proposalId })), deps());
    expect(res.status).toBe(200);
    expect((res.body as { outcome: string; reason?: string }).outcome).toBe("blocked");
    expect(fixture.writes).toHaveLength(0);
  });
});

describe("pr-description routes — apply-lifecycle activity log (AGENTS.md §8 Rule 1, #3399)", () => {
  it("emits started then succeeded, body-free and correlated", async () => {
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };
    const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const approveHandler = createHandlePrDescriptionApprove(optionsWithFixtureService());
    const applyHandler = createHandlePrDescriptionApply(optionsWithFixtureService({ activityLog }));

    const previewRes = await previewHandler(ctxFor(PREVIEW, body({ language: "en" })), deps());
    const proposalId = (previewRes.body as { preview: { proposalId: string } }).preview.proposalId;
    await approveHandler(ctxFor(APPROVE, body({ proposalId })), deps());

    await applyHandler(
      { ...ctxFor(APPLY, body({ proposalId })), correlationId: "corr-pr-description-apply-1" },
      deps(),
    );

    const applyOps = events.filter((event) => event.op.startsWith("pr-description.apply."));
    expect(applyOps.map((event) => event.op)).toEqual([
      "pr-description.apply.started",
      "pr-description.apply.succeeded",
    ]);
    for (const event of applyOps) {
      expect(event.correlationId).toBe("corr-pr-description-apply-1");
    }
    expect(JSON.stringify(events)).not.toContain("Human template");
    expect(JSON.stringify(events)).not.toContain("Closes #42");
    const startedPersisted = expectActivityLogProof(
      "pr-description.apply.started.emitted-line",
      formatActivityLogProofLine(applyOps[0] ?? {}),
    );
    expect(startedPersisted).toMatchObject({ hasProposalId: true });
    const succeededPersisted = expectActivityLogProof(
      "pr-description.apply.succeeded.emitted-line",
      formatActivityLogProofLine(applyOps[1] ?? {}),
    );
    expect(succeededPersisted).toMatchObject({ op: "pr-description.apply.succeeded" });
  });

  it("emits started then blocked when the approval was never issued", async () => {
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };
    const previewHandler = createHandlePrDescriptionPreview(optionsWithFixtureService());
    const applyHandler = createHandlePrDescriptionApply(optionsWithFixtureService({ activityLog }));

    const previewRes = await previewHandler(ctxFor(PREVIEW, body({ language: "en" })), deps());
    const proposalId = (previewRes.body as { preview: { proposalId: string } }).preview.proposalId;

    await applyHandler(ctxFor(APPLY, body({ proposalId })), deps());

    const applyEvents = events.filter((event) => event.op.startsWith("pr-description.apply."));
    expect(applyEvents.map((event) => event.op)).toEqual([
      "pr-description.apply.started",
      "pr-description.apply.blocked",
    ]);
    const blocked = applyEvents.find((event) => event.op === "pr-description.apply.blocked");
    const persisted = expectActivityLogProof(
      "pr-description.apply.blocked.emitted-line",
      formatActivityLogProofLine(blocked ?? {}),
    );
    expect(persisted).toMatchObject({ reason: "approval-invalid" });
  });

  // #3399 (epic #3384 correction 4): the model-egress denial is a security decision — it must
  // surface on the activity log exactly like every other Git delivery authority denial, body-free.
  it("emits a body-free, correlated denial when the description authority is revoked between the pull-request admission and model egress", async () => {
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };
    const scope: GitDeliveryDescriptionAuthorityScope = {
      remoteDigest: "d".repeat(64),
      pr: { ownerAndRepo: "owner/repo", prNumber: 123 },
      snapshotDigest: "f".repeat(64),
    };
    const active: ActiveGitDeliveryDescriptionAuthority = {
      scope,
      effectiveMode: "supervised-coding",
      expiresAt: "2999-01-01T00:00:00.000Z",
    };
    // `prepare()`'s pull-request admission calls `current()` first and still finds a live grant;
    // model egress is admitted by a SECOND, later call to the SAME port — this simulates the
    // authority having been revoked/expired in between, exactly the window `stillAuthorized()`
    // exists to re-check.
    let calls = 0;
    const port: GitDeliveryDescriptionAuthorityPort = {
      current: () => (calls++ === 0 ? active : undefined),
    };
    const previewHandler = createHandlePrDescriptionPreview(
      optionsWithFixtureService({ activityLog }),
    );

    const res = await previewHandler(
      {
        ...ctxFor(PREVIEW, body({ language: "en", snapshotDigest: scope.snapshotDigest })),
        correlationId: "corr-model-egress-1",
      },
      deps({ gitDeliveryAuthority: undefined, gitDeliveryDescriptionAuthority: port }),
    );

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_PR_DESCRIPTION_MODEL_EGRESS_DENIED" },
    });
    const denial = events.find((event) => event.op === "pr-description.model-egress.denied");
    expect(denial).toBeDefined();
    expect(denial?.correlationId).toBe("corr-model-egress-1");
    expect(denial?.errorKind).toBe("permission-denied");
    expect(JSON.stringify(events)).not.toContain("owner/repo");
    const persisted = expectActivityLogProof(
      "pr-description.model-egress.denied.emitted-line",
      formatActivityLogProofLine(denial ?? {}),
    );
    expect(persisted).toMatchObject({ op: "pr-description.model-egress.denied" });
  });
});

// `PrDescriptionApplicationService.executeApproved` settles to "observed" or "blocked" only (its type
// says so), so `pr-description.apply.failed` marks the one remaining failure path: an apply whose
// promise rejects instead of settling. The route closes the lifecycle with that line and rethrows, so
// the top-level catch still answers with the opaque 500 while the timeline never ends at "started".
// Driven through the documented `serviceFactory` seam with a service whose apply rejects.
describe("pr-description routes — an apply that rejects is logged as failed and rethrown (#3399)", () => {
  it("writes pr-description.apply.failed and lets the rejection reach the top-level catch", async () => {
    const held = await fixture.service.preview({ language: "en" });
    if (held.outcome !== "preview") throw new Error("missing actual preview");
    const { preview } = held;
    const rejectingService: PrDescriptionApplicationService = {
      preview: () => Promise.resolve({ outcome: "preview", preview }),
      previewArtifact: () => Promise.resolve({ outcome: "preview", preview }),
      holdDraftArtifact: () => undefined,
      reviewDraft: () => undefined,
      hasHeldApplication: () => false,
      review: () => undefined,
      issueApproval: () => undefined,
      matchesApproval: () => false,
      consumeApproval: () => ({}),
      executeApproved: () => Promise.reject(new Error("forced apply rejection")),
      reconcile: () => Promise.resolve({ outcome: "preview", preview }),
      invalidate: (): void => undefined,
    };
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };
    const applyHandler = createHandlePrDescriptionApply({
      execution: { activityLog },
      serviceFactory: () => rejectingService,
    });

    await expect(
      applyHandler(
        {
          ...ctxFor(APPLY, body({ proposalId: preview.proposalId })),
          correlationId: "corr-pr-description-apply-failed",
        },
        deps(),
      ),
    ).rejects.toThrow("forced apply rejection");

    const applyEvents = events.filter((event) => event.op.startsWith("pr-description.apply."));
    expect(applyEvents.map((event) => event.op)).toEqual([
      "pr-description.apply.started",
      "pr-description.apply.failed",
    ]);
    const failed = applyEvents.find((event) => event.op === "pr-description.apply.failed");
    expect(failed?.correlationId).toBe("corr-pr-description-apply-failed");
    expect(failed?.level).toBe("warn");
    expect(failed?.errorKind).toBe("internal");
    const persisted = expectActivityLogProof(
      "pr-description.apply.failed.emitted-line",
      formatActivityLogProofLine(failed ?? {}),
    );
    expect(persisted).toMatchObject({ op: "pr-description.apply.failed" });
  });
});

// Owner audit of PR #3394, finding b3-13: the source file embedded two raw NUL bytes in the
// `cacheKey` template literal, which makes `grep`/`rg` (without `-a`) and `file` treat it as
// binary data instead of TypeScript — several audit agents' own symbol searches against this file
// silently returned nothing. This pins the source file's own byte content, not just the cache
// key's runtime behavior, so a future NUL-separated join can never reintroduce the same blind spot.
describe("pr-description routes — source file stays text, never binary (#3394 finding b3-13)", () => {
  it("contains no raw NUL byte anywhere in prDescriptionRoutes.ts", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, "prDescriptionRoutes.ts"));
    expect(source.includes(0)).toBe(false);
  });
});

// #3390: the Issue handoff's journey refresh re-observes an aged applied description through this
// helper -- the SAME reader admission and cached service the status route uses, never a second
// reader path. Proven at the helper because the journey route's own regression
// (journeyRoutes.test.ts) exercises it end to end over a seeded delivery.
describe("pr-description reader reconciliation for the journey refresh (#3390)", () => {
  async function appliedThroughFixture(): Promise<void> {
    const preview = await fixture.service.preview({ language: "en" });
    if (preview.outcome !== "preview") throw new Error("fixture preview failed");
    fixture.service.issueApproval(preview.preview.proposalId);
    const lease = fixture.service.consumeApproval(preview.preview.proposalId);
    if (lease === undefined) throw new Error("fixture approval lease missing");
    const applied = await fixture.service.executeApproved(preview.preview.proposalId, lease);
    if (applied.outcome !== "observed") throw new Error("fixture apply failed");
  }
  function workspace(): NonNullable<ReturnType<typeof resolveProjectWorkspace>> {
    const resolved = resolveProjectWorkspace(deps(), projectId);
    if (resolved === undefined) throw new Error("fixture project must resolve");
    return resolved;
  }
  function grantReader(): void {
    const repositoryId = githubIssueReaderRepositoryId(projectId);
    if (repositoryId === undefined) throw new Error("fixture project must resolve a repository id");
    store.updateGitHubIssueReaderAuthorization(repositoryId, true, 0);
  }
  const target = {
    ownerAndRepo: "owner/repo",
    remoteDigest: OWNER_REPO_DIGEST,
    prNumber: 123,
  };

  it("re-observes the applied description under the reader grant, with no run and no authority", async () => {
    await appliedThroughFixture();
    grantReader();
    const status = await reconcileDescriptionStatusAsReader(
      deps({ gitDeliveryAuthority: undefined }),
      workspace(),
      target,
      "corr-journey-1",
      optionsWithFixtureService(),
    );
    expect(status).toMatchObject({ state: "current", reason: "reconciled", effect: "reconciled" });
  });

  it("returns nothing without the reader grant, whatever authority is active", async () => {
    await appliedThroughFixture();
    expect(
      await reconcileDescriptionStatusAsReader(
        deps(),
        workspace(),
        target,
        "corr-journey-2",
        optionsWithFixtureService(),
      ),
    ).toBeNull();
  });

  it("returns nothing when the reconciliation itself is refused, never a fabricated status", async () => {
    await appliedThroughFixture();
    grantReader();
    fixture.persistence = false;
    expect(
      await reconcileDescriptionStatusAsReader(
        deps({ gitDeliveryAuthority: undefined }),
        workspace(),
        target,
        "corr-journey-3",
        optionsWithFixtureService(),
      ),
    ).toBeNull();
  });
});
