import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
// Route integration tests for the #446 active-binding routes. Drives the live createUiServer (CSRF +
// host check run for real) against the real lifecycle service composed over the real instance +
// active-pointer stores and a real provisioning service against a disposable git repository, so the
// shared-binding switch / pause / resume / handoff / clear paths are exercised end-to-end over HTTP.

import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
import { buildActiveWorkspacePointerStoreOverDatabase } from "./active-store.js";
import { createWorkspaceProvisioningService } from "./provisioning.js";
import { createWorkspaceLifecycleService } from "./lifecycle.js";
import type { WorkspaceLifecycleService, WorkspaceProvisioningService } from "./types.js";
import { createWorkspaceMutexRegistry } from "./mutex.js";

const __twMutex = createWorkspaceMutexRegistry();

let server: Server;
let staticRoot: string;
let repoRoot: string;
let createdRepositoryRoots: string[] = [];
let managedRoot: string;
let db: DatabaseSync;
let port: number;
let browser: ReturnType<typeof createPairedBrowserFixture>;
let deps: UiHandlerDeps;
let provisioning: WorkspaceProvisioningService;
let lifecycle: WorkspaceLifecycleService;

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
    handlerDeps: { ...handlerDeps, codingAppSessionChannel: browser.channel },
  });
}

function baseUrl(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

function csrfHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "X-Keiko-CSRF": "1" };
}

function buildServices(): void {
  const store = buildWorkspaceInstanceStoreOverDatabase(db);
  const pointerStore = buildActiveWorkspacePointerStoreOverDatabase(db);
  let n = 0;
  const newId = (): string => `id-${String(n++)}`;
  provisioning = createWorkspaceProvisioningService({
    store,
    evidenceStore: noopEvidence(),
    managedRoot,
    createAdapter: (workspace: WorkspaceInfo) =>
      createNodeGitWorktreeAdapter({ workspace, processEnv: { PATH: process.env.PATH ?? "" } }),
    redactString: (s: string): string => s,
    now: (): number => Date.now(),
    newId,
    mutex: __twMutex,
  });
  lifecycle = createWorkspaceLifecycleService({
    store,
    activePointerStore: pointerStore,
    managedRoot,
    provisioning,
    evidenceStore: noopEvidence(),
    redactString: (s: string): string => s,
    now: (): number => Date.now(),
    newId,
    mutex: __twMutex,
  });
}

// The repository a person selected is registered; only then may its workspace be selected (#4667).
function registeredRepositoryStore(): UiHandlerDeps["store"] {
  const store = createInMemoryUiStore();
  store.createProject(repoRoot, "binding fixture");
  return store;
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
    store: registeredRepositoryStore(),
    workspaceProvisioning: provisioning,
    workspaceLifecycle: lifecycle,
    ...override,
  };
}

async function rebuild(override: Partial<UiHandlerDeps> = {}): Promise<void> {
  await closeServer();
  deps = installWorkspaceWriteGuards(baseDeps(override));
  const built = await buildServer(deps);
  server = built.server;
  port = built.port;
}

async function provision(taskId: string, root: string = repoRoot): Promise<WorkspaceInstance> {
  const res = await browser.fetch(`${baseUrl()}/api/task-workspaces`, {
    method: "POST",
    headers: csrfHeaders(),
    body: JSON.stringify({ root, taskId, baseBranch: "main", requestedBy: "u" }),
  });
  const body = (await res.json()) as { instance: WorkspaceInstance };
  return body.instance;
}

interface ActiveBody {
  readonly active: {
    readonly instance: WorkspaceInstance;
    readonly binding: WorkspaceBinding;
    readonly pointer: { readonly workspaceId: string };
  } | null;
}

