import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reportServerLogFailure } from "@oscharko-dev/keiko-activity-log";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  windowsRunChoiceOffered,
  type OpenCodeRunProject,
} from "./coding-runtime/opencodeToolIsolation.js";
import type { UiHandlerDeps } from "./deps.js";
import { API_ROUTES, type RouteContext, type RouteResult } from "./routes.js";
import { createInMemoryUiStore, createNodeUiStore, type UiStore } from "./store/index.js";
import { deriveRepositoryId } from "./task-workspace/naming.js";
import { handleDeleteProject } from "./store-handlers.js";
import {
  handleGetWindowsRunChoice,
  handlePutWindowsRunChoice,
  storedWindowsRunIsolation,
} from "./windows-run-choice.js";
import { WorkspaceManifestService } from "./workspace-manifests.js";
import { inspectWorkspaceRootIdentity } from "./workspace-root-identity.js";

vi.mock(import("./workspace-root-identity.js"), async (original) => {
  const actual = await original();
  return { ...actual, inspectWorkspaceRootIdentity: vi.fn(actual.inspectWorkspaceRootIdentity) };
});
vi.mock(import("@oscharko-dev/keiko-activity-log"), async (original) => ({
  ...(await original()),
  reportServerLogFailure: vi.fn(),
}));

let root = "";
let repositoryId = "";
let store: UiStore;
let sink: ReturnType<typeof createBufferedServerLogSink>;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-run-choice-")));
  repositoryId = deriveRepositoryId(root);
  store = createInMemoryUiStore();
  store.createProject(root, "project");
  sink = createBufferedServerLogSink();
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

function context(body: string, repositoryPath?: string): RouteContext {
  const url = new URL("http://127.0.0.1/api/coding-workbench/windows-run-choice");
  if (repositoryPath !== undefined) url.searchParams.set("repositoryPath", repositoryPath);
  return {
    correlationId: "corr-run-choice",
    req: Readable.from([Buffer.from(body)]) as RouteContext["req"],
    res: {} as RouteContext["res"],
    params: {},
    url,
  };
}

const read = (
  repositoryPath?: string,
  windowsRunChoiceOffered = true,
  record: (diagnostic: unknown) => void = vi.fn(),
): RouteResult =>
  handleGetWindowsRunChoice(context("", repositoryPath), {
    store,
    windowsRunChoiceOffered,
    diagnostics: { record },
  });

const write = (body: unknown, windowsRunChoiceOffered = true): Promise<RouteResult> =>
  handlePutWindowsRunChoice(context(typeof body === "string" ? body : JSON.stringify(body)), {
    store,
    activityLog: sink,
    diagnostics: { record: vi.fn() },
    windowsRunChoiceOffered,
  });

/** What the panel showed for this path, sent back with the choice as the interface does. */
const shownFolder = (repositoryPath: string): { readonly folder?: string } => {
  const { folder } = read(repositoryPath).body as { readonly folder?: string };
  return folder === undefined ? {} : { folder };
};

/** A worktree stands for its repository, so the panel of a worktree shows that folder. */
const chooseForWorktree = (worktree: string, repositoryRoot: string): unknown => ({
  repositoryPath: worktree,
  choice: "standalone",
  expectedRevision: 0,
  ...shownFolder(repositoryRoot),
});

const choose = (choice: string, expectedRevision = 0, repositoryPath = root): unknown => ({
  repositoryPath,
  choice,
  expectedRevision,
  ...shownFolder(repositoryPath),
});

const storeChoice = (): unknown =>
  store.updateWindowsRunChoice({
    repositoryId,
    projectPath: root,
    folderIdentity: inspectWorkspaceRootIdentity(root).objectIdentityDigest,
    choice: "standalone",
    expectedRevision: 0,
  });

type Lifecycle = UiHandlerDeps["workspaceLifecycle"];

const lifecycleOf = (managedWorktreePath: string, repositoryRoot: string): Lifecycle =>
  ({ listAll: () => [{ managedWorktreePath, repositoryRoot }] }) as unknown as Lifecycle;

const isolationOf = (
  workspaceLifecycle?: Lifecycle,
  record: (diagnostic: unknown) => void = vi.fn(),
): ReturnType<typeof storedWindowsRunIsolation> =>
  storedWindowsRunIsolation({ store, workspaceLifecycle, diagnostics: { record } }, true);

