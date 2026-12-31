import { openOnlyWorkbench } from "./open-only-workbench.js";
import { withWorkbenchInformation } from "./workbench-frame-actions.js";
import { workspaceStorageArgs } from "./workspace-storage.js";
// #3390 — shared driver for the real-model production-composition journey
// (`coding-issue-journey.spec.ts`). Generalizes the pairing/readiness/issue-intake steps the
// original single test already established (blockers A/B documented there) so every scenario
// test can reuse ONE drive-to-draft-PR path instead of five near-duplicates, and parameterizes the
// ADR-0138 mode selection through the SAME `selectCodingIssueMode` helper the scripted
// `coding-issue-commit.spec.ts` / `coding-issue-delivery.spec.ts` siblings already use
// (`./coding-issue-browser.js`) rather than a second "enableFullAccess"-only copy.
//
// Unlike those scripted siblings, there is no fixture `control()` channel here: the real model
// decides its own tool-call sequence (commit, push, draft PR, CI observation and repair are all
// model-visible tools on the head this harness runs against). This module only supplies the task
// instructions, answers approval prompts as they appear, and polls the real, unmocked runtime
// snapshot for the effect the model is expected to eventually produce.

import { expect, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeStartRequest,
} from "@oscharko-dev/keiko-contracts";
import type { GatewayReadinessReport } from "@oscharko-dev/keiko-contracts/bff-wire";
import { pairBrowserPage } from "./browser-pairing.js";
import { selectCodingIssueMode } from "./coding-issue-browser.js";
import { pollUntilObserved } from "./live-poll.js";
import {
  assertObservedRuntimeReady,
  RUN_READINESS,
  observedDiagnosis,
  observedRun,
  observedRunState,
  type ObservedRun,
} from "./coding-issue-journey-live-observed.js";

const SURFACE = 'section[aria-label="Coding Workbench"][data-state]';
const GATEWAY_READINESS_ENDPOINT = "/api/gateway/readiness";
const GATEWAY_SETUP_ENDPOINT = "/api/gateway/setup";

export function workbenchSurface(page: Page): Locator {
  return page.locator(SURFACE);
}

/**
 * Brings the Coding Workbench window back to the front by clicking its own title bar, exactly as an
 * operator raises a window another one has covered.
 *
 * The desktop places each newly opened window slightly offset from the last with a higher z, so the
 * Git, Settings, Editor and governed Pull Request windows this lane opens all land ON TOP of the
 * workbench seeded at (40, 48) and stay there -- the layout, z included, even survives the reload
 * of `openLiveDesktop`. Playwright never clicks through an overlay: it retries the pointer hit
 * test until the action timeout and then fails, naming the target rather than the window covering
 * it. Every workbench interaction that can follow one of those windows raises it first.
 */
export async function raiseWorkbench(page: Page): Promise<void> {
  await raiseWindow(
    page,
    workbenchSurface(page).locator("xpath=ancestor::section[1]"),
    "Coding Workbench",
  );
}

/**
 * Brings one desktop window in front of the others the way an operator does: by clicking its title
 * bar. Windows on this desktop overlap, and a control in a window that another window covers is
 * visible yet not actionable -- Playwright reports "subtree intercepts pointer events" and retries
 * until its timeout (rehearsal run-05: the Coding Workbench sat over the Pull Request window it had
 * just opened, and "Approve" could not be clicked).
 *
 * Bounded and non-throwing on purpose. This runs inside two-second polling loops; a plain `click()`
 * waits up to thirty seconds for an obstructed header and then throws, which the loop records as one
 * more failed read and retries -- so the control the raise was meant to uncover is never reached,
 * and nothing says why (rehearsal run-03 stood still exactly like that). Raising is an aid, never a
 * precondition: the click that follows performs its own actionability check.
 */
export async function raiseWindow(page: Page, window: Locator, title: string): Promise<void> {
  const header = window.locator("header.win-head");
  if ((await header.count()) === 0) return;
  await clickWhenActionable(header.first());
  if (await isTopWindow(window)) return;
  // The title bar itself was covered. An operator then reaches for the other way this desktop
  // offers: the footer's window palette lists every open window and brings the chosen one forward.
  await page.locator('button[aria-controls="footer-window-palette"]').click();
  await page
    .getByRole("region", { name: "Open windows", exact: true })
    .getByRole("button", {
      name: new RegExp(`^(Focus|Restore) ${escapeRegExp(title)} window`, "u"),
    })
    .click();
  await expect(window, `${title} window must come to the front`).toHaveAttribute(
    "data-top",
    "true",
    { timeout: 10_000 },
  );
}

async function isTopWindow(window: Locator): Promise<boolean> {
  try {
    await expect(window).toHaveAttribute("data-top", "true", { timeout: 1_500 });
    return true;
  } catch {
    return false;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// #3394 — the always-mounted left rail (`LeftRail.tsx`, `aria-label={t("rail.primaryNavigation")}`
// = "Primary workspace navigation"). Scoping every rail lookup through this locator, rather than an
// unscoped `getByRole("button", { name: … })`, keeps "Editor" and "Settings" unambiguous once the
// Settings window is open: `settings.tabs.editor` renders its OWN "Editor" tab button inside the
// Settings region, and an unscoped query would match either one depending on DOM order.
function primaryRail(page: Page): Locator {
  return page.getByRole("navigation", { name: "Primary workspace navigation" });
}

// Every rail tool button reports its own open/closed state via `aria-pressed` (LeftRail.tsx), and
// `AppShell.tsx`'s `onTool` toggles that state on every click: clicking an already-open tool's rail
// button CLOSES it. Reading `aria-pressed` first makes opening a tool idempotent -- required here
// because "Editor" and "Settings" are opened from more than one call site in this module and a
// second blind click would toggle the window shut instead of reusing it.
export async function ensureRailToolOpen(page: Page, label: string): Promise<void> {
  const button = primaryRail(page).getByRole("button", { name: label, exact: true });
  if ((await button.getAttribute("aria-pressed")) !== "true") {
    await button.click();
  }
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

// Opens (or reuses) the Settings tool window and switches it to the named tab
// (`settingsTabLabel` in SettingsPanel.tsx: "Models" / "Security" / …), mirroring the exact
// sequence `coding-issue-intake.spec.ts`'s `enableFullAccess` already drives against the real UI
// (rail "Settings" -> region named "Settings…" -> tab button).
export async function openSettingsTab(page: Page, tabName: string): Promise<Locator> {
  await ensureRailToolOpen(page, "Settings");
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: tabName, exact: true }).click();
  return settings;
}

/**
 * Closes the Settings window through its own control.
 *
 * Leaving it open is not cosmetic: `selectCodingIssueMode` opens Settings with an UNCONDITIONAL
 * rail click (coding-issue-browser.ts), which on an already-open window toggles it CLOSED -- after
 * which its Security tab has nothing to click and the mode selection times out. That is the exact
 * toggling hazard `ensureRailToolOpen` exists to defend against, reached from the other side, and
 * it fires precisely on the model-qualification path that opens Settings in the first place.
 */
export async function closeSettingsWindow(page: Page): Promise<void> {
  const close = page.getByRole("button", { name: "Close Settings window", exact: true });
  if ((await close.count()) === 0) return;
  await close.first().click();
  await expect(page.getByRole("region", { name: /^Settings/u })).toHaveCount(0, {
    timeout: 30_000,
  });
}

// The last non-empty "/"-or-"\"-separated segment of a repository path -- mirrors
// `repositoryLabel()` in CodingWorkbenchWindow.tsx (~line 1111), which derives the composer's
// "Manage repository {repository}" accessible name (i18n
// "codingWorkbench.composer.repository.open") from the SAME algorithm.
function repositoryButtonLabel(repositoryRoot: string): string {
  const parts = repositoryRoot.split(/[\\/]/u);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part !== undefined && part.length > 0) return part;
  }
  return repositoryRoot;
}

// Real production affordance for opening the governed Git window (binding rule: every user action
// goes through the browser exactly as a normal user would -- never a seeded `keiko.workspace.v4`
// window). The Coding Workbench composer's own repository chip
// (CodingWorkbenchSections.tsx ~193-204, aria-label "Manage repository {repository}") calls
// `onOpenGit({ root: repositoryRoot, binding: "repository" })` (CodingWorkbenchWindow.tsx ~909,
// proven by CodingWorkbenchWindow.test.tsx's "opens Git on the active task worktree" case), which
// widgets/index.tsx's "coding" registerWindowRender (~602-620) turns into
// `ctx.openWindow("governedGit", { projectPath: root, ... })`. The prefix selector below is
// the SAME one `currentLiveWorkbenchIdentity` (below) already uses
// (`button[aria-label^="Manage repository "]`) to identify this exact control.
//
// `governedGit` is a SINGLETON window type (WindowsRegistry.ts `governedGit: { singleton: true }`),
// so repeated calls across one flow raise/refresh the ONE real Git window instead of stacking
// duplicates. The desktop assigns its id, so the window is located by its accessible region name
// ("Git", `window.type.governedGit.title`, no sub-text for this window type) rather than a fixed
// `data-window-id`.
/** How the Git window is reached. The Coding Workbench's repository chip exists only once the
 * workbench has bound a repository through an accepted task; before that -- the base sync that
 * precedes flows 2 to 5, and the git-to-chat scenario's own disposable checkout -- an operator
 * opens Git from the left rail and picks (or adds) the checkout there. */
export type GitWindowEntry = "workbench" | "rail";

