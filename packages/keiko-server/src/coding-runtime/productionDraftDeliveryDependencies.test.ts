import { createGitHubPullProvider } from "../gitDelivery/githubPullProvider.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-contracts";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { createNodeEvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  createNodeGitWorktreeAdapter,
  createNodeGitPublishAdapter,
  createGitPullRequestAdapter,
  gitCommitMessageDigest,
  readGitIndexTreeDigest,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type {
  GitPublishExecResult,
  GitPullRequestInspectionAdapter,
} from "@oscharko-dev/keiko-tools";
import { resolveGitHubIssue } from "../coding-context/githubIssueResolution.js";
import { plantDirectoryRedirect } from "../../../../tests/support/symlink-fixture.js";
import { resolvedLinkedIssueNumbers } from "../coding-context/codingRuntimeIssueIntake.js";
import { githubIssueReaderRepositoryId } from "../coding-context/githubIssueReaderAuthorization.js";
import type {
  DraftDeliveryDependencies,
  DraftDeliveryRunContext,
  IssueBoundDraftDeliveryRunContext,
} from "../gitDelivery/draftDeliveryTypes.js";
import { DraftDeliveryController } from "../gitDelivery/draftDeliveryService.js";
import { foreignOriginDigest } from "../gitDelivery/verifiedRepositoryIdentity.js";
import { resolveProjectWorkspace } from "../gitDelivery/execution.js";
import { createGitHubConnectionRuntime } from "../github/wiring.js";
import { connectedGitHubServer } from "../github/connectedServer.test-support.js";
import { githubComOrigin, githubOriginDigest } from "../github/repositoryOrigin.js";
import { createGitHubPodRuntime } from "../github/podRuntime.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { createInMemoryUiStore } from "../store/index.js";
import { runMigrations } from "../store/schema.js";
import { buildActiveWorkspacePointerStoreOverDatabase } from "../task-workspace/active-store.js";
import { createWorkspaceLifecycleService } from "../task-workspace/lifecycle.js";
import { createWorkspaceMutexRegistry } from "../task-workspace/mutex.js";
import { createWorkspaceProvisioningService } from "../task-workspace/provisioning.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "../task-workspace/store.js";
import { createCodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import {
  createProductionDraftDeliveryDependencies,
  createProductionJourneyCiReader,
  createProductionJourneyReader,
  type DraftDeliveryCompositionDeps,
} from "./productionDraftDeliveryDependencies.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>();
  return {
    ...actual,
    createNodeGitPublishAdapter: vi.fn(actual.createNodeGitPublishAdapter),
    createGitPullRequestAdapter: vi.fn(actual.createGitPullRequestAdapter),
  };
});

vi.mock("../coding-context/codingRuntimeIssueIntake.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../coding-context/codingRuntimeIssueIntake.js")>();
  return {
    ...actual,
    resolvedLinkedIssueNumbers: vi.fn(actual.resolvedLinkedIssueNumbers),
  };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const digest = "a".repeat(64);
const at = "2026-09-05T00:00:00.000Z";
function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();
}
function repository(): { scratch: string; root: string } {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "keiko-draft-deps-")));
  cleanups.push(() => {
    rmSync(scratch, { recursive: true, force: true });
  });
  const root = join(scratch, "repository");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Keiko Fixture");
  git(root, "config", "user.email", "fixture@keiko.example");
  git(root, "config", "commit.gpgsign", "false");
  writeFileSync(join(root, "code.txt"), "initial\n");
  git(root, "add", "code.txt");
  git(root, "commit", "-qm", "initial");
  git(root, "remote", "add", "origin", "https://github.com/owner/repo.git");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  return { scratch, root };
}
interface FixtureServices {
  db: DatabaseSync;
  env: NodeJS.ProcessEnv;
  evidenceStore: ReturnType<typeof createNodeEvidenceStore>;
  managedRoot: string;
  provisioning: ReturnType<typeof createWorkspaceProvisioningService>;
  lifecycle: ReturnType<typeof createWorkspaceLifecycleService>;
}
function services(scratch: string): FixtureServices {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  cleanups.push(() => {
    db.close();
  });
  const env = { PATH: process.env.PATH ?? "", HOME: scratch, XDG_CONFIG_HOME: scratch };
  const common = {
    store: buildWorkspaceInstanceStoreOverDatabase(db),
    activePointerStore: buildActiveWorkspacePointerStoreOverDatabase(db),
    evidenceStore: createNodeEvidenceStore(join(scratch, "evidence")),
    managedRoot: join(scratch, "task-workspaces"),
    createAdapter: (workspace: WorkspaceInfo): ReturnType<typeof createNodeGitWorktreeAdapter> =>
      createNodeGitWorktreeAdapter({ workspace, processEnv: env }),
    redactString: (value: string): string => value,
    now: Date.now,
    newId: (() => {
      let id = 0;
      return (): string => `fixture-${String(id++)}`;
    })(),
    mutex: createWorkspaceMutexRegistry(),
  };
  const provisioning = createWorkspaceProvisioningService(common);
  const lifecycle = createWorkspaceLifecycleService({ ...common, provisioning });
  return {
    db,
    env,
    evidenceStore: common.evidenceStore,
    managedRoot: common.managedRoot,
    provisioning,
    lifecycle,
  };
}
interface Fixture {
  scratch: string;
  root: string;
  service: FixtureServices;
  store: ReturnType<typeof createInMemoryUiStore>;
  object: {
    id: string;
    nodeId: string;
    state: string;
    isPullRequest: boolean;
    title: string;
    body: string;
    comments: number;
    url: string;
  };
  readJson: Mock<(argv: readonly string[]) => Promise<unknown>>;
  events: ServerLogEvent[];
  deps: DraftDeliveryCompositionDeps;
  snapshots: ReturnType<typeof createCodingRuntimeSnapshotStore>;
  context: IssueBoundDraftDeliveryRunContext;
  /** The same checkout and task, for a run that has no accepted issue (ADR-0085 D1b). */
  branchContext: DraftDeliveryRunContext;
  abort: AbortController;
  stillAuthorized: Mock<() => boolean>;
  factory: DraftDeliveryDependencies & {
    resolveRelatedIssues: NonNullable<DraftDeliveryDependencies["resolveRelatedIssues"]>;
  };
}
interface FixtureOptions {
  /** Stores the run with no accepted issue, as an issue-free run is (ADR-0085 D1b). */
  readonly issueFree?: boolean;
}

const WORKBENCH_REPOSITORY = { id: 21, owner: "owner", name: "repo" };
const WORKBENCH_POD: GitHubPodView = {
  id: "11111111-1111-4111-8111-111111111111",
  displayName: "Workbench fixture",
  connection: { id: "workbench-fixture", generation: 1 },
  connectionCurrent: true,
  revision: 1,
  generation: 1,
  repositories: [],
  defaultRepositoryId: WORKBENCH_REPOSITORY.id,
  templateSource: { kind: "repository" },
};