describe("the choice of how a project runs on Windows", () => {
  it("refuses the way out when another folder took the place of the one that was shown", async () => {
    const approval = choose("standalone");
    renameSync(root, `${root}-before`);
    mkdirSync(root);
    try {
      expect(await write(approval)).toMatchObject({
        status: 409,
        body: { error: { code: "CONFLICT" } },
      });
      expect(read(root).body).toMatchObject({ choice: "sandbox", revision: 0 });
      expect(await write(choose("standalone"))).toMatchObject({ status: 200 });
    } finally {
      rmSync(`${root}-before`, { recursive: true, force: true });
    }
  });

  it("refuses the way out when the request does not say which folder was shown", async () => {
    const approval = { repositoryPath: root, choice: "standalone", expectedRevision: 0 };
    expect(await write(approval)).toMatchObject({ status: 409 });
  });

  it("starts in the sandbox, is stored with one line in the log, and can be taken back", async () => {
    expect(read(root)).toMatchObject({
      status: 200,
      body: { offered: true, repositoryId, choice: "sandbox", revision: 0 },
    });
    const chosen = { offered: true, repositoryId, choice: "standalone", revision: 1 };
    expect(await write(choose("standalone"))).toMatchObject({ status: 200, body: chosen });
    expect(read(root).body).toEqual({ ...chosen, ...shownFolder(root) });
    // Going back is never refused as stale: it can only protect more.
    expect(await write(choose("sandbox", 0))).toMatchObject({
      status: 200,
      body: { choice: "sandbox", revision: 2 },
    });
    const lines = sink.events.map((record) =>
      expectActivityLogProof(
        "runtime.windows-run-choice.changed.line",
        formatActivityLogProofLine(record),
      ),
    );
    expect(lines).toMatchObject([
      { repositoryId, choice: "standalone", revision: 1 },
      { repositoryId, choice: "sandbox", revision: 2 },
    ]);
    expect(sink.events[0]?.correlationId).toBe("corr-run-choice");
    expect(JSON.stringify(sink.events)).not.toContain(root);
  });

  it("refuses a stale way out of the sandbox", async () => {
    await write(choose("standalone"));
    await write(choose("sandbox", 1));
    expect(await write(choose("standalone", 1))).toMatchObject({
      status: 409,
      body: { error: { code: "CONFLICT" } },
    });
    expect(store.readWindowsRunChoice(repositoryId)?.choice).toBe("sandbox");
  });

  it("stores the choice under the project id a run of that folder carries", async () => {
    // Windows keeps one spelling on record however a folder was typed; runs use that spelling.
    const onRecord = join(root, "On-Record");
    const typed = join(root, "typed");
    mkdirSync(onRecord);
    symlinkSync(onRecord, typed, "junction");
    store.createProject(typed, "typed");
    const recorded = join(root, "ON-RECORD");
    mkdirSync(recorded, { recursive: true });
    const native = vi.spyOn(realpathSync, "native").mockReturnValue(recorded);
    try {
      const runs = deriveRepositoryId(recorded);
      expect(await write(choose("standalone", 0, typed))).toMatchObject({
        body: { repositoryId: runs },
      });
      expect(read(typed).body).toMatchObject({ repositoryId: runs, choice: "standalone" });
      const run = { runId: "run-choice-0001", projectId: runs, workspaceRoot: typed };
      expect(isolationOf()(run)).toBe("standalone");
    } finally {
      native.mockRestore();
    }
  });

  it("shares the Windows choice with an exact verified Workbench execution root", async () => {
    const checkout = join(root, "checkout");
    const registration = join(root, "linked");
    mkdirSync(checkout);
    symlinkSync(checkout, registration, "junction");
    store.createProject(registration, "linked project");
    const projectId = deriveRepositoryId(checkout);
    expect(read(checkout)).toMatchObject({
      status: 200,
      body: { offered: true, repositoryId: projectId, choice: "sandbox", revision: 0 },
    });
    const unregistered = join(root, "unregistered");
    symlinkSync(checkout, unregistered, "junction");
    expect(read(unregistered).status).toBe(409);
    expect((await write(choose("standalone", 0, unregistered))).status).toBe(409);
    const updated = await write(choose("standalone", 0, checkout));
    expect(updated).toMatchObject({
      status: 200,
      body: { offered: true, repositoryId: projectId, choice: "standalone", revision: 1 },
    });
    expect(read(registration).body).toEqual(updated.body);
    const remove = context("");
    remove.url.searchParams.set("path", registration);
    const deps = { store, diagnostics: { record: vi.fn() } } as unknown as UiHandlerDeps;
    expect(await handleDeleteProject(remove, deps)).toMatchObject({ status: 204 });
    expect(store.readWindowsRunChoice(projectId)?.choice).not.toBe("standalone");
  });

  it("binds a linked Workbench approval to the folder shown and allows offline withdrawal", async () => {
    const checkout = join(root, "active");
    const registration = join(root, "linked");
    mkdirSync(checkout);
    symlinkSync(checkout, registration, "junction");
    store.createProject(registration, "linked project");
    const { folder } = shownFolder(checkout);
    expect(folder).toMatch(/^[a-f0-9]{64}$/u);
    const missing = { repositoryPath: checkout, choice: "standalone", expectedRevision: 0 };
    expect(await write(missing)).toMatchObject({
      status: 409,
      body: { error: { code: "CONFLICT" } },
    });
    expect(sink.events).toEqual([]);
    const admitted = await write({ ...missing, folder });
    expect(admitted).toMatchObject({ status: 200, body: { folder, revision: 1 } });
    renameSync(checkout, join(root, "moved"));
    const offline = read(checkout);
    expect(offline.body).toMatchObject({ choice: "standalone", revision: 1 });
    expect(offline.body).not.toHaveProperty("folder");
    const withdrawal = await write({ ...missing, choice: "sandbox", expectedRevision: 1 });
    expect(withdrawal).toMatchObject({ status: 200, body: { choice: "sandbox", revision: 2 } });
    expect(withdrawal.body).not.toHaveProperty("folder");
  });

  it("refuses a stale Workbench execution root before read and apply", async () => {
    const checkout = join(root, "prior");
    const registration = join(root, "linked");
    const replacement = join(root, "replacement");
    mkdirSync(checkout);
    mkdirSync(replacement);
    symlinkSync(checkout, registration, "junction");
    store.createProject(registration, "linked project");
    expect(read(checkout)).toMatchObject({ status: 200, body: { revision: 0 } });

    rmSync(registration, { recursive: true });
    symlinkSync(replacement, registration, "junction");

    expect(read(checkout).status).toBe(409);
    expect((await write(choose("standalone", 0, checkout))).status).toBe(409);
    expect(store.readWindowsRunChoice(deriveRepositoryId(checkout))).toBeUndefined();
    expect(store.readWindowsRunChoice(deriveRepositoryId(replacement))).toBeUndefined();
    expect(sink.events).toEqual([]);
  });

  it("requires the same filesystem object at a verified Workbench execution root", async () => {
    const checkout = join(root, "prior");
    const registration = join(root, "linked");
    mkdirSync(checkout);
    symlinkSync(checkout, registration, "junction");
    store.createProject(registration, "linked project");
    renameSync(checkout, join(root, "saved"));
    mkdirSync(checkout);

    expect(read(checkout).status).toBe(409);
    expect((await write(choose("standalone", 0, checkout))).status).toBe(409);
    expect(store.readWindowsRunChoice(deriveRepositoryId(checkout))).toBeUndefined();
  });

  it("keeps the verified Workbench root when managed-worktree lookup sees a replaced path", async () => {
    const checkout = join(root, "checkout");
    const registration = join(root, "linked");
    const otherRepository = join(root, "other");
    const otherWorktree = join(otherRepository, "worktree");
    mkdirSync(checkout);
    mkdirSync(otherWorktree, { recursive: true });
    symlinkSync(checkout, registration, "junction");
    store.createProject(registration, "linked project");
    store.createProject(otherRepository, "other project");
    let changed = false;
    const deps = {
      store,
      activityLog: sink,
      windowsRunChoiceOffered: true,
      get workspaceLifecycle(): Lifecycle {
        if (!changed) {
          changed = true;
          renameSync(checkout, join(root, "saved"));
          symlinkSync(otherWorktree, checkout, "junction");
        }
        return lifecycleOf(otherWorktree, otherRepository);
      },
    };

    const body = JSON.stringify(choose("standalone", 0, checkout));
    expect(await handlePutWindowsRunChoice(context(body), deps)).toMatchObject({ status: 409 });
    expect(changed).toBe(true);
    expect(store.readWindowsRunChoice(deriveRepositoryId(checkout))).toBeUndefined();
    expect(store.readWindowsRunChoice(deriveRepositoryId(otherRepository))).toBeUndefined();
    expect(sink.events).toEqual([]);
  });

  it("stores the choice of a managed worktree for its repository", async () => {
    const worktree = join(root, "worktree");
    mkdirSync(worktree);
    store.createProject(worktree, "worktree");
    const deps = {
      store,
      activityLog: sink,
      windowsRunChoiceOffered: true,
      workspaceLifecycle: lifecycleOf(worktree, root),
    };
    const body = JSON.stringify(chooseForWorktree(worktree, root));
    expect(await handlePutWindowsRunChoice(context(body), deps)).toMatchObject({
      body: { repositoryId, choice: "standalone" },
    });
    expect(handleGetWindowsRunChoice(context("", worktree), deps).body).toEqual(read(root).body);
  });

  it("answers for a folder that is gone as for one nobody opened", async () => {
    rmSync(root, { recursive: true, force: true });
    expect(read(root).status).toBe(409);
    expect((await write(choose("standalone"))).status).toBe(409);
  });

  it("returns the persisted choice when the Activity Log refuses a choice", async () => {
    const failure = new Error("fixture Activity Log unavailable");
    vi.spyOn(sink, "write").mockImplementation(() => {
      throw failure;
    });
    expect(await write(choose("standalone"))).toMatchObject({
      status: 200,
      body: { choice: "standalone", revision: 1 },
    });
    expect(read(root).body).toMatchObject({ choice: "standalone", revision: 1 });
    expect(reportServerLogFailure).toHaveBeenCalledExactlyOnceWith(failure, {
      op: "runtime.windows-run-choice.changed",
      correlationId: "corr-run-choice",
      loss: "event-dropped",
    });
  });

  it("lets the person withdraw a stored choice while the project folder is unavailable", async () => {
    const otherProject = join(root, "elsewhere");
    mkdirSync(otherProject);
    store.createProject(otherProject, "another project");
    expect((await write(choose("standalone"))).status).toBe(200);
    const unavailable = `${root}-unavailable`;
    renameSync(root, unavailable);
    try {
      expect(await write(choose("standalone", 1))).toMatchObject({
        status: 409,
        body: { error: { code: "WINDOWS_RUN_CHOICE_FOLDER_UNPROVEN" } },
      });
      expect((await write(choose("sandbox", 1, otherProject))).status).toBe(409);
      expect(read(root)).toMatchObject({
        status: 200,
        body: { repositoryId, choice: "standalone" },
      });
      expect(await write(choose("sandbox"))).toMatchObject({
        status: 200,
        body: { repositoryId, choice: "sandbox", revision: 2 },
      });
      expect(read(root).body).toMatchObject({ choice: "sandbox", revision: 2 });
    } finally {
      renameSync(unavailable, root);
    }
    expect(read(root).body).toMatchObject({ choice: "sandbox", revision: 2 });
  });

  it("lets a verified linked Workbench withdraw its saved choice after the checkout goes offline", async () => {
    const checkout = join(root, "checkout");
    const registration = join(root, "linked");
    const offline = join(root, "offline");
    mkdirSync(checkout);
    symlinkSync(checkout, registration, "junction");
    store.createProject(registration, "linked project");
    const projectId = deriveRepositoryId(checkout);
    expect(await write(choose("standalone", 0, checkout))).toMatchObject({
      status: 200,
      body: { repositoryId: projectId, choice: "standalone", revision: 1 },
    });

    renameSync(checkout, offline);
    const run = { runId: "run-choice-offline", projectId, workspaceRoot: checkout };
    expect(isolationOf()(run)).not.toBe("standalone");
    expect(read(checkout)).toMatchObject({
      status: 200,
      body: { repositoryId: projectId, choice: "standalone", revision: 1 },
    });
    expect(await write(choose("standalone", 1, checkout))).toMatchObject({
      status: 409,
      body: { error: { code: "WINDOWS_RUN_CHOICE_FOLDER_UNPROVEN" } },
    });
    expect(await write(choose("sandbox", 1, checkout))).toMatchObject({
      status: 200,
      body: { repositoryId: projectId, choice: "sandbox", revision: 2 },
    });
    renameSync(offline, checkout);
    expect(isolationOf()(run)).toBe("sandbox");
  });

  it("uses the saved choice of the offline checkout after its registration reconnects", async () => {
    const first = join(root, "first");
    const second = join(root, "second");
    const registration = join(root, "linked");
    mkdirSync(first);
    mkdirSync(second);
    symlinkSync(first, registration, "junction");
    store.createProject(registration, "linked project");
    expect(await write(choose("standalone", 0, first))).toMatchObject({ status: 200 });
    expect(await write(choose("standalone", 1, first))).toMatchObject({ status: 200 });

    rmSync(registration, { recursive: true });
    symlinkSync(second, registration, "junction");
    store.reconnectProject(registration);
    const repositoryId = deriveRepositoryId(second);
    expect(await write(choose("sandbox", 0, second))).toMatchObject({
      status: 200,
      body: { repositoryId, choice: "sandbox", revision: 1 },
    });
    expect(store.readWindowsRunChoice(deriveRepositoryId(first))).toMatchObject({
      choice: "sandbox",
      revision: 3,
    });

    renameSync(second, join(root, "offline"));
    expect(read(second)).toMatchObject({
      status: 200,
      body: { repositoryId, choice: "sandbox", revision: 1 },
    });
    expect(await write(choose("sandbox", 1, second))).toMatchObject({
      status: 200,
      body: { repositoryId, choice: "sandbox", revision: 2 },
    });
    expect(store.readWindowsRunChoice(deriveRepositoryId(first))?.revision).toBe(3);
  });

  it("answers only for a project the person opened", async () => {
    for (const path of [undefined, "/never/opened", `${root}/below`]) {
      expect(read(path).status).toBe(409);
      if (path !== undefined) expect((await write(choose("standalone", 0, path))).status).toBe(409);
    }
    expect(sink.events).toEqual([]);
  });

  it.each([
    ["no body", "", 400],
    ["no JSON", "{", 400],
    ["an unknown way", choose("none"), 400],
    ["an unknown field", { ...(choose("standalone") as object), repositoryId: "x" }, 400],
    ["a negative revision", choose("standalone", -1), 400],
    ["a body like a refusal", { status: 200, body: {} }, 400],
    ["a body like the reader's refusal of a large one", { status: 413, body: {} }, 400],
    ["too much", { ...(choose("standalone") as object), extra: "x".repeat(9_000) }, 400],
  ])("refuses %s", async (_label, body, status) => {
    expect((await write(body)).status).toBe(status);
    expect(store.readWindowsRunChoice(repositoryId)).toBeUndefined();
  });

  it("says that there is nothing to choose, and stores nothing, where it is not offered", async () => {
    expect(read(root, false)).toMatchObject({ status: 200, body: { offered: false } });
    expect(await write(choose("standalone"), false)).toMatchObject({
      status: 409,
      body: { error: { code: "WINDOWS_RUN_CHOICE_NOT_OFFERED" } },
    });
    expect(store.readWindowsRunChoice(repositoryId)).toBeUndefined();
  });
});