export async function openGovernedGitWindow(
  page: Page,
  repositoryRoot: string,
  entry: GitWindowEntry = "workbench",
): Promise<Locator> {
  if (entry === "workbench") {
    const manageRepository = page.locator('button[aria-label^="Manage repository "]');
    await expect(manageRepository).toBeVisible({ timeout: 60_000 });
    await expect(manageRepository).toHaveAccessibleName(
      `Manage repository ${repositoryButtonLabel(repositoryRoot)}`,
    );
    await manageRepository.click();
  } else {
    await ensureRailToolOpen(page, "Git");
  }
  // A WINDOW, matched by prefix. `accessibleWindowLabel` appends " — selected" to the label of the
  // selected window, so an exact name match broke the moment the operator's own click selected it;
  // and only real windows carry `data-window-id`, which keeps this off the panes inside them.
  const gitWindow = page.locator('section[data-window-id][aria-label^="Git"]');
  await expect(gitWindow).toBeVisible({ timeout: 60_000 });
  // Visible is not usable: another window may cover it. Bring it forward before anything inside it
  // is clicked, the way an operator does.
  await raiseWindow(page, gitWindow, "Git");
  if (entry === "rail") await bindGitWindowToControlledRepository(gitWindow, repositoryRoot);
  return gitWindow;
}

/**
 * Opened from the rail before any task workspace exists, the Git window comes up on whichever root
 * the desktop resolves -- often its connect panel, where the controlled checkout is one of the
 * recent repositories (its project is registered at server start). Choosing it there is exactly
 * what an operator does; the repository toolbar naming the checkout is the proof the binding took.
 * Real flow 2 (run-27) failed closed here before this existed: the workbench chip the merge step
 * uses is not rendered until a task has bound the repository.
 *
 * A checkout the desktop has never seen before -- no recent entry, e.g. the git-to-chat scenario's
 * disposable worktree (#3390) -- has no "recent" button to click either. The Git window then shows
 * one of two things, and the operator adds the checkout through the SAME `AddRepositoryDialog` from
 * either: the connect panel's "Connect repository" control when no repository is bound, or -- the
 * usual case, since the server registers the controlled clone at start and the window opens on it
 * -- the "Add repository" entry of the connected toolbar's Repository menu (the probe rehearsal of
 * 2026-09-08 timed out here: the window was connected to the controlled clone, whose toolbar had no
 * way to add another checkout; that entry is the product fix). Never a direct `/api/projects`
 * POST. Neither branch fires for the four flows above: their controlled checkout is always already
 * a recent entry, so the first branch below returns before either control is looked for.
 */
async function bindGitWindowToControlledRepository(
  gitWindow: Locator,
  repositoryRoot: string,
): Promise<void> {
  const label = repositoryButtonLabel(repositoryRoot);
  // The connected toolbar names the bound checkout on its repository selector (RepositoryToolbar's
  // `RepositoryCell`, a combobox labelled "Repository" whose trigger renders the project's name and
  // its path as two separate nodes -- so the name is matched as its own exact text node, never as
  // the trigger's concatenated text, which real run-28 showed reads "Wegwerf-Repo/Users/..."). The
  // connect panel lists the checkout as a recent repository whose button reads the same name.
  const repository = gitWindow.getByLabel("Repository toolbar").getByRole("combobox", {
    name: "Repository",
    exact: true,
  });
  const recent = gitWindow.getByRole("button", { name: label, exact: true });
  const connect = gitWindow.getByRole("button", { name: "Connect repository", exact: true });
  let seen = "neither a recent entry nor a repository control";
  const bound = await pollUntilObserved(
    async () => {
      if ((await repository.getByText(label, { exact: true }).count()) > 0) return true;
      if (await firstVisible(recent)) {
        seen = "the recent entry";
        await recent.first().click();
      } else if (await firstVisible(connect)) {
        seen = "the connect panel";
        await connect.first().click();
        await addRepositoryThroughDialog(gitWindow, repositoryRoot);
      } else if (await firstVisible(repository)) {
        seen = "a toolbar bound to another repository";
        await addRepositoryFromToolbarMenu(gitWindow, repositoryRoot);
      }
      return false;
    },
    { timeoutMs: 60_000, intervalMs: 1_000 },
  );
  if (!bound) {
    throw new Error(
      `the Git window did not bind the controlled repository "${label}" within a minute (last seen: ${seen})`,
    );
  }
}

async function firstVisible(locator: Locator): Promise<boolean> {
  return (await locator.count()) > 0 && locator.first().isVisible();
}

/** The connected toolbar's Repository menu carries one action entry, "Add repository"
 * (RepositoryToolbar.tsx's `ADD_REPOSITORY_OPTION`), which opens the same dialog the connect panel
 * does -- the operator's only way to bind a checkout the desktop has not registered while another
 * repository is already connected. */
async function addRepositoryFromToolbarMenu(
  gitWindow: Locator,
  repositoryRoot: string,
): Promise<void> {
  await gitWindow
    .getByLabel("Repository toolbar")
    .getByRole("combobox", { name: "Repository", exact: true })
    .click();
  await gitWindow.page().getByRole("option", { name: "Add repository", exact: true }).click();
  await addRepositoryThroughDialog(gitWindow, repositoryRoot);
}

/**
 * Completes the Git window's own "Add repository" -> "Open local repository" dialog
 * (`AddRepositoryDialog.tsx`) for a local checkout, exactly as an operator adds an existing folder.
 * `onAdded` (GitClientWindow.tsx) reconnects to it immediately, so the caller's next poll finds it
 * already selected.
 */
