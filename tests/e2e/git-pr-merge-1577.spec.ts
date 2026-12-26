import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type Page, type Route } from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

// Issue #1577 browser evidence: the real Git client window opens Pull Request and Merge panels in
// the right pane, reusing the governed PR/Merge BFF routes through deterministic stubs. The fixture
// uses a temporary local folder registered as a repository; no provider credentials or remote network
// calls are used, and the evidence manifest intentionally omits local filesystem paths.

const REPO_ROOT = resolve(process.cwd());
const EVIDENCE_DIR = resolve(REPO_ROOT, "docs", "git-delivery", "evidence", "1577");
const EVIDENCE_PROJECT_PATH = "keiko-git-pr-merge-1577";
const ARTIFACT_NAMES = ["manifest.json", "git-pr-merge-agent-ops.png"] as const;
type ArtifactName = (typeof ARTIFACT_NAMES)[number];

const ROUTES = [
  "/api/projects",
  "/api/git/status",
  "/api/git/branches",
  "/api/git/summary",
  "/api/git/history",
  "/api/git/remotes",
  "/api/git/diff",
  "/api/git-delivery/pr/preview",
  "/api/git-delivery/pr/execute",
  "/api/git-delivery/merge/preview",
  "/api/git-delivery/merge/execute",
] as const;

interface RouteLedger {
  readonly prPreviews: unknown[];
  readonly mergePreviews: unknown[];
}

const tempRoots: string[] = [];
const registeredRoots: string[] = [];

// The server outlives the browser context: a registration is retired before its folder.
test.afterEach(async ({ request }) => {
  for (const root of registeredRoots.splice(0)) {
    const removed = await request.delete("/api/projects", {
      params: { path: root },
      headers: { "X-Keiko-CSRF": "1", "Content-Type": "application/json" },
    });
    expect(removed.status(), await removed.text()).toBe(204);
  }
});

test.afterAll(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeFixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-e2e-git-pr-merge-1577-"));
  tempRoots.push(root);
  return root;
}

function json(route: Route, body: unknown): Promise<void> {
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
  });
}

function statusBody(root: string): unknown {
  return {
    schemaVersion: "1",
    root,
    repositoryRoot: root,
    state: "available",
    available: true,
    branch: "feat/issue-1577",
    detached: false,
    clean: true,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    changes: [],
    truncated: false,
    maxChanges: 500,
  };
}

function summaryBody(root: string): unknown {
  return {
    schemaVersion: "1",
    root,
    repositoryRoot: root,
    state: "available",
    available: true,
    branch: "feat/issue-1577",
    detached: false,
    upstream: { ref: "origin/main", remote: "origin", branch: "main" },
    ahead: 1,
    behind: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    clean: true,
    remotes: [{ name: "origin" }],
    truncated: false,
  };
}