async function getActive(): Promise<ActiveBody> {
  const res = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`);
  expect(res.status).toBe(200);
  return (await res.json()) as ActiveBody;
}

async function setActive(workspaceId: string, headers = csrfHeaders()): Promise<Response> {
  return browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId, requestedBy: "u" }),
  });
}

async function action(
  workspaceId: string,
  verb: "pause" | "resume" | "handoff",
): Promise<Response> {
  return browser.fetch(`${baseUrl()}/api/task-workspaces/${workspaceId}/${verb}`, {
    method: "POST",
    headers: csrfHeaders(),
    body: JSON.stringify({ requestedBy: "u" }),
  });
}

// A disposable git repository with one commit on `main`. Every repository this suite provisions
// into is created here, and each one is torn down in `afterEach` — a second repository is what
// makes the rootless inventory listing falsifiable (a root-scoped implementation passes a
// single-repository assertion unchanged).
function createRepository(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-twb-repo-")));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@keiko.example"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Keiko Test"], { cwd: root });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: root });
  writeFileSync(join(root, "README.md"), "# demo\n");
  execFileSync("git", ["add", "README.md"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });
  createdRepositoryRoots.push(root);
  return root;
}

beforeEach(async () => {
  browser = createPairedBrowserFixture();
  staticRoot = await mkdtemp(join(tmpdir(), "keiko-twb-static-"));
  createdRepositoryRoots = [];
  repoRoot = createRepository();
  managedRoot = join(realpathSync(mkdtempSync(join(tmpdir(), "keiko-twb-mr-"))), "task-workspaces");
  db = new DatabaseSync(":memory:");
  runMigrations(db);
  buildServices();
  deps = installWorkspaceWriteGuards(baseDeps());
  const built = await buildServer(deps);
  server = built.server;
  port = built.port;
});

afterEach(async () => {
  await closeServer();
  resetServerLogger();
  db.close();
  await rm(staticRoot, { recursive: true, force: true });
  for (const root of createdRepositoryRoots) rmSync(root, { recursive: true, force: true });
  createdRepositoryRoots = [];
  rmSync(managedRoot, { recursive: true, force: true });
});

describe("active binding lifecycle over HTTP", () => {
  it("lists provisioned workspaces for a repository root", async () => {
    await provision("t1");
    await provision("t2");
    const res = await browser.fetch(
      `${baseUrl()}/api/task-workspaces?root=${encodeURIComponent(repoRoot)}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { instances: readonly WorkspaceInstance[] };
    expect(body.instances).toHaveLength(2);
  });

  // Two DIFFERENT repositories on purpose: `provision` always posts a `repoRoot`, so a listing that
  // is still scoped to one root returns both task ids from a single-repository fixture and passes
  // this test unchanged. The pairs are what prove the rootless read spans repositories, which is
  // the whole point of the switcher's global inventory (#3381 review).
  it("lists every managed workspace across repositories when no root is given", async () => {
    const otherRepoRoot = createRepository();
    await provision("t1");
    await provision("t2", otherRepoRoot);

    const res = await browser.fetch(`${baseUrl()}/api/task-workspaces`);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { instances: readonly WorkspaceInstance[] };
    const pairs = body.instances
      .map((item) => `${item.repositoryRoot}::${item.taskId}`)
      .sort((left, right) => left.localeCompare(right));
    expect(pairs).toEqual(
      [`${repoRoot}::t1`, `${otherRepoRoot}::t2`].sort((left, right) => left.localeCompare(right)),
    );
  });

  it("getActive is null before any switch (unbound mode)", async () => {
    const body = await getActive();
    expect(body.active).toBeNull();
  });

  it("refuses to switch to a workspace whose repository is no longer registered", async () => {
    const instance = await provision("t1");
    deps.store.deleteProject(repoRoot);
    const res = await setActive(instance.workspaceId);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "MISSING_REPOSITORY" } });
    expect((await getActive()).active).toBeNull();
    expect(deps.store.listProjects()).toEqual([]);
  });

  it("switch sets the active binding; the literal `active` route wins over :workspaceId", async () => {
    const instance = await provision("t1");
    const res = await setActive(instance.workspaceId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { binding: WorkspaceBinding };
    expect(body.binding.activeRoot).toBe(instance.managedWorktreePath);
    const active = await getActive();
    expect(active.active?.pointer.workspaceId).toBe(instance.workspaceId);
  });

  it("pause clears the active pointer, resume re-binds it", async () => {
    const instance = await provision("t1");
    await setActive(instance.workspaceId);
    const paused = await action(instance.workspaceId, "pause");
    expect(paused.status).toBe(200);
    expect((await getActive()).active).toBeNull();
    const resumed = await action(instance.workspaceId, "resume");
    expect(resumed.status).toBe(200);
    expect((await getActive()).active?.pointer.workspaceId).toBe(instance.workspaceId);
  });

  it("handoff moves a clean workspace to handoff-ready and keeps the pointer", async () => {
    const instance = await provision("t1");
    await setActive(instance.workspaceId);
    const res = await action(instance.workspaceId, "handoff");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { instance: WorkspaceInstance };
    expect(body.instance.lifecycleState).toBe("handoff-ready");
    expect((await getActive()).active?.pointer.workspaceId).toBe(instance.workspaceId);
  });

  it("DELETE clears the active binding", async () => {
    const instance = await provision("t1");
    await setActive(instance.workspaceId);
    const res = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "DELETE",
      headers: csrfHeaders(),
    });
    expect(res.status).toBe(200);
    expect((await getActive()).active).toBeNull();
  });

  it("rejects a switch without the CSRF guard (403)", async () => {
    const instance = await provision("t1");
    const res = await setActive(instance.workspaceId, { "Content-Type": "application/json" });
    expect(res.status).toBe(403);
  });

  it("logs an unsafe active-switch body once before lifecycle dispatch", async () => {
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
    const workspaceId = "Patient Jane private workspace";
    const requestedBy = `operator${String.fromCodePoint(0x200b)}private`;
    const correlationId = "route-activate-invalid-1";
    const res = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`, {
      method: "POST",
      headers: {
        ...csrfHeaders(),
        "X-Keiko-Correlation-Id": correlationId,
      },
      body: JSON.stringify({ workspaceId, requestedBy }),
    });

    expect(res.status).toBe(400);
    const events = activityLog.events.filter((event) => event.op === "task-workspace.lifecycle");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      correlationId,
      errorKind: "invalid-request",
      extra: { operation: "activate", failureKind: "INVALID_REQUEST" },
    });
    const formatted = activityLog.lines().join("\n");
    expect(formatted).not.toContain(workspaceId);
    expect(formatted).not.toContain(requestedBy);
  });

  it("does not duplicate a missing-workspace rejection across all activation boundaries", async () => {
    const activityLog = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
    const correlationId = "route-activate-service-rejection-1";
    const workspaceId = "Patient Jane missing workspace";
    const res = await setActive(workspaceId, {
      ...csrfHeaders(),
      "X-Keiko-Correlation-Id": correlationId,
    });

    expect(res.status).toBe(404);
    const events = activityLog.events.filter((event) => event.op === "task-workspace.lifecycle");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      correlationId,
      errorKind: "unavailable",
      extra: { operation: "activate", failureKind: "WORKSPACE_NOT_FOUND" },
    });
    expect(activityLog.lines().join("\n")).not.toContain(workspaceId);
  });

  it.each(["pause", "resume", "handoff"] as const)(
    "logs an invalid %s body once before lifecycle dispatch",
    async (operation) => {
      const activityLog = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink: activityLog, level: "debug" }));
      const workspaceId = "Patient Jane private workspace";
      const correlationId = `route-${operation}-invalid-1`;
      const res = await browser.fetch(
        `${baseUrl()}/api/task-workspaces/${encodeURIComponent(workspaceId)}/${operation}`,
        {
          method: "POST",
          headers: {
            ...csrfHeaders(),
            "X-Keiko-Correlation-Id": correlationId,
          },
          body: JSON.stringify({ requestedBy: "" }),
        },
      );

      expect(res.status).toBe(400);
      const events = activityLog.events.filter((event) => event.op === "task-workspace.lifecycle");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        correlationId,
        errorKind: "invalid-request",
        extra: { operation, failureKind: "INVALID_REQUEST" },
      });
      expect(activityLog.lines().join("\n")).not.toContain(workspaceId);
    },
  );

  it("returns 503 when the lifecycle service is not configured", async () => {
    await rebuild({ workspaceLifecycle: undefined });
    const raw = await browser.fetch(`${baseUrl()}/api/task-workspaces/active`);
    expect(raw.status).toBe(503);
    const body = (await raw.json()) as { error: { code: string } };
    expect(body.error.code).toBe("WORKSPACE_PROVISIONING_UNAVAILABLE");
  });
});