async function addRepositoryThroughDialog(
  gitWindow: Locator,
  repositoryRoot: string,
): Promise<void> {
  const dialog = gitWindow.page().getByRole("dialog", { name: "Add repository" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Local repository path").fill(repositoryRoot);
  await dialog.getByRole("button", { name: "Open repository", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

// Live-run blocker (A), generalized from the original single test: the real production
// composition starts every browser session unpaired, so the first authority-gated call 403s
// ("Workbench is not paired") until a launcher pairing attestation is minted against the SAME
// secret the launched server resolves (`KEIKO_QUALIFICATION_LAUNCHER_SECRET`).
export async function pairLiveSession(page: Page): Promise<void> {
  const launcherSecret = process.env.KEIKO_QUALIFICATION_LAUNCHER_SECRET;
  expect(
    launcherSecret,
    "KEIKO_QUALIFICATION_LAUNCHER_SECRET must be resolved by the Playwright config and handed " +
      "to both this process and the launched server",
  ).toBeTruthy();
  if (launcherSecret === undefined) return;
  await pairBrowserPage(page, launcherSecret);
}

// #3390: no `keiko.workspace.v4` seed here any more -- a real operator neither places a window nor
// pre-binds a repository path through browser storage. The init script keeps only the non-action
// preferences (an English UI every control lookup below depends on, and a dark theme) and drops the
// per-connector cache so a stale `keiko.conns.v1` from an earlier context never leaks in.
/** The bare, paired desktop every live journey starts from: the launcher pairing, then preferences.
 * No window is opened here -- a scenario that never needs the Coding Workbench (the git-to-chat
 * pair) must not open it, since its gateway-profile read is one of the effect boundaries the
 * connected-chat observer forbids. */
export async function openLiveDesktop(page: Page): Promise<void> {
  // The storage keys come from a protected workspace read: pair first (#4673).
  await pairLiveSession(page);
  await page.addInitScript(
    ({ storageKeys }) => {
      localStorage.setItem("keiko.theme", "dark");
      // #3390: pin the interface language. Every control this lane clicks and every sentence it
      // reads is named in English, while the product resolves its locale from `navigator.language`
      // when nothing is stored -- so on a runner whose browser reports any other language the whole
      // lane would fail on its first control lookup, for a reason that has nothing to do with the
      // product. `keiko.locale` is the product's own preference key, set exactly as the operator's
      // own language choice sets it.
      localStorage.setItem("keiko.locale", "en");
      localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, undefined),
  );
  // Only the first call on a page loads the desktop; a repeat call keeps its document, as a
  // repeated launcher pairing does (see `selectWorkbenchRepository`).
  if (loadedLiveDesktops.has(page)) return;
  loadedLiveDesktops.add(page);
  await page.goto("/");
}

const loadedLiveDesktops = new WeakSet<Page>();

export async function openLiveWorkbench(page: Page, repositoryRoot: string): Promise<void> {
  await openLiveDesktop(page);
  // The launcher carries no pressed state, unlike the tool buttons ensureRailToolOpen drives.
  await openOnlyWorkbench(
    page,
    primaryRail(page).getByRole("button", { name: "Coding Workbench", exact: true }),
  );
  await expect(workbenchSurface(page)).toBeVisible();
  await raiseWorkbench(page);
  await selectWorkbenchRepository(page, repositoryRoot);
}

/**
 * PR #3625: the setup card's "Repository path"/"Target branch" text inputs were replaced by a
 * per-window control (`CodingWorkbenchRepositorySelector`, placement "setup"): two comboboxes over
 * Git's REGISTERED checkouts, "Choose coding repository" and "Choose coding branch". Selects
 * `repositoryRoot` in the first and "main" in the second, exactly as an operator would -- open each
 * combobox, then click its option.
 *
 * No `/api/projects` registration call precedes this, unlike the scripted Code-task journeys: the
 * production CLI that boots this journey's server (`coding-issue-journey-server.mts`) launches with
 * `cwd` set to `repositoryRoot`, and production itself connects that launch directory as the current
 * project (the same auto-connect a real `keiko ui` launch performs) -- registering it again here
 * would be testing a path no real operator exercises.
 *
 * Idempotent on purpose. `openLiveWorkbench` runs more than once per flow on the SAME page -- the
 * base sync check, the workspace preparation, a resumed run's re-attach, and a cached scenario
 * reuse all call it -- and a repeat `pairLiveSession` pairs the context
 * without a page load, a later call finds the SAME document still showing whatever this function
 * left selected. Reopening and reselecting an already-correct option would needlessly repeat the
 * branch lookup the repository selection triggers (and, worse, could clobber a selection the
 * operator/scenario has since moved on from), so a call that finds a combobox already showing the
 * expected text leaves it alone.
 */
async function selectWorkbenchRepository(page: Page, repositoryRoot: string): Promise<void> {
  const setup = page.getByRole("region", { name: "Code setup", exact: true });
  const repositoryCombobox = setup.getByRole("combobox", { name: "Choose coding repository" });
  await expect(repositoryCombobox).toBeVisible();
  // Mirrors `repositoryLabel()` in CodingWorkbenchWindow.tsx / `repositoryName()` in
  // CodingWorkbenchRepositorySelector.tsx: the option label is the registered project's name,
  // which production's auto-connect sets to the launch directory's own basename.
  const repositoryLabel = repositoryButtonLabel(repositoryRoot);
  if ((await repositoryCombobox.textContent()) !== repositoryLabel) {
    await repositoryCombobox.click();
    await page
      .getByRole("listbox", { name: "Choose coding repository" })
      .getByRole("option", { name: repositoryLabel, exact: true })
      .click();
  }
  await expect(repositoryCombobox).toHaveText(repositoryLabel);
  const branchCombobox = setup.getByRole("combobox", { name: "Choose coding branch" });
  if ((await branchCombobox.textContent()) !== "main") {
    await branchCombobox.click();
    await page
      .getByRole("listbox", { name: "Choose coding branch" })
      .getByRole("option", { name: "main", exact: true })
      .click();
  }
  await expect(branchCombobox).toHaveText("main");
}

/** The chat models the gateway is configured with, read from the Settings Models tab the operator
 * uses. `conv-elig-ok` is the PRODUCT's own conversation-eligibility badge, rendered exactly for
 * `kind === "chat"` (`isConversationEligibleModel`), so filtering on it uses the product's own
 * classification instead of a second copy of the rule. */
async function displayedChatModelIds(page: Page): Promise<readonly string[]> {
  const settings = await openSettingsTab(page, "Models");
  const rows = settings
    .locator("li[data-model-row]")
    .filter({ has: page.getByTestId("conv-elig-ok") });
  const names = await rows.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-model-row") ?? ""),
  );
  await closeSettingsWindow(page);
  return names.map((name) => name.trim()).filter((name) => name.length > 0);
}

/**
 * The Code task's OWN verdict that the configured model can power a coding run.
 *
 * This is the only surface that answers the full rule: `isCodingWorkbenchModel` additionally
 * requires a fresh tool-calling proof, workflow eligibility and a coding use case, and the Models
 * tab displays none of those three. It is also the verdict the Start control actually gates on, so
 * asking the window is both the honest question and the decisive one -- rather than re-deriving the
 * predicate here from a route's fields, which is what this replaced.
 *
 * The window re-reads its model source on the gateway-config and model-readiness announcements
 * (`coding-workbench-runtime-effects.ts`, whose comment records the exact defect that behaviour
 * fixes), so a remedy applied in Settings reaches this without a reload -- but not instantly, hence
 * the bounded wait.
 */
// Generous on purpose: a false negative here does not cost time, it costs MONEY -- the whole
// readiness probe set and a gateway save against an environment that was already fine.
async function usableModelSource(page: Page, timeoutMs = 120_000): Promise<boolean> {
  return withWorkbenchInformation(workbenchSurface(page), (panel) =>
    pollUntilObserved(
      async () =>
        ((await panel.locator(RUN_READINESS).textContent()) ?? "").includes("Model source ready."),
      { timeoutMs, intervalMs: 1_000 },
    ),
  );
}

// Real affordance: the Models tab row's one readiness button (ModelSettingsView.tsx `ChatRowActions`:
// "Activate" before a verdict, "Check again" after one) -- it POSTs GATEWAY_READINESS_ENDPOINT with no
// `probes` filter, so the server runs its whole `DEFAULT_PROBES` set (chat, streaming, tool_calling,
// json_schema, embedding -- gateway-readiness.ts), not only `tool_calling` as the removed direct
// call requested. There is no narrower control a real user can reach: this is the finest-grained
// readiness action the product exposes, and `tool_calling` is always included in that default set,
// so the proof this function exists to capture is still produced.
async function refreshToolCallingProof(page: Page, modelId: string): Promise<void> {
  const settings = await openSettingsTab(page, "Models");
  const modelRow = settings.locator(`li[data-model-row=${JSON.stringify(modelId)}]`);
  const readinessButton = modelRow.getByRole("button", { name: /^(Activate|Check again)$/u });
  await expect(readinessButton).toBeEnabled({ timeout: 60_000 });
  // The default response wait is the 30s `actionTimeout`. This one fronts the gateway's WHOLE
  // default probe set -- chat, streaming, tool calling, json schema, embedding -- each a real
  // provider round trip with its own timeout, so 30s regularly expires AFTER the paid probe has
  // already run and before its answer arrives.
  const readiness = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith(GATEWAY_READINESS_ENDPOINT),
    { timeout: 10 * 60_000 },
  );
  await readinessButton.click();
  const response = await readiness;
  expect(
    response.ok(),
    `the guarded readiness call failed with HTTP ${String(response.status())}`,
  ).toBe(true);
  const report = (await response.json()) as GatewayReadinessReport;
  const proof = report.probes.find((probe) => probe.name === "tool_calling");
  expect(proof?.status, "the guarded readiness call must verify tool calling").toBe("passed");
  expect(report.verifiedCapabilities.toolCalling).toBe(true);
  await closeSettingsWindow(page);
}

export interface LiveModelQualificationClient {
  /** The Code task's own verdict that the configured model can power a coding run. */
  readonly usableModelSource: () => Promise<boolean>;
  /** The chat models the Settings Models tab displays, by id. */
  readonly displayedChatModelIds: () => Promise<readonly string[]>;
  readonly refreshToolCalling: (modelId: string) => Promise<void>;
  readonly enableWorkflow: (modelId: string) => Promise<void>;
}

// #3390: keyed entirely on what the desktop DISPLAYS. The internal `workspaceId` is a React key
// and reaches no rendered element, and the task branch is already carried by the branch control's
// own accessible name ("Manage branch <name>"), so neither needs a hidden route read: the task
// workspace button, the repository control and the branch control name the same workspace between
// them, and all three are on screen.
export interface LiveWorkbenchIdentity {
  readonly taskControlName: string;
  readonly repositoryControlName: string;
  readonly branchControlName: string;
}

interface LiveWorkbenchReloadClient {
  readonly reload: () => Promise<void>;
  readonly waitForWorkbench: () => Promise<void>;
  readonly waitForWorkspaceIdentity: (identity: LiveWorkbenchIdentity) => Promise<void>;
}

/**
 * Brings the configured model to a state the Code task will start a run on, using only real
 * operator remedies and the product's own verdict.
 *
 * #3390: this used to read `/api/models` and re-derive `isCodingWorkbenchModel` from the returned
 * fields, deciding for itself which remedy was needed. It now asks the window -- the surface the
 * Start control actually gates on -- and applies the two remedies an operator has, in the order an
 * operator would: prove tool calling through the Models tab's readiness check, then mark the model
 * workflow-eligible through the gateway dialog. Neither is attempted while the source is already
 * usable, so an already-qualified profile still costs no paid probe.
 *
 * Returns whether anything was changed, which the caller uses to decide on a reconciling reload.
 */
export async function qualifyLiveModel(client: LiveModelQualificationClient): Promise<boolean> {
  if (await client.usableModelSource()) return false;
  const modelId = await theOneDisplayedChatModel(client);
  await client.refreshToolCalling(modelId);
  if (!(await client.usableModelSource())) {
    await client.enableWorkflow(modelId);
    expect(
      await client.usableModelSource(),
      "setup must publish the selected model as coding-workbench capable",
    ).toBe(true);
  }
  // A remedy must qualify the model it was applied to. The route-reading version pinned this by
  // comparing the model identity the gateway republished; the same guarantee now comes from the
  // Models tab still displaying that one model and no other.
  expect(
    await theOneDisplayedChatModel(client),
    "qualification must preserve the selected model identity",
  ).toBe(modelId);
  return true;
}

async function theOneDisplayedChatModel(client: LiveModelQualificationClient): Promise<string> {
  const ids = await client.displayedChatModelIds();
  expect(
    ids.length,
    "the configured Model Gateway must expose at least one chat model",
  ).toBeGreaterThan(0);
  expect(ids.length, "the live qualification config must identify one unambiguous chat model").toBe(
    1,
  );
  const id = ids[0];
  if (id === undefined) throw new Error("live qualification chat model was unavailable");
  return id;
}

export async function reconcileLiveWorkbenchAfterModelChange(
  changed: boolean,
  workspaceIdentity: LiveWorkbenchIdentity,
  client: LiveWorkbenchReloadClient,
): Promise<void> {
  if (!changed) return;
  await client.reload();
  await client.waitForWorkbench();
  await client.waitForWorkspaceIdentity(workspaceIdentity);
}

// #3390: the active task workspace ROOT used to be read here from `/api/task-workspaces/active`.
// It is gone on purpose. The product deliberately does NOT display that path -- the workspace chip
// was explicitly stripped of the raw filesystem root, and `BoundRootTarget` is content-free by
// construction -- so scraping it back out of a route would have contradicted a deliberate product
// decision in order to assert something no operator can see. The description scope is now pinned by
// CONSISTENCY across the requests the card itself issues (coding-issue-journey-live-description.ts).

async function controlName(locator: Locator, kind: string): Promise<string> {
  await expect(locator).toBeVisible();
  const name = await locator.getAttribute("aria-label");
  if (name === null) throw new Error(`${kind} control identity was unavailable`);
  return name;
}

// #3873: the readiness facts sit in the run status's collapsed details, so they are read by text
// content; a closed disclosure is attached but not visible.
async function waitForWorkbenchResources(page: Page): Promise<void> {
  await withWorkbenchInformation(workbenchSurface(page), async (panel) => {
    const status = panel.locator(RUN_READINESS);
    await expect(status).toContainText("Model source ready.", { timeout: 60_000 });
    await expect(status).toContainText("Workspace ready.", { timeout: 60_000 });
    await expect(status).toContainText(/Runtime ready\.|unverified evaluation runtime/u, {
      timeout: 60_000,
    });
  });
}

async function waitForWorkbenchWorkspace(page: Page): Promise<void> {
  await withWorkbenchInformation(workbenchSurface(page), async (panel) => {
    await expect(panel.locator(RUN_READINESS)).toContainText("Workspace ready.", {
      timeout: 60_000,
    });
  });
}

function taskWorkspaceControl(page: Page): Locator {
  return page.locator('button[aria-label^="Task workspaces: "]');
}

/**
 * `TaskWorkspaceManager`'s own trigger (the "Task workspaces: …" button) renders only inside the
 * "Coding Workbench information" dialog (CodingWorkbenchInfoPanel.tsx) -- unlike the
 * repository/branch chips read alongside it below, which sit on the composer directly and need no
 * dialog. Reading or awaiting its accessible name therefore means opening that dialog first, and
 * leaving it exactly as this call found it: closed if this call is the one that opened it, still
 * open if the caller already had it open for its own reason.
 */
async function withInformationDialogOpen<T>(page: Page, read: () => Promise<T>): Promise<T> {
  return withWorkbenchInformation(workbenchSurface(page), read);
}

async function currentLiveWorkbenchIdentity(page: Page): Promise<LiveWorkbenchIdentity> {
  // ActiveWorkspaceContext publishes "Workspace ready" only after it has reconciled the server
  // instance and the rendered repository binding, so every control read below is taken after that
  // boundary and names the reconciled workspace rather than a pre-setup one.
  await waitForWorkbenchWorkspace(page);
  return {
    taskControlName: await withInformationDialogOpen(page, () =>
      controlName(taskWorkspaceControl(page), "task workspace"),
    ),
    repositoryControlName: await controlName(
      page.locator('button[aria-label^="Manage repository "]'),
      "repository",
    ),
    branchControlName: await controlName(
      page.locator('button[aria-label^="Manage branch "]'),
      "branch",
    ),
  };
}

async function waitForLiveWorkbenchIdentity(
  page: Page,
  identity: LiveWorkbenchIdentity,
): Promise<void> {
  await withInformationDialogOpen(page, () =>
    expect(page.getByRole("button", { name: identity.taskControlName })).toBeVisible({
      timeout: 60_000,
    }),
  );
  await waitForWorkbenchResources(page);
  await expect(page.getByRole("button", { name: identity.repositoryControlName })).toBeVisible();
  await expect(page.getByRole("button", { name: identity.branchControlName })).toBeVisible();
}

// Live-run blocker (B): the real gateway config may hold a chat model whose previously verified
// tool-calling proof has expired, or one that has not yet been marked workflow-eligible. Refreshing
// an expired proof must go through the production readiness route, which is protected by the same
// durable qualification-spend admission as every subsequent provider request. Filtering the stale
// model out before that call made a valid configured profile impossible to qualify.
// Real affordance: the Models tab's "Edit connection" button
// (`t("settings.models.updateCredentials")`, shown once a gateway is already configured) opens
// GatewaySetupDialog.tsx with `preserveExisting={gatewayConfigured}` (SettingsPanel.tsx's
// `ModelsTabContent`). That prop is exactly the removed direct call's `preserveExisting: true`:
// every OTHER field left blank is resolved server-side from the stored config
// (`submittedOrInheritedString` / the `deploymentNames` empty-list fallback in
// packages/keiko-server/src/gateway-setup.ts), so filling in only the "Coding-safe workflow models"
// field (`t("gatewaySetup.workflowEligibleModels")`) and submitting cannot clobber the live
// provider credentials this journey depends on. `workflowEligibleModelIdsConfigured` flips true on
// the field's own onChange, which alone satisfies `computeCanSubmit` when `preserveExisting` is
// true, so no other field needs to be touched for "Test & save" to become enabled.
async function enableCodingWorkflowEligibility(page: Page, modelId: string): Promise<void> {
  const settings = await openSettingsTab(page, "Models");
  await settings.getByRole("button", { name: "Edit connection", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Update Keiko credentials" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Coding-safe workflow models").fill(modelId);
  // "Test & save" verifies the profile against the real provider before it saves.
  const setup = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith(GATEWAY_SETUP_ENDPOINT),
    { timeout: 10 * 60_000 },
  );
  const submit = dialog.getByRole("button", { name: "Test & save", exact: true });
  await expect(submit).toBeEnabled({ timeout: 10_000 });
  await submit.click();
  const setupResponse = await setup;
  expect(
    setupResponse.ok(),
    `the gateway setup call failed with HTTP ${String(setupResponse.status())}`,
  ).toBe(true);
  await closeSettingsWindow(page);
}

export async function ensureWorkflowEligibleModel(page: Page): Promise<boolean> {
  const workspaceIdentity = await currentLiveWorkbenchIdentity(page);
  const changed = await qualifyLiveModel({
    usableModelSource: () => usableModelSource(page),
    displayedChatModelIds: () => displayedChatModelIds(page),
    refreshToolCalling: (modelId) => refreshToolCallingProof(page, modelId),
    enableWorkflow: (modelId) => enableCodingWorkflowEligibility(page, modelId),
  });
  await reconcileLiveWorkbenchAfterModelChange(changed, workspaceIdentity, {
    reload: () => page.reload().then(() => undefined),
    waitForWorkbench: () => expect(workbenchSurface(page)).toBeVisible(),
    waitForWorkspaceIdentity: (identity) => waitForLiveWorkbenchIdentity(page, identity),
  });
  return changed;
}

export interface LiveIssueWorkspacePreparation {
  readonly open: () => Promise<void>;
  readonly trustWorkspace: () => Promise<void>;
  readonly bindIssue: () => Promise<void>;
}

// #3394/#3390 -- the GitHub access grant used to be a step of its own here, performed by PUTting
// the authorization route, because the only control for it lived in Settings bound to a root this
// window had not produced yet. The Workbench now offers the grant itself on the access refusal
// (CodingWorkbenchIssueIntake.tsx's `GitHubIssueAccessGrant`), so granting happens inside
// `bindIssue`, through the real control, exactly as a user reaches it.
//
// The server accepts a grant only for an already-registered repository
// (packages/keiko-server/src/coding-context/githubAuthorizationRoutes.ts's
// `registeredRepositoryRoot`, which checks `deps.store.listProjects()`), and nothing before this
// point registers `repositoryRoot` -- `coding-issue-journey-server.mts` starts with an empty
// project store, and `openLiveWorkbench` only seeds the window layout, never `/api/projects`. That
// ordering is now structural rather than sequenced: the grant control exists only inside a window
// bound to the registered repository path. registerProject also has to precede bindIssue for its
// own, separate reason (trust must be derived before the provisioner runs, see the comment at the
// call site below).
export async function prepareTrustedIssueWorkspace(
  steps: LiveIssueWorkspacePreparation,
): Promise<void> {
  await steps.open();
  await steps.trustWorkspace();
  await steps.bindIssue();
}

// Real affordance: the workspace trust decision.
//
// #3390: this step used to register the repository as a project through `EditorEmptyState`'s
// manual-path fallback, reached by toggling the left rail's Editor with no root bound. Two facts
// retire that path. The production CLI is launched IN the controlled repository
// (`coding-issue-journey-server.mts` hands `runUiCli` that cwd), so the repository is ALREADY the
// open project and the selected workspace root -- an operator does not re-register the folder they
// launched the app in, and `POST /api/projects` for it is an idempotent no-op. And because a root
// IS selected, the Editor opens BOUND: `EditorEmptyState` renders only for `workspaceRoot.length
// === 0` (EditorWidget.tsx), so that fallback never appears and the step could not complete.
//
// What the operator actually does, and what the provisioner needs before it derives script trust
// onto the managed worktree, is the explicit trust act: the workspace trust prompt every surface
// that would run repository-authored code raises for an undecided root. Opening the Editor raises
// it; "Trust workspace" is the decision. Its disappearance, and the absence of the restricted
// banner afterwards, are the interface's own confirmation that the decision took effect.
/**
 * Reaches a trusted repository root through the real interface, whether or not this state directory
 * has answered the prompt before.
 *
 * Trust decisions are stored durably on the server, so the prompt appears exactly once per state
 * directory. Requiring it unconditionally -- as this helper first did -- meant that re-running a
 * flow against an existing state directory waited a full minute for a dialog that was never coming
 * and then failed, AFTER the model had been paid for. Treating its absence as success would be
 * worse: a product regression that silently trusts a root without asking would pass unnoticed.
 *
 * So the absence is not read as success; the trusted state is. `WorkspaceTrustBadge` and
 * `WorkspaceTrustBanner` both carry `data-trust`, which is the product's OWN reading of the stored
 * decision -- `trusted`, `restricted` or `unavailable`. One of the two observations must hold
 * within the window: the prompt is offered and answered, or -- for a resume of an earlier run's
 * state directory only -- the product already reports the root as trusted. A fresh run that finds
 * the root trusted without a prompt fails closed: that is the reused-state condition the trust
 * canary exists to catch, not a decision. Neither within a minute fails closed too, naming what was
 * actually on screen.
 */
async function decideLiveWorkspaceTrust(
  page: Page,
  resuming: boolean,
): Promise<LiveWorkspaceTrustOutcome> {
  await ensureRailToolOpen(page, "Editor");
  const dialog = page.getByRole("alertdialog", { name: "Trust this workspace?" });
  const offered = await waitForTrustDecision(page, dialog, resuming);
  if (offered) {
    await dialog.getByRole("button", { name: "Trust workspace", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 60_000 });
  }
  // `WorkspaceTrustBanner` renders as role="note" with the mode as its accessible name
  // (WorkspaceTrustSurfaces.tsx), and only while the root is NOT trusted -- so its absence here is
  // the interface's own confirmation that the decision took effect. The role and the exact label
  // matter: a locator naming a role this banner does not use would find nothing and pass vacuously
  // no matter what the product did.
  const restricted = page.getByRole("note", { name: "Restricted Mode" });
  const outcome = { decided: true, offered, restricted: (await restricted.count()) > 0 };
  await closeEditorWindow(page);
  return outcome;
}

/** Resolves true when the prompt was raised, false when a resumed root already reports as trusted. */
async function waitForTrustDecision(
  page: Page,
  dialog: Locator,
  resuming: boolean,
): Promise<boolean> {
  const trusted = page.locator('[data-trust="trusted"]');
  // The last observation, read after the wait: the dialog is checked before the trusted marker,
  // as an operator sees the decision before the state behind it.
  const last = { offered: false };
  const decided = await pollUntilObserved(
    async () => {
      last.offered = await dialog.isVisible();
      return last.offered || (await trusted.count()) > 0;
    },
    { timeoutMs: 60_000, intervalMs: 500 },
  );
  if (last.offered) return true;
  if (decided) {
    if (resuming) return false;
    throw new Error(
      "the Editor reported the root as already trusted before this fresh run was offered the workspace trust decision -- a reused state directory; only a resume (KEIKO_QUALIFICATION_RESUME_WORKSPACE=1) may start from a trusted root",
    );
  }
  const states = await page
    .locator("[data-trust]")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-trust")).join(","));
  throw new Error(
    `the Editor neither raised the workspace trust decision nor reported a trusted root (observed data-trust: ${states === "" ? "none" : states})`,
  );
}

// The scratch Editor window served only to raise the trust decision for the selected root; closing
// it again keeps the workspace layout the rest of the journey expects (a single "coding" window)
// rather than leaving an unrelated bound Editor window mounted for the remaining steps.
// Safe to call right after the decision: the rail button's `aria-pressed` is still "true" (open),
// so this click toggles it closed rather than reopening it.
async function closeEditorWindow(page: Page): Promise<void> {
  await primaryRail(page).getByRole("button", { name: "Editor", exact: true }).click();
}

export interface LiveWorkspaceTrustOutcome {
  /** The root is trusted through the interface -- either just answered, or already on record. */
  readonly decided: boolean;
  /** The prompt was raised and answered in THIS run, rather than being already decided. */
  readonly offered: boolean;
  /** The workspace still reports restricted mode after the decision. */
  readonly restricted: boolean;
}

export interface LiveWorkspaceTrustClient {
  readonly trust: () => Promise<LiveWorkspaceTrustOutcome>;
}

/** Fails closed on both halves of the precondition: the decision must be reached through the real
 * prompt, and the workspace must not stay restricted afterwards -- repository scripts the
 * provisioner derives trust from would otherwise never run. */
export async function trustRepositoryWorkspace(client: LiveWorkspaceTrustClient): Promise<void> {
  const outcome = await client.trust();
  expect(
    outcome.decided,
    "the workspace trust decision must be reached before worktree provisioning",
  ).toBe(true);
  expect(
    outcome.restricted,
    "the repository must not stay in restricted mode before worktree provisioning",
  ).toBe(false);
}

// #3390: read from the window's own live status region rather than by calling the readiness route
// the UI already calls for itself. The authority must be selected FIRST: the product re-reads
// readiness for whichever authority is currently requested, so asking before the operator has
// chosen would answer for the wrong one.
export async function assertRuntimeReady(page: Page, mode: CodingWorkbenchMode): Promise<void> {
  await selectCodingIssueMode(page, mode);
  await assertObservedRuntimeReady(page);
}

// PR #3625 retired the setup card's own "Issue URL or #number" field and its "Preview issue" /
// "Use this issue" / "Start from a GitHub issue" controls. An issue reference is no longer
// previewed and accepted as its own step: `useCodingWorkbenchIssueIntake.ts` extracts it from the
// free-text "Task instructions" prompt and resolves it automatically inside the SAME "Start coding
// run" click, so previewing and starting are now one action. This still hits the identical
// preview route and still offers the identical refuse-grant-retry remedy (#3390) when the only
// obstacle is the per-repository GitHub issue-reader grant -- `GitHubIssueAccessGrant`
// (CodingWorkbenchIssueIntake.tsx) -- just reached through Send instead of a dedicated button.
//
// Resolves once the run-start request has actually been sent (the prompt's issue reference
// resolved cleanly). Throws instead of hanging a caller's own `waitForResponse` on a request that
// was never sent: a request that never left the browser is a much clearer defect than a
// downstream timeout with no visible cause.
export async function previewAndAcceptIssue(page: Page, prompt: string): Promise<void> {
  await raiseWorkbench(page);
  await page.getByLabel("Task instructions").fill(prompt);
  const alert = page.getByTestId("coding-workbench-issue-alert");
  await clickStartCodingRun(page);
  if ((await awaitIssueIntakeOutcome(page, alert)) === "resolved") return;
  const failure = await alert.getAttribute("data-failure");
  if (failure !== "auth-required") {
    throw new Error(
      `the coding workbench refused the prompt's issue reference (${failure ?? "unknown"}), and it is not the auth-required grant this helper can remedy`,
    );
  }
  await page.getByRole("button", { name: "Enable GitHub issue access", exact: true }).click();
  // The control withdraws itself only once the server has confirmed the grant, so its
  // disappearance is the confirmation -- never an optimistic local flag.
  await expect(
    page.getByRole("button", { name: "Enable GitHub issue access", exact: true }),
  ).toBeHidden({ timeout: 60_000 });
  // "Try again" (CodingWorkbenchIssueIntake.tsx's retry control) re-submits the SAME prompt
  // through the identical `startTask` the composer's own "Start coding run" button calls.
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  if ((await awaitIssueIntakeOutcome(page, alert)) === "resolved") return;
  const retryFailure = await alert.getAttribute("data-failure");
  throw new Error(
    `the coding workbench still refused the prompt's issue reference after granting GitHub issue access (${retryFailure ?? "unknown"})`,
  );
}

async function clickStartCodingRun(page: Page): Promise<void> {
  const startButton = page.getByRole("button", { name: "Start coding run", exact: true });
  await expect(startButton).toBeEnabled({ timeout: 60_000 });
  await startButton.click();
}

/**
 * Settles once the prompt's issue reference either resolved (the run-start request went out,
 * observed as the Coding Workbench surface leaving its idle `data-state`) or failed (the intake
 * alert is showing). Never both: a resolved prompt clears the alert and moves the surface past
 * idle in the same action.
 */
async function awaitIssueIntakeOutcome(page: Page, alert: Locator): Promise<"resolved" | "failed"> {
  await expect
    .poll(
      async () => {
        if (await alert.isVisible()) return "failed";
        const state = await workbenchSurface(page).getAttribute("data-state");
        return state !== null && state !== "idle" ? "resolved" : "pending";
      },
      {
        timeout: 60_000,
        message: "the prompt's issue reference neither resolved nor failed",
      },
    )
    .not.toBe("pending");
  return (await alert.isVisible()) ? "failed" : "resolved";
}

/**
 * Binds the plain repository/branch task workspace the "Code setup" card provisions. Issue
 * binding no longer happens here: PR #3625 retired the setup card's own issue field, and binding a
 * workspace is now unrelated to resolving any issue reference (that happens later, from the
 * free-text prompt, at Send time -- `previewAndAcceptIssue`). Idempotent: a workspace already
 * bound to the selected repository and branch leaves no "Code setup" region to click, so a repeat
 * call (the post-reload path in `reacceptBoundIssue` below) is a no-op.
 */
export async function previewAndBindIssue(page: Page): Promise<void> {
  const setup = page.getByRole("region", { name: "Code setup", exact: true });
  if ((await setup.count()) === 0) return;
  await setup.getByRole("button", { name: "Bind workspace", exact: true }).click();
  // Real worktree provisioning, trust derivation and activation -- minutes, not the 30s default.
  await expect(setup).toHaveCount(0, { timeout: 10 * 60_000 });
}

interface BoundTaskWorkspace {
  readonly workspaceId: string;
  readonly taskBranch: string;
}

// Server truth, not a control's accessible name: BEFORE any run exists (exactly when
// `reacceptBoundIssue` runs) the repository/branch controls are still the "Choose coding
// repository"/"Choose coding branch" comboboxes in the composer's OWN placement, never the
// "Manage repository"/"Manage branch" buttons `currentLiveWorkbenchIdentity` reads -- those render
// only once a run is active. The task workspace list is the one fact both placements, and a
// scripted or a live fixture alike, agree on regardless of which control is on screen.
async function activeTaskWorkspace(page: Page): Promise<BoundTaskWorkspace | undefined> {
  const response = await page.request.get("/api/task-workspaces");
  if (!response.ok()) return undefined;
  const body = (await response.json()) as { readonly instances: readonly BoundTaskWorkspace[] };
  return body.instances[0];
}

/**
 * Re-establishes the SAME task workspace after a model-qualification reload, before any run has
 * started. Unlike the retired flow's ephemeral, client-side "accepted issue" (lost on a reload
 * that landed between accepting and binding), the repository/branch workspace binding is server
 * state that survives a reload on its own -- there is nothing issue-specific left to redo here.
 * `issueRef` is resolved fresh from the prompt the next time the caller sends one
 * (`previewAndAcceptIssue`); this only confirms the SAME workspace came back, not a new one.
 */
export async function reacceptBoundIssue(page: Page, issueRef: string): Promise<void> {
  const before = await activeTaskWorkspace(page);
  if (before === undefined) {
    throw new Error(
      `no task workspace was bound before the qualification reload for issue ${issueRef}`,
    );
  }
  await previewAndBindIssue(page);
  await expect(page.getByLabel("Task instructions")).toBeVisible({ timeout: 60_000 });
  const after = await activeTaskWorkspace(page);
  if (after?.workspaceId !== before.workspaceId || after.taskBranch !== before.taskBranch) {
    throw new Error(
      `the task workspace for issue ${issueRef} did not survive the qualification reload ` +
        `(before ${before.workspaceId}/${before.taskBranch}, after ${after?.workspaceId ?? "none"}/${after?.taskBranch ?? "none"})`,
    );
  }
}

export interface BoundIssueRunPreparation {
  readonly previewAndBind: () => Promise<void>;
  readonly qualifyModel: () => Promise<boolean>;
  readonly previewAndAccept: () => Promise<void>;
}

export async function prepareBoundIssueForRun(steps: BoundIssueRunPreparation): Promise<void> {
  await steps.previewAndBind();
  if (await steps.qualifyModel()) await steps.previewAndAccept();
}

/**
 * The one task-instructions string every mode's run is started with. There is no fixture
 * `control()` channel on the live lane (unlike `coding-issue-commit.spec.ts` and its siblings), so
 * the full commit/push/draft-PR/CI-observe-and-repair sequence issue #3390 AC3 requires must be
 * requested up front and left to the real model's own tool-call planning -- a nondeterministic
 * sequence, per issue #3390 ("do not require one hardcoded tool sequence").
 *
 * `issueRef`, when given, is embedded as its own sentence rather than passed out of band: the
 * retired "Issue URL or #number" field is gone, so for a FRESH start the free-text prompt is the
 * only surface left that attaches an issue to the run (`useCodingWorkbenchIssueIntake.ts`'s
 * `promptReference`), and it must find this exact reference in the text to resolve it at all. A
 * continuation request (`coding-issue-journey-live-resume.ts`) omits it: it carries the PRIOR
 * run's own issue binding forward server-side (codingRuntimeOrchestrator.ts's `resumeRequest`)
 * rather than re-parsing one from this text.
 */
export function issueResolutionTaskInstructions(issueRef?: string): string {
  return [
    issueRef === undefined
      ? "Resolve the linked issue end to end, using your available tools:"
      : `Resolve the linked issue end to end: ${issueRef}. Using your available tools:`,
    "1) Use keiko_repository_search to locate the existing production implementation and tests, and use at least one returned hit to choose the files you read.",
    "2) Add the regression test before the production fix, run that targeted test, and observe it fail for the issue's stated behavior.",
    "3) Implement the required fix across the affected production modules without a pre-recorded patch.",
    "4) Rerun the targeted regression and the project's complete verification, and proceed only when both pass.",
    "5) Stage and commit the verification-backed change.",
    "6) Push the commit to a new branch and open a draft pull request describing the change.",
    "7) Observe the pull request's CI status; if a required check fails, diagnose and repair it,",
    "push the fix, and re-observe CI until every required check reports passing.",
    "Leave the workspace clean throughout.",
  ].join(" ");
}

const RUNTIME_RUNS_ENDPOINT = "/api/coding-workbench/runtime/runs";
const GITHUB_AUTHORIZATION_ENDPOINT = "/api/coding-workbench/github-authorization";
const CSRF_HEADERS = { "X-Keiko-CSRF": "1" };

export interface StructuredDeliveryRunStart {
  readonly repositoryPath: string;
  readonly requestedMode: CodingWorkbenchMode;
  /** The pasted-form reference (`"#42"` or a qualified URL) -- the same shape a prompt carries. */
  readonly issueRef: string;
  readonly taskIntent: string;
}

async function grantGitHubIssueReaderAccess(page: Page, repositoryPath: string): Promise<void> {
  const current = await page.request.get(
    `${GITHUB_AUTHORIZATION_ENDPOINT}?${new URLSearchParams({ repositoryPath }).toString()}`,
  );
  expect(current.ok(), await current.text()).toBe(true);
  const { revision } = (await current.json()) as { readonly revision: number };
  const updated = await page.request.put(GITHUB_AUTHORIZATION_ENDPOINT, {
    headers: CSRF_HEADERS,
    data: { repositoryPath, authorized: true, expectedRevision: revision },
  });
  expect(updated.ok(), await updated.text()).toBe(true);
}

/**
 * ADR-0137 D3 / #3625 review: a Workbench prompt's issue link is task CONTEXT ONLY --
 * `previewAndAcceptIssue` above always sends `issuePurpose: "context"` by design
 * (coding-workbench-runtime-mutations.ts's `startRequest`), and no UI control ever sends anything
 * else -- that hardcoded literal is the whole point of ADR-0137 D3, not an oversight to work around.
 * Only a caller that explicitly selects the structured runtime start API with
 * `issuePurpose: "delivery"` gets the delivery binding draft delivery (push/PR proposals) requires.
 * #3387 (`coding-issue-delivery.spec.ts`), #3388 (`coding-issue-ci-journey.ts`) and #3389
 * (`coding-issue-handoff-journey.ts`) all exercise real push/PR delivery through their scripted
 * fixtures, so all three start their run through this ONE shared helper instead of the prompt path.
 *
 * The request is the same authenticated shape `coding-workbench-runtime-api.ts`'s
 * `startCodingWorkbenchRuntime` sends (contract: `CodingWorkbenchRuntimeStartRequest`,
 * keiko-contracts) with `issuePurpose` substituted -- driven through `page.request` so it carries
 * the SAME app-session cookie and CSRF header every other direct-API call these fixtures already
 * make (`provisionDeliveryWorkspace` and its CI/handoff siblings), never a hand-authenticated client
 * of its own.
 *
 * The per-repository GitHub issue-reader grant (#3390) is settled proactively -- these fixture
 * repositories all start ungranted -- rather than through the UI's own refusal-triggered retry
 * control, which only exists on the (bypassed) prompt-preview path. The reload afterward is the
 * same "pick up server state that changed out of band" step `provision*Workspace` already takes
 * after activating a task workspace directly: this start never went through the client's own
 * mutation path, so nothing in the page's local state knows about it until the next mount-time
 * refresh (`coding-workbench-runtime-effects.ts`'s `useCodingWorkbenchRuntimeRefreshEffects`).
 */
export async function startStructuredDeliveryRun(
  page: Page,
  options: StructuredDeliveryRunStart,
): Promise<void> {
  await grantGitHubIssueReaderAccess(page, options.repositoryPath);
  const request: CodingWorkbenchRuntimeStartRequest = {
    requestId: randomUUID(),
    taskIntent: options.taskIntent,
    requestedMode: options.requestedMode,
    expectedWorkspace: { root: options.repositoryPath },
    issueRef: options.issueRef,
    issuePurpose: "delivery",
  };
  const response = await page.request.post(RUNTIME_RUNS_ENDPOINT, {
    headers: CSRF_HEADERS,
    data: request,
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.reload();
  await raiseWorkbench(page);
  await expect
    .poll(
      async () => {
        const state = await workbenchSurface(page).getAttribute("data-state");
        return state !== null && state !== "idle";
      },
      { timeout: 60_000 },
    )
    .toBe(true);
}

function assertBoundIssueStartPayload(payload: unknown, issueRef: string): void {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload))
    throw new TypeError("coding-run start payload was unavailable");
  const value = payload as Record<string, unknown>;
  if (
    value.issueRef !== issueRef ||
    typeof value.expectedIssueBindingDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.expectedIssueBindingDigest)
  )
    throw new Error("coding-run start payload was not bound to the accepted issue");
}

/** Starts the run and returns its id, taken from the response the product itself received for the
 * operator's click. The run id is a correlation key -- it addresses the activity log and binds the
 * evidence receipt -- not a fact the interface owes the operator, and the Code task deliberately
 * keeps it out of the chrome. Reading it from the product's own traffic is therefore the honest
 * source; nothing here asks a route for it. */
export async function startCodingRun(
  page: Page,
  mode: CodingWorkbenchMode,
  issueRef: string,
): Promise<string> {
  await selectCodingIssueMode(page, mode);
  // The mode selection opens and closes the Settings window over the workbench.
  await raiseWorkbench(page);
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/coding-workbench/runtime/runs"),
    // Starting a run provisions the sidecar runtime; not the 30s action-timeout default.
    { timeout: 5 * 60_000 },
  );
  // Fills "Task instructions", clicks "Start coding run" and settles any auth-required grant
  // retry -- the same real refuse-grant-retry journey #3390 always exercised, just through Send.
  await previewAndAcceptIssue(page, issueResolutionTaskInstructions(issueRef));
  const response = await started;
  const encodedPayload = response.request().postData();
  assertBoundIssueStartPayload(
    encodedPayload === null ? null : JSON.parse(encodedPayload),
    issueRef,
  );
  expect(
    response.ok(),
    `the coding-run start call failed with HTTP ${String(response.status())}`,
  ).toBe(true);
  const { runId } = (await response.json()) as { readonly runId?: string };
  if (runId === undefined || runId.length === 0) {
    throw new Error("the coding-run start did not return a run id");
  }
  return runId;
}

/** Clicks only a control that is visible AND actionable, and never lets one unsuccessful attempt
 * end the poll it runs inside. `ApprovalDecisionControls` renders the prompt DISABLED until its own
 * review fetch has bound the evidence, so a visible prompt is regularly not yet answerable; and a
 * window raised over the Coding Workbench makes an otherwise ready control unclickable. Both are
 * states the next tick resolves -- neither is a reason to abandon a paid run. */
export async function clickWhenActionable(
  control: Pick<Locator, "isVisible" | "isEnabled" | "click">,
): Promise<boolean> {
  if (!(await control.isVisible())) return false;
  if (!(await control.isEnabled())) return false;
  try {
    await control.click({ timeout: 5_000 });
    return true;
  } catch (error) {
    // Occluded, detached, or still settling: the caller polls again in two seconds. The reason is
    // recorded rather than swallowed, so a control that never becomes clickable leaves a trail in
    // the lane log instead of a bare timeout at the end of a paid run.
    process.stderr.write(`[lane] click deferred: ${firstErrorLine(error)}\n`);
    return false;
  }
}

/** The first line of an error message: Playwright appends its multi-line call log. */
export function firstErrorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? message;
}