function workbenchGitHubFixture(f: Fixture): {
  readonly githubConnections: ReturnType<typeof createGitHubConnectionRuntime>;
  readonly githubPods: ReturnType<typeof createGitHubPodRuntime>;
  readonly serverPrincipal: () => string;
} {
  const configPath = join(f.scratch, "github-config.json");
  const githubConnections = createGitHubConnectionRuntime({
    configPath,
    env: { ...f.service.env, KEIKO_OS_KEYCHAIN: "off" },
    activityLog: f.deps.activityLog ?? { write: (): void => undefined },
    egress: () => undefined,
  });
  return {
    githubConnections,
    serverPrincipal: () => "workbench-principal",
    githubPods: {
      ...createGitHubPodRuntime({ configPath, connections: githubConnections }),
      list: () => [WORKBENCH_POD],
      isCurrent: () => true,
      resolve: () => ({
        pod: WORKBENCH_POD,
        binding: {
          endpoints: {
            deployment: "github-com",
            webUrl: "https://github.com",
            restUrl: "https://api.github.com",
            graphqlUrl: "https://api.github.com/graphql",
          },
          scope: createGitHubRepositoryScope(
            [WORKBENCH_REPOSITORY],
            WORKBENCH_REPOSITORY.id,
            WORKBENCH_POD.generation,
          ),
          accountId: 7,
        },
      }),
    },
  };
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const { scratch, root } = repository();
  const service = services(scratch);
  const store = createInMemoryUiStore();
  cleanups.push(() => {
    store.close();
  });
  store.createProject(root, "fixture");
  const repositoryId = githubIssueReaderRepositoryId(root);
  if (repositoryId === undefined) throw new Error("Fixture repository required");
  store.updateGitHubIssueReaderAuthorization(repositoryId, true, 0);
  const object = {
    id: "123",
    nodeId: "I_fixture42",
    state: "open",
    isPullRequest: false,
    title: "Private issue title",
    body: "Private issue body",
    comments: 0,
    url: "https://github.com/owner/repo/issues/42",
  };
  const readJson = vi.fn((argv: readonly string[]): Promise<unknown> =>
    Promise.resolve(argv[1]?.includes("comments?") ? [] : object),
  );
  const events: ServerLogEvent[] = [];
  const deps: DraftDeliveryCompositionDeps = {
    store,
    env: service.env,
    evidenceStore: service.evidenceStore,
    redactor: (value): unknown => value,
    managedTaskWorkspaceRoot: service.managedRoot,
    workspaceProvisioning: service.provisioning,
    workspaceLifecycle: service.lifecycle,
    codingContextGitHubPort: { readJson },
    githubPods: undefined,
    serverPrincipal: undefined,
    activityLog: {
      write: (event): void => {
        events.push(event);
      },
    },
  };
  const accepted = await resolveGitHubIssue(deps, {
    repositoryRoot: root,
    issueRef: "#42",
    correlationId: "accept-42",
  });
  if (!accepted.ok) throw new Error(`Fixture issue failed: ${accepted.failure}`);
  const { instance } = await service.provisioning.provision({
    repositoryRequestPath: root,
    taskId: "task-42",
    baseBranch: "main",
    requestedBy: "fixture",
  });
  await service.lifecycle.setActive({
    workspaceId: instance.workspaceId,
    requestedBy: "fixture",
    acquireLock: false,
  });
  const workspace = resolveProjectWorkspace(deps, instance.managedWorktreePath);
  if (workspace === undefined) throw new Error("Fixture managed workspace required");
  const snapshots = createCodingRuntimeSnapshotStore(service.db);
  snapshots.create({
    schemaVersion: "1",
    runId: "run-42",
    state: "running",
    revision: 0,
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: at,
    updatedAt: at,
    taskDigest: digest,
    workspaceDigest: digest,
    operatorDigest: digest,
    authorityDigest: digest,
    bindingDigest: digest,
    provenanceDigest: digest,
    patchByteCount: 0,
    modelRequestCount: 0,
    ...(options.issueFree === true ? {} : { issueBinding: accepted.binding }),
  });
  const abort = new AbortController();
  const stillAuthorized = vi.fn((): boolean => true);
  const context: IssueBoundDraftDeliveryRunContext = {
    runId: "run-42",
    taskId: instance.taskId,
    workspaceId: instance.workspaceId,
    envelopeDigest: digest,
    runtimeAuthorityDigest: digest,
    workspaceDigest: digest,
    repositoryDigest: accepted.binding.remoteDigest,
    workspace,
    baseRef: instance.baseBranch,
    headRef: instance.taskBranch,
    correlationId: "delivery-42",
    issueBinding: accepted.binding,
    issueBindingDigest: accepted.binding.bindingDigest,
    signal: abort.signal,
    stillAuthorized,
    buffersClean: (): boolean => true,
  };
  const { issueBinding: _issue, issueBindingDigest: _digest, ...shared } = context;
  const branchContext: DraftDeliveryRunContext = {
    ...shared,
    repositoryKind: "github-origin",
  };
  const factory = createProductionDraftDeliveryDependencies(deps, snapshots);
  if (factory === undefined) throw new Error("Fixture production factory required");
  const { resolveRelatedIssues } = factory;
  if (resolveRelatedIssues === undefined) throw new Error("Fixture resolveRelatedIssues required");
  events.length = 0;
  readJson.mockClear();
  return {
    scratch,
    root,
    service,
    store,
    object,
    readJson,
    events,
    deps,
    snapshots,
    context,
    branchContext,
    abort,
    stillAuthorized,
    factory: { ...factory, resolveRelatedIssues },
  };
}

