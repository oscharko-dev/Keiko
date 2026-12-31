import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

// Issue #446 (Epic #443) — browser evidence that a bound Studio surface targets the ACTIVE task
// workspace in the REAL packaged app, and that an operator switch re-targets it atomically with no
// stale context surviving (AC1/AC2/AC5 + Stop Conditions SC1/SC3). This drives the REAL packaged CLI
// UI (page.goto("/")) and the REAL window registry: a Files window is seeded into the app's own
// keiko.workspace.v4 persistence key, so widgets/repositoryHosts.tsx resolves its root through the real
// resolveBoundRoot choke point. The task-workspace + files routes are intercepted for determinism (no
// real git worktree); the load-bearing proof is that the Files surface issues its /api/files request
// against the ACTIVE root (overriding the seeded cfg root) and re-issues it against the NEW active
// root after a switch — there is no surface left pointing at the previous workspace.

const PROJECT_ROOT = "/repo-446";
const ALPHA_ROOT = "/wt/alpha";
const BETA_ROOT = "/wt/beta";

interface Inst {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly managedWorktreePath: string;
}

type LifecycleState = "active" | "paused" | "handoff-ready";

function instance(i: Inst, lifecycleState: LifecycleState): Record<string, unknown> {
  return {
    schemaVersion: "1",
    workspaceId: i.workspaceId,
    taskId: i.taskId,
    repositoryId: "repo-446-id",
    repositoryRoot: PROJECT_ROOT,
    baseBranch: "main",
    taskBranch: `keiko/task/${i.taskId}`,
    managedWorktreePath: i.managedWorktreePath,
    gitdirIdentity: "gitdir-hash",
    lifecycleState,
    health: "healthy",
    lock: null,
    createdAt: "2026-06-26T00:00:00.000Z",
    updatedAt: "2026-06-26T00:00:00.000Z",
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: i.workspaceId,
  };
}

function binding(i: Inst): Record<string, unknown> {
  return {
    schemaVersion: "1",
    workspaceId: i.workspaceId,
    taskId: i.taskId,
    activeRoot: i.managedWorktreePath,
    boundSurfaces: [
      "chat",
      "files",
      "terminal",
      "browser",
      "editor",
      "runtime",
      "git-delivery",
      "review",
    ],
    gitDeliveryRoot: i.managedWorktreePath,
    editorProjectRoot: i.managedWorktreePath,
  };
}

function view(i: Inst, lifecycleState: LifecycleState): Record<string, unknown> {
  return {
    instance: instance(i, lifecycleState),
    binding: binding(i),
    pointer: {
      workspaceId: i.workspaceId,
      setBy: "studio-operator",
      setAt: "2026-06-26T00:00:00.000Z",
      updatedAt: "2026-06-26T00:00:00.000Z",
    },
  };
}

const ALPHA: Inst = {
  workspaceId: "ws-alpha",
  taskId: "alpha-446",
  managedWorktreePath: ALPHA_ROOT,
};
const BETA: Inst = { workspaceId: "ws-beta", taskId: "beta-446", managedWorktreePath: BETA_ROOT };

async function fulfilJson(route: Route, body: unknown): Promise<void> {
  await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
}

interface BindingServer {
  activeId: string | null;
  readonly lifecycleById: Record<string, LifecycleState>;
  readonly filesRoots: string[];
}

function workspaceFor(workspaceId: string): Inst {
  return workspaceId === ALPHA.workspaceId ? ALPHA : BETA;
}

function lifecycleFor(state: BindingServer, workspaceId: string): LifecycleState {
  const lifecycle = state.lifecycleById[workspaceId];
  if (lifecycle === undefined) throw new Error("Task workspace lifecycle state missing");
  return lifecycle;
}

function activeView(state: BindingServer): Record<string, unknown> | null {
  if (state.activeId === null) return null;
  const workspace = workspaceFor(state.activeId);
  return view(workspace, lifecycleFor(state, workspace.workspaceId));
}