/**
 * Re-observes the Issue handoff at an operator's cadence.
 *
 * "Refresh observed status" re-reads the real GitHub facts through the journey refresh route, so it
 * is rate-limited by construction: at most one click per `everyMs`, and only while the control is
 * present and actionable. Every step that waits on a post-run observation -- CI readiness after the
 * run has settled, the ready-for-review offer -- shares this one cadence rather than carrying its
 * own; a second copy is how the lane once fired hundreds of refreshes inside ten minutes.
 */
export function journeyRefresher(
  page: Page,
  everyMs = 15_000,
): { readonly tick: () => Promise<void> } {
  const refresh = page
    .getByRole("region", { name: "Issue handoff", exact: true })
    .getByRole("button", { name: "Refresh observed status" });
  let last = 0;
  return {
    async tick(): Promise<void> {
      if (Date.now() - last < everyMs) return;
      last = Date.now();
      // Another window (the Editor used for the trust decision, the Git window used for the base
      // update or the merge) may sit over the workbench; a covered control is not actionable and
      // `clickWhenActionable` would skip it silently, tick after tick.
      await raiseWorkbench(page);
      await clickWhenActionable(refresh);
    },
  };
}

/** An option label that hands the decision back to the run: the operator wants the delivery
 * finished, not a hand-off. Matched case-insensitively on whole words. */