describe("the way to the choice", () => {
  it.each([
    ["GET", handleGetWindowsRunChoice],
    ["PUT", handlePutWindowsRunChoice],
  ])("answers %s on its own address", (method, handler) => {
    const { pathname } = context("").url;
    const route = API_ROUTES.find((entry) => entry.method === method && entry.pattern === pathname);
    expect(route?.handler).toBe(handler);
  });
});

describe("what a new run gets of the choice", () => {
  const project = (): OpenCodeRunProject => ({
    runId: "run-choice-0001",
    projectId: repositoryId,
    workspaceRoot: root,
  });

  it("is found by the project, and is nothing while nothing is stored", () => {
    const resolve = isolationOf();
    expect(resolve(project())).toBeUndefined();
    storeChoice();
    expect(resolve(project())).toBe("standalone");
    expect(resolve({ ...project(), projectId: "repository-other" })).toBeUndefined();
  });

  it("is the project's in a managed worktree, which has a root of its own", () => {
    const worktree = join(root, "worktree");
    mkdirSync(worktree);
    storeChoice();
    const run = { ...project(), workspaceRoot: worktree };
    expect(isolationOf(lifecycleOf(worktree, root))(run)).toBe("standalone");
    // A folder nobody knows as this project's worktree gets no shell from it.
    expect(isolationOf()(run)).toBeUndefined();
  });

  it("follows what the panel shows after the project's folder got another name", async () => {
    // The folder moved and left a link; its kept worktree still names it as it was.
    const before = join(root, "before");
    const after = join(root, "after");
    const worktree = join(root, "worktree");
    for (const folder of [before, worktree]) mkdirSync(folder);
    store.createProject(before, "moved");
    expect(await write(choose("standalone", 0, before))).toMatchObject({ status: 200 });
    const run = {
      runId: "run-choice-0001",
      projectId: deriveRepositoryId(before),
      workspaceRoot: worktree,
    };
    const record = vi.fn();
    const resolve = isolationOf(lifecycleOf(worktree, before), record);
    expect(resolve(run)).toBe("standalone");
    renameSync(before, after);
    symlinkSync(after, before, "junction");
    expect(read(before).body).toMatchObject({ choice: "sandbox" });
    expect(resolve(run)).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
    // Chosen again, the worktree made under the old name still stays in the sandbox, and says so.
    expect(await write(choose("standalone", 0, before))).toMatchObject({ status: 200 });
    expect(resolve(run)).toBeUndefined();
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: "runtime.windows-run-choice.read",
        correlationId: "run-choice-0001",
      }),
    );
    expect(JSON.stringify(record.mock.calls)).not.toContain(before);
    // A worktree made since then agrees with the panel.
    expect(resolve({ ...run, projectId: deriveRepositoryId(after) })).toBe("standalone");
    // The way back counts for all of them.
    expect(await write(choose("sandbox", 1, before))).toMatchObject({ status: 200 });
    expect(resolve({ ...run, projectId: deriveRepositoryId(after) })).toBe("sandbox");
  });

  it("is nothing for a folder that is gone", () => {
    storeChoice();
    rmSync(root, { recursive: true, force: true });
    expect(isolationOf()(project())).toBeUndefined();
  });

  it("is nothing before this way is released, even with a stored choice", () => {
    storeChoice();
    const unreleased = storedWindowsRunIsolation({ store, workspaceLifecycle: undefined });
    expect(unreleased(project())).toBeUndefined();
  });

  it("is nothing, with a report, when the store cannot be read", () => {
    const record = vi.fn();
    const readWindowsRunChoice = (): never => {
      throw new Error("database is locked");
    };
    const resolve = storedWindowsRunIsolation(
      {
        store: { readWindowsRunChoice, listProjects: () => [] },
        workspaceLifecycle: undefined,
        diagnostics: { record },
      },
      true,
    );
    expect(resolve(project())).toBeUndefined();
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "runtime.windows-run-choice.read",
        correlationId: "run-choice-0001",
      }),
    );
  });
});