describe("production draft delivery dependencies", () => {
  it("requires durable snapshots and the active-workspace owner", async () => {
    const f = await fixture();
    expect(createProductionDraftDeliveryDependencies(f.deps, undefined)).toBeUndefined();
    expect(
      createProductionDraftDeliveryDependencies(
        { ...f.deps, workspaceLifecycle: undefined },
        f.snapshots,
      ),
    ).toBeUndefined();
  });

  it("routes an accepted Workbench checkout PR read through its scoped connection", async () => {
    const f = await fixture();
    const github = workbenchGitHubFixture(f);
    const factory = createProductionDraftDeliveryDependencies(
      { ...f.deps, ...github },
      f.snapshots,
    );
    const adapter = factory?.inspectionAdapter(f.context);
    const sha = git(f.root, "rev-parse", "HEAD");
    const request = vi.spyOn(github.githubConnections, "request").mockResolvedValue({
      kind: "response",
      status: 200,
      headers: new Headers(),
      body: { ref: `refs/heads/${f.context.headRef}`, object: { sha, type: "commit" } },
    });
    try {
      expect(adapter).toBeDefined();
      await expect(
        adapter?.readBranchHead({ ownerAndRepo: "owner/repo", headBranchName: f.context.headRef }),
      ).resolves.toEqual({ ok: true, value: sha });
      expect(request.mock.calls[0]?.[0]).toEqual(WORKBENCH_POD.connection);
      expect(request.mock.calls[0]?.[1]).toMatchObject({
        path: `/repositories/21/git/ref/heads/${f.context.headRef}`,
      });
      expect(f.readJson).not.toHaveBeenCalled();
    } finally {
      request.mockRestore();
    }
  });
  it("resolves the original checkout's accepted issue and records body-free target evidence", async () => {
    const f = await fixture();
    expect(
      f.store.readGitHubIssueReaderAuthorization(
        githubIssueReaderRepositoryId(f.context.workspace.root) ?? "missing",
      ),
    ).toBeUndefined();
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: true,
      origin: githubComOrigin("owner/repo"),
    });
    expect(f.readJson).toHaveBeenCalledTimes(2);
    expect(f.factory.snapshots).toBe(f.snapshots);
    expect(f.factory.mutationDeps).toBe(f.deps);
    expect(f.factory.execution?.processEnv).toBe(f.deps.env);
    expect(f.events.at(-1)).toMatchObject({
      op: "git.draft-target.resolved",
      correlationId: "delivery-42",
      extra: {
        state: "ready",
        reason: "completed",
        issueBindingDigest: f.context.issueBinding.bindingDigest,
      },
    });
    const resolvedEvent = f.events.at(-1);
    if (resolvedEvent === undefined) throw new Error("expected a target-resolved event");
    const persistedResolved = expectActivityLogProof(
      "git.draft-target.resolved.emitted-line",
      formatActivityLogProofLine(resolvedEvent),
    );
    expect(persistedResolved).toMatchObject({
      state: "ready",
      reason: "completed",
      issueBindingDigest: f.context.issueBinding.bindingDigest,
    });
    for (const secret of [
      f.root,
      f.context.workspace.root,
      f.object.title,
      f.object.body,
      f.object.url,
    ])
      expect(JSON.stringify(f.events)).not.toContain(secret);
  });
  it.each([
    "taskId",
    "workspaceId",
    "runId",
    "workspaceDigest",
    "runtimeAuthorityDigest",
    "repositoryDigest",
    "baseRef",
    "headRef",
    "issueBindingDigest",
  ] as const)("refuses changed trusted %s before provider reads", async (key) => {
    const f = await fixture();
    expect(await f.factory.resolveTarget({ ...f.context, [key]: "changed" })).toEqual({
      ok: false,
      reason: "authority-denied",
    });
    expect(f.readJson).not.toHaveBeenCalled();
  });
  it.each([
    { state: "closed" },
    { nodeId: "I_transferred" },
    { body: "Changed revision" },
    { comments: 1 },
    { isPullRequest: true },
  ] as const)("refuses fresh provider issue drift %j", async (change) => {
    const f = await fixture();
    Object.assign(f.object, change);
    expect(await f.factory.resolveTarget(f.context)).toEqual({ ok: false, reason: "issue-drift" });
  });
  it("refuses transferred provenance and a changed default base", async () => {
    const f = await fixture();
    f.object.url = "https://github.com/foreign/repo/issues/42";
    expect(await f.factory.resolveTarget(f.context)).toEqual({ ok: false, reason: "remote-drift" });
    f.object.url = "https://github.com/owner/repo/issues/42";
    git(f.root, "update-ref", "refs/remotes/origin/trunk", "HEAD");
    git(f.root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    expect(await f.factory.resolveTarget(f.context)).toEqual({ ok: false, reason: "issue-drift" });
  });
  it.each(["https://github.com/foreign/repo.git", "https://evil.example/owner/repo.git"])(
    "refuses effective push redirection to %s",
    async (url) => {
      const f = await fixture();
      git(f.root, "config", "remote.origin.pushurl", url);
      expect(await f.factory.resolveTarget(f.context)).toEqual({
        ok: false,
        reason: "remote-drift",
      });
      expect(f.readJson).not.toHaveBeenCalled();
    },
  );
  it.each([
    "https://user@github.com/owner/repo.git",
    "https://github.com:443/owner/repo.git",
    "ssh://other@github.com/owner/repo.git",
    "ssh://git@github.com:22/owner/repo.git",
    "git://github.com/owner/repo.git",
  ])("refuses unsupported push transport %s", async (url) => {
    const f = await fixture();
    git(f.root, "config", "remote.origin.pushurl", url);
    expect(await f.factory.resolveTarget(f.context)).toEqual({ ok: false, reason: "remote-drift" });
  });
  it("cannot create a publish adapter without a fresh target proof for this exact effect context", async () => {
    const f = await fixture();
    expect(() =>
      f.factory.publishSeams(f.context).publishAdapterFactory?.(f.context.workspace),
    ).toThrow("authority-denied");
  });
  it.each([
    "https://github.com/owner/repo",
    "git@github.com:owner/repo",
    "ssh://git@github.com/owner/repo",
  ])("pins the selected supported transport %s only after a complete check", async (url) => {
    const f = await fixture();
    git(f.root, "config", "remote.origin.pushurl", url);
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: true,
      origin: githubComOrigin("owner/repo"),
    });
    f.factory.publishSeams(f.context).publishAdapterFactory?.(f.context.workspace);
    expect(vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0].verifiedRemoteUrl).toBe(
      `${url}.git`,
    );
    expect(() =>
      f.factory.publishSeams({ ...f.context }).publishAdapterFactory?.(f.context.workspace),
    ).toThrow("authority-denied");
    f.object.body = "Changed accepted content";
    expect(await f.factory.resolveTarget(f.context)).toEqual({ ok: false, reason: "issue-drift" });
    expect(() =>
      f.factory.publishSeams(f.context).publishAdapterFactory?.(f.context.workspace),
    ).toThrow("authority-denied");
  });
  it("rejects duplicate effective push URLs even when both name the accepted repository", async () => {
    const f = await fixture();
    for (let n = 0; n < 2; n += 1)
      git(f.root, "config", "--add", "remote.origin.pushurl", "https://github.com/owner/repo.git");
    expect(await f.factory.resolveTarget(f.context)).toEqual({ ok: false, reason: "remote-drift" });
  });
  it("observes user pushInsteadOf redirects through the actual push reader", async () => {
    const f = await fixture();
    writeFileSync(
      join(f.scratch, ".gitconfig"),
      '[url "https://github.com/foreign/"]\n  pushInsteadOf = https://github.com/owner/\n',
    );
    expect(await f.factory.resolveTarget(f.context)).toEqual({ ok: false, reason: "remote-drift" });
  });
  it("refuses a push destination changed during the upstream issue read", async () => {
    const f = await fixture();
    f.readJson.mockImplementation((argv) => {
      git(f.root, "config", "remote.origin.pushurl", "https://github.com/foreign/repo.git");
      return Promise.resolve(argv[1]?.includes("comments?") ? [] : f.object);
    });
    expect(await f.factory.resolveTarget(f.context)).toEqual({ ok: false, reason: "remote-drift" });
  });
  it.each(["cancelled", "failed", "succeeded", "stopping", "taken-over"] as const)(
    "refuses terminal or terminating runtime state %s",
    async (state) => {
      const f = await fixture();
      f.snapshots.transition(f.context.runId, { state, revision: 1, updatedAt: at });
      expect(await f.factory.resolveTarget(f.context)).toEqual({
        ok: false,
        reason: "authority-denied",
      });
      expect(f.readJson).not.toHaveBeenCalled();
    },
  );
  it.each(["remote-drift", "approval-invalid"] as const)(
    "names %s, not withdrawn authority, for a target its dispatch context holds back",
    async (cause) => {
      const f = await fixture();
      const context = {
        ...f.context,
        stillAuthorized: (): boolean => false,
        heldBackBy: (): typeof cause => cause,
      };

      expect(await f.factory.resolveTarget(context)).toEqual({
        ok: false,
        reason: "authority-denied",
      });
      expect(f.events.at(-1)).toMatchObject({
        op: "git.draft-target.resolved",
        errorKind: "conflict",
        extra: { state: "blocked", reason: cause },
      });
    },
  );
  it("classifies an upstream outage separately from an issue change", async () => {
    const f = await fixture();
    f.readJson.mockRejectedValue(new Error("private provider error"));
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: false,
      reason: "provider-failed",
    });
    expect(f.events.at(-1)).toMatchObject({
      op: "git.draft-target.resolved",
      correlationId: "delivery-42",
      extra: { state: "blocked", reason: "provider-failed" },
    });
    expect(JSON.stringify(f.events)).not.toContain("private provider error");
  });
  it("rejects a frozen binding mutated without changing its accepted digest", async () => {
    const f = await fixture();
    const issueBinding = { ...f.context.issueBinding, contentRevisionDigest: "b".repeat(64) };
    expect(await f.factory.resolveTarget({ ...f.context, issueBinding })).toEqual({
      ok: false,
      reason: "authority-denied",
    });
    expect(f.readJson).not.toHaveBeenCalled();
  });
  it("retains the original checkout grant when that registered project uses a symlink alias", async () => {
    const f = await fixture();
    const alias = join(f.scratch, "registered-alias");
    // A junction on Windows (no symlink privilege), a directory symlink elsewhere.
    plantDirectoryRedirect(f.root, alias);
    f.store.deleteProject(f.root);
    f.store.createProject(alias, "alias");
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: true,
      origin: githubComOrigin("owner/repo"),
    });
  });
  it("rejects a checkout removed from the registry", async () => {
    const f = await fixture();
    f.store.deleteProject(f.root);
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: false,
      reason: "authority-denied",
    });
    expect(f.readJson).not.toHaveBeenCalled();
  });
  it("records a classified run-workspace proof failure without exposing its text", async () => {
    const f = await fixture();
    Object.assign(f.service.lifecycle, {
      getBoundWorkspace: (): never => {
        throw new Error("private path /private/repository");
      },
    });
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: false,
      reason: "authority-denied",
    });
    expect(f.events.at(-1)).toMatchObject({
      op: "git.draft-target.resolved",
      errorKind: "internal",
      correlationId: "delivery-42",
    });
    expect(JSON.stringify(f.events)).not.toContain("private path");
  });
  it("rechecks a revoked grant after asynchronous issue resolution", async () => {
    const f = await fixture();
    f.readJson.mockImplementation((argv) => {
      f.store.updateGitHubIssueReaderAuthorization(f.context.issueBinding.repositoryId, false, 0);
      return Promise.resolve(argv[1]?.includes("comments?") ? [] : f.object);
    });
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: false,
      reason: "authority-denied",
    });
  });
  it("rechecks a workspace switch during asynchronous issue resolution", async () => {
    const f = await fixture();
    f.readJson.mockImplementation(async (argv) => {
      await f.service.lifecycle.pause({
        workspaceId: f.context.workspaceId,
        requestedBy: "fixture",
      });
      return Promise.resolve(argv[1]?.includes("comments?") ? [] : f.object);
    });
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: false,
      reason: "authority-denied",
    });
  });
  it("refuses missing registration, revocation, and cancellation before reading", async () => {
    const f = await fixture();
    f.stillAuthorized.mockReturnValue(false);
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: false,
      reason: "authority-denied",
    });
    f.stillAuthorized.mockReturnValue(true);
    f.abort.abort();
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: false,
      reason: "authority-denied",
    });
    expect(f.readJson).not.toHaveBeenCalled();
  });
  it("keeps explicit adapter factories bound to the accepted workspace and live authority", async () => {
    const f = await fixture();
    expect(await f.factory.resolveTarget(f.context)).toEqual({
      ok: true,
      origin: githubComOrigin("owner/repo"),
    });
    f.readJson.mockClear();
    const push = f.factory.publishSeams(f.context);
    const pr = f.factory.pullRequestSeams(f.context);
    expect(push.policyPacks).toBeUndefined();
    expect(pr.policyPacks).toBeUndefined();
    expect(typeof f.factory.inspectionAdapter(f.context)?.readPullRequest).toBe("function");
    expect(typeof push.publishAdapterFactory?.(f.context.workspace).publish).toBe("function");
    expect(typeof pr.prAdapterFactory?.(f.context.workspace).createPullRequest).toBe("function");
    expect(() => push.publishAdapterFactory?.({ ...f.context.workspace, root: f.root })).toThrow(
      "authority-denied",
    );
    expect(() =>
      pr.prAdapterFactory?.({ ...f.context.workspace, ignoreLines: ["hostile"] }),
    ).toThrow("authority-denied");
    const publishArgs = requireFixtureAdapterDeps(
      vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0],
    );
    const prArgs = requireFixtureAdapterDeps(
      vi.mocked(createGitPullRequestAdapter).mock.calls.at(-1)?.[0],
    );
    const providerOptions = requireFixtureAdapterDeps(
      vi.mocked(createGitHubPullProvider).mock.calls.at(-1)?.[1],
    );
    expect(publishArgs.verifiedRemoteUrl).toBe("https://github.com/owner/repo.git");
    expect(providerOptions.repositoryDigest).toBe(f.context.issueBinding.remoteDigest);
    for (const args of [
      publishArgs,
      {
        ...prArgs,
        workspace: providerOptions.workspace,
        onTerminated: providerOptions.onTerminated,
      },
    ]) {
      expect(args.workspace).toBe(f.context.workspace);
      expect(args.processEnv).toBe(f.deps.env);
      expect(args.signal).toBe(f.abort.signal);
      expect(typeof args.onTerminated).toBe("function");
    }
    expect(f.readJson).not.toHaveBeenCalled();
  });
  it("correlates immutable push preparation failures through the existing body-free activity port", async () => {
    const f = await fixture();
    expect((await f.factory.resolveTarget(f.context)).ok).toBe(true);
    f.factory.publishSeams(f.context).publishAdapterFactory?.(f.context.workspace);
    const args = vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0];
    args?.onPreparationFailure?.(
      new Error("private push failure /private/repository https://secret.example/token"),
    );
    expect(f.events.at(-1)).toMatchObject({
      op: "git.draft-push.preparation",
      correlationId: "delivery-42",
      level: "warn",
      errorKind: "internal",
      extra: { runId: "run-42", state: "failed" },
    });
    const preparationEvent = f.events.at(-1);
    if (preparationEvent === undefined) throw new Error("expected a push-preparation event");
    const persistedPreparation = expectActivityLogProof(
      "git.draft-push.preparation.emitted-line",
      formatActivityLogProofLine(preparationEvent),
    );
    expect(persistedPreparation).toMatchObject({ runId: "run-42", state: "failed" });
    expect(JSON.stringify(f.events)).not.toContain("private push failure");
    expect(JSON.stringify(f.events)).not.toContain("https://secret.example");
    args?.onPreparationFailure?.(new Error("git-publish-private-root-overlap"));
    expect(f.events.at(-1)?.extra?.reason).toBe("git-publish-private-root-overlap");
  });
  it("preserves liveness at the gateway and adapter's actual spawn boundary", async () => {
    const f = await fixture();
    expect((await f.factory.resolveTarget(f.context)).ok).toBe(true);
    f.readJson.mockClear();
    const push = f.factory.publishSeams(f.context);
    const pr = f.factory.pullRequestSeams(f.context);
    push.publishAdapterFactory?.(f.context.workspace);
    const publishArgs = vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0];
    expect(push.beforeRemoteDispatch?.()).toBe(true);
    expect(publishArgs?.beforeRemoteDispatch?.()).toBe(true);
    f.stillAuthorized.mockReturnValue(false);
    expect(push.beforeRemoteDispatch?.()).toBe(false);
    expect(publishArgs?.beforeRemoteDispatch?.()).toBe(false);
    expect(pr.beforeRemoteDispatch?.()).toBe(false);
    expect(f.factory.inspectionAdapter(f.context)).toBeUndefined();
    expect(() => push.publishAdapterFactory?.(f.context.workspace)).toThrow("authority-denied");
    expect(f.readJson).not.toHaveBeenCalled();
  });
});