const QUESTION_CONTINUE_OPTION =
  /\b(?:keep|continue|proceed|retry|resume|carry on|go on|go ahead|finish|complete|deliver|implement|apply|fix|create|open)\b/iu;

/** An option label that parks the run instead: it asks the operator for direction, waits, hands
 * off, or abandons the work. The probe rehearsal of 2026-09-08 stalled on exactly this: the run
 * offered "Provide guidance" first, the lane took it as "the first option", and the run then ended
 * as succeeded without ever creating its draft pull request. Matched case-insensitively. */
const QUESTION_DEFER_OPTION =
  /\b(?:guidance|guide me|wait|hold|pause|stop|abort|cancel|abandon|hand(?:s)? off|hand it (?:back|over)|ask|clarif\w*|later|manual\w*|skip|defer|escalat\w*|operator|human)\b/iu;

/** What this operator answers when the run asks a free-text question: the decision goes back
 * to the run, bounded by the issue's own acceptance criteria. */
const OPERATOR_STANDING_ANSWER =
  "Continue on your own judgement within the issue's acceptance criteria; keep the change scoped to the issue and finish the delivery.";

/**
 * Answers a question the run asked the operator (the sidecar's native `question` tool, rendered
 * by the Coding Workbench's "Runtime questions" region). Rehearsal run-18 waited on such a question
 * until the lane's own clock ran out: the model, unable to diagnose a test failure from the
 * verification result it had been given, asked "hand off or keep probing?", and nothing answered.
 * A real operator answers it in the window; this does the same, through the same controls: the
 * option that hands the decision back to the run when one exists, otherwise the first option that
 * does not park the run, and the standing free-text answer when every option parks it (or the
 * question offers no options at all) and the form accepts one.
 */