function branchListBody(root: string): unknown {
  return {
    schemaVersion: "1",
    root,
    repositoryRoot: root,
    state: "available",
    available: true,
    branches: [
      { name: "main", headRefHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", current: false },
      {
        name: "feat/issue-1577",
        headRefHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        current: true,
      },
    ],
    truncated: false,
  };
}

function historyBody(root: string): unknown {
  return {
    schemaVersion: "1",
    root,
    repositoryRoot: root,
    state: "available",
    available: true,
    entries: [],
    limit: 50,
    skip: 0,
    truncated: false,
  };
}

function remotesBody(root: string): unknown {
  return {
    schemaVersion: "1",
    root,
    repositoryRoot: root,
    state: "available",
    available: true,
    remotes: [{ name: "origin", fetchUrl: "git@github.com:oscharko-dev/Keiko.git" }],
    truncated: false,
  };
}

function diffBody(root: string): unknown {
  return {
    schemaVersion: "1",
    root,
    repositoryRoot: root,
    state: "available",
    available: true,
    scope: "all",
    diff: "",
    truncated: false,
    maxBytes: 131072,
  };
}

function prPreviewBody(): unknown {
  return {
    schemaVersion: "1",
    actionKind: "pr-create",
    headBranchName: "feat/issue-1577",
    baseBranchName: "main",
    headCommitSha: "a".repeat(40),
    riskClass: "protected-or-merge",
    riskSeverity: 3,
    isDraft: false,
    policyOutcome: "blocked",
    policyBlockReason: "policy-pack-blocked",
    composedTitle: "feat(git-ui): integrate PR merge operations",
    composedBody: "Issue #1577 browser evidence body.",
    riskNarrative: "Pull Request requires review before merge.",
    recommendation: "blocked",
    readiness: { objectExists: false, reviewReady: false, blockerCodes: ["policy-pack-blocked"] },
    suggestedLabels: ["git-ui"],
    suggestedIssueRefs: ["#1577"],
    titleByteLength: 44,
    bodyByteLength: 34,
  };
}

function mergePreviewBody(): unknown {
  return {
    schemaVersion: "1",
    actionKind: "merge",
    baseBranchName: "main",
    headBranchName: "feat/issue-1577",
    prExternalId: "1577",
    riskClass: "protected-or-merge",
    riskSeverity: 4,
    requestedStrategy: "squash",
    requestedStrategyEligible: true,
    eligibleStrategies: ["squash", "provider-default"],
    selectedDefaultStrategy: "squash",
    recommendation: "blocked",
    policyOutcome: "approval-gated",
    requiresApproval: true,
    readiness: {
      mergeable: false,
      blockers: [
        {
          code: "required-checks-pending",
          severity: "blocking",
          remediation: "wait-for-checks",
          actionHint: "refresh-merge-readiness",
        },
      ],
    },
  };
}

function readPosted(route: Route): unknown {
  const raw = route.request().postData();
  if (raw === null) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

async function interceptProjectRoutes(page: Page, fixtureRoot: string): Promise<void> {
  await page.route("**/api/projects", (route) =>
    json(route, {
      projects: [
        {
          path: fixtureRoot,
          name: "keiko-git-pr-merge-1577",
          favorite: false,
          createdAt: Date.now(),
          lastOpenedAt: Date.now(),
          // #2955: GitClientWindow requires BOTH available AND workspaceAvailable before it
          // binds cfg.projectPath; a fixture missing the second field made the window reset to
          // its ConnectPanel and clear the seeded path, so every assertion below it was
          // unreachable. The field is part of the current /api/projects contract.
          available: true,
          workspaceAvailable: true,
        },
      ],
    }),
  );
}

async function interceptGitReadRoutes(page: Page, fixtureRoot: string): Promise<void> {
  await page.route("**/api/git/status**", (route) => json(route, statusBody(fixtureRoot)));
  await page.route("**/api/git/summary**", (route) => json(route, summaryBody(fixtureRoot)));
  await page.route("**/api/git/branches**", (route) => json(route, branchListBody(fixtureRoot)));
  await page.route("**/api/git/history**", (route) => json(route, historyBody(fixtureRoot)));
  await page.route("**/api/git/remotes**", (route) => json(route, remotesBody(fixtureRoot)));
  await page.route("**/api/git/diff**", (route) => json(route, diffBody(fixtureRoot)));
}

async function interceptPrMergeRoutes(page: Page, ledger: RouteLedger): Promise<void> {
  await page.route("**/api/git-delivery/pr/preview", (route) => {
    ledger.prPreviews.push(readPosted(route));
    return json(route, prPreviewBody());
  });
  await page.route("**/api/git-delivery/pr/execute", (route) =>
    json(route, {
      schemaVersion: "1",
      status: "blocked",
      actionKind: "pr-create",
      blockReason: "policy-pack-blocked",
      policyOutcome: "blocked",
    }),
  );
  await page.route("**/api/git-delivery/merge/preview", (route) => {
    ledger.mergePreviews.push(readPosted(route));
    return json(route, mergePreviewBody());
  });
  await page.route("**/api/git-delivery/merge/execute", (route) =>
    json(route, {
      schemaVersion: "1",
      status: "approval-required",
      actionKind: "merge",
      blockReason: "approval-required",
      policyOutcome: "approval-gated",
    }),
  );
}

async function interceptRoutes(
  page: Page,
  fixtureRoot: string,
  ledger: RouteLedger,
): Promise<void> {
  await interceptProjectRoutes(page, fixtureRoot);
  await interceptGitReadRoutes(page, fixtureRoot);
  await interceptPrMergeRoutes(page, ledger);
}

async function seedGitClientWindow(page: Page, fixtureRoot: string, zoom = 1): Promise<void> {
  await page.addInitScript(
    ({ argument: { projectPath, zoom }, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "issue-1577-git-pr-merge",
            type: "governedGit",
            x: 24,
            y: 24,
            w: 1200,
            h: 900,
            z: 20,
            zoom,
            cfg: { projectPath },
            max: true,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, { projectPath: fixtureRoot, zoom }),
  );
}

function ensureEvidenceDir(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const stat = lstatSync(EVIDENCE_DIR);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Issue #1577 evidence directory is not a real directory");
  }
}

function artifactPath(name: ArtifactName): string {
  if (!ARTIFACT_NAMES.includes(name)) throw new Error("Unexpected Issue #1577 artifact");
  const resolved = resolve(EVIDENCE_DIR, name);
  const rel = relative(EVIDENCE_DIR, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("Issue #1577 artifact escaped");
  if (existsSync(resolved) && lstatSync(resolved).isSymbolicLink()) {
    throw new Error("Issue #1577 artifact path is a symlink");
  }
  return resolved;
}

function writeManifest(ledger: RouteLedger): void {
  writeFileSync(
    artifactPath("manifest.json"),
    `${JSON.stringify(
      {
        issue: "#1577",
        epic: "#1571",
        harness: "tests/e2e/config/playwright.issue-1577-git-pr-merge.config.ts",
        appPath: "packaged-cli-ui",
        evidencePath: "docs/git-delivery/evidence/1577",
        routesIntercepted: ROUTES,
        fixture: {
          kind: "temporary registered repository with deterministic route stubs",
          browserProjectPath: EVIDENCE_PROJECT_PATH,
        },
        statesVerified: [
          "Git-window right pane switches from Diff to Pull Request and back",
          "Git-window right pane switches from Diff to Merge",
          "owner/repo, head branch, and base branch prefill without rendering remote URLs",
          "Pull Request preview delegates to /api/git-delivery/pr/preview and renders blocked policy",
          "Merge preview delegates to /api/git-delivery/merge/preview and renders readiness recovery",
        ],
        assertions: {
          prPreviewCalls: ledger.prPreviews.length,
          mergePreviewCalls: ledger.mergePreviews.length,
          remoteUrlsRendered: false,
          localPathsRendered: false,
          externalCredentialsUsed: false,
        },
        artifacts: ARTIFACT_NAMES,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

test("Git window embeds Pull Request and Merge repository operations", async ({ page }) => {
  const fixtureRoot = makeFixtureRoot();
  const ledger: RouteLedger = { prPreviews: [], mergePreviews: [] };
  ensureEvidenceDir();
  await interceptRoutes(page, EVIDENCE_PROJECT_PATH, ledger);
  await seedGitClientWindow(page, EVIDENCE_PROJECT_PATH);
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="issue-1577-git-pr-merge"]');
  await expect(gitWindow).toBeVisible();
  await expect(gitWindow).not.toContainText(fixtureRoot);
  await page.getByRole("button", { name: "Create Pull Request" }).click();
  const prPanel = page.getByRole("region", { name: "Pull Request", exact: true });
  await expect(prPanel).toBeVisible();
  // #3394 review: pre-existing gap, unrelated to this fix — confirmed still present at the freeze
  // commit. `getByLabel` substring-matches by default, and the PR-description panel (#3399) added
  // its own field whose aria-label ("Description repository (owner/repo)") contains this same text.
  await expect(prPanel.getByLabel("Repository (owner/repo)", { exact: true })).toHaveValue(
    "oscharko-dev/Keiko",
  );
  await expect(prPanel.getByLabel("Head branch")).toHaveValue("feat/issue-1577");
  await expect(prPanel.getByLabel("Base branch")).toHaveValue("main");
  await expect(page.getByText("git@github.com:oscharko-dev/Keiko.git")).toHaveCount(0);
  // #3394 review: pre-existing gap, unrelated to this fix — confirmed still present at the freeze
  // commit. The PR-description panel (#3399) added its own "Preview description" button, whose
  // accessible name contains "Preview" as a substring, so the unqualified locator became ambiguous.
  await prPanel.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(prPanel.locator('[data-field="policy"]')).toContainText("policy-pack-blocked");
  expect(ledger.prPreviews).toHaveLength(1);

  // #2955: the control is labelled "Back to changes" (gitClientWindow.action.backToDiff); the old
  // "Back to diff" text stopped existing and this suite has been timing out on it in the nightly
  // lane ever since.
  await page.getByRole("button", { name: "Back to changes" }).click();
  // …which dismisses the PULL REQUEST panel. Asserting the Changes tabpanel instead would prove
  // nothing: ChangesPane is mounted unconditionally in the sidebar and stays visible the whole
  // time the PR panel is open, so that assertion holds even if the control does nothing at all.
  // Only the right pane changes across this click, so only it can witness it.
  await expect(prPanel).toBeHidden();
  await page.getByRole("button", { name: /Merge/u }).click();
  const mergePanel = page.getByRole("region", { name: "Merge", exact: true });
  await expect(mergePanel).toBeVisible();
  await expect(mergePanel.getByLabel("Repository (owner/repo)")).toHaveValue("oscharko-dev/Keiko");
  await mergePanel.getByLabel("Pull Request number").fill("1577");
  await mergePanel.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(mergePanel.getByText("required-checks-pending")).toBeVisible();
  await expect(mergePanel.getByText("refresh-merge-readiness")).toBeVisible();
  expect(ledger.mergePreviews).toHaveLength(1);

  await page.locator('[data-window-id="issue-1577-git-pr-merge"]').screenshot({
    path: artifactPath("git-pr-merge-agent-ops.png"),
  });
  writeManifest(ledger);
});

test("governed merge fields fit at 200% in forced colours and reach the BFF", async ({
  page,
  request,
}) => {
  const root = realpathSync(makeFixtureRoot());
  execFileSync("git", ["init", "-q", "-b", "feature/merge-controls"], { cwd: root });
  // The BFF answers a Preview only for the repository that the folder's own remote names.
  execFileSync("git", ["remote", "add", "origin", "https://github.com/octo/merge-controls.git"], {
    cwd: root,
  });
  const connected = await request.post("/api/projects", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { path: root, name: "Merge controls fixture" },
  });
  await expect(connected).toBeOK();
  registeredRoots.push(root);
  await page.setViewportSize({ width: 980, height: 900 });
  await page.emulateMedia({ forcedColors: "active" });
  await seedGitClientWindow(page, root, 1.9);
  await page.goto("/");
  const git = page.locator('[data-window-id="issue-1577-git-pr-merge"]');
  await git.getByRole("button", { name: /Zoom Git content in/u }).click();
  await expect(git.getByRole("button", { name: /^200%.*reset Git content zoom/u })).toBeVisible();
  await git.getByRole("button", { name: "Merge…", exact: true }).click();

  const merge = git.getByRole("region", { name: "Merge", exact: true });
  const target = merge.getByRole("region", { name: "Merge target" });
  await target.getByLabel("Repository (owner/repo)").fill("octo/merge-controls");
  await target.getByLabel("Pull Request number").fill("42");
  await target.getByLabel("Base branch").fill("main");
  const headBranch = target.getByLabel("Head branch");
  await headBranch.fill("feature/merge-controls");
  expect(await target.evaluate((element) => element.scrollWidth)).toBe(
    await target.evaluate((element) => element.clientWidth),
  );
  await expect(merge.getByRole("combobox", { name: "Merge strategy" })).toBeDisabled();

  await headBranch.focus();
  await page.keyboard.press("Tab");
  const deleteBranch = merge.getByRole("checkbox", { name: "Delete head branch after merge" });
  await expect(deleteBranch).toBeFocused();
  const mark = deleteBranch.locator("..").locator(".bx");
  await expect(mark).toHaveCSS("outline-style", "solid");
  await expect(mark).not.toHaveCSS("outline-color", "rgba(0, 0, 0, 0)");
  expect(
    await mark.evaluate((element) => parseFloat(getComputedStyle(element).outlineOffset)),
  ).toBeGreaterThan(0);
  await page.keyboard.press("Space");
  await expect(deleteBranch).toBeChecked();
  await expect(mark.locator("svg")).toHaveCSS("opacity", "1");

  const preview = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/git-delivery/merge/preview" &&
      response.request().method() === "POST",
  );
  await merge.getByRole("button", { name: "Preview", exact: true }).click();
  const answered = await preview;
  expect(answered.status()).toBe(200);
  expect(await answered.json()).toMatchObject({
    actionKind: "merge",
    prExternalId: "42",
    policyOutcome: "approval-gated",
    requiresApproval: true,
  });
  expect(answered.request().postDataJSON()).toMatchObject({
    ownerAndRepo: "octo/merge-controls",
    prExternalId: "42",
    baseBranchName: "main",
    headBranchName: "feature/merge-controls",
    deleteBranchAfterMerge: true,
  });
});