describe("production journey reader (#3389 AC5/AC6)", () => {
  it("builds a read-only reader from the per-checkout grant alone, independent of any run", async () => {
    const f = await fixture();
    const repositoryId = githubIssueReaderRepositoryId(f.root);
    if (repositoryId === undefined) throw new Error("Fixture repository required");
    expect(
      createProductionJourneyReader(f.deps, {
        repositoryId,
        repositoryDigest: "a".repeat(64),
        correlationId: "journey-1",
      }),
    ).toBeDefined();
  });
  it("denies for an unregistered or never-granted repository id", async () => {
    const f = await fixture();
    expect(
      createProductionJourneyReader(f.deps, {
        repositoryId: "repo_0000000000000000",
        repositoryDigest: "a".repeat(64),
        correlationId: "journey-1",
      }),
    ).toBeUndefined();
  });
  it("denies once the per-checkout grant is revoked, without needing a live run or workspace", async () => {
    const f = await fixture();
    const repositoryId = githubIssueReaderRepositoryId(f.root);
    if (repositoryId === undefined) throw new Error("Fixture repository required");
    f.store.updateGitHubIssueReaderAuthorization(repositoryId, false, 1);
    expect(
      createProductionJourneyReader(f.deps, {
        repositoryId,
        repositoryDigest: "a".repeat(64),
        correlationId: "journey-1",
      }),
    ).toBeUndefined();
  });
  it("re-checks the grant per call rather than caching the answer the reader was built with", async () => {
    const f = await fixture();
    const repositoryId = githubIssueReaderRepositoryId(f.root);
    if (repositoryId === undefined) throw new Error("Fixture repository required");
    expect(
      createProductionJourneyReader(f.deps, {
        repositoryId,
        repositoryDigest: "a".repeat(64),
        correlationId: "journey-1",
      }),
    ).toBeDefined();
    f.store.updateGitHubIssueReaderAuthorization(repositoryId, false, 1);
    expect(
      createProductionJourneyReader(f.deps, {
        repositoryId,
        repositoryDigest: "a".repeat(64),
        correlationId: "journey-1",
      }),
    ).toBeUndefined();
  });
});