async function answerVisibleQuestion(page: Page): Promise<void> {
  const forms = page.getByTestId("coding-workbench-questions").locator("form");
  const count = await forms.count();
  for (let index = 0; index < count; index += 1) {
    const form = forms.nth(index);
    if (!(await form.isVisible())) continue;
    await answerQuestionForm(form);
  }
}

async function answerQuestionForm(form: Locator): Promise<void> {
  if (await answerDirectQuestion(form)) return;
  const fields = form.locator("fieldset[data-question-index]");
  const answers = planQuestionAnswers(await fields.evaluateAll(questionFieldFacts));
  const chosen: string[] = [];
  for (const answer of answers) {
    const field = fields.nth(answer.field);
    if (answer.kind === "option") {
      await field.locator(QUESTION_OPTION_INPUTS).nth(answer.option).check({ timeout: 5_000 });
      chosen.push(answer.label);
    } else {
      await field.getByLabel(/^Custom answer for /u).fill(OPERATOR_STANDING_ANSWER);
      chosen.push("(free text)");
    }
  }
  const send = form.getByRole("button", { name: "Send answer", exact: true });
  if (await clickWhenActionable(send)) {
    process.stderr.write(`[lane] answered runtime question: ${chosen.join(" | ")}\n`);
  }
}

// A single question whose listed choices answer it shows one button per choice and no Send.
async function answerDirectQuestion(form: Locator): Promise<boolean> {
  const choices = form.locator("fieldset button");
  const options = await choices.evaluateAll(directChoiceLabels);
  const [answer] = planQuestionAnswers([{ field: 0, options, custom: false }]);
  if (answer?.kind !== "option") return false;
  if (await clickWhenActionable(choices.nth(answer.option))) {
    process.stderr.write(`[lane] answered runtime question: ${answer.label}\n`);
  }
  // A deferred direct choice still owns this form. Retry it on the next poll.
  return true;
}

