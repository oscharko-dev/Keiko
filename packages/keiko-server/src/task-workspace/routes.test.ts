import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
// Route integration tests for /api/task-workspaces/* (Issue #445). Drives the live createUiServer
// (CSRF guard + host check run for real) against a real service over a disposable git repository, so
// the controlled server-side provisioning + activation path is exercised end-to-end over HTTP.

import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installWorkspaceWriteGuards } from "../workspace-write-guard.js";
import type {
  WorkspaceBinding,
  WorkspaceInfo,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createNodeGitWorktreeAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { buildCspHeader } from "../csp.js";
import { buildRedactor, createInMemoryUiStore, type UiHandlerDeps } from "../index.js";
import { createRunRegistry } from "../runs.js";
import { UI_HOST } from "../server.js";
import { runMigrations } from "../store/schema.js";
import { startUiTestServer } from "../ui-test-server/_support.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "./store.js";
import { createWorkspaceProvisioningService } from "./provisioning.js";
import { createWorkspaceLifecycleService } from "./lifecycle.js";
import { buildActiveWorkspacePointerStoreOverDatabase } from "./active-store.js";
import { withLocalCheckout } from "./local-checkout.js";
import { TaskWorkspaceError } from "./errors.js";
import {
  holdWorkbenchCheckout,
  sameCheckout,
  workbenchCheckoutHeld,
} from "../workbench-checkout.js";
import type {
  WorkspaceProvisioningService,
  WorkspaceLifecycleService,
  WorkspaceRepairService,
} from "./types.js";
import { activePointerKey, createWorkspaceMutexRegistry, workspaceKey } from "./mutex.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { deriveRepositoryId } from "./naming.js";
import type { CodingWorkbenchIssuePreviewResponseWire } from "@oscharko-dev/keiko-contracts";
import { createProductionCodingRuntimeIssueIntake } from "../coding-context/codingRuntimeIssueIntake.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { deferred } from "../_support.js";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { FolderWorkspaceSelectionIntent } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";

const __twMutex = createWorkspaceMutexRegistry();

let server: Server;
let staticRoot: string;
let repoRoot: string;
let managedRoot: string;
let db: DatabaseSync;
let port: number;
let browser: ReturnType<typeof createPairedBrowserFixture>;
let deps: UiHandlerDeps;
let service: WorkspaceProvisioningService;

interface FixtureRunBlock {
  readonly cause: string;
  readonly runId?: string;
  readonly undoWindowOpen?: boolean;
}

interface FixturePeerRun {
  readonly workspaceId: string;
  readonly block: () => FixtureRunBlock | undefined;
  readonly instance?: Partial<WorkspaceInstance>;
}

interface FixtureRunWorkspace {
  readonly runId: string | undefined;
  readonly block: FixtureRunBlock | undefined;
  readonly instance: WorkspaceInstance;
}

let peerRun: FixturePeerRun | undefined;

function runUsesWorkspace(block: FixtureRunBlock | undefined): boolean {
  return (
    block !== undefined && (block.cause !== "runtime-slot-held" || block.undoWindowOpen === true)
  );
}

function fixtureManagedPath(
  stored: WorkspaceInstance | undefined,
  override: Partial<WorkspaceInstance> | undefined,
): string | undefined {
  return override?.managedWorktreePath ?? override?.repositoryRoot ?? stored?.managedWorktreePath;
}

function fixtureWorkspace(
  workspaceId: string,
  override?: Partial<WorkspaceInstance>,
): WorkspaceInstance | undefined {
  const stored = service.getInstance(workspaceId);
  if (stored === undefined && override === undefined) return undefined;
  const managedWorktreePath = fixtureManagedPath(stored, override);
  if (managedWorktreePath === undefined) return undefined;
  return {
    ...(stored ?? {}),
    ...(override ?? {}),
    workspaceId,
    managedWorktreePath,
  } as WorkspaceInstance;
}

function ownRunWorkspaceFact(): FixtureRunWorkspace | undefined {
  const ownBlock = deps.codingRuntimeOrchestrator?.workspaceSelectionBlock();
  const activeWorkspaceId = deps.workspaceLifecycle?.activeWorkspaceId();
  const ownWorkspace =
    activeWorkspaceId === undefined ? undefined : fixtureWorkspace(activeWorkspaceId);
  if (ownBlock === undefined || ownWorkspace === undefined) return undefined;
  return { runId: ownBlock.runId, block: ownBlock, instance: ownWorkspace };
}

function peerRunWorkspaceFact(): FixtureRunWorkspace | undefined {
  const peerBlock = peerRun?.block();
  const peerWorkspace =
    peerRun === undefined ? undefined : fixtureWorkspace(peerRun.workspaceId, peerRun.instance);
  if (peerWorkspace === undefined) return undefined;
  return { runId: peerBlock?.runId, block: peerBlock, instance: peerWorkspace };
}

function runWorkspaceFacts(): readonly FixtureRunWorkspace[] {
  return [ownRunWorkspaceFact(), peerRunWorkspaceFact()].filter(
    (fact): fact is FixtureRunWorkspace => fact !== undefined,
  );
}

function workbenchWorkspaceInUse(holds: (instance: WorkspaceInstance) => boolean): boolean {
  return runWorkspaceFacts().some(
    ({ block, instance }) => runUsesWorkspace(block) && holds(instance),
  );
}

function workbenchCheckoutInUse(root: string, exceptRunId?: string, branch?: string): boolean {
  return runWorkspaceFacts().some(
    ({ runId, block, instance }) =>
      runUsesWorkspace(block) &&
      runId !== exceptRunId &&
      (branch === undefined || instance.taskBranch !== branch) &&
      sameCheckout(instance.managedWorktreePath, root),
  );
}

function noopEvidence(): EvidenceStore {
  return {
    put: (id: string): string => `/evidence/${id}.json`,
    list: (): readonly string[] => [],
    get: (): string | undefined => undefined,
    delete: (): void => undefined,
  };
}

async function closeServer(srv: Server = server): Promise<void> {
  await new Promise<void>((resolve) => {
    srv.close(() => {
      resolve();
    });
  });
}

async function buildServer(handlerDeps: UiHandlerDeps): Promise<{ server: Server; port: number }> {
  return startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps,
  });
}

function baseUrl(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

function csrfHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "X-Keiko-CSRF": "1" };
}

function buildService(): WorkspaceProvisioningService {
  return createWorkspaceProvisioningService({
    store: buildWorkspaceInstanceStoreOverDatabase(db),
    evidenceStore: noopEvidence(),
    managedRoot,
    createAdapter: (workspace: WorkspaceInfo) =>
      createNodeGitWorktreeAdapter({ workspace, processEnv: { PATH: process.env.PATH ?? "" } }),
    redactString: (s: string): string => s,
    now: (): number => Date.now(),
    newId: ((): (() => string) => {
      let n = 0;
      return (): string => `id-${String(n++)}`;
    })(),
    mutex: __twMutex,
  });
}

function baseDeps(override: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: noopEvidence(),
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: (): undefined => undefined,
    store: createInMemoryUiStore(),
    workspaceProvisioning: service,
    workbenchWorkspaceInUse,
    workbenchCheckoutInUse,
    ...override,
  };
}

async function rebuild(override: Partial<UiHandlerDeps> = {}): Promise<void> {
  await closeServer();
  deps = installWorkspaceWriteGuards(
    baseDeps({ codingAppSessionChannel: browser.channel, ...override }),
  );
  const built = await buildServer(deps);
  server = built.server;
  port = built.port;
}

beforeEach(async () => {
  peerRun = undefined;
  browser = createPairedBrowserFixture();
  staticRoot = await mkdtemp(join(tmpdir(), "keiko-tw-static-"));
  repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-tw-repo-")));
  managedRoot = join(realpathSync(mkdtempSync(join(tmpdir(), "keiko-tw-mr-"))), "task-workspaces");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.email", "test@keiko.example"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.name", "Keiko Test"], { cwd: repoRoot });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoRoot });
  writeFileSync(join(repoRoot, "README.md"), "# demo\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoRoot });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoRoot });
  db = new DatabaseSync(":memory:");
  runMigrations(db);
  service = buildService();
  deps = installWorkspaceWriteGuards(baseDeps({ codingAppSessionChannel: browser.channel }));
  const built = await buildServer(deps);
  server = built.server;
  port = built.port;
});

afterEach(async () => {
  await closeServer();
  resetServerLogger();
  db.close();
  await rm(staticRoot, { recursive: true, force: true });
  rmSync(repoRoot, { recursive: true, force: true });
  rmSync(managedRoot, { recursive: true, force: true });
});

interface ProvisionBody {
  readonly instance: WorkspaceInstance;
  readonly binding: WorkspaceBinding;
  readonly created: boolean;
}

async function provision(
  taskId: string,
  baseBranch = "main",
  correlationId?: string,
): Promise<Response> {
  return browser.fetch(`${baseUrl()}/api/task-workspaces`, {
    method: "POST",
    headers: {
      ...csrfHeaders(),
      ...(correlationId === undefined ? {} : { "X-Keiko-Correlation-Id": correlationId }),
    },
    body: JSON.stringify({ root: repoRoot, taskId, baseBranch, requestedBy: "u" }),
  });
}