// Wire the deterministic task-workspace + files surface. `state.activeId` flips on a switch POST so a
// subsequent GET /active reflects the new binding (the state machine reloads after every mutation).
async function installRoutes(page: Page, state: BindingServer): Promise<void> {
  // Seed a launched project so session.activeProject is set and the switcher inventory loads.
  await page.route("**/api/projects", async (route) => {
    await fulfilJson(route, {
      projects: [
        {
          path: PROJECT_ROOT,
          name: "repo-446",
          favorite: false,
          createdAt: 0,
          lastOpenedAt: 0,
          available: true,
        },
      ],
    });
  });

  await page.route("**/api/task-workspaces/active", async (route) => {
    if (route.request().method() === "GET") {
      await fulfilJson(route, {
        active: activeView(state),
      });
      return;
    }
    // POST switch — flip the active pointer to the requested workspace, return its binding.
    const raw = route.request().postData();
    const body = raw === null ? {} : (JSON.parse(raw) as { workspaceId?: string });
    if (body.workspaceId !== ALPHA.workspaceId && body.workspaceId !== BETA.workspaceId) {
      throw new Error("Unexpected task workspace id");
    }
    state.activeId = body.workspaceId;
    state.lifecycleById[body.workspaceId] = "active";
    const current = workspaceFor(body.workspaceId);
    await fulfilJson(route, { instance: instance(current, "active"), binding: binding(current) });
  });

  await page.route("**/api/task-workspaces/*/pause", async (route) => {
    const workspaceId = route.request().url().split("/").at(-2);
    if (workspaceId !== ALPHA.workspaceId && workspaceId !== BETA.workspaceId) {
      throw new Error("Unexpected pause workspace id");
    }
    state.lifecycleById[workspaceId] = "paused";
    state.activeId = null;
    await fulfilJson(route, {
      instance: instance(workspaceFor(workspaceId), "paused"),
      binding: null,
    });
  });

  await page.route("**/api/task-workspaces/*/resume", async (route) => {
    const workspaceId = route.request().url().split("/").at(-2);
    if (workspaceId !== ALPHA.workspaceId && workspaceId !== BETA.workspaceId) {
      throw new Error("Unexpected resume workspace id");
    }
    state.lifecycleById[workspaceId] = "active";
    state.activeId = workspaceId;
    const workspace = workspaceFor(workspaceId);
    await fulfilJson(route, {
      instance: instance(workspace, "active"),
      binding: binding(workspace),
    });
  });

  await page.route("**/api/task-workspaces/*/handoff", async (route) => {
    const workspaceId = route.request().url().split("/").at(-2);
    if (workspaceId !== ALPHA.workspaceId && workspaceId !== BETA.workspaceId) {
      throw new Error("Unexpected handoff workspace id");
    }
    state.lifecycleById[workspaceId] = "handoff-ready";
    const workspace = workspaceFor(workspaceId);
    await fulfilJson(route, {
      instance: instance(workspace, "handoff-ready"),
      binding: binding(workspace),
    });
  });

  await page.route(/\/api\/task-workspaces(\?.*)?$/u, async (route) => {
    await fulfilJson(route, {
      instances: [
        instance(ALPHA, lifecycleFor(state, ALPHA.workspaceId)),
        instance(BETA, lifecycleFor(state, BETA.workspaceId)),
      ],
    });
  });

  // Restore-time binding verification is part of the real client path. The lifecycle routes stay
  // intercepted, but the verification response remains a healthy, body-free server truth so the
  // test proves the mounted production surface rather than bypassing its admission sequence.
  await page.route("**/api/task-workspaces/reconciliation", async (route) => {
    await fulfilJson(route, {
      report: {
        entries: [
          { workspaceId: ALPHA.workspaceId, status: "healthy" },
          { workspaceId: BETA.workspaceId, status: "healthy" },
        ],
      },
    });
  });

  // The managed Files surface separately asks whether launcher-paired path-read authority is
  // available. This route supplies that bounded session verdict; it does not manufacture another
  // lifecycle source and keeps the binding assertion below on the real Files implementation.
  await page.route("**/api/workspaces", async (route) => {
    await fulfilJson(route, { session: "paired", manifests: [] });
  });

  // Record the root every Files-surface request carries, and answer with an empty-but-valid listing.
  await page.route("**/api/files/**", async (route) => {
    const url = new URL(route.request().url());
    const root = url.searchParams.get("root");
    if (root !== null) state.filesRoots.push(root);
    await fulfilJson(route, {
      root: root ?? "",
      path: "",
      directories: [],
      files: [],
      entries: [],
    });
  });
}