describe("a choice ends with its project", () => {
  let before = "";
  let after = "";

  beforeEach(() => {
    before = join(root, "before");
    after = join(root, "after");
    mkdirSync(before);
    store.createProject(before, "moved");
  });

  const moveLeavingLink = (): void => {
    renameSync(before, after);
    symlinkSync(after, before, "junction");
  };

  const remove = async (path: string): Promise<void> => {
    const ctx = context("");
    ctx.url.searchParams.set("path", path);
    const deps = { store, diagnostics: { record: vi.fn() } } as unknown as UiHandlerDeps;
    expect(await handleDeleteProject(ctx, deps)).toMatchObject({ status: 204 });
  };

  const runIn = (folder: string): string | undefined =>
    isolationOf()({ projectId: deriveRepositoryId(folder), workspaceRoot: folder });

  it("when the folder moved and was reconnected before the removal", async () => {
    await write(choose("standalone", 0, before));
    moveLeavingLink();
    store.reconnectProject(before);
    await remove(before);
    rmSync(before);
    renameSync(after, before);
    store.createProject(before, "another");
    expect(read(before).body).toMatchObject({ choice: "sandbox" });
    expect(runIn(before)).not.toBe("standalone");
  });

  it("when it was made through a link that is gone at the removal", async () => {
    moveLeavingLink();
    await write(choose("standalone", 0, before));
    expect(runIn(after)).toBe("standalone");
    rmSync(before);
    await remove(before);
    store.createProject(after, "opened");
    expect(read(after).body).toMatchObject({ choice: "sandbox" });
    expect(runIn(after)).not.toBe("standalone");
  });

  it("when it was made in a worktree of the project", async () => {
    const worktree = join(root, "worktree");
    mkdirSync(worktree);
    store.createProject(worktree, "worktree");
    moveLeavingLink();
    const body = JSON.stringify(chooseForWorktree(worktree, before));
    const workspaceLifecycle = lifecycleOf(worktree, before);
    const deps = { store, activityLog: sink, windowsRunChoiceOffered: true, workspaceLifecycle };
    expect(await handlePutWindowsRunChoice(context(body), deps)).toMatchObject({ status: 200 });
    expect(runIn(after)).toBe("standalone");
    rmSync(before);
    await remove(before);
    expect(runIn(after)).not.toBe("standalone");
  });

  it("when the moved folder is opened under its new name", async () => {
    await write(choose("standalone", 0, before));
    renameSync(before, after);
    store.createProject(after, "opened");
    mkdirSync(before);
    expect(runIn(before)).not.toBe("standalone");
    expect(runIn(after)).not.toBe("standalone");
  });

  it("but not with a reconnect that finds the same folder", async () => {
    await write(choose("standalone", 0, before));
    store.reconnectProject(before);
    expect(runIn(before)).toBe("standalone");
  });

  it("under an earlier name of the folder as soon as the person chooses again", async () => {
    await write(choose("standalone", 0, before));
    moveLeavingLink();
    await write(choose("sandbox", 0, before));
    rmSync(before);
    renameSync(after, before);
    expect(runIn(before)).not.toBe("standalone");
  });
});