describe("POST /api/task-workspaces", () => {
  async function issueHeaders(): Promise<Record<string, string>> {
    execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], {
      cwd: repoRoot,
    });
    execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: repoRoot });
    execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: repoRoot,
    });
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new Error("test pairing failed");
    await rebuild({
      codingAppSessionChannel: channel,
      env: { PATH: process.env.PATH ?? "" },
      codingContextGitHubPort: {
        readJson: (argv) =>
          Promise.resolve(
            argv[1]?.includes("comments?")
              ? [{ id: "11", body: "A bounded review comment" }]
              : {
                  id: "123",
                  nodeId: "I_issue_42",
                  state: "open",
                  isPullRequest: false,
                  title: "Fix the repository",
                  body: "Untrusted requested work",
                  comments: 1,
                  url: "https://github.com/owner/repo/issues/42",
                },
          ),
      },
    });
    deps.store.createProject(repoRoot, "selected");
    deps.store.updateGitHubIssueReaderAuthorization(deriveRepositoryId(repoRoot), true, 0);
    return { ...csrfHeaders(), Cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}` };
  }

  async function previewIssue(
    headers: Record<string, string>,
  ): Promise<CodingWorkbenchIssuePreviewResponseWire> {
    const response = await browser.fetch(`${baseUrl()}/api/coding-workbench/issue/preview`, {
      method: "POST",
      headers,
      body: JSON.stringify({ repositoryPath: repoRoot, issueRef: "#42" }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as CodingWorkbenchIssuePreviewResponseWire;
  }

  it("uses the mounted preview and server default base to provision and attach issue context", async () => {
    const headers = await issueHeaders();
    const preview = await previewIssue(headers);
    expect(preview.preview.comments).toEqual(["A bounded review comment"]);
    const response = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        root: repoRoot,
        taskId: "issue-42",
        requestedBy: "u",
        source: {
          kind: "github-issue",
          issueRef: "#42",
          expectedBindingDigest: preview.binding.bindingDigest,
        },
      }),
    });
    expect(response.status).toBe(201);
    const provisioned = (await response.json()) as ProvisionBody;
    expect(provisioned.instance.baseBranch).toBe("main");
    const intake = createProductionCodingRuntimeIssueIntake(deps);
    const resolved = await intake.resolve({
      repositoryRoot: repoRoot,
      issueRef: "#42",
      correlationId: "issue-run",
    });
    if (!resolved.ok) throw new Error("expected resolved issue");
    const context = await intake.buildContext({
      repositoryRoot: repoRoot,
      binding: resolved.binding,
      runId: "issue-run",
      correlationId: "issue-run",
      effectiveMode: "supervised-coding",
    });
    expect(context.ok).toBe(true);
    if (context.ok) expect(context.attachment.text).toContain("Untrusted requested work");
  });

  it("refuses stale issue previews and caller-selected bases before provisioning", async () => {
    const headers = await issueHeaders();
    const preview = await previewIssue(headers);
    for (const payload of [
      { source: { kind: "github-issue", issueRef: "#42", expectedBindingDigest: "0".repeat(64) } },
      {
        baseBranch: "main",
        source: {
          kind: "github-issue",
          issueRef: "#42",
          expectedBindingDigest: preview.binding.bindingDigest,
        },
      },
    ]) {
      const response = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
        method: "POST",
        headers,
        body: JSON.stringify({ root: repoRoot, taskId: "issue-42", requestedBy: "u", ...payload }),
      });
      expect(response.status).toBe(400);
    }
    expect(
      db.prepare("SELECT count(*) AS count FROM task_workspace_instances").get(),
    ).toMatchObject({ count: 0 });
  });

  it("requires a paired session before an issue source can read upstream or create a workspace", async () => {
    await issueHeaders();
    const port = deps.codingContextGitHubPort;
    if (port === undefined) throw new Error("missing issue fixture port");
    const read = vi.spyOn(port, "readJson");
    const response = await fetch(`${baseUrl()}/api/task-workspaces`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({
        root: repoRoot,
        taskId: "issue-42",
        requestedBy: "u",
        source: { kind: "github-issue", issueRef: "#42", expectedBindingDigest: "0".repeat(64) },
      }),
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "BROWSER_SESSION_REQUIRED" } });
    expect(read).not.toHaveBeenCalled();
    expect(
      db.prepare("SELECT count(*) AS count FROM task_workspace_instances").get(),
    ).toMatchObject({ count: 0 });
  });

  it("preserves the closed stale-issue remedy through the provisioning failure envelope", async () => {
    const headers = await issueHeaders();
    const response = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        root: repoRoot,
        taskId: "issue-42",
        requestedBy: "u",
        source: { kind: "github-issue", issueRef: "#42", expectedBindingDigest: "0".repeat(64) },
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      issueBindingFailure: "issue-unavailable",
      error: { code: "INVALID_REQUEST" },
    });
    expect(
      db.prepare("SELECT count(*) AS count FROM task_workspace_instances").get(),
    ).toMatchObject({ count: 0 });
  });

  it("provisions a managed worktree and returns 201 with instance + binding", async () => {
    const res = await provision("t1");
    expect(res.status).toBe(201);
    const body = (await res.json()) as ProvisionBody;
    expect(body.instance.lifecycleState).toBe("active");
    expect(body.binding.activeRoot).toBe(body.instance.managedWorktreePath);
    expect(body.binding.gitDeliveryRoot).toBe(body.binding.activeRoot);
  });

  it("rejects a state-changing request without the CSRF guard (403)", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: repoRoot, taskId: "t1", baseBranch: "main", requestedBy: "u" }),
    });
    expect(res.status).toBe(403);
  });

  it("returns 400 for a missing required field", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ root: repoRoot, taskId: "t1" }),
    });
    expect(res.status).toBe(400);
  });

  it("logs malformed JSON before provisioning dispatch without retaining its body", async () => {
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
    const correlationId = "route-provision-malformed-json-1";
    const hostileBody = '{"taskId":"Patient Jane private';
    const res = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
      method: "POST",
      headers: {
        ...csrfHeaders(),
        "X-Keiko-Correlation-Id": correlationId,
      },
      body: hostileBody,
    });

    expect(res.status).toBe(400);
    const events = activityLog.events.filter((event) => event.op === "task-workspace.lifecycle");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      correlationId,
      errorKind: "invalid-request",
      extra: { operation: "provision", failureKind: "INVALID_REQUEST" },
    });
    expect(activityLog.lines().join("\n")).not.toContain(hostileBody);
  });

  it("maps an invalid base branch to 400 INVALID_BASE_BRANCH", async () => {
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
    const correlationId = "route-provision-service-rejection-1";
    const res = await provision("t1", "does-not-exist", correlationId);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_BASE_BRANCH");
    const events = activityLog.events.filter((event) => event.op === "task-workspace.lifecycle");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      correlationId,
      errorKind: "validation-failed",
      extra: { operation: "provision", failureKind: "INVALID_BASE_BRANCH" },
    });
  });

  // #449/#1587 follow-up: the route boundary rejects control/zero-width/bidi code points in the
  // free-form identity fields before they can reach the lock owner / pointer / evidence.
  it("rejects a taskId carrying a bidi-override character (400 INVALID_REQUEST)", async () => {
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
    const taskId = `t${String.fromCodePoint(0x202e)}1`;
    const correlationId = "route-provision-invalid-1";
    const res = await provision(taskId, "main", correlationId);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_REQUEST");
    const events = activityLog.events.filter((event) => event.op === "task-workspace.lifecycle");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      correlationId,
      errorKind: "invalid-request",
      extra: { operation: "provision", failureKind: "INVALID_REQUEST" },
    });
    expect(activityLog.lines().join("\n")).not.toContain(taskId);
  });

  it("rejects a requestedBy carrying a zero-width character (400 INVALID_REQUEST)", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({
        root: repoRoot,
        taskId: "t1",
        baseBranch: "main",
        requestedBy: `u${String.fromCodePoint(0x200b)}`,
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("INVALID_REQUEST");
  });

  it("returns 503 when provisioning is not configured", async () => {
    await rebuild({ workspaceProvisioning: undefined });
    const res = await provision("t1");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("WORKSPACE_PROVISIONING_UNAVAILABLE");
  });
});

// #4931: only the exact claim changes what the request may do, and the window reads the answer.
describe("POST /api/task-workspaces that only goes on in a worktree", () => {
  it("refuses a gone worktree and leaves it gone, also when it is asked again", async () => {
    const { instance } = (await (await provision("t-return")).json()) as ProvisionBody;
    const post = (resumeOnly: unknown): Promise<Response> =>
      browser.fetch(`${baseUrl()}/api/task-workspaces`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({
          root: repoRoot,
          taskId: "t-return",
          baseBranch: "main",
          requestedBy: "u",
          resumeOnly,
        }),
      });
    expect((await post(true)).status).toBe(200);
    rmSync(instance.managedWorktreePath, { recursive: true, force: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const refused = await post(true);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "PLACE_CHOICE_REQUIRED" } });
      expect(existsSync(instance.managedWorktreePath)).toBe(false);
    }
  });

  it("rejects a malformed optional resume confirmation before provisioning", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({
        root: repoRoot,
        taskId: "t-resume-schema",
        baseBranch: "main",
        requestedBy: "u",
        resumeOnly: "yes",
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  });
});

describe("GET /api/task-workspaces/:workspaceId", () => {
  it("reads a provisioned instance back, and 404s for an unknown id", async () => {
    const created = (await (await provision("t1")).json()) as ProvisionBody;
    const ok = await browser.fetch(
      `${baseUrl()}/api/task-workspaces/${created.instance.workspaceId}`,
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { instance: WorkspaceInstance };
    expect(body.instance.workspaceId).toBe(created.instance.workspaceId);

    const missing = await browser.fetch(`${baseUrl()}/api/task-workspaces/ws_missing`);
    expect(missing.status).toBe(404);
  });
});

type AdmitFixtureSelection = (
  correlationId?: string,
  readmit?: () => void,
) => Promise<(() => void) | undefined>;

interface LocalRouteFixture {
  readonly admitWorkspaceSelection: ReturnType<typeof vi.fn<AdmitFixtureSelection>>;
  /** Admitted selections whose reservation has not been released yet. */
  readonly reserved: () => number;
  readonly getActive: ReturnType<typeof vi.fn<WorkspaceLifecycleService["getActive"]>>;
  readonly selectLocal: ReturnType<
    typeof vi.fn<NonNullable<WorkspaceLifecycleService["selectLocal"]>>
  >;
  readonly prepareLocalSelection: ReturnType<typeof vi.fn<(root: string) => Promise<void>>>;
  readonly sink: ReturnType<typeof createBufferedServerLogSink>;
  readonly pointer: ReturnType<typeof buildActiveWorkspacePointerStoreOverDatabase>;
  readonly undoWindowOpen: () => boolean;
  readonly setUndoWindowOpen: (open: boolean) => void;
}

async function localRouteFixture(
  hasLiveRun = vi.fn(() => false),
  slot = 0,
): Promise<LocalRouteFixture> {
  const store = createInMemoryUiStore();
  store.createProject(repoRoot, "local route fixture");
  const instances = buildWorkspaceInstanceStoreOverDatabase(db);
  const pointer = buildActiveWorkspacePointerStoreOverDatabase(db, slot);
  const managed = createWorkspaceLifecycleService({
    store: instances,
    activePointerStore: pointer,
    managedRoot,
    provisioning: service,
    evidenceStore: noopEvidence(),
    redactString: (value): string => value,
    now: Date.now,
    newId: (): string => "route-lifecycle",
    mutex: __twMutex,
  });
  const lifecycle = withLocalCheckout(managed, pointer, store, instances, {
    evidenceStore: noopEvidence(),
    redactString: (value): string => value,
    now: Date.now,
  });
  const selectLocal = vi.fn(lifecycle.selectLocal);
  const getActive = vi.fn(lifecycle.getActive);
  const prepareLocalSelection = vi.fn(
    lifecycle.prepareLocalSelection ?? ((): Promise<void> => Promise.resolve()),
  );
  let undoWindowOpen = false;
  // Models the orchestrator's reservation: an admitted selection counts until its release runs.
  let reserved = 0;
  const admitWorkspaceSelection = vi.fn<AdmitFixtureSelection>((_correlationId, readmit) => {
    readmit?.();
    if (hasLiveRun()) return Promise.resolve(undefined);
    undoWindowOpen = false;
    reserved += 1;
    let released = false;
    return Promise.resolve((): void => {
      if (released) return;
      released = true;
      reserved -= 1;
    });
  });
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  const selected: Partial<UiHandlerDeps> = {
    store,
    workspaceLifecycle: { ...lifecycle, selectLocal, getActive, prepareLocalSelection },
    codingRuntimeOrchestrator: {
      workspaceSelectionRefused: hasLiveRun,
      workspaceSelectionBlock: () => {
        if (hasLiveRun()) return { cause: "run-executing", runId: "run-selected" };
        return undoWindowOpen
          ? { cause: "runtime-slot-held", runId: "run-settled", undoWindowOpen: true }
          : undefined;
      },
      admitWorkspaceSelection,
      hasLiveRun: vi.fn(() => true),
    } as unknown as UiHandlerDeps["codingRuntimeOrchestrator"],
  };
  await rebuild(
    slot === 0
      ? selected
      : {
          store,
          workbenchSelection: (named): UiHandlerDeps | undefined =>
            named === slot ? installWorkspaceWriteGuards({ ...deps, ...selected }) : undefined,
        },
  );
  return {
    selectLocal,
    getActive,
    prepareLocalSelection,
    sink,
    pointer,
    admitWorkspaceSelection,
    reserved: (): number => reserved,
    undoWindowOpen: (): boolean => undoWindowOpen,
    setUndoWindowOpen: (open): void => {
      undoWindowOpen = open;
    },
  };
}

function postLocal(
  body: unknown = { root: repoRoot, branch: "main", requestedBy: "u" },
): Promise<Response> {
  return browser.fetch(`${baseUrl()}/api/task-workspaces/local`, {
    method: "POST",
    headers: { ...csrfHeaders(), "X-Keiko-Correlation-Id": "local-route-regression" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/task-workspaces/active rejected target", () => {
  it("keeps the held undo window when the managed workspace id is unknown", async () => {
    const fixture = await localRouteFixture();
    const response = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ workspaceId: "ws-missing", requestedBy: "u" }),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "WORKSPACE_NOT_FOUND" } });
    expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
    expect(fixture.pointer.get()).toBeUndefined();
  });

  // #4271: the switch inventory leaves Local checkouts out, and the check refused every one, so a
  // Coding History task of another checkout could not be reopened.
  it("reselects a persisted Local checkout that is no longer active", async () => {
    const fixture = await localRouteFixture();
    const selected = (await (await postLocal()).json()) as {
      readonly active: { readonly instance: { readonly workspaceId: string } };
    };
    const workspaceId = selected.active.instance.workspaceId;
    fixture.pointer.clear();
    fixture.admitWorkspaceSelection.mockClear();
    const response = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ workspaceId, requestedBy: "u" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      instance: { workspaceId, executionLocation: "local", repositoryRoot: repoRoot },
    });
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.pointer.get()?.workspaceId).toBe(workspaceId);
    // Both the first selection and the reselection waited for Git before they reserved anything.
    expect(fixture.prepareLocalSelection.mock.calls).toEqual([[repoRoot], [repoRoot]]);
  });
});

describe("POST /api/task-workspaces/local", () => {
  it("selects nothing and logs the refusal when Git never answers", async () => {
    const fixture = await localRouteFixture();
    fixture.setUndoWindowOpen(true);
    fixture.prepareLocalSelection.mockRejectedValueOnce(
      new TaskWorkspaceError("REPOSITORY_UNREACHABLE", "Git did not answer in time."),
    );
    const response = await postLocal();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "REPOSITORY_UNREACHABLE" } });
    expect(fixture.selectLocal).not.toHaveBeenCalled();
    expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
    expect(fixture.undoWindowOpen()).toBe(true);
    expect(fixture.pointer.get()).toBeUndefined();
    const failure = fixture.sink.events.find(
      (event) => event.extra?.failureKind === "REPOSITORY_UNREACHABLE",
    );
    expect(failure).toMatchObject({
      op: "task-workspace.lifecycle",
      correlationId: "local-route-regression",
      errorKind: "unavailable",
    });
  });

  it.each(["missing requester", "unregistered root", "invalid branch"] as const)(
    "keeps the held undo window when rejecting %s before selection admission",
    async (kind) => {
      const fixture = await localRouteFixture();
      fixture.setUndoWindowOpen(true);
      const pointer = fixture.pointer.get();
      const request =
        kind === "missing requester"
          ? { root: repoRoot, branch: "main" }
          : kind === "invalid branch"
            ? { root: repoRoot, branch: "", requestedBy: "u" }
            : { root: join(repoRoot, "missing-root"), branch: "main", requestedBy: "u" };
      const response = await postLocal(request);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
      expect(fixture.undoWindowOpen()).toBe(true);
      expect(fixture.pointer.get()).toEqual(pointer);
      expect(fixture.selectLocal).not.toHaveBeenCalled();
    },
  );

  it("selects the registered checkout and returns its actual root and branch", async () => {
    const fixture = await localRouteFixture();
    const response = await postLocal();
    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      active: {
        instance: { executionLocation: "local", repositoryRoot: repoRoot, taskBranch: "main" },
        binding: { activeRoot: repoRoot, gitDeliveryRoot: repoRoot, editorProjectRoot: repoRoot },
      },
    });
    const selection = fixture.selectLocal.mock.calls[0]?.[0];
    expect(selection).toMatchObject({
      root: repoRoot,
      branch: "main",
      requestedBy: "u",
      correlationId: "local-route-regression",
    });
    expect(typeof selection?.checkoutRelease).toBe("function");
  });

  // U-3: selecting the checkout that already is the active workspace changes nothing, so it must
  // not end the settled run's undo window (admission) nor purge its activity (selection).
  it.each([false, true])(
    "leaves the held undo window alone on an identical selection (preserve %s)",
    async (preserveCheckout) => {
      const fixture = await localRouteFixture();
      const first = (await (await postLocal()).json()) as {
        readonly active: { readonly instance: { readonly workspaceId: string } };
      };
      fixture.admitWorkspaceSelection.mockClear();
      fixture.selectLocal.mockClear();

      fixture.setUndoWindowOpen(true);
      const again = await postLocal({
        root: repoRoot,
        branch: "main",
        requestedBy: "u",
        preserveCheckout,
      });

      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({
        active: { instance: { workspaceId: first.active.instance.workspaceId } },
      });
      expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
      expect(fixture.selectLocal).not.toHaveBeenCalled();
      expect(fixture.undoWindowOpen()).toBe(true);
      // The timeline shows the no-op as an activate line with the closed outcome `unchanged`.
      expect(fixture.sink.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            op: "task-workspace.lifecycle",
            correlationId: "local-route-regression",
            extra: expect.objectContaining<Record<string, unknown>>({
              operation: "activate",
              outcome: "unchanged",
            }) as unknown,
          }),
        ]),
      );

      const switched = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({ workspaceId: first.active.instance.workspaceId, requestedBy: "u" }),
      });
      expect(switched.status).toBe(200);
      expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
    },
  );

  // A managed worktree of the same root standing on the requested branch is another workspace: a
  // Local selection must run its own validation, never answer with the worktree's view.
  it("does not treat an active worktree on the requested branch as the Local checkout", async () => {
    const fixture = await localRouteFixture();
    const created = (await (await provision("t1")).json()) as ProvisionBody;
    await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ workspaceId: created.instance.workspaceId, requestedBy: "u" }),
    });
    expect(fixture.pointer.get()?.workspaceId).toBe(created.instance.workspaceId);
    fixture.admitWorkspaceSelection.mockClear();

    const response = await postLocal({
      root: repoRoot,
      branch: created.instance.taskBranch,
      requestedBy: "u",
      placeChosen: true,
    });

    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.selectLocal).toHaveBeenCalledOnce();
    expect(JSON.stringify(await response.json())).not.toContain(created.instance.workspaceId);
  });

  it("records the unchanged selection on the route's injected sink", async () => {
    const fixture = await localRouteFixture();
    await postLocal();
    const injected = createBufferedServerLogSink();
    await rebuild({
      store: deps.store,
      workspaceLifecycle: deps.workspaceLifecycle,
      codingRuntimeOrchestrator: deps.codingRuntimeOrchestrator,
      activityLog: injected,
    });
    fixture.sink.events.length = 0;

    await postLocal();

    expect(injected.events.map((event) => event.op)).toContain("task-workspace.lifecycle");
    expect(fixture.sink.events.map((event) => event.op)).not.toContain("task-workspace.lifecycle");
  });

  it("keeps Undo on a managed repeat and still admits lock changes", async () => {
    const fixture = await localRouteFixture();
    const created = (await (await provision("t1")).json()) as ProvisionBody;
    const workspaceId = created.instance.workspaceId;
    const activate = (requestedBy = "u", acquireLock = false): Promise<Response> =>
      browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({ workspaceId, requestedBy, acquireLock }),
      });
    expect((await activate()).status).toBe(200);
    const pointer = fixture.pointer.get();
    fixture.admitWorkspaceSelection.mockClear();
    fixture.setUndoWindowOpen(true);

    const repeat = await activate("second");
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({ instance: { workspaceId } });
    expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
    expect(fixture.pointer.get()).toEqual(pointer);
    expect(fixture.undoWindowOpen()).toBe(true);

    expect((await activate("u", true)).status).toBe(200);
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.undoWindowOpen()).toBe(false);
    expect((await activate("second")).status).toBe(409);
    expect((await activate()).status).toBe(200);

    deps.store.deleteProject(repoRoot);
    expect((await activate()).status).toBe(400);
  });

  it("still admits a selection of another branch of the active checkout", async () => {
    const fixture = await localRouteFixture();
    await postLocal();
    fixture.admitWorkspaceSelection.mockClear();
    execFileSync("git", ["branch", "other-branch"], { cwd: repoRoot });

    const switched = await postLocal({ root: repoRoot, branch: "other-branch", requestedBy: "u" });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({
      active: { instance: { taskBranch: "other-branch" } },
    });

    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
  });

  it("returns 503 when the lifecycle is unavailable", async () => {
    expect((await postLocal()).status).toBe(503);
  });

  it("returns 503 when a lifecycle has no Local capability", async () => {
    await localRouteFixture();
    const lifecycle = deps.workspaceLifecycle;
    if (lifecycle === undefined) throw new Error("Local lifecycle was not composed");
    await rebuild({ workspaceLifecycle: { ...lifecycle, selectLocal: undefined } });
    expect((await postLocal()).status).toBe(503);
  });

  it.each(["root", "branch", "requestedBy"])(
    "rejects an absent or unsafe %s before checkout",
    async (field) => {
      const fixture = await localRouteFixture();
      for (const value of [undefined, "", "hidden\u0000field", 5]) {
        const response = await postLocal({
          root: repoRoot,
          branch: "main",
          requestedBy: "u",
          [field]: value,
        });
        expect(response.status).toBe(400);
      }
      expect(fixture.selectLocal).not.toHaveBeenCalled();
    },
  );

  it("rejects a repository that is not registered", async () => {
    const fixture = await localRouteFixture();
    deps.store.deleteProject(repoRoot);
    const response = await postLocal();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "MISSING_REPOSITORY" } });
    expect(fixture.pointer.get()).toBeUndefined();
  });

  it.each(["at-admission", "before-mutation"])("refuses a live run %s", async (phase) => {
    const hasLiveRun = vi.fn(() => phase === "at-admission");
    const fixture = await localRouteFixture(hasLiveRun);
    const admit = fixture.admitWorkspaceSelection.getMockImplementation();
    if (admit === undefined) throw new Error("Missing selection fixture");
    fixture.admitWorkspaceSelection.mockImplementationOnce(async () => {
      const release = await admit();
      if (phase === "before-mutation") expect(release).toBeTypeOf("function");
      hasLiveRun.mockReturnValue(true);
      return release;
    });
    const response = await postLocal();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.reserved()).toBe(0);
    expect(workbenchCheckoutHeld(repoRoot)).toBe(false);
    expect(fixture.selectLocal).not.toHaveBeenCalled();
  });

  it("refuses checkout when a run claims the slot between the selection read and the switch", async () => {
    const hasLiveRun = vi.fn(() => true);
    hasLiveRun.mockReturnValueOnce(false).mockReturnValueOnce(false);
    execFileSync("git", ["branch", "feature"], { cwd: repoRoot });
    const fixture = await localRouteFixture(hasLiveRun);
    const response = await postLocal({ root: repoRoot, branch: "feature", requestedBy: "u" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    expect(hasLiveRun).toHaveBeenCalledTimes(3);
    expect(fixture.selectLocal).not.toHaveBeenCalled();
    const head = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot });
    expect(head.toString().trim()).toBe("main");
  });

  it("refuses checkout when a run starts while the HTTP body is still arriving", async () => {
    let running = false;
    const hasLiveRun = vi.fn(() => running);
    const fixture = await localRouteFixture(hasLiveRun);
    const received = new Promise<void>((resolve) => {
      server.once("request", () => {
        resolve();
      });
    });
    const request = httpRequest(`${baseUrl()}/api/task-workspaces/local`, {
      method: "POST",
      headers: { ...csrfHeaders(), cookie: browser.cookie },
    });
    const response = new Promise<number>((resolve, reject) => {
      request.on("error", reject);
      request.on("response", (incoming) => {
        incoming.resume();
        incoming.on("end", () => {
          resolve(incoming.statusCode ?? 0);
        });
        incoming.on("error", reject);
      });
    });
    try {
      request.write('{"branch":"main",');
      await received;
      expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
      running = true;
      request.end(JSON.stringify({ root: repoRoot, requestedBy: "u" }).slice(1));
      expect(await response).toBe(409);
      expect(fixture.selectLocal).not.toHaveBeenCalled();
      expect(fixture.pointer.get()).toBeUndefined();
    } finally {
      request.destroy();
    }
  });

  it.each(["classified", "unexpected"])(
    "maps a %s activation failure with correlated evidence",
    async (kind) => {
      const fixture = await localRouteFixture();
      fixture.selectLocal.mockImplementation(() => {
        if (kind === "classified")
          throw new TaskWorkspaceError("BRANCH_CONFLICT", "Branch unavailable.");
        throw new Error("private-checkout-detail");
      });
      const response = await postLocal();
      expect(response.status).toBe(kind === "classified" ? 409 : 500);
      const body = await response.text();
      expect(body).toContain(kind === "classified" ? "BRANCH_CONFLICT" : "PROVISIONING_FAILED");
      expect(body).not.toContain("private-checkout-detail");
      expect(fixture.sink.events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ correlationId: "local-route-regression" }),
        ]),
      );
      expect(fixture.pointer.get()).toBeUndefined();
    },
  );
});

function deleteActive(): Promise<Response> {
  return browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
    method: "DELETE",
    headers: { ...csrfHeaders(), "X-Keiko-Correlation-Id": "clear-route-regression" },
  });
}

// #4666: a running run's authority is bound to the active workspace, so clearing it mid-run made
// the run's next tool call fail closed as workspace drift and ended the run as a model failure.
describe("DELETE /api/task-workspaces/active", () => {
  it("refuses to clear the workspace a running run is bound to, with correlated evidence", async () => {
    const hasLiveRun = vi.fn(() => false);
    const fixture = await localRouteFixture(hasLiveRun);
    expect((await postLocal()).status).toBe(200);
    const bound = fixture.pointer.get()?.workspaceId;
    hasLiveRun.mockReturnValue(true);
    fixture.admitWorkspaceSelection.mockClear();
    fixture.sink.events.length = 0;

    const response = await deleteActive();

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.pointer.get()?.workspaceId).toBe(bound);
    expect(fixture.sink.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          op: "task-workspace.lifecycle",
          correlationId: "clear-route-regression",
          errorKind: "conflict",
        }),
      ]),
    );
  });

  it("clears the active workspace once no run holds it", async () => {
    const fixture = await localRouteFixture();
    expect((await postLocal()).status).toBe(200);
    fixture.admitWorkspaceSelection.mockClear();

    const response = await deleteActive();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ active: null });
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.pointer.get()).toBeUndefined();
  });

  it("clears a pointer whose binding no longer proves, the way out of that drift", async () => {
    const fixture = await localRouteFixture();
    expect((await postLocal()).status).toBe(200);
    fixture.getActive.mockImplementation(() => {
      throw new TaskWorkspaceError("POINTER_DRIFT", "The active workspace drifted.");
    });
    fixture.admitWorkspaceSelection.mockClear();

    const response = await deleteActive();

    expect(response.status).toBe(200);
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.pointer.get()).toBeUndefined();
  });

  // A Local checkout renamed on disk reads as no active workspace, but its pointer stays stored; the
  // clear must still remove it, or the old binding returns with the directory (#4667).
  it("clears the pointer of a Local checkout that was renamed on disk", async () => {
    const fixture = await localRouteFixture();
    expect((await postLocal()).status).toBe(200);
    const moved = `${repoRoot}-moved`;
    renameSync(repoRoot, moved);
    try {
      // The binding no longer proves, while its pointer is still stored.
      expect(fixture.getActive("renamed-checkout")).toBeUndefined();
      expect(fixture.pointer.get()).toBeDefined();
      fixture.admitWorkspaceSelection.mockClear();

      const response = await deleteActive();

      expect(response.status).toBe(200);
      expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
      expect(fixture.pointer.get()).toBeUndefined();
    } finally {
      renameSync(moved, repoRoot);
    }
    // With the directory back, the cleared selection stays cleared.
    expect(fixture.getActive("renamed-checkout")).toBeUndefined();
  });

  it("keeps a held undo window when nothing is active to clear", async () => {
    const fixture = await localRouteFixture();

    const response = await deleteActive();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ active: null });
    expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
  });
});

describe("POST /api/task-workspaces/folder (owner decision 2026-10-30)", () => {
  let plainFolder: string;

  beforeEach(() => {
    plainFolder = realpathSync(mkdtempSync(join(tmpdir(), "keiko-plain-folder-")));
    writeFileSync(join(plainFolder, "notes.txt"), "plain folder\n");
  });

  afterEach(() => {
    rmSync(plainFolder, { recursive: true, force: true });
  });

  interface FolderRequestOptions {
    readonly slot?: number;
    readonly cookie?: string;
    readonly signal?: AbortSignal;
  }

  function folderPost(
    suffix: string,
    body: unknown,
    options: FolderRequestOptions = {},
  ): Promise<Response> {
    const headers = new Headers(csrfHeaders());
    if (options.slot !== undefined) headers.set(WORKBENCH_SLOT_HEADER, String(options.slot));
    if (options.cookie !== undefined) headers.set("Cookie", options.cookie);
    return browser.fetch(`${baseUrl()}/api/task-workspaces/folder${suffix}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  const intent = (): FolderWorkspaceSelectionIntent => ({ root: plainFolder, requestedBy: "u" });

  async function issuedFolderToken(options: FolderRequestOptions = {}): Promise<string> {
    const response = await folderPost("/attempt", intent(), options);
    expect(response.status).toBe(201);
    const { attemptToken } = (await response.json()) as { attemptToken: string };
    return attemptToken;
  }

  async function postFolder(
    body: Partial<FolderWorkspaceSelectionIntent> = intent(),
  ): Promise<Response> {
    const response = await folderPost("/attempt", body);
    if (response.status !== 201) return response;
    const { attemptToken } = (await response.json()) as { attemptToken: string };
    return folderPost("", { ...body, attemptToken });
  }

  async function folderRouteFixture(
    hasLiveRun = vi.fn(() => false),
    slot = 0,
  ): Promise<LocalRouteFixture> {
    const fixture = await localRouteFixture(hasLiveRun, slot);
    deps.store.createProject(plainFolder, "plain folder");
    return fixture;
  }

  type AdmissionSignal = ReturnType<typeof deferred<undefined>>;

  function holdFolderAdmission(
    fixture: LocalRouteFixture,
    beforeUndo: boolean,
  ): {
    readonly entered: AdmissionSignal;
    readonly gate: AdmissionSignal;
    readonly released: AdmissionSignal;
  } {
    const entered = deferred<undefined>();
    const gate = deferred<undefined>();
    const released = deferred<undefined>();
    fixture.setUndoWindowOpen(true);
    fixture.admitWorkspaceSelection.mockImplementationOnce(async (_correlationId, readmit) => {
      entered.resolve(undefined);
      let reserved = false;
      try {
        if (beforeUndo) await gate.promise;
        readmit?.();
        fixture.setUndoWindowOpen(false);
        if (!beforeUndo) await gate.promise;
        reserved = true;
        return (): void => {
          released.resolve(undefined);
        };
      } finally {
        if (!reserved) released.resolve(undefined);
      }
    });
    return { entered, gate, released };
  }

  it.each([
    { slot: 0, beforeUndo: true },
    { slot: 0, beforeUndo: false },
    { slot: 3, beforeUndo: true },
    { slot: 3, beforeUndo: false },
  ])(
    "fences a lost folder response in slot $slot (queued before Undo: $beforeUndo)",
    async ({ slot, beforeUndo }) => {
      const fixture = await folderRouteFixture(undefined, slot);
      const attemptToken = await issuedFolderToken({ slot });
      const admission = holdFolderAdmission(fixture, beforeUndo);
      const abort = new AbortController();
      const write = folderPost("", { ...intent(), attemptToken }, { slot, signal: abort.signal });
      const outcome = expect(write).rejects.toMatchObject({ name: "AbortError" });
      const cookie = browser.mintCookie();
      const relocated = { slot, cookie };
      const close = (): Promise<Response> => folderPost("/reconcile", { attemptToken }, relocated);
      try {
        await admission.entered.promise;
        abort.abort();
        await outcome;
        const expiredAt = performance.now() + 24 * 60 * 60 * 1_000;
        const clock = vi.spyOn(performance, "now").mockReturnValue(expiredAt);
        try {
          const pending = await close();
          expect(pending.status).toBe(202);
          expect(await pending.json()).toEqual({ settled: false });
        } finally {
          clock.mockRestore();
        }
        expect((await folderPost("", { ...intent(), attemptToken }, { slot })).status).toBe(404);
        expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
        expect(fixture.pointer.get()).toBeUndefined();
      } finally {
        admission.gate.resolve(undefined);
      }
      await admission.released.promise;
      // The acknowledge can be lost. Reconciliation remains idempotent on the same identifier.
      expect((await close()).status).toBe(200);
      const retry = await close();
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ settled: true });
      const actual = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
        headers: { Cookie: cookie, [WORKBENCH_SLOT_HEADER]: String(slot) },
      });
      expect(await actual.json()).toEqual({ active: null });
      expect(fixture.undoWindowOpen()).toBe(beforeUndo);
      expect(fixture.pointer.get()).toBeUndefined();
    },
  );

  function splitReconcile(): {
    readonly request: ReturnType<typeof httpRequest>;
    readonly response: Promise<Response>;
  } {
    const request = httpRequest(`${baseUrl()}/api/task-workspaces/folder/reconcile`, {
      method: "POST",
      headers: {
        ...csrfHeaders(),
        cookie: browser.cookie,
        "X-Keiko-Correlation-Id": "folder-reconcile-expiry",
      },
    });
    const response = new Promise<Response>((resolve, reject) => {
      request.on("error", reject);
      request.on("response", (incoming) => {
        let body = "";
        incoming.setEncoding("utf8").on("data", (chunk: string) => {
          body += chunk;
        });
        incoming.on("error", reject);
        incoming.on("end", () => {
          resolve(new Response(body, { status: incoming.statusCode ?? 500 }));
        });
      });
    });
    return { request, response };
  }

  it("requires a current browser session when the reconcile body finishes", async () => {
    let now = Date.now();
    const lifetime = 60_000;
    browser = createPairedBrowserFixture({ now: () => now, absoluteTtlMs: lifetime });
    const fixture = await folderRouteFixture();
    const attemptToken = await issuedFolderToken();
    const admission = holdFolderAdmission(fixture, true);
    const write = folderPost("", { ...intent(), attemptToken });
    await admission.entered.promise;

    const verified = deferred<undefined>();
    const verify = browser.channel.verifySession;
    const spy = vi
      .spyOn(browser.channel, "verifySession")
      .mockImplementation((cookie, observation, options) => {
        const session = verify(cookie, observation, options);
        if (
          observation?.correlationId === "folder-reconcile-expiry" &&
          options?.refreshInactivity === false &&
          session !== undefined
        )
          verified.resolve(undefined);
        return session;
      });
    const { request, response } = splitReconcile();
    try {
      request.write('{"attemptToken":');
      await verified.promise;
      now += lifetime;
      request.end(`${JSON.stringify(attemptToken)}}`);
      const expired = await response;
      expect(expired.status).toBe(401);
      expect(await expired.json()).toMatchObject({ error: { code: "BROWSER_SESSION_REQUIRED" } });
      const cookie = browser.mintCookie();
      const pending = await folderPost("/reconcile", { attemptToken }, { cookie });
      expect(pending.status).toBe(202);
      expect(await pending.json()).toEqual({ settled: false });
    } finally {
      spy.mockRestore();
      request.destroy();
      admission.gate.resolve(undefined);
      await write;
    }
    expect(fixture.pointer.get()).toBeUndefined();
  });

  it("never admits a missing or retired token and does not close an unrelated attempt", async () => {
    const fixture = await folderRouteFixture();
    const live = await issuedFolderToken();
    const retired = await issuedFolderToken();
    const close = await folderPost("/reconcile", { attemptToken: retired });
    expect(close.status).toBe(200);
    expect(await close.json()).toEqual({ settled: true });
    expect((await folderPost("", intent())).status).toBe(404);
    expect((await folderPost("", { ...intent(), attemptToken: retired })).status).toBe(404);
    expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
    expect((await folderPost("", { ...intent(), attemptToken: live })).status).toBe(200);
    expect((await folderPost("", { ...intent(), attemptToken: live })).status).toBe(404);
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
  });

  it("does not apply an attempt from another session or expose it at another slot", async () => {
    const fixture = await folderRouteFixture(undefined, 3);
    const attemptToken = await issuedFolderToken({ slot: 3 });
    const cookie = browser.mintCookie();
    expect((await folderPost("", { ...intent(), attemptToken }, { slot: 3, cookie })).status).toBe(
      404,
    );
    const otherSlot = await folderPost("/reconcile", { attemptToken }, { slot: 0, cookie });
    expect(otherSlot.status).toBe(404);
    expect(await otherSlot.json()).toMatchObject({
      error: { code: "FOLDER_SELECTION_ATTEMPT_UNAVAILABLE" },
    });
    expect((await folderPost("", { ...intent(), attemptToken }, { slot: 3 })).status).toBe(200);
    expect(fixture.pointer.get()?.workspaceId).toMatch(/^folder:/u);
  });

  it("refuses an expired issuance without admitting a write", async () => {
    const fixture = await folderRouteFixture();
    const attemptToken = await issuedFolderToken();
    const clock = vi
      .spyOn(performance, "now")
      .mockReturnValue(performance.now() + 24 * 60 * 60 * 1_000);
    try {
      expect((await folderPost("", { ...intent(), attemptToken })).status).toBe(404);
      expect((await folderPost("/reconcile", { attemptToken })).status).toBe(404);
      expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects a receipt issued by a replaced installation channel", async () => {
    const fixture = await folderRouteFixture();
    const attemptToken = await issuedFolderToken();
    const replacement = createPairedBrowserFixture();
    await rebuild({ ...deps, codingAppSessionChannel: replacement.channel });
    const options = { cookie: replacement.cookie };
    expect((await folderPost("", { ...intent(), attemptToken }, options)).status).toBe(404);
    expect((await folderPost("/reconcile", { attemptToken }, options)).status).toBe(404);
    expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
    expect((await postFolderWithReplacement(options)).status).toBe(200);
  });

  async function postFolderWithReplacement(options: FolderRequestOptions): Promise<Response> {
    const attemptToken = await issuedFolderToken(options);
    return folderPost("", { ...intent(), attemptToken }, options);
  }

  it("binds a registered ordinary folder without a base branch and returns its folder binding", async () => {
    const fixture = await folderRouteFixture();
    const response = await postFolder();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      active: {
        instance: {
          workspaceKind: "folder",
          executionLocation: "local",
          repositoryRoot: plainFolder,
        },
        binding: { activeRoot: plainFolder },
      },
    });
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledTimes(1);
    expect(fixture.pointer.get()?.workspaceId).toMatch(/^folder:/u);
    const active = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`);
    expect(await active.json()).toMatchObject({
      active: { instance: { workspaceKind: "folder" } },
    });
  });

  it("refuses a repository and leaves the pointer alone", async () => {
    const fixture = await folderRouteFixture();
    deps.store.createProject(repoRoot, "repository");
    const response = await postFolder({ root: repoRoot, requestedBy: "u" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "FOLDER_IS_REPOSITORY" } });
    expect(fixture.pointer.get()).toBeUndefined();
  });

  // The folder was a repository whose worktree this Workbench used, and lost its `.git` since.
  it("opens a folder after a worktree only when the person chose it", async () => {
    const fixture = await folderRouteFixture();
    deps.store.createProject(repoRoot, "repository");
    const worktree = (await (await provision("t1")).json()) as ProvisionBody;
    const activated = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ workspaceId: worktree.instance.workspaceId, requestedBy: "u" }),
    });
    expect(activated.status).toBe(200);
    rmSync(join(repoRoot, ".git"), { recursive: true, force: true });
    const folder = { root: repoRoot, requestedBy: "u" } as const;
    const refused = await postFolder(folder);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "PLACE_CHOICE_REQUIRED" } });
    // The worktree lost its repository and with it the pointer; what the Workbench knew stays.
    expect(fixture.pointer.get()).toBeUndefined();
    // The choice belongs to the reserved request: it cannot be added to it afterwards.
    const { attemptToken } = (await (await folderPost("/attempt", folder)).json()) as {
      attemptToken: string;
    };
    const added = await folderPost("", { ...folder, placeChosen: true, attemptToken });
    expect(added.status).toBe(404);
    expect((await postFolder({ ...folder, placeChosen: true })).status).toBe(200);
    expect(fixture.pointer.get()?.workspaceId).toMatch(/^folder:/u);
    expect(
      fixture.sink.events.filter((event) => event.extra?.placeChoice === "person"),
    ).toHaveLength(1);
  });

  it("refuses an unregistered folder and a missing requester before selecting", async () => {
    const fixture = await folderRouteFixture();
    expect((await postFolder({ root: plainFolder })).status).toBe(400);
    deps.store.deleteProject(plainFolder);
    expect((await postFolder()).status).toBe(400);
    expect(fixture.pointer.get()).toBeUndefined();
  });

  it("refuses while a coding run is live", async () => {
    const fixture = await folderRouteFixture(vi.fn(() => true));
    const response = await postFolder();
    expect(response.status).toBe(409);
    expect(fixture.pointer.get()).toBeUndefined();
  });

  it("returns 503 when the lifecycle has no folder capability", async () => {
    await folderRouteFixture();
    const lifecycle = deps.workspaceLifecycle;
    if (lifecycle === undefined) throw new Error("lifecycle was not composed");
    await rebuild({ workspaceLifecycle: { ...lifecycle, selectFolder: undefined } });
    expect((await postFolder()).status).toBe(503);
  });
});

describe.skipIf(process.platform === "win32")(
  "selecting another repository while the active workspace's repository is unreadable",
  () => {
    function initRepository(root: string): void {
      mkdirSync(root);
      const git = (...args: string[]): void => {
        execFileSync("git", args, { cwd: root });
      };
      git("init", "-q", "-b", "main");
      git("config", "user.email", "test@keiko.example");
      git("config", "user.name", "Keiko Test");
      git("config", "commit.gpgsign", "false");
      writeFileSync(join(root, "README.md"), "# a\n");
      git("add", "README.md");
      git("commit", "-q", "-m", "initial");
    }

    // A process that may override file permissions (root, CAP_DAC_OVERRIDE) still reads a mode-000
    // directory, so the fixture proves the denial it relies on before the test goes on.
    function deniesAccess(directory: string): boolean {
      try {
        readdirSync(directory);
        return false;
      } catch {
        return true;
      }
    }

    it("fails closed for the unreadable repository and never for another one", async (context) => {
      const parent = realpathSync(mkdtempSync(join(tmpdir(), "keiko-locked-")));
      const repoA = join(parent, "repo-a");
      initRepository(repoA);
      const fixture = await localRouteFixture();
      deps.store.createProject(repoA, "repo A");
      const provisioned = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({
          root: repoA,
          taskId: "locked-a",
          baseBranch: "main",
          requestedBy: "u",
        }),
      });
      const workspaceId = ((await provisioned.json()) as ProvisionBody).instance.workspaceId;
      const activated = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({ workspaceId, requestedBy: "u" }),
      });
      expect(activated.status).toBe(200);
      try {
        chmodSync(parent, 0o000);
        if (!deniesAccess(parent))
          context.skip("this process reads a mode-000 directory, so no denial can be produced");
        expect((await browser.fetch(`${baseUrl()}/api/task-workspaces/active`)).status).toBe(503);
        const selectB = await postLocal();
        expect(selectB.status).toBe(200);
        expect(await selectB.json()).toMatchObject({
          active: { instance: { repositoryRoot: repoRoot } },
        });
        expect(fixture.pointer.get()?.workspaceId).not.toBe(workspaceId);
        const selectA = await postLocal({ root: repoA, branch: "main", requestedBy: "u" });
        expect(selectA.status).not.toBe(200);
      } finally {
        chmodSync(parent, 0o700);
        rmSync(parent, { recursive: true, force: true });
      }
    });
  },
);

// #4667: pause, handoff and resume took the workspace away from a live run without asking it, so the
// run failed at its next tool call. Each one that touches the active binding is now a selection.
describe("lifecycle actions under a live run", () => {
  interface LiveRunFixture {
    readonly fixture: LocalRouteFixture;
    readonly active: string;
    readonly other: string;
    readonly setRunning: (running: boolean) => void;
  }

  async function liveRunFixture(): Promise<LiveRunFixture> {
    let running = false;
    const fixture = await localRouteFixture(vi.fn(() => running));
    const first = (await (await provision("t1")).json()) as ProvisionBody;
    const second = (await (await provision("t2")).json()) as ProvisionBody;
    const activated = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ workspaceId: first.instance.workspaceId, requestedBy: "u" }),
    });
    expect(activated.status).toBe(200);
    fixture.admitWorkspaceSelection.mockClear();
    return {
      fixture,
      active: first.instance.workspaceId,
      other: second.instance.workspaceId,
      setRunning: (next): void => {
        running = next;
      },
    };
  }

  function act(
    workspaceId: string,
    action: string,
    body: unknown = { requestedBy: "u" },
  ): Promise<Response> {
    return browser.fetch(`${baseUrl()}/api/task-workspaces/${workspaceId}/${action}`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify(body),
    });
  }

  it.each(["pause", "handoff"])("refuses to %s the active workspace", async (action) => {
    const { fixture, active, setRunning } = await liveRunFixture();
    setRunning(true);
    const response = await act(active, action);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.pointer.get()?.workspaceId).toBe(active);
    const read = await browser.fetch(`${baseUrl()}/api/task-workspaces/${active}`);
    expect(((await read.json()) as { instance: WorkspaceInstance }).instance.lifecycleState).toBe(
      "active",
    );
  });

  // Parallel Coding Workbenches (owner decision 2026-12-12): another Workbench may work in the same
  // workspace; a change that takes it from under that Workbench's live run is refused.
  function anotherWorkbench(
    activeWorkspaceId: string,
    block: FixtureRunBlock | undefined | (() => FixtureRunBlock | undefined),
    instance?: Partial<WorkspaceInstance>,
  ): void {
    const currentBlock =
      typeof block === "function" ? block : (): FixtureRunBlock | undefined => block;
    peerRun = {
      workspaceId: activeWorkspaceId,
      block: currentBlock,
      ...(instance === undefined ? {} : { instance }),
    };
  }

  it.each(["pause", "handoff"])(
    "refuses to %s a workspace another Workbench's run works in",
    async (action) => {
      const { other } = await liveRunFixture();
      anotherWorkbench(other, { cause: "run-executing", runId: "run-other" });
      const response = await act(other, action);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
      const read = await browser.fetch(`${baseUrl()}/api/task-workspaces/${other}`);
      expect(((await read.json()) as { instance: WorkspaceInstance }).instance.lifecycleState).toBe(
        "active",
      );
    },
  );

  it.each(["pause", "handoff"])(
    "refuses to %s a workspace when another Workbench's run starts while it waits for the workspace lock",
    async (action) => {
      const { other } = await liveRunFixture();
      let block: { readonly cause: string; readonly runId?: string } | undefined;
      anotherWorkbench(other, () => block);
      const lockRequests = vi.spyOn(__twMutex, "runExclusive");
      let response: Promise<Response> | undefined;
      await __twMutex.runExclusive([workspaceKey(other)], async () => {
        // Nothing runs in the other Workbench yet, so a check made before the lock would pass. The
        // transition now waits for this lock, and the other Workbench's run starts meanwhile.
        response = act(other, action);
        await vi.waitFor(() => {
          expect(lockRequests).toHaveBeenCalledTimes(2);
        });
        block = { cause: "run-executing", runId: "run-other" };
      });
      lockRequests.mockRestore();
      if (response === undefined) throw new Error("expected the transition request");
      const answered = await response;
      expect(answered.status).toBe(409);
      expect(await answered.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
      const read = await browser.fetch(`${baseUrl()}/api/task-workspaces/${other}`);
      expect(((await read.json()) as { instance: WorkspaceInstance }).instance.lifecycleState).toBe(
        "active",
      );
    },
  );

  it.each(["pause", "handoff"])(
    "refuses to %s the active workspace when this Workbench's own run starts while it waits for the workspace lock",
    async (action) => {
      const { active, setRunning } = await liveRunFixture();
      const lockRequests = vi.spyOn(__twMutex, "runExclusive");
      let response: Promise<Response> | undefined;
      await __twMutex.runExclusive([workspaceKey(active)], async () => {
        // The route's early check passes: nothing runs in this Workbench yet. Its own run starts
        // while the transition waits for this lock.
        response = act(active, action);
        await vi.waitFor(() => {
          expect(lockRequests).toHaveBeenCalledTimes(2);
        });
        setRunning(true);
      });
      lockRequests.mockRestore();
      if (response === undefined) throw new Error("expected the transition request");
      const answered = await response;
      expect(answered.status).toBe(409);
      expect(await answered.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
      const read = await browser.fetch(`${baseUrl()}/api/task-workspaces/${active}`);
      expect(((await read.json()) as { instance: WorkspaceInstance }).instance.lifecycleState).toBe(
        "active",
      );
    },
  );

  async function repositoryIdOf(workspaceId: string): Promise<string> {
    const read = await browser.fetch(`${baseUrl()}/api/task-workspaces/${workspaceId}`);
    return ((await read.json()) as { instance: WorkspaceInstance }).instance.repositoryId;
  }

  it.each(["activate", "resume"])(
    "keeps the pointer when this Workbench's own run starts while a %s awaits the pointer lock",
    async (entry) => {
      const { fixture, active, other, setRunning } = await liveRunFixture();
      if (entry === "resume") expect((await act(other, "pause")).status).toBe(200);
      const repositoryId = await repositoryIdOf(other);
      const lockRequests = vi.spyOn(__twMutex, "runExclusive");
      let response: Promise<Response> | undefined;
      await __twMutex.runExclusive([activePointerKey(repositoryId)], async () => {
        // The route's early admission passes: nothing runs in this Workbench yet. Its own run starts
        // on the current workspace while the switch waits for the pointer lock.
        response =
          entry === "resume"
            ? act(other, "resume")
            : browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
                method: "POST",
                headers: csrfHeaders(),
                body: JSON.stringify({ workspaceId: other, requestedBy: "u" }),
              });
        await vi.waitFor(() => {
          // This test's own hold is the first request for the pointer key; the switch's is next.
          expect(
            lockRequests.mock.calls.filter(([keys]) =>
              keys.includes(activePointerKey(repositoryId)),
            ),
          ).toHaveLength(2);
        });
        setRunning(true);
      });
      lockRequests.mockRestore();
      if (response === undefined) throw new Error("expected the switch request");
      const answered = await response;
      expect(answered.status).toBe(409);
      expect(await answered.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
      expect(fixture.pointer.get()?.workspaceId).toBe(active);
    },
  );

  function activateRequest(
    workspaceId: string,
    acquireLock = false,
    placeChosen?: true,
  ): Promise<Response> {
    return browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ workspaceId, requestedBy: "u", acquireLock, placeChosen }),
    });
  }

  it.each(["activate", "resume"])(
    "holds this Workbench's selection reservation until the %s has moved the pointer",
    async (entry) => {
      const { fixture, other } = await liveRunFixture();
      if (entry === "resume") expect((await act(other, "pause")).status).toBe(200);
      const repositoryId = await repositoryIdOf(other);
      const lockRequests = vi.spyOn(__twMutex, "runExclusive");
      let response: Promise<Response> | undefined;
      await __twMutex.runExclusive([activePointerKey(repositoryId)], async () => {
        response = entry === "resume" ? act(other, "resume") : activateRequest(other, true);
        await vi.waitFor(() => {
          expect(
            lockRequests.mock.calls.filter(([keys]) =>
              keys.includes(activePointerKey(repositoryId)),
            ),
          ).toHaveLength(2);
        });
        // Activation has already run; the pointer still waits. Every start of this Workbench is
        // refused while the reservation holds, so no run can begin on the old workspace now.
        expect(fixture.reserved()).toBe(1);
      });
      lockRequests.mockRestore();
      if (response === undefined) throw new Error("expected the switch request");
      expect((await response).status).toBe(200);
      expect(fixture.pointer.get()?.workspaceId).toBe(other);
      expect(fixture.reserved()).toBe(0);
    },
  );

  it("refuses an activation before it changes the target or takes its lock when this Workbench's run is live", async () => {
    const { fixture, active, other, setRunning } = await liveRunFixture();
    expect((await act(other, "pause")).status).toBe(200);
    setRunning(true);
    const response = await activateRequest(other, true);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    expect(fixture.pointer.get()?.workspaceId).toBe(active);
    const read = await browser.fetch(`${baseUrl()}/api/task-workspaces/${other}`);
    const instance = ((await read.json()) as { instance: WorkspaceInstance }).instance;
    expect(instance.lifecycleState).toBe("paused");
    expect(instance.lock).toBeNull();
    expect(fixture.reserved()).toBe(0);
  });

  it("releases the reservation of a clear, a Local reselect and a refused switch", async () => {
    const { fixture, other, setRunning } = await liveRunFixture();
    const cleared = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "DELETE",
      headers: csrfHeaders(),
    });
    expect(cleared.status).toBe(200);
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.pointer.get()).toBeUndefined();
    expect(fixture.reserved()).toBe(0);
    // A refusal at the pointer write (the belt-and-braces recheck) still releases it.
    const repositoryId = await repositoryIdOf(other);
    await __twMutex.runExclusive([activePointerKey(repositoryId)], async () => {
      const pending = activateRequest(other);
      await vi.waitFor(() => {
        expect(fixture.reserved()).toBe(1);
      });
      setRunning(true);
      await Promise.resolve();
      void pending.then(async (answered) => {
        expect(answered.status).toBe(409);
        await answered.body?.cancel();
      });
    });
    await vi.waitFor(() => {
      expect(fixture.reserved()).toBe(0);
    });
  });

  it.each(["activate", "resume"])(
    "moves the pointer on %s when no run starts while it awaits the pointer lock",
    async (entry) => {
      const { fixture, other } = await liveRunFixture();
      if (entry === "resume") expect((await act(other, "pause")).status).toBe(200);
      const response =
        entry === "resume"
          ? await act(other, "resume")
          : await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
              method: "POST",
              headers: csrfHeaders(),
              body: JSON.stringify({ workspaceId: other, requestedBy: "u" }),
            });
      expect(response.status).toBe(200);
      expect(fixture.pointer.get()?.workspaceId).toBe(other);
    },
  );

  it.each(["pause", "handoff"])(
    "refuses to %s a workspace whose run in another Workbench still keeps its undo window",
    async (action) => {
      const { other } = await liveRunFixture();
      anotherWorkbench(other, {
        cause: "runtime-slot-held",
        runId: "run-other",
        undoWindowOpen: true,
      });
      const response = await act(other, action);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    },
  );

  it("refuses to switch the branch of a checkout whose run in another Workbench keeps its undo window", async () => {
    const { fixture } = await liveRunFixture();
    anotherWorkbench(
      "ws-other-checkout",
      { cause: "runtime-slot-held", runId: "run-other", undoWindowOpen: true },
      { executionLocation: "local", repositoryRoot: repoRoot, taskBranch: "release" },
    );
    const response = await postLocal({
      root: repoRoot,
      branch: "main",
      requestedBy: "u",
      placeChosen: true,
    });
    expect(response.status).toBe(409);
    expect(fixture.selectLocal).not.toHaveBeenCalled();
  });

  it("pauses a workspace whose other Workbench only holds its settled runtime", async () => {
    const { other } = await liveRunFixture();
    anotherWorkbench(other, { cause: "runtime-slot-held", runId: "run-other" });
    expect((await act(other, "pause")).status).toBe(200);
  });

  it("refuses to switch the branch of a checkout another Workbench's run works in", async () => {
    const { fixture } = await liveRunFixture();
    anotherWorkbench(
      "ws-other-checkout",
      { cause: "run-executing", runId: "run-other" },
      { executionLocation: "local", repositoryRoot: repoRoot, taskBranch: "release" },
    );
    const response = await postLocal({
      root: repoRoot,
      branch: "main",
      requestedBy: "u",
      placeChosen: true,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    expect(fixture.selectLocal).not.toHaveBeenCalled();
  });

  it.each([
    ["a peer run", "RUN_ACTIVE"],
    ["a Git Client checkout claim", "LOCK_CONTENTION"],
  ] as const)(
    "preserves this Workbench's settled Undo window when a Local target is blocked by %s",
    async (blocker, refusalCode) => {
      const { fixture } = await liveRunFixture();
      fixture.setUndoWindowOpen(true);
      const pointer = fixture.pointer.get();
      let release: (() => void) | undefined;
      if (blocker === "a peer run") {
        anotherWorkbench(
          "ws-peer-checkout",
          { cause: "run-executing", runId: "run-peer" },
          { executionLocation: "local", repositoryRoot: repoRoot, taskBranch: "release" },
        );
      } else {
        release = holdWorkbenchCheckout(repoRoot);
      }

      try {
        const response = await postLocal({
          root: repoRoot,
          branch: "main",
          requestedBy: "u",
          placeChosen: true,
        });

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: refusalCode } });
        expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
        expect(fixture.undoWindowOpen()).toBe(true);
        expect(fixture.pointer.get()).toEqual(pointer);
        expect(fixture.selectLocal).not.toHaveBeenCalled();
      } finally {
        release?.();
      }
    },
  );

  it("refuses a Local selection while a Git Client branch switch holds the checkout", async () => {
    const { fixture } = await liveRunFixture();
    const release = holdWorkbenchCheckout(repoRoot);
    try {
      const response = await postLocal({
        root: repoRoot,
        branch: "main",
        requestedBy: "u",
        placeChosen: true,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "LOCK_CONTENTION" } });
      expect(fixture.selectLocal).not.toHaveBeenCalled();
    } finally {
      release?.();
    }
    await postLocal({
      root: repoRoot,
      branch: "main",
      requestedBy: "u",
      placeChosen: true,
    });
    expect(fixture.selectLocal).toHaveBeenCalledOnce();
  });

  // Codex review of #4681: activating a stored Local checkout by id switches it in place, so it
  // takes the same shared-checkout guard as the dedicated Local route.
  it("refuses to activate a stored Local checkout by id while a Git Client switch holds it", async () => {
    const { fixture, other } = await liveRunFixture();
    execFileSync("git", ["branch", "feature"], { cwd: repoRoot });
    const local = (await (
      await postLocal({ root: repoRoot, branch: "main", requestedBy: "u", placeChosen: true })
    ).json()) as { readonly active: { readonly instance: { readonly workspaceId: string } } };
    const localId = local.active.instance.workspaceId;
    expect((await activateRequest(other)).status).toBe(200);
    fixture.admitWorkspaceSelection.mockClear();
    fixture.setUndoWindowOpen(true);
    const head = (): string =>
      execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repoRoot })
        .toString()
        .trim();
    const release = holdWorkbenchCheckout(repoRoot);
    try {
      // The Git Client operation that holds the claim has moved HEAD and is still finishing.
      execFileSync("git", ["checkout", "-q", "feature"], { cwd: repoRoot });
      const refused = await activateRequest(localId, false, true);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: "LOCK_CONTENTION" } });
      expect(head()).toBe("feature");
      expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
      expect(fixture.undoWindowOpen()).toBe(true);
      expect(fixture.pointer.get()?.workspaceId).toBe(other);
    } finally {
      release?.();
    }
    expect((await activateRequest(localId, false, true)).status).toBe(200);
    expect(head()).toBe("main");
    expect(fixture.undoWindowOpen()).toBe(false);
    expect(workbenchCheckoutHeld(repoRoot)).toBe(false);
  });

  // #4931: whichever way a request reaches the person's own folder, a Workbench that last worked in a
  // worktree of this repository gets there only with their choice, and a refusal costs it nothing.
  it.each(["local", "active"] as const)(
    "opens the person's own folder through /%s after a worktree only when they chose it",
    async (route) => {
      const { fixture, active } = await liveRunFixture();
      const chosen = { root: repoRoot, branch: "main", requestedBy: "u", placeChosen: true };
      const stored = (await (await postLocal(chosen)).json()) as {
        readonly active: { readonly instance: { readonly workspaceId: string } };
      };
      expect((await activateRequest(active)).status).toBe(200);
      fixture.setUndoWindowOpen(true);
      fixture.admitWorkspaceSelection.mockClear();
      fixture.sink.events.length = 0;
      const select = (placeChosen?: unknown): Promise<Response> =>
        route === "local"
          ? postLocal({ root: repoRoot, branch: "main", requestedBy: "u", placeChosen })
          : browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
              method: "POST",
              headers: csrfHeaders(),
              body: JSON.stringify({
                workspaceId: stored.active.instance.workspaceId,
                requestedBy: "u",
                placeChosen,
              }),
            });
      for (const claim of [undefined, false, "true", 1, null]) {
        const refused = await select(claim);
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ error: { code: "PLACE_CHOICE_REQUIRED" } });
      }
      expect(fixture.pointer.get()?.workspaceId).toBe(active);
      expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
      expect(fixture.undoWindowOpen()).toBe(true);
      expect(
        fixture.sink.events.find((event) => event.extra?.failureKind === "PLACE_CHOICE_REQUIRED"),
      ).toMatchObject({ op: "task-workspace.lifecycle", errorKind: "authority-denied" });
      expect((await select(true)).status).toBe(200);
      expect(fixture.pointer.get()?.workspaceId).toBe(stored.active.instance.workspaceId);
      expect(
        fixture.sink.events.filter((event) => event.extra?.placeChoice === "person"),
      ).toHaveLength(1);
    },
  );

  it("holds the Local target while admitting the selection and releases it after the switch", async () => {
    const { fixture } = await liveRunFixture();
    const admit = fixture.admitWorkspaceSelection.getMockImplementation();
    if (admit === undefined) throw new Error("Missing selection fixture");
    fixture.setUndoWindowOpen(true);
    fixture.admitWorkspaceSelection.mockImplementationOnce(() => {
      expect(workbenchCheckoutHeld(repoRoot)).toBe(true);
      return admit();
    });
    const chosen = { root: repoRoot, branch: "main", requestedBy: "u", placeChosen: true };
    expect((await postLocal(chosen)).status).toBe(200);
    expect(fixture.undoWindowOpen()).toBe(false);
    expect(workbenchCheckoutHeld(repoRoot)).toBe(false);
  });

  // #4681: a pause or a handoff never touches a Local checkout, which other Workbenches may share
  // and whose branch only the shared-checkout claim may change: the lifecycle refuses both outright.
  it.each(["pause", "handoff"])("never lets %s take a Local checkout", async (action) => {
    await liveRunFixture();
    const chosen = { root: repoRoot, branch: "main", requestedBy: "u", placeChosen: true };
    const local = (await (await postLocal(chosen)).json()) as {
      readonly active: { readonly instance: { readonly workspaceId: string } };
    };
    const response = await act(local.active.instance.workspaceId, action);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ILLEGAL_TRANSITION" } });
  });

  it("refuses to switch a checkout another Workbench's run names by another spelling", async () => {
    const { fixture } = await liveRunFixture();
    const alias = join(mkdtempSync(join(tmpdir(), "keiko-checkout-alias-")), "repo");
    symlinkSync(repoRoot, alias);
    anotherWorkbench(
      "ws-other-checkout",
      { cause: "run-executing", runId: "run-other" },
      { executionLocation: "local", repositoryRoot: alias, taskBranch: "release" },
    );
    const response = await postLocal({
      root: repoRoot,
      branch: "main",
      requestedBy: "u",
      placeChosen: true,
    });
    expect(response.status).toBe(409);
    expect(fixture.selectLocal).not.toHaveBeenCalled();
  });

  it("opens the same checkout and branch another Workbench's run works in", async () => {
    const { fixture } = await liveRunFixture();
    anotherWorkbench(
      "ws-other-checkout",
      { cause: "run-executing", runId: "run-other" },
      { executionLocation: "local", repositoryRoot: repoRoot, taskBranch: "main" },
    );
    await postLocal({
      root: repoRoot,
      branch: "main",
      requestedBy: "u",
      placeChosen: true,
    });
    expect(fixture.selectLocal).toHaveBeenCalledOnce();
  });

  it("refuses to resume another workspace", async () => {
    const { fixture, active, other, setRunning } = await liveRunFixture();
    expect((await act(other, "pause")).status).toBe(200);
    setRunning(true);
    const response = await act(other, "resume");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    expect(fixture.pointer.get()?.workspaceId).toBe(active);
  });

  it("pauses a workspace that is not the active one without asking the run", async () => {
    const { fixture, active, other, setRunning } = await liveRunFixture();
    setRunning(true);
    expect((await act(other, "pause")).status).toBe(200);
    expect(fixture.admitWorkspaceSelection).not.toHaveBeenCalled();
    expect(fixture.pointer.get()?.workspaceId).toBe(active);
  });

  it("pauses the active workspace once no run is live", async () => {
    const { fixture, active } = await liveRunFixture();
    expect((await act(active, "pause")).status).toBe(200);
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
    expect(fixture.pointer.get()).toBeUndefined();
  });

  it("refuses to abandon the active workspace and leaves other repairs alone", async () => {
    const { fixture, active, other, setRunning } = await liveRunFixture();
    const repair = vi.fn<WorkspaceRepairService["repair"]>(() =>
      Promise.reject(new Error("repair stand-in")),
    );
    await rebuild({ ...deps, workspaceRepair: { repair } });
    setRunning(true);
    const body = { requestedBy: "u", strategy: "abandon-and-cleanup", operatorApproved: true };
    const refused = await act(active, "repair", body);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: "RUN_ACTIVE" } });
    expect(repair).not.toHaveBeenCalled();
    expect(fixture.pointer.get()?.workspaceId).toBe(active);
    await act(other, "repair", body);
    expect(repair).toHaveBeenCalledOnce();
    expect(fixture.admitWorkspaceSelection).toHaveBeenCalledOnce();
  });
});