async function seedFilesWindow(page: Page): Promise<void> {
  await page.addInitScript(
    ({ storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "issue-446-files",
            type: "files",
            x: 24,
            y: 24,
            w: 420,
            h: 640,
            z: 20,
            // A seeded cfg root the active binding must OVERRIDE — if the override regresses, the Files
            // surface would request this instead of the active root and the assertions fail.
            cfg: { root: "/seed/cfg/root" },
            max: false,
          },
          // The task-workspace manager lives in the Coding Workbench information panel (#3610).
          {
            id: "issue-446-workbench",
            type: "coding",
            x: 470,
            y: 24,
            w: 760,
            h: 640,
            z: 30,
            cfg: {},
            max: false,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, undefined),
  );
}

async function openWorkbenchInformation(page: Page): Promise<void> {
  const workbench = page.getByRole("region", { name: /^Coding Workbench/u });
  await workbench.getByRole("button", { name: "Task actions" }).click();
  await page.getByRole("menuitem", { name: "Information" }).click();
  await page
    .getByRole("dialog", { name: "Coding Workbench information" })
    .getByText("Details", { exact: true })
    .click();
}

test("active task-workspace binding targets, re-targets, and manages lifecycle in the real app", async ({
  page,
}) => {
  const state: BindingServer = {
    activeId: ALPHA.workspaceId,
    // Beta is usable but not bound: a paused one offers Resume instead of Switch.
    lifecycleById: { [ALPHA.workspaceId]: "active", [BETA.workspaceId]: "active" },
    filesRoots: [],
  };
  await installRoutes(page, state);
  await seedFilesWindow(page);
  await page.goto("/");
  await expect(page.locator("body")).toBeVisible();

  // AC5 — the Coding Workbench information surfaces the active task identity.
  await openWorkbenchInformation(page);
  const information = page.getByRole("dialog", { name: "Coding Workbench information" });
  const trigger = (name: RegExp): Locator => information.getByRole("button", { name });
  await expect(trigger(/alpha-446/u)).toBeVisible();

  // AC1 / SC1 — once the active binding resolves it OVERRIDES the seeded cfg root: the Files surface
  // settles on the active workspace root (a pre-binding request may use the cfg root briefly, but the
  // surface must not remain there).
  await expect.poll(() => state.filesRoots.at(-1)).toBe(ALPHA_ROOT);

  // #2946: the management surface exposes the legal action set from server lifecycle truth.
  await trigger(/alpha-446/u).click();
  const list = information.getByRole("list", { name: /task workspaces/iu });
  await expect(list).toBeVisible();
  const alphaItem = list.getByRole("listitem").filter({ hasText: "alpha-446" });
  const betaItem = list.getByRole("listitem").filter({ hasText: "beta-446" });
  await alphaItem.getByRole("button", { name: "Prepare handoff" }).click();
  await expect(alphaItem).toContainText("handoff-ready");
  await betaItem.getByRole("button", { name: "Switch" }).click();

  // AC2 / SC3 — after the atomic switch, the manager shows the new task and the Files surface
  // re-issued its request against the NEW active root, leaving no surface on the previous workspace.
  await expect(trigger(/beta-446/u).first()).toBeVisible();
  await expect.poll(() => state.filesRoots.at(-1)).toBe(BETA_ROOT);

  // Pause clears the active pointer, then Resume rebinds it from the refreshed server inventory.
  await betaItem.getByRole("button", { name: "Pause" }).click();
  await expect(trigger(/no active workspace/u)).toBeVisible();
  await betaItem.getByRole("button", { name: "Resume" }).click();
  await expect(trigger(/beta-446/u).first()).toBeVisible();
});