/** The choices' own labels, without the shortcut digit drawn beside the first four. Runs inside
 * the page, so it must stay free of any reference outside its own body. */
export function directChoiceLabels(buttons: readonly Element[]): string[] {
  return buttons.map((button) => {
    const label = button.querySelector("strong")?.cloneNode(true) as Element | undefined;
    label?.querySelector("kbd")?.remove();
    return (label?.textContent ?? "").trim();
  });
}

const QUESTION_OPTION_INPUTS = 'input[type="radio"], input[type="checkbox"]';

export interface QuestionFieldFacts {
  /** Position of the question's fieldset within the form, in DOM order: the handle every control
   * of that question is reached through. */
  readonly field: number;
  /** The option labels in DOM order. The option text is the `aria-label` of the wrapping
   * `<label>` (CodingWorkbenchQuestions.tsx), never of the input. */
  readonly options: readonly string[];
  /** Whether the question renders its own free-text field ("Custom answer for <header>"). */
  readonly custom: boolean;
}

/** Reads one question per fieldset, the way the component renders them. Runs inside the page, so
 * it must stay free of any reference outside its own body. */
export function questionFieldFacts(fieldsets: readonly Element[]): QuestionFieldFacts[] {
  return fieldsets.map((fieldset, field) => ({
    field,
    options: [...fieldset.querySelectorAll('input[type="radio"], input[type="checkbox"]')].map(
      (input) => (input.closest("label")?.getAttribute("aria-label") ?? "").trim(),
    ),
    custom: fieldset.querySelector('input[id$="-custom"]') !== null,
  }));
}

export type QuestionAnswer =
  | {
      readonly kind: "option";
      readonly field: number;
      readonly option: number;
      readonly label: string;
    }
  | { readonly kind: "custom"; readonly field: number };

/**
 * One answer per question, through that question's OWN controls: the option that hands the decision
 * back to the run; else the first option that does not park it; else the question's own free-text
 * field, which receives the standing answer; else the first option. A question with neither options
 * nor a free-text field gets no answer. A free-text field belongs to the question it is rendered
 * under and is never counted across the form: filling another question's field would, for a
 * single-choice question, replace the option just picked there (the component treats a non-empty
 * custom value as THE answer) and leave the question that needed it unanswered.
 */
export function planQuestionAnswers(fields: readonly QuestionFieldFacts[]): QuestionAnswer[] {
  const answers: QuestionAnswer[] = [];
  for (const { field, options, custom } of fields) {
    const preferred = preferredQuestionOption(options);
    if (preferred !== undefined) answers.push(optionAnswer(field, preferred, options));
    else if (custom) answers.push({ kind: "custom", field });
    else if (options.length > 0) answers.push(optionAnswer(field, 0, options));
  }
  return answers;
}

function optionAnswer(field: number, option: number, labels: readonly string[]): QuestionAnswer {
  return { kind: "option", field, option, label: labels[option] ?? "" };
}

/** The continue option that does not also park the run, else any option that does not park it,
 * else a continue option even when its wording also mentions the operator; by position. */
function preferredQuestionOption(labels: readonly string[]): number | undefined {
  const continues = labels.flatMap((label, index) =>
    QUESTION_CONTINUE_OPTION.test(label) ? [index] : [],
  );
  const proceeds = labels.flatMap((label, index) =>
    QUESTION_DEFER_OPTION.test(label) ? [] : [index],
  );
  return continues.find((index) => proceeds.includes(index)) ?? proceeds[0] ?? continues[0];
}