// The journey route's readiness resolution needs a run-independent CI read the same way it already
// needs a run-independent journey (lifecycle) read above -- so a refresh can renew CI facts after
// the originating coding run has settled and its own in-run CI observation has necessarily expired.
// `createProductionJourneyCiReader` mirrors `createProductionJourneyReader` exactly: same checkout
// resolution, same per-checkout read grant, no live run or workspace required.
describe("production journey CI reader (issue-to-PR handoff readiness renewal)", () => {
  it("builds a read-only CI reader from the per-checkout grant alone, independent of any run", async () => {
    const f = await fixture();
    const repositoryId = githubIssueReaderRepositoryId(f.root);
    if (repositoryId === undefined) throw new Error("Fixture repository required");
    expect(
      createProductionJourneyCiReader(f.deps, {
        repositoryId,
        repositoryDigest: "a".repeat(64),
        correlationId: "journey-ci-1",
      }),
    ).toBeDefined();
  });
  it("denies for an unregistered or never-granted repository id", async () => {
    const f = await fixture();
    expect(
      createProductionJourneyCiReader(f.deps, {
        repositoryId: "repo_0000000000000000",
        repositoryDigest: "a".repeat(64),
        correlationId: "journey-ci-1",
      }),
    ).toBeUndefined();
  });
  it("denies once the per-checkout grant is revoked, without needing a live run or workspace", async () => {
    const f = await fixture();
    const repositoryId = githubIssueReaderRepositoryId(f.root);
    if (repositoryId === undefined) throw new Error("Fixture repository required");
    f.store.updateGitHubIssueReaderAuthorization(repositoryId, false, 1);
    expect(
      createProductionJourneyCiReader(f.deps, {
        repositoryId,
        repositoryDigest: "a".repeat(64),
        correlationId: "journey-ci-1",
      }),
    ).toBeUndefined();
  });
});

describe("names the run's Jira issues for the pull request body (#4974)", () => {
  it("reads them from the run's coding history", async () => {
    const f = await fixture();
    const history = f.store.codingHistory;
    if (history === undefined) throw new Error("Fixture coding history required");
    const read = vi.spyOn(history, "jiraIssuesNamedAndRead").mockReturnValue(["SHOP-12"]);
    expect(f.factory.resolveJiraIssueKeys?.(f.context)).toEqual(["SHOP-12"]);
    expect(read).toHaveBeenCalledWith(f.context.runId);
  });
});

describe("resolves and logs related issues for the pull request body (#3452)", () => {
  it("returns unavailable and logs zero count when the checkout cannot be resolved", async () => {
    const f = await fixture();
    f.stillAuthorized.mockReturnValue(false);
    expect(await f.factory.resolveRelatedIssues(f.context)).toEqual([]);
    expect(f.events.at(-1)).toMatchObject({
      category: "process",
      op: "git.draft-related-issues",
      correlationId: "delivery-42",
    });
    expect(f.events.at(-1)?.extra).toEqual({
      completeness: "complete",
      loss: "none",
      runId: "run-42",
      state: "unavailable",
      count: 0,
    });
    expect(vi.mocked(resolvedLinkedIssueNumbers)).not.toHaveBeenCalled();
  });
  it("returns unavailable and logs zero count when the freshly re-read issue has drifted", async () => {
    const f = await fixture();
    f.object.body = "Changed accepted content";
    expect(await f.factory.resolveRelatedIssues(f.context)).toEqual([]);
    expect(f.events.at(-1)).toMatchObject({
      category: "process",
      op: "git.draft-related-issues",
      correlationId: "delivery-42",
    });
    expect(f.events.at(-1)?.extra).toEqual({
      completeness: "complete",
      loss: "none",
      runId: "run-42",
      state: "unavailable",
      count: 0,
    });
    expect(vi.mocked(resolvedLinkedIssueNumbers)).not.toHaveBeenCalled();
  });
  it("returns unavailable and logs the classified failure body-free when resolution throws", async () => {
    const f = await fixture();
    const failure = new Error("private failure detail");
    vi.mocked(resolvedLinkedIssueNumbers).mockRejectedValueOnce(failure);
    expect(await f.factory.resolveRelatedIssues(f.context)).toEqual([]);
    expect(f.events.at(-1)).toMatchObject({
      category: "process",
      op: "git.draft-related-issues",
      correlationId: "delivery-42",
      level: "warn",
      errorKind: "internal",
    });
    expect(f.events.at(-1)?.extra).toEqual({
      completeness: "complete",
      loss: "none",
      runId: "run-42",
      state: "unavailable",
      count: 0,
      frames: expect.any(Array) as unknown,
      causeChain: expect.any(Array) as unknown,
    });
    expect(JSON.stringify(f.events)).not.toContain("private failure detail");
  });
  it("returns and logs the resolved related issue numbers for the currently bound issue", async () => {
    const f = await fixture();
    vi.mocked(resolvedLinkedIssueNumbers).mockResolvedValueOnce([7, 9]);
    expect(await f.factory.resolveRelatedIssues(f.context)).toEqual([7, 9]);
    expect(vi.mocked(resolvedLinkedIssueNumbers)).toHaveBeenCalledWith(f.deps, {
      repositoryRoot: f.root,
      body: f.object.body,
      boundIssue: f.context.issueBinding.issueNumber,
      correlationId: f.context.correlationId,
      runId: f.context.runId,
      signal: f.abort.signal,
    });
    expect(f.events.at(-1)).toMatchObject({
      category: "process",
      op: "git.draft-related-issues",
      correlationId: "delivery-42",
    });
    expect(f.events.at(-1)?.extra).toEqual({
      completeness: "complete",
      loss: "none",
      runId: "run-42",
      state: "resolved",
      count: 2,
    });
  });
});