describe("a choice counts only for the folder it was made for", () => {
  let place = "";
  let elsewhere = "";

  beforeEach(async () => {
    place = join(root, "place");
    elsewhere = join(root, "elsewhere");
    mkdirSync(place);
    store.createProject(place, "place");
    expect(await write(choose("standalone", 0, place))).toMatchObject({ status: 200 });
  });

  const putAnotherFolderThere = (): void => {
    renameSync(place, elsewhere);
    mkdirSync(place);
  };

  const runThere = (record?: (diagnostic: unknown) => void): string | undefined =>
    isolationOf(
      undefined,
      record,
    )({
      runId: "run-choice-0001",
      projectId: deriveRepositoryId(place),
      workspaceRoot: place,
    });

  const expectSandboxWithReport = (): void => {
    const ofRun = vi.fn();
    expect(runThere(ofRun)).toBe("sandbox");
    const ofPanel = vi.fn();
    expect(read(place, true, ofPanel).body).toMatchObject({ choice: "sandbox", revision: 1 });
    for (const [record, correlationId] of [
      [ofRun, "run-choice-0001"],
      [ofPanel, "corr-run-choice"],
    ] as const) {
      expect(record).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          operation: "runtime.windows-run-choice.read",
          source: "windows-run-choice.countingChoice",
          correlationId,
        }),
      );
      expect(JSON.stringify(record.mock.calls)).not.toContain(root);
    }
  };

  it("not for another one at its path, before anything registers it", () => {
    putAnotherFolderThere();
    expectSandboxWithReport();
  });

  it("not for another one at its path that is opened again", () => {
    putAnotherFolderThere();
    store.createProject(place);
    expectSandboxWithReport();
  });

  it("not for another one after a reconnect in a workspace with several roots", () => {
    const beside = join(root, "beside");
    mkdirSync(beside);
    store.createProject(beside, "beside");
    const service = new WorkspaceManifestService(store);
    const manifest = service.list().find(({ roots }) => roots[0]?.canonicalRoot === beside);
    const first = manifest?.roots[0];
    if (manifest === undefined || first === undefined) throw new Error("missing fixture root");
    const { schemaVersion, workspaceId, manifestRef, manifestDigest, revision } = manifest;
    const dispatch = {
      kind: "workspace-root-dispatch",
      schemaVersion,
      workspaceId,
      manifestRef,
      manifestRevision: revision,
      manifestDigest,
      rootRef: first.rootRef,
      rootIdentityDigest: first.identityDigest,
      operationClass: "mutating",
    };
    expect(service.addRoot(dispatch, place).manifest.roots).toHaveLength(2);
    expect(runThere()).toBe("standalone");
    putAnotherFolderThere();
    store.reconnectProject(place);
    expectSandboxWithReport();
  });

  it("not for another one after a reconnect of a project of its own", () => {
    putAnotherFolderThere();
    store.reconnectProject(place);
    expectSandboxWithReport();
  });

  it("again for the same one, back at its path", () => {
    putAnotherFolderThere();
    rmSync(place, { recursive: true });
    renameSync(elsewhere, place);
    expect(runThere()).toBe("standalone");
    expect(read(place).body).toMatchObject({ choice: "standalone" });
  });

  it("for the new one as soon as the person chooses there", async () => {
    putAnotherFolderThere();
    expect(await write(choose("standalone", 1, place))).toMatchObject({ status: 200 });
    expect(runThere()).toBe("standalone");
  });

  it("not in a worktree of the repository, nor below it, once the folder is another", async () => {
    const worktree = join(root, "worktree");
    mkdirSync(worktree);
    const run = {
      runId: "run-choice-0001",
      projectId: repositoryId,
      workspaceRoot: worktree,
    };
    await write(choose("standalone"));
    const resolve = isolationOf(lifecycleOf(worktree, root));
    expect(resolve(run)).toBe("standalone");
    putAnotherFolderThere();
    expect(resolve(run)).toBeUndefined();
    const ofPlace = { ...run, projectId: deriveRepositoryId(place) };
    expect(isolationOf(lifecycleOf(worktree, place))(ofPlace)).toBe("sandbox");
  });

  it("and stays when an unchanged project without a manifest is opened again", async () => {
    const file = join(root, "ui.db");
    store.close();
    store = createNodeUiStore(file);
    store.createProject(place, "place");
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA foreign_keys = ON; DELETE FROM workspace_manifests;");
    } finally {
      db.close();
    }
    expect(store.findWorkspaceManifestRecordByProject(place)).toBeUndefined();
    expect(await write(choose("standalone", 0, place))).toMatchObject({ status: 200 });
    store.createProject(place);
    expect(store.findWorkspaceManifestRecordByProject(place)).toBeDefined();
    expect(runThere()).toBe("standalone");
    expect(read(place).body).toMatchObject({ choice: "standalone", revision: 1 });
  });
});

