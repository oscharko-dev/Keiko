// A settled native run keeps its Undo open for a while (#3904). The window that owns the run must
// still send the next message: the server ends that Undo at the next start (the "next run" close).

import { expect, test, type Locator, type Page } from "@playwright/test";

import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { mintLauncherPairingAttestation } from "@oscharko-dev/keiko-server";

import { functionalChatModelId } from "../../packages/keiko-server/src/test-support/functional-bff-server.js";
import { activateChatModel } from "./support/chat-model-activation.js";
import { pairBrowserPage } from "./support/browser-pairing.js";
import {
  TRACER_APP_SESSION_LAUNCHER_SECRET,
  tracerRepositoryRoot,
  tracerStateDir,
} from "./support/coding-runtime-2385-tracer.js";

const repositoryRoot = tracerRepositoryRoot(tracerStateDir());

function workbench(page: Page): Locator {
  return page.locator('section[aria-label="Coding Workbench"][data-state]');
}

function launcherPairingFragment(): string {
  return encodeCodingAppSessionPairingFragment(
    mintLauncherPairingAttestation({
      secret: TRACER_APP_SESSION_LAUNCHER_SECRET,
      requestId: `req_tracer-${String(Date.now())}-${Math.random().toString(36).slice(2, 10)}`,
      issuedAtMs: Date.now(),
    }),
  );
}

async function openWorkbench(page: Page, pairingFragment?: string): Promise<void> {
  await page.goto(pairingFragment === undefined ? "/" : `/${pairingFragment}`);
  if (pairingFragment !== undefined) {
    // Bearer hygiene: the pairing fragment leaves the address bar before the Workbench opens.
    await expect.poll(() => page.url()).not.toContain("keiko-app-session");
  }
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Coding Workbench", exact: true })).toBeVisible();
}

const TRACER_PROJECT_NAME = "Tracer Fixture Repository";

// PR #3625: the setup card no longer has "Repository path"/"Target branch" text inputs -- the
// repository is chosen from Git's REGISTERED checkouts through a combobox. Register the fixture
// checkout first (mirrors the real "Add repository" dialog) so it appears in that catalog at all.
async function registerFixtureRepositoryProject(page: Page): Promise<void> {
  const response = await page.request.post("/api/projects", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { path: repositoryRoot, name: TRACER_PROJECT_NAME },
  });
  expect(response.ok()).toBe(true);
}

// #3685: the registered fixture is the sole repository, so the product selects it and its branch
// automatically and the separate "Code setup" card no longer appears. Choosing the "Work in"
// location provisions the managed worktree, reconciles its verified head and activates it, the
// same UI-only path the #2386 authority journey drives.
async function bindFixtureWorkspace(page: Page): Promise<void> {
  const controls = workbench(page);
  await expect(controls.getByRole("combobox", { name: "Choose coding repository" })).toContainText(
    TRACER_PROJECT_NAME,
  );
  await expect(controls.getByRole("combobox", { name: "Choose coding branch" })).toContainText(
    "main",
  );
  await controls.getByRole("combobox", { name: "Work in" }).click();
  const activation = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-workspaces/active" &&
      response.request().method() === "POST",
  );
  await page
    .getByRole("listbox", { name: "Work in" })
    .getByRole("option", { name: "New local worktree", exact: true })
    .click();
  expect((await activation).ok()).toBe(true);
  await expect(controls.getByRole("combobox", { name: "Work in" })).toContainText(
    "New local worktree",
  );
}

// The live run id, read from the REAL status route (the same truth the workbench polls).
async function runtimeStatus(
  page: Page,
): Promise<{ readonly runId?: string; readonly state?: string }> {
  const response = await page.request.get("/api/coding-workbench/runtime/status", {
    // An idle keep-alive socket can close (Node keepAliveTimeout) as it is reused; the read is
    // idempotent, so retry the reset instead of failing the journey on a transport race.
    maxRetries: 2,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as { readonly runId?: string; readonly state?: string };
}

test("a second message in the same window starts while the first run's Undo is open", async ({
  page,
}) => {
  await pairBrowserPage(page, TRACER_APP_SESSION_LAUNCHER_SECRET);
  await registerFixtureRepositoryProject(page);
  await activateChatModel(page.request, functionalChatModelId());
  await openWorkbench(page, launcherPairingFragment());
  await bindFixtureWorkspace(page);

  const controls = workbench(page);
  const instructions = page.getByLabel("Task instructions");
  const start = page.getByRole("button", { name: "Start coding run" });
  const undo = page.getByRole("button", { name: "Undo last request" });

  await instructions.fill("Explain the tracer constant");
  // The settled run makes the window verify its task again; only that answer can grey the start.
  let reconciled = false;
  const verified = page.waitForResponse((response) => {
    const path = new URL(response.url()).pathname;
    reconciled ||= path === "/api/task-workspaces/reconciliation";
    return reconciled && path === "/api/task-workspaces/active";
  });
  await start.click();
  await expect(controls).toHaveAttribute("data-state", "succeeded");
  const first = (await runtimeStatus(page)).runId;
  expect(typeof first).toBe("string");
  await expect(undo).toBeVisible();
  expect((await verified).ok()).toBe(true);

  await instructions.fill("And why is it named that way?");
  await expect(start).toBeEnabled();
  await start.click();
  // One answer must name the second run and its success: the window may still show the first's.
  await expect
    .poll(async () => {
      const status = await runtimeStatus(page);
      return status.runId === first ? "first-run" : status.state;
    })
    .toBe("succeeded");
});