describe("production issue-free branch push target (ADR-0085 D1b)", () => {
  const FOREIGN = "ssh://git@gitlab.example/team/repo.git";
  function lastVerifiedRemoteUrl(): unknown {
    return vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0].verifiedRemoteUrl;
  }
  it("verifies a GitHub origin and pins its canonical push URL for this exact effect context", async () => {
    const f = await fixture({ issueFree: true });
    // The live repository rides with the verified origin, so the run's pull request binding names it
    // (ADR-0086 D13); a foreign remote below answers no repository.
    expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toEqual({
      ok: true,
      origin: githubComOrigin("owner/repo"),
    });
    f.factory.publishSeams(f.branchContext).publishAdapterFactory?.(f.branchContext.workspace);
    expect(lastVerifiedRemoteUrl()).toBe("https://github.com/owner/repo.git");
    expect(() =>
      f.factory
        .publishSeams({ ...f.branchContext })
        .publishAdapterFactory?.(f.branchContext.workspace),
    ).toThrow("authority-denied");
    expect(f.readJson).not.toHaveBeenCalled();
  });
  it.each([
    ["another spelling of github.com", ["git://github.com/foreign/repo.git"]],
    ["github.com beside its own remote", [FOREIGN, "https://github.com/foreign/repo.git"]],
  ])("never pushes a non-GitHub run to %s", async (_case, pushUrls) => {
    const f = await fixture({ issueFree: true });
    git(f.root, "remote", "set-url", "origin", FOREIGN);
    for (const url of pushUrls) git(f.root, "config", "--add", "remote.origin.pushurl", url);
    const context: DraftDeliveryRunContext = {
      ...f.branchContext,
      repositoryDigest: foreignOriginDigest(FOREIGN),
      repositoryKind: "foreign-origin",
    };
    expect(await f.factory.resolveBranchTarget?.(context)).toEqual({
      ok: false,
      reason: "remote-drift",
    });
  });
  it("lets a non-GitHub origin through the pinned origin push with no verified URL", async () => {
    const f = await fixture({ issueFree: true });
    git(f.root, "remote", "set-url", "origin", FOREIGN);
    const context: DraftDeliveryRunContext = {
      ...f.branchContext,
      repositoryDigest: foreignOriginDigest(FOREIGN),
      repositoryKind: "foreign-origin",
    };
    expect(await f.factory.resolveBranchTarget?.(context)).toEqual({ ok: true });
    f.factory.publishSeams(context).publishAdapterFactory?.(context.workspace);
    expect(vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0]).not.toHaveProperty(
      "verifiedRemoteUrl",
    );
    expect(f.events.at(-1)).toMatchObject({
      op: "git.draft-target.resolved",
      correlationId: "delivery-42",
      extra: { state: "ready", reason: "completed" },
    });
    expect(f.events.at(-1)?.extra).not.toHaveProperty("issueBindingDigest");
    const line = f.events.at(-1);
    if (line === undefined) throw new Error("expected a target-resolved event");
    expect(
      expectActivityLogProof(
        "git.draft-target.resolved.emitted-line",
        formatActivityLogProofLine(line),
      ),
    ).toMatchObject({ state: "ready", reason: "completed" });
  });
  it("resolves an issue-free GitHub run's pull request repository without reading any issue", async () => {
    const f = await fixture({ issueFree: true });
    expect(await f.factory.resolveTarget(f.branchContext)).toEqual({
      ok: true,
      origin: githubComOrigin("owner/repo"),
    });
    expect(f.readJson).not.toHaveBeenCalled();
    expect(f.events.at(-1)).toMatchObject({
      op: "git.draft-target.resolved",
      correlationId: "delivery-42",
      extra: { state: "ready", reason: "completed" },
    });
    expect(f.events.at(-1)?.extra).not.toHaveProperty("issueBindingDigest");
  });
  it("holds an issue-free pull request target to the checkout's GitHub grant", async () => {
    const f = await fixture({ issueFree: true });
    const repositoryId = githubIssueReaderRepositoryId(f.root);
    f.store.updateGitHubIssueReaderAuthorization(repositoryId ?? "missing", false, 1);
    expect(await f.factory.resolveTarget(f.branchContext)).toEqual({
      ok: false,
      reason: "github-access-required",
    });
    expect(f.events.at(-1)).toMatchObject({
      op: "git.draft-target.resolved",
      level: "warn",
      errorKind: "authority-denied",
      correlationId: "delivery-42",
      extra: { state: "blocked", reason: "github-access-required" },
    });
    // The push of the same run needs no GitHub grant and stays admissible.
    expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toEqual({
      ok: true,
      origin: githubComOrigin("owner/repo"),
    });
  });
  it("refuses an issue-free pull request target whose origin moved to another repository", async () => {
    const f = await fixture({ issueFree: true });
    git(f.root, "remote", "set-url", "origin", "https://github.com/foreign/repo.git");
    expect(await f.factory.resolveTarget(f.branchContext)).toEqual({
      ok: false,
      reason: "remote-drift",
    });
  });
  it.each([
    ["an origin that moved to another repository", FOREIGN],
    ["an origin that moved to another GitHub repository", "https://github.com/foreign/repo.git"],
  ])("refuses %s after admission as remote-drift", async (_label, url) => {
    const f = await fixture({ issueFree: true });
    git(f.root, "remote", "set-url", "origin", url);
    expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toEqual({
      ok: false,
      reason: "remote-drift",
    });
    expect(() =>
      f.factory.publishSeams(f.branchContext).publishAdapterFactory?.(f.branchContext.workspace),
    ).toThrow("authority-denied");
  });
  it("refuses an origin that was removed after admission", async () => {
    const f = await fixture({ issueFree: true });
    git(f.root, "remote", "remove", "origin");
    expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toEqual({
      ok: false,
      reason: "remote-drift",
    });
  });
  it("refuses a GitHub push URL that names a different repository than the admitted origin", async () => {
    const f = await fixture({ issueFree: true });
    git(f.root, "config", "remote.origin.pushurl", "https://github.com/foreign/repo.git");
    expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toEqual({
      ok: false,
      reason: "remote-drift",
    });
  });
  it.each(["git://github.com/foreign/repo.git", "ssh://git@github.com:22/foreign/repo.git"])(
    "refuses the non-canonical push address %s of another repository",
    async (pushUrl) => {
      const f = await fixture({ issueFree: true });
      git(f.root, "config", "remote.origin.pushurl", pushUrl);
      expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toEqual({
        ok: false,
        reason: "remote-drift",
      });
    },
  );
  // The person's own Git configuration for github.com: an SSH host alias, or a local mirror.
  it.each(["git@github-work:owner/repo.git", "/srv/git/repo.git"])(
    "pushes a github.com run through its origin when the push address is %s",
    async (pushUrl) => {
      const f = await fixture({ issueFree: true });
      git(f.root, "config", "remote.origin.pushurl", pushUrl);
      expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toMatchObject({ ok: true });
      f.factory.publishSeams(f.branchContext).publishAdapterFactory?.(f.branchContext.workspace);
      expect(vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0]).not.toHaveProperty(
        "verifiedRemoteUrl",
      );
    },
  );
  it.each([
    ["a run that is not in the snapshot store", { runId: "run-missing" }],
    ["a changed task", { taskId: "other" }],
    ["a changed workspace digest", { workspaceDigest: "b".repeat(64) }],
    ["a changed head branch", { headRef: "changed" }],
  ])("refuses %s before any Git read", async (_label, change) => {
    const f = await fixture({ issueFree: true });
    expect(await f.factory.resolveBranchTarget?.({ ...f.branchContext, ...change })).toEqual({
      ok: false,
      reason: "authority-denied",
    });
  });
  it("refuses an issue-free context for a run whose snapshot still carries an accepted issue", async () => {
    const f = await fixture();
    expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toEqual({
      ok: false,
      reason: "authority-denied",
    });
  });
  it("refuses once the run's authority is gone", async () => {
    const f = await fixture({ issueFree: true });
    f.stillAuthorized.mockReturnValue(false);
    expect(await f.factory.resolveBranchTarget?.(f.branchContext)).toEqual({
      ok: false,
      reason: "authority-denied",
    });
  });
});