describe("a folder that cannot be recognised again", () => {
  const inspect = vi.mocked(inspectWorkspaceRootIdentity);

  it("offers no way out of the sandbox, and always the way back", async () => {
    const nameless = { ...inspectWorkspaceRootIdentity(root), objectIdentityDigest: undefined };
    const shown = choose("standalone");
    inspect.mockReturnValueOnce(nameless);
    expect(await write(shown)).toMatchObject({
      status: 409,
      body: { error: { code: "WINDOWS_RUN_CHOICE_FOLDER_UNPROVEN" } },
    });
    expect(store.readWindowsRunChoice(repositoryId)).toBeUndefined();
    await write(choose("standalone"));
    inspect.mockReturnValueOnce(nameless);
    expect(read(root).body).toMatchObject({ choice: "sandbox", revision: 1 });
    inspect.mockReturnValueOnce(nameless);
    expect(await write(choose("sandbox", 1))).toMatchObject({ status: 200 });
    expect(store.readWindowsRunChoice(repositoryId)?.choice).toBe("sandbox");
  });

  it("is in the sandbox, with a report, when it cannot be inspected", async () => {
    await write(choose("standalone"));
    const unreadable = (): never => {
      throw new Error("WORKSPACE_ROOT_INVALID");
    };
    inspect.mockImplementationOnce(unreadable);
    const record = vi.fn();
    expect(read(root, true, record).body).toMatchObject({ choice: "sandbox" });
    expect(record).toHaveBeenCalledOnce();
    inspect.mockImplementationOnce(unreadable);
    expect(await write(choose("sandbox", 1))).toMatchObject({ status: 200 });
  });
});