async function answerVisibleApproval(page: Page): Promise<void> {
  await clickWhenActionable(page.getByRole("button", { name: "Allow once", exact: true }));
  const changeReview = page.getByRole("region", {
    name: "Review the proposed file change",
    exact: true,
  });
  await clickWhenActionable(
    changeReview.getByRole("button", { name: "Apply change", exact: true }),
  );
}

/**
 * A condition this lane must stop on immediately, however much wall clock a wait still has: the run
 * reached a terminal state, or the window stopped showing the pull request this flow delivered.
 * Everything else a reader can throw -- an empty fact cell, a card caught mid-remount -- is a bad
 * paint the next tick resolves, and swallowing THOSE is what keeps a 25-minute wait alive; treating
 * a terminal run the same way would waste every remaining minute of it instead of failing at once.
 */
export class QualificationRunStopped extends Error {}

/**
 * Polls `read()` until `isDone` accepts the value, clicking "Allow once" whenever it is visible
 * on every iteration in between -- the ONE generic answer to both approval surfaces this harness
 * meets on the live lane: mid-run `pendingPermission` prompts (governed-assist workspace effects)
 * and the separate commit/push/PR "Reviewed …" delivery-review prompts (every mode, per the
 * ADR-0138 matrix). Both render the identical "Allow once" control, so one poller answers both
 * without needing to distinguish which surface is currently showing it.
 */
export async function waitWhileAnsweringApprovals<T>(
  page: Page,
  read: () => Promise<T>,
  isDone: (value: T) => boolean,
  options: { readonly timeoutMs: number; readonly message: string },
): Promise<T> {
  const startedAt = Date.now();
  let heartbeatAt = startedAt;
  let pending: Error | undefined;
  let done: { readonly value: T } | undefined;
  await pollUntilObserved(
    async () => {
      try {
        const value = await read();
        pending = undefined;
        if (isDone(value)) {
          done = { value };
          return true;
        }
      } catch (error) {
        if (error instanceof QualificationRunStopped) throw error;
        pending = error instanceof Error ? error : new Error(String(error));
      }
      // A wait that can run twenty minutes must say what it is waiting on WHILE it waits, not only
      // when it gives up: without this, a read that failed on every poll was indistinguishable
      // from a lane that was making progress, until the timeout finally named it.
      heartbeatAt = liveWaitHeartbeat(options.message, startedAt, heartbeatAt, pending);
      // Guarded like `clickWhenActionable`: an approval or a question the window is still binding,
      // or an option that cannot be checked yet, defers to the next tick instead of ending the
      // poll -- and the run.
      await answerVisibleApproval(page).catch((error: unknown) => {
        process.stderr.write(`[lane] approval answer deferred: ${firstErrorLine(error)}\n`);
      });
      await answerVisibleQuestion(page).catch((error: unknown) => {
        process.stderr.write(`[lane] question answer deferred: ${firstErrorLine(error)}\n`);
      });
      return false;
    },
    { timeoutMs: options.timeoutMs, intervalMs: 2_000 },
  );
  if (done !== undefined) return done.value;
  // A read that was still failing when the clock ran out is the most useful thing to report: a
  // bare "expected X" would hide that the lane never got a clean reading at all.
  throw pending === undefined
    ? new Error(options.message)
    : new Error(`${options.message}: ${pending.message}`, { cause: pending });
}

const HEARTBEAT_EVERY_MS = 30_000;

/** Emits one bounded, body-free progress line per interval to the runner's stderr. */
function liveWaitHeartbeat(
  waitingFor: string,
  startedAt: number,
  lastAt: number,
  pending: Error | undefined,
): number {
  const now = Date.now();
  if (now - lastAt < HEARTBEAT_EVERY_MS) return lastAt;
  const elapsed = Math.round((now - startedAt) / 1000);
  const detail =
    pending === undefined ? "" : ` -- last read failed: ${pending.message.slice(0, 200)}`;
  process.stderr.write(`[lane] +${String(elapsed)}s waiting: ${waitingFor}${detail}\n`);
  return now;
}

export interface DeliveredPullRequest {
  readonly runId: string;
  readonly repository: string;
  readonly number: number;
  readonly baseRef: string;
  readonly headRef: string;
  readonly headSha: string;
}

export interface DriveToDraftPrInput {
  readonly repositoryRoot: string;
  readonly issueRef: string;
  readonly mode: CodingWorkbenchMode;
}

const DRAFT_WAIT_TERMINAL_STATES: ReadonlySet<string> = new Set([
  "taken-over",
  "failed",
  "cancelled",
  "recovery-required",
  "succeeded",
]);

const UNSUCCESSFUL_TERMINAL_STATES: ReadonlySet<string> = new Set([
  "taken-over",
  "failed",
  "cancelled",
  "recovery-required",
]);

// #3390: both guards now read what the Code task DISPLAYS, so a lane failure reads the way the
// operator's own screen would. `diagnose` supplies the window's live status sentence and any alert
// in place of the internal `failureCode`, which no window ever displayed -- a strictly more useful
// failure message, and one a support report can be matched against.
export async function readObservedRunWhileAwaitingDraft(
  read: () => Promise<ObservedRun>,
  diagnose: () => Promise<string>,
): Promise<ObservedRun> {
  const observed = await read();
  if (
    observed.delivery?.phase === "draft-created" ||
    !DRAFT_WAIT_TERMINAL_STATES.has(observed.state)
  ) {
    return observed;
  }
  throw new QualificationRunStopped(
    `the coding run reached ${observed.state} before creating a draft pull request -- ${await diagnose()}`,
  );
}

// The run-identity guard this replaces compared a run id no window displays. Its invariant --
// never accept ANOTHER attempt's success as this one's -- is relocated onto the fact the interface
// does show: the delivery card must still name the pull request this flow delivered. A second run
// would have its own delivery, or none yet.
export async function readObservedRunWhileAwaitingSuccess(
  read: () => Promise<ObservedRun>,
  expectedPullRequestNumber: number,
  diagnose: () => Promise<string>,
): Promise<ObservedRun> {
  const observed = await read();
  if (observed.delivery?.pullRequest?.number !== expectedPullRequestNumber) {
    // Not fatal on its own: the delivery card can be absent for a frame while it re-renders. The
    // poll retries, and only a persistent disappearance reaches the deadline.
    throw new Error(
      `the Code task stopped showing pull request #${String(expectedPullRequestNumber)} while awaiting terminal success`,
    );
  }
  if (!UNSUCCESSFUL_TERMINAL_STATES.has(observed.state)) return observed;
  throw new QualificationRunStopped(
    `the coding run reached ${observed.state} -- ${await diagnose()}`,
  );
}

/**
 * Drives one live run from a bare, paired browser session through a real committed, pushed, draft
 * pull request (issue #3390 AC3's issue-to-PR effects). Every step below is the SAME real,
 * unmocked route the scripted `coding-issue-intake.spec.ts` / `coding-issue-delivery.spec.ts`
 * siblings exercise against a fixture server -- here against the real production composition.
 */
export async function driveIssueToDraftPullRequest(
  page: Page,
  input: DriveToDraftPrInput,
): Promise<DeliveredPullRequest> {
  await prepareTrustedIssueWorkspace({
    open: () => openLiveWorkbench(page, input.repositoryRoot),
    // Project registration is the folder picker's explicit trust act. It must precede Bind so
    // the production provisioner derives that trust onto the managed worktree, and (#3394) so the
    // GitHub access grant the issue preview asks for inside Bind names a repository the server
    // already knows -- it accepts a grant for no other.
    trustWorkspace: () =>
      trustRepositoryWorkspace({
        trust: () =>
          decideLiveWorkspaceTrust(page, process.env.KEIKO_QUALIFICATION_RESUME_WORKSPACE === "1"),
      }),
    bindIssue: () =>
      prepareBoundIssueForRun({
        previewAndBind: () => previewAndBindIssue(page),
        qualifyModel: () => ensureWorkflowEligibleModel(page),
        previewAndAccept: () => reacceptBoundIssue(page, input.issueRef),
      }),
  });
  await assertRuntimeReady(page, input.mode);
  const runId = await startCodingRun(page, input.mode, input.issueRef);
  // Not "running" exactly. The lifecycle can pass through `starting` straight into
  // `awaiting-approval` -- in `governed-assist` a first tool call needing approval does precisely
  // that -- and nothing answers approvals until the wait below begins, so requiring `running` here
  // parked the lane for a minute and then failed moments after the model had been paid for. What
  // must be true is that a run started at all.
  await expect.poll(() => observedRunState(page), { timeout: 60_000 }).not.toBe("idle");
  const observed = await waitWhileAnsweringApprovals(
    page,
    () =>
      readObservedRunWhileAwaitingDraft(
        () => observedRun(page),
        () => observedDiagnosis(page),
      ),
    (value) => value.delivery?.phase === "draft-created",
    {
      timeoutMs: 25 * 60_000,
      message: "expected a real draft pull request to be recorded within the live run",
    },
  );
  const delivery = observed.delivery;
  const pullRequest = delivery?.pullRequest;
  if (delivery === undefined || pullRequest === undefined) {
    throw new Error("the Code task did not display a delivered pull request after the live drive");
  }
  // The repository and number come from the pull request LINK -- the provider's own spelling of
  // where the pull request lives. The delivery binding names a repository too, but the contract
  // only requires the two to agree case-insensitively, so taking it from there would compare the
  // operator's spelling against the descriptor's. Both refs are the delivery target's, which is
  // what the binding is for.
  return {
    runId,
    repository: pullRequest.repository,
    number: pullRequest.number,
    baseRef: delivery.baseRef,
    headRef: delivery.headRef,
    headSha: pullRequest.headSha,
  };
}