describe("delivery to a connected GitHub server", () => {
  const SERVER = "https://git.example.test/github";
  const REMOTE = `${SERVER}/owner/repo.git`;
  const ORIGIN = { webUrl: SERVER, ownerAndRepo: "owner/repo" };
  type ConnectedServer = ReturnType<typeof connectedGitHubServer>;

  async function onServer(
    remote = REMOTE,
    connection: Partial<ConnectedServer> = connectedGitHubServer(SERVER, ["owner/repo"]),
  ): Promise<{
    readonly f: Fixture;
    readonly factory: DraftDeliveryDependencies;
    readonly context: DraftDeliveryRunContext;
  }> {
    const f = await fixture({ issueFree: true });
    git(f.root, "remote", "set-url", "origin", remote);
    const { githubPods, serverPrincipal } = connection;
    const pods = workbenchGitHubFixture(f).githubPods;
    const factory = createProductionDraftDeliveryDependencies(
      {
        ...f.deps,
        ...(githubPods === undefined ? {} : { githubPods: { ...pods, ...githubPods } }),
        ...(serverPrincipal === undefined ? {} : { serverPrincipal }),
      },
      f.snapshots,
    );
    if (factory === undefined) throw new Error("Fixture production factory required");
    const context = { ...f.branchContext, repositoryDigest: githubOriginDigest(ORIGIN) };
    return { f, factory, context };
  }

  // The adapter is a stub: this shows the address handed to Git, not that the connection accepts
  // the checkout's own spelling of it.
  it.each([REMOTE, "https://someone@git.example.test/github/owner/repo.git"])(
    "hands Git the address of the connection for %s and opens the pull request there",
    async (remote) => {
      const { factory, context } = await onServer(remote);
      await expect(factory.resolveBranchTarget?.(context)).resolves.toEqual({
        ok: true,
        origin: ORIGIN,
      });
      factory.publishSeams(context).publishAdapterFactory?.(context.workspace);
      expect(vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0].verifiedRemoteUrl).toBe(
        REMOTE,
      );
      await expect(factory.resolveTarget(context)).resolves.toEqual({ ok: true, origin: ORIGIN });
    },
  );

  it.each([
    ["was removed", {}, "remote-not-github"],
    [
      "was replaced",
      // The fixture's replaced Pod names no repository any more, so nothing points at the server.
      connectedGitHubServer(SERVER, ["owner/repo"], { current: false }),
      "remote-not-github",
    ],
    [
      "no longer holds the repository",
      connectedGitHubServer(SERVER, ["owner/other"]),
      "repository-not-in-pod",
    ],
  ])("asks for the connection when it %s, and logs why", async (_case, connection, outcome) => {
    const { f, factory, context } = await onServer(REMOTE, connection);
    const refused = { ok: false, reason: "github-connection-required" };
    await expect(factory.resolveBranchTarget?.(context)).resolves.toEqual(refused);
    // The push says why it stopped, as the pull request does.
    const { correlationId } = context;
    expect(f.events.filter((event) => event.op.endsWith("github-remote.evaluated"))).toEqual([
      expect.objectContaining({
        correlationId,
        extra: expect.objectContaining({ outcome }) as unknown,
      }),
    ]);
    await expect(factory.resolveTarget(context)).resolves.toEqual(refused);
    const line = f.events.at(-1);
    if (line === undefined) throw new Error("expected a target-resolved event");
    expect(() => factory.publishSeams(context).publishAdapterFactory?.(context.workspace)).toThrow(
      "authority-denied",
    );
    expect(line).toMatchObject({ level: "warn", errorKind: "authority-denied" });
    expect(
      expectActivityLogProof(
        "git.draft-target.resolved.emitted-line",
        formatActivityLogProofLine(line),
      ),
    ).toMatchObject({ state: "blocked", reason: "github-connection-required" });
    expect(JSON.stringify(f.events)).not.toContain("git.example.test");
  });

  it.each([
    ["the same name on github.com", "https://github.com/owner/repo.git"],
    ["the same name on an unknown server", "https://git.attacker.test/github/owner/repo.git"],
    ["another path of the server", "https://git.example.test/owner/repo.git"],
  ])("refuses an origin replaced by %s", async (_case, remote) => {
    const { factory, context } = await onServer(remote);
    const refused = { ok: false, reason: "remote-drift" };
    await expect(factory.resolveBranchTarget?.(context)).resolves.toEqual(refused);
    await expect(factory.resolveTarget(context)).resolves.toEqual(refused);
  });

  it("refuses a push address on github.com for a repository of the server", async () => {
    const { f, factory, context } = await onServer();
    git(f.root, "config", "remote.origin.pushurl", "https://github.com/owner/repo.git");
    const refused = { ok: false, reason: "remote-drift" };
    await expect(factory.resolveBranchTarget?.(context)).resolves.toEqual(refused);
    await expect(factory.resolveTarget(context)).resolves.toEqual(refused);
  });

  it.each([
    ["an unknown server", ["https://git.attacker.test/owner/repo.git"]],
    ["the server and an unknown one", [REMOTE, "https://git.attacker.test/owner/repo.git"]],
    ["a folder", ["/srv/git/repo.git"]],
  ])("never pushes a GitHub run to %s", async (_case, pushUrls) => {
    const { f, factory, context } = await onServer();
    for (const url of pushUrls) git(f.root, "config", "--add", "remote.origin.pushurl", url);
    const refused = { ok: false, reason: "remote-drift" };
    await expect(factory.resolveBranchTarget?.(context)).resolves.toEqual(refused);
    await expect(factory.resolveTarget(context)).resolves.toEqual(refused);
  });

  it("pushes over an SSH remote of a server whose web address has its own port", async () => {
    const webUrl = "https://git.example.test:8443";
    const connection = connectedGitHubServer(webUrl, ["owner/repo"]);
    const { factory, context } = await onServer("git@git.example.test:owner/repo.git", connection);
    const origin = { webUrl, ownerAndRepo: "owner/repo" };
    const admitted = { ...context, repositoryDigest: githubOriginDigest(origin) };
    const target = { ok: true, origin };
    await expect(factory.resolveBranchTarget?.(admitted)).resolves.toEqual(target);
    await expect(factory.resolveTarget(admitted)).resolves.toEqual(target);
  });

  // An SSH address cannot name the web port, so without the connection nothing ties it to the run.
  it("reads that SSH remote as drift once the connection is gone, and logs why", async () => {
    const { f, factory, context } = await onServer("git@git.example.test:owner/repo.git", {});
    const origin = { webUrl: "https://git.example.test:8443", ownerAndRepo: "owner/repo" };
    const admitted = { ...context, repositoryDigest: githubOriginDigest(origin) };
    await expect(factory.resolveBranchTarget?.(admitted)).resolves.toEqual({
      ok: false,
      reason: "remote-drift",
    });
    expect(f.events.filter(({ op }) => op.endsWith("github-remote.evaluated"))).toEqual([
      expect.objectContaining({
        extra: expect.objectContaining({ outcome: "remote-not-github" }) as unknown,
      }),
    ]);
  });

  it("reads a removed origin as drift, not as a provider failure", async () => {
    const { f, factory, context } = await onServer();
    git(f.root, "remote", "remove", "origin");
    const refused = { ok: false, reason: "remote-drift" };
    await expect(factory.resolveBranchTarget?.(context)).resolves.toEqual(refused);
    await expect(factory.resolveTarget(context)).resolves.toEqual(refused);
  });

  // The task started as a plain Git run: its delivery stays a branch push without a pull request.
  it("keeps a run that began before the server was connected a branch push", async () => {
    const { factory, context } = await onServer();
    const foreign: DraftDeliveryRunContext = {
      ...context,
      repositoryDigest: foreignOriginDigest(REMOTE),
      repositoryKind: "foreign-origin",
    };
    await expect(factory.resolveBranchTarget?.(foreign)).resolves.toEqual({ ok: true });
    factory.publishSeams(foreign).publishAdapterFactory?.(foreign.workspace);
    expect(vi.mocked(createNodeGitPublishAdapter).mock.calls.at(-1)?.[0]).not.toHaveProperty(
      "verifiedRemoteUrl",
    );
  });
});