describe("a repository with a project opened below it", () => {
  let below = "";
  let worktree = "";

  beforeEach(async () => {
    below = join(root, "packages", "below");
    worktree = join(root, "worktree");
    mkdirSync(below, { recursive: true });
    mkdirSync(worktree);
    await write(choose("standalone"));
  });

  const worktreeRun = (record?: (diagnostic: unknown) => void): string | undefined =>
    isolationOf(
      lifecycleOf(worktree, root),
      record,
    )({ runId: "run-choice-0001", projectId: repositoryId, workspaceRoot: worktree });

  it("keeps a shared worktree in the sandbox while one of the two panels shows it", async () => {
    expect(worktreeRun()).toBe("standalone");
    store.createProject(below, "below");
    expect(read(below).body).toMatchObject({ choice: "sandbox" });
    const record = vi.fn();
    expect(worktreeRun(record)).toBeUndefined();
    expect(record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: "runtime.windows-run-choice.read",
        correlationId: "run-choice-0001",
      }),
    );
    expect(JSON.stringify(record.mock.calls)).not.toContain(root);
    await write(choose("standalone", 0, below));
    expect(worktreeRun()).toBe("standalone");
  });

  it("is not held back by a project beside it or one whose folder is gone", () => {
    const beside = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-run-choice-beside-")));
    try {
      store.createProject(beside, "beside");
      store.createProject(below, "below");
      rmSync(below, { recursive: true });
      expect(worktreeRun()).toBe("standalone");
    } finally {
      rmSync(beside, { recursive: true, force: true });
    }
  });
});

describe("where the choice is offered", () => {
  it("needs OpenCode's own tools on Windows and the release of that way", () => {
    const windows = { toolProfile: "native", portableTarget: "windows-x64" } as const;
    expect(windowsRunChoiceOffered(windows, true)).toBe(true);
    expect(windowsRunChoiceOffered(windows)).toBe(false);
    expect(windowsRunChoiceOffered({ ...windows, toolProfile: "direct" }, true)).toBe(false);
    expect(windowsRunChoiceOffered({ ...windows, portableTarget: "macos-arm64" }, true)).toBe(
      false,
    );
    expect(windowsRunChoiceOffered({}, true)).toBe(false);
  });
});