// The controller proves the push address for one context object and this factory hands the address
// out for that object only. Each side tested alone passed while no Workbench run could push (#4931).
describe("the real controller pushes through the production dependencies", () => {
  type PushKind = "issue-bound" | "github-origin" | "foreign-origin";
  const REMOTE = "ssh://git@gitlab.example/team/repo.git";
  const GIT_FIXTURE_TIMEOUT_MS = 30_000;
  const MESSAGE = "feat: change the code";

  function runContext(f: Fixture, kind: PushKind): DraftDeliveryRunContext {
    if (kind === "issue-bound") return f.context;
    if (kind === "github-origin") return f.branchContext;
    git(f.root, "remote", "set-url", "origin", REMOTE);
    return {
      ...f.branchContext,
      repositoryDigest: foreignOriginDigest(REMOTE),
      repositoryKind: kind,
    };
  }

  async function verifiedCommit(f: Fixture, context: DraftDeliveryRunContext): Promise<string> {
    const root = context.workspace.root;
    const parentSha = git(root, "rev-parse", "HEAD");
    writeFileSync(join(root, "code.txt"), "changed\n");
    git(root, "add", "code.txt");
    git(root, "commit", "-qm", MESSAGE);
    const tree = await readGitIndexTreeDigest({
      workspace: context.workspace,
      processEnv: f.deps.env,
    });
    const headSha = git(root, "rev-parse", "HEAD");
    f.snapshots.recordVerifiedCommit({
      schemaVersion: "1",
      runId: context.runId,
      proposalId: "commit-1",
      envelopeDigest: context.envelopeDigest,
      runtimeAuthorityDigest: context.runtimeAuthorityDigest,
      workspaceDigest: context.workspaceDigest,
      repositoryDigest: context.repositoryDigest,
      ...(context.issueBindingDigest === undefined
        ? {}
        : { issueBindingDigest: context.issueBindingDigest }),
      baseSha: parentSha,
      parentSha,
      stagedTreeDigest: tree,
      committedTreeDigest: tree,
      headSha,
      verificationEvidenceId: "verification-1",
      messageDigest: gitCommitMessageDigest(MESSAGE),
      status: "succeeded",
      reason: "completed",
      recordedAt: new Date().toISOString(),
    });
    return headSha;
  }

  // Only the network ends are replaced: the Git process that pushes and GitHub's answers.
  function stubRemote(
    context: DraftDeliveryRunContext,
    baseSha: string,
  ): { readonly pushed: string[]; readonly addresses: (string | undefined)[] } {
    const pushed: string[] = [];
    const addresses: (string | undefined)[] = [];
    vi.mocked(createNodeGitPublishAdapter).mockImplementation((deps) => ({
      publish: (request): Promise<GitPublishExecResult> => {
        expect(deps.beforeRemoteDispatch?.()).not.toBe(false);
        addresses.push(deps.verifiedRemoteUrl);
        pushed.push(request.verifiedCommitSha);
        return Promise.resolve({ schemaVersion: "1", outcome: "succeeded", durationMs: 1 });
      },
    }));
    const actual = vi.mocked(createGitPullRequestAdapter).getMockImplementation();
    cleanups.push(() => {
      vi.mocked(createNodeGitPublishAdapter).mockReset();
      vi.mocked(createGitPullRequestAdapter).mockReset();
    });
    vi.mocked(createGitPullRequestAdapter).mockImplementation((deps) => {
      if (actual === undefined) throw new Error("Fixture pull request adapter required");
      return {
        ...actual(deps),
        readBranchHead: (
          request,
        ): ReturnType<GitPullRequestInspectionAdapter["readBranchHead"]> => {
          const value = request.headBranchName === context.baseRef ? baseSha : pushed.at(-1);
          return Promise.resolve(
            value === undefined ? { ok: false, reason: "not-found" } : { ok: true, value },
          );
        },
        findPullRequestsByHead: (): ReturnType<
          GitPullRequestInspectionAdapter["findPullRequestsByHead"]
        > => Promise.resolve({ ok: true, value: [] }),
      };
    });
    return { pushed, addresses };
  }

  async function approvedPush(
    f: Fixture,
    context: DraftDeliveryRunContext,
    afterApproval: () => void = () => undefined,
  ): Promise<unknown> {
    const service = new DraftDeliveryController({
      ...f.factory,
      context: (): DraftDeliveryRunContext => context,
      onChanged: (): void => undefined,
    });
    const proposal = await service.proposePush();
    if (proposal.status !== "recorded") throw new Error(JSON.stringify(proposal));
    const { proposalId } = proposal.record;
    expect(service.issueApproval(proposalId)).toBeDefined();
    const lease = service.consumeApproval(proposalId);
    afterApproval();
    return service.executeApproved(proposalId, lease, { check: () => true, intent: "push" });
  }

  it.each([
    ["issue-bound", "https://github.com/owner/repo.git"],
    ["github-origin", "https://github.com/owner/repo.git"],
    ["foreign-origin", undefined],
  ] as const)(
    "pushes the verified commit of an %s run",
    async (kind, address) => {
      const f = await fixture({ issueFree: kind !== "issue-bound" });
      const context = runContext(f, kind);
      const remote = stubRemote(context, git(context.workspace.root, "rev-parse", "HEAD"));
      const headSha = await verifiedCommit(f, context);
      expect(await approvedPush(f, context), JSON.stringify(f.events)).toMatchObject({
        record: { phase: "pushed", reason: "completed" },
      });
      expect(remote).toEqual({ pushed: [headSha], addresses: [address] });
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );

  it(
    "still refuses an address that changed after the approval",
    async () => {
      const f = await fixture({ issueFree: true });
      const context = runContext(f, "github-origin");
      const remote = stubRemote(context, git(context.workspace.root, "rev-parse", "HEAD"));
      await verifiedCommit(f, context);
      const result = await approvedPush(f, context, () => {
        git(f.root, "config", "remote.origin.pushurl", "https://github.com/foreign/repo.git");
      });
      expect(result).toMatchObject({
        record: { phase: "recovery-required", reason: "remote-drift" },
      });
      expect(remote.pushed).toEqual([]);
    },
    GIT_FIXTURE_TIMEOUT_MS,
  );
});

function requireFixtureAdapterDeps<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Fixture adapter deps required");
  return value;
}

vi.mock("../gitDelivery/githubPullProvider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gitDelivery/githubPullProvider.js")>();
  return { ...actual, createGitHubPullProvider: vi.fn(actual.createGitHubPullProvider) };
});
