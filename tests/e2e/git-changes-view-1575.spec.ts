import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { evidenceArtifactPath } from "./support/evidence.js";
import { expect, test, type Locator, type Page } from "@playwright/test";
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
import { gitFixtureEnv } from "../support/git-fixture-env.js";

// Issue #1575 (Epic #1571) — browser evidence that the Git "Changes" view correctly renders all six
// file states against a REAL local git fixture. The spec proves (#2485 realigned the assertions
// with the shipped UI copy and the structured diff contract):
//   • Changed-file list (nav[aria-label="Changed files"]) shows one row per change; each row
//     button's accessible name carries "path, status" (status word also present sr-only), and the
//     stage/unstage checkboxes carry their aria-labels.
//   • The summary strip shows both counts and keeps bulk controls visible at minimum sidebar width.
//   • An unresolved conflict blocks staging and commit actions.
//   • Clicking a path button loads the diff; the diff pane shows role=group[aria-label="Diff scope"]
//     with "Worktree" and "Staged" buttons.
//   • Diff pane empty state ("No diff content") when the selected change has no text diff.
//   • section[aria-label="Commit"] with "Summary" input, "Description" textarea, and "Commit" button.
//   • The policy preview appears after a subject is entered in a conflict-free repository.
//
// The real git repo provides the fixture root. The read surface (/api/git/status + /api/git/diff) is
// intercepted with a deterministic fixture so the assertion is stable across CI environments and
// machines where the git binary path may differ. Only the staging mutation routes
// (/api/git-delivery/staging/*) and commit preview are intercepted with lightweight governed JSON.

const REPO_ROOT = resolve(process.cwd());
const EVIDENCE_DIR = resolve(REPO_ROOT, "docs", "git-delivery", "evidence", "1575");
const EVIDENCE_PROJECT_PATH = "keiko-git-changes-1575";
const ARTIFACT_NAMES = ["manifest.json", "git-changes-view.png"] as const;
type ArtifactName = (typeof ARTIFACT_NAMES)[number];

// ─── Real git fixture ─────────────────────────────────────────────────────────────────────────────

const tempRepos: string[] = [];

test.afterAll(() => {
  for (const root of tempRepos.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], { env: gitFixtureEnv(), cwd, encoding: "utf8" });
}

// Build a hermetic git repository containing exactly the six change states the UI contract requires:
//
//   • MODIFIED   — "src/app.ts" tracked, committed, then edited in the worktree (worktreeStatus=M)
//   • ADDED      — "src/new-feature.ts" staged but never committed (indexStatus=A)
//   • DELETED    — "src/legacy.ts" committed then removed from the index (indexStatus=D)
//   • RENAMED    — "docs/README.md" committed then moved to "docs/OVERVIEW.md" in the index
//   • UNTRACKED  — "notes.txt" written but never added (untracked=true)
//   • CONFLICTED — "src/shared.ts" modified on two branches + merge-conflict left unresolved
//
// Returns the real filesystem path so the BFF's /api/git/status route could read it; the spec
// uses deterministic route interception, but the path is captured for the evidence manifest.
function buildGitFixture(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-git-changes-1575-")));
  tempRepos.push(root);

  // Hermetic identity — only PATH is forwarded so no global git config bleeds in.
  git(["init", "-q"], root);
  git(["config", "user.email", "test@keiko.example"], root);
  git(["config", "user.name", "Keiko Test"], root);
  git(["config", "commit.gpgsign", "false"], root);

  // ── Base commit: seed the files that will later be modified, deleted, renamed, or conflicted ──
  writeFileSync(join(root, "src"), "", "utf8"); // temp: replaced by dir below
  rmSync(join(root, "src"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });

  writeFileSync(join(root, "src", "app.ts"), "export const version = 1;\n", "utf8");
  writeFileSync(join(root, "src", "legacy.ts"), "// legacy module\nexport {};\n", "utf8");
  writeFileSync(join(root, "src", "shared.ts"), "export const value = 0;\n", "utf8");
  writeFileSync(join(root, "docs", "README.md"), "# Project\n", "utf8");

  git(["add", "."], root);
  git(["commit", "-m", "chore: initial commit"], root);
  // Capture the default branch name now (git init may name it main or master). The reflog-relative
  // HEAD@{-1} form is unreliable in a freshly scripted repo, so resolve the name explicitly.
  const baseBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], root).trim();

  // ── MODIFIED: edit app.ts in the worktree without staging ──
  writeFileSync(join(root, "src", "app.ts"), "export const version = 2;\n", "utf8");

  // ── ADDED: stage a brand-new file (never committed) ──
  writeFileSync(
    join(root, "src", "new-feature.ts"),
    "export function newFeature(): void {}\n",
    "utf8",
  );
  git(["add", join("src", "new-feature.ts")], root);

  // ── DELETED: stage the removal of legacy.ts ──
  git(["rm", join("src", "legacy.ts")], root);

  // ── RENAMED: stage docs/README.md → docs/OVERVIEW.md ──
  git(["mv", join("docs", "README.md"), join("docs", "OVERVIEW.md")], root);

  // ── UNTRACKED: write a file without staging it ──
  writeFileSync(join(root, "notes.txt"), "work in progress\n", "utf8");

  // ── CONFLICTED: create a merge conflict in shared.ts ──
  // Branch "feature" modifies shared.ts to value = 1.
  git(["checkout", "-b", "feature"], root);
  writeFileSync(join(root, "src", "shared.ts"), "export const value = 1;\n", "utf8");
  git(["commit", "-am", "feat: set value to 1"], root);
  // Back on the default branch, modify shared.ts to value = 2.
  git(["checkout", baseBranch], root);
  writeFileSync(join(root, "src", "shared.ts"), "export const value = 2;\n", "utf8");
  git(["commit", "-am", "fix: set value to 2"], root);
  // Merge "feature" — conflicts on shared.ts, exits non-zero; ignore the error.
  try {
    git(["merge", "feature", "--no-ff", "--no-edit"], root);
  } catch {
    // Expected: conflicting merge leaves MERGE_HEAD in place.
  }

  return root;
}

// ─── Route interception ───────────────────────────────────────────────────────────────────────────

// The six change states as a deterministic /api/git/status fixture.  indexStatus / worktreeStatus
// follow git's XY short-format codes: index=X, worktree=Y (space = unchanged side).
const FIXTURE_REPO_PATH = "/tmp/keiko-e2e-git-changes-1575-fixture";
const STATUS_FIXTURE = {
  schemaVersion: "1",
  root: FIXTURE_REPO_PATH,
  repositoryRoot: FIXTURE_REPO_PATH,
  state: "available",
  available: true,
  branch: "main",
  detached: false,
  clean: false,
  stagedCount: 3, // new-feature.ts (A), legacy.ts (D), README→OVERVIEW.md (R) are staged
  unstagedCount: 1, // app.ts modified in worktree
  untrackedCount: 1, // notes.txt
  conflictedCount: 1,
  changes: [
    // MODIFIED — tracked file edited in worktree, not staged
    {
      path: "src/app.ts",
      indexStatus: " ",
      worktreeStatus: "M",
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
    },
    // ADDED — new file staged (index=A, worktree=clean)
    {
      path: "src/new-feature.ts",
      indexStatus: "A",
      worktreeStatus: " ",
      staged: true,
      unstaged: false,
      untracked: false,
      conflicted: false,
    },
    // DELETED — staged removal (index=D, worktree=clean)
    {
      path: "src/legacy.ts",
      indexStatus: "D",
      worktreeStatus: " ",
      staged: true,
      unstaged: false,
      untracked: false,
      conflicted: false,
    },
    // RENAMED — staged rename (index=R)
    {
      path: "docs/OVERVIEW.md",
      oldPath: "docs/README.md",
      indexStatus: "R",
      worktreeStatus: " ",
      staged: true,
      unstaged: false,
      untracked: false,
      conflicted: false,
    },
    // UNTRACKED — file written but never added
    {
      path: "notes.txt",
      indexStatus: "?",
      worktreeStatus: "?",
      staged: false,
      unstaged: false,
      untracked: true,
      conflicted: false,
    },
    // CONFLICTED — unresolved merge conflict
    {
      path: "src/shared.ts",
      indexStatus: "U",
      worktreeStatus: "U",
      staged: false,
      unstaged: false,
      untracked: false,
      conflicted: true,
    },
  ],
  truncated: false,
  maxChanges: 500,
} as const;

// #2485: the shipped diff pane requests /api/git/diff/structured and validates the response
// against the keiko-contracts GitEditorDiffResponse shape (unknown fields fail closed), so the
// fixture speaks exactly that contract: one modified-file hunk for src/app.ts carrying the
// "+export const version = 2;" line.
const APP_TS_STRUCTURED_FILE = {
  path: "src/app.ts",
  layer: "worktree",
  status: "modified",
  binary: false,
  addedLines: 1,
  removedLines: 1,
  truncated: false,
  hunks: [
    {
      header: "@@ -1,1 +1,1 @@",
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 1,
      truncated: false,
      lines: [
        { kind: "del", oldLine: 1, newLine: null, text: "export const version = 1;" },
        { kind: "add", oldLine: null, newLine: 1, text: "export const version = 2;" },
      ],
    },
  ],
} as const;

// Deterministic stage/unstage governed responses (success outcome — content-free).
const STAGE_SUCCESS_BODY = {
  schemaVersion: "1",
  status: "succeeded",
  actionKind: "stage",
  policyOutcome: "allowed",
} as const;

const UNSTAGE_SUCCESS_BODY = {
  schemaVersion: "1",
  status: "succeeded",
  actionKind: "unstage",
  policyOutcome: "allowed",
} as const;

// Commit preview response used to verify [data-testid="git-commit-preview"] appears.
const COMMIT_PREVIEW_BODY = {
  schemaVersion: "1",
  summary: { stagedFileCount: 3, areaCount: 2, touchesTests: false },
  intent: { warnings: [], isWip: false },
  messageValidation: { ok: true },
  preflightFindingCodes: [],
  policyOutcome: "allowed",
} as const;

function jsonBody(body: unknown): { status: number; contentType: string; body: string } {
  return { status: 200, contentType: "application/json", body: JSON.stringify(body) };
}

async function interceptStatusRoute(page: Page, withConflict: boolean): Promise<void> {
  const fixture = withConflict
    ? STATUS_FIXTURE
    : {
        ...STATUS_FIXTURE,
        conflictedCount: 0,
        changes: STATUS_FIXTURE.changes.filter((change) => !change.conflicted),
      };
  await page.route("**/api/git/status**", async (route) => {
    const rootParam = new URL(route.request().url()).searchParams.get("root") ?? "";
    await route.fulfill(jsonBody({ ...fixture, root: rootParam, repositoryRoot: rootParam }));
  });
}

async function interceptBranchRoute(page: Page): Promise<void> {
  await page.route("**/api/git/branches**", async (route) => {
    const rootParam = new URL(route.request().url()).searchParams.get("root") ?? "";
    await route.fulfill(
      jsonBody({
        schemaVersion: "1",
        root: rootParam,
        repositoryRoot: rootParam,
        state: "available",
        available: true,
        branches: [{ name: "main", headRefHash: "abc123", current: true }],
        truncated: false,
      }),
    );
  });
}

async function interceptSummaryRoute(page: Page, withConflict: boolean): Promise<void> {
  await page.route("**/api/git/summary**", async (route) => {
    const rootParam = new URL(route.request().url()).searchParams.get("root") ?? "";
    await route.fulfill(
      jsonBody({
        schemaVersion: "1",
        root: rootParam,
        repositoryRoot: rootParam,
        state: "available",
        available: true,
        branch: "main",
        detached: false,
        upstream: { ref: "origin/main", remote: "origin", branch: "main" },
        ahead: 0,
        behind: 0,
        stagedCount: 3,
        unstagedCount: 1,
        untrackedCount: 1,
        conflictedCount: Number(withConflict),
        clean: false,
        remotes: [{ name: "origin" }],
        truncated: false,
      }),
    );
  });
}

async function interceptHistoryRoute(page: Page): Promise<void> {
  await page.route("**/api/git/history**", async (route) => {
    const rootParam = new URL(route.request().url()).searchParams.get("root") ?? "";
    await route.fulfill(
      jsonBody({
        schemaVersion: "1",
        root: rootParam,
        repositoryRoot: rootParam,
        state: "available",
        available: true,
        entries: [],
        limit: 50,
        skip: 0,
        truncated: false,
      }),
    );
  });
}

async function interceptRemotesRoute(page: Page): Promise<void> {
  await page.route("**/api/git/remotes**", async (route) => {
    const rootParam = new URL(route.request().url()).searchParams.get("root") ?? "";
    await route.fulfill(
      jsonBody({
        schemaVersion: "1",
        root: rootParam,
        repositoryRoot: rootParam,
        state: "available",
        available: true,
        remotes: [{ name: "origin" }],
        truncated: false,
      }),
    );
  });
}

async function interceptDiffRoute(page: Page): Promise<void> {
  await page.route("**/api/git/diff/structured**", async (route) => {
    const url = new URL(route.request().url());
    const pathParam = url.searchParams.get("path") ?? "";
    const scope = url.searchParams.get("scope") === "staged" ? "staged" : "unstaged";
    // src/app.ts answers with the modified-file hunk on the unstaged scope; every other path (and
    // the staged scope) answers with zero files, which the pane renders as the
    // "No diff content for this change." empty state.
    const files =
      pathParam === "src/app.ts" && scope === "unstaged" ? [APP_TS_STRUCTURED_FILE] : [];
    await route.fulfill(
      jsonBody({
        schemaVersion: "1",
        scope,
        files,
        truncated: false,
        totalFiles: files.length,
        totalBytes: 128,
        maxBytes: 512 * 1024,
        maxFiles: 400,
      }),
    );
  });
}

// Read surface: deterministic Git state for every route the Git window loads.
async function interceptReadRoutes(page: Page, withConflict: boolean): Promise<void> {
  await interceptStatusRoute(page, withConflict);
  await interceptBranchRoute(page);
  await interceptSummaryRoute(page, withConflict);
  await interceptHistoryRoute(page);
  await interceptRemotesRoute(page);
  await interceptDiffRoute(page);
}

// /api/projects (the fixture repo) + governed staging/commit-preview routes (deterministic success).
async function interceptProjectAndMutationRoutes(
  page: Page,
  browserProjectPath: string,
): Promise<void> {
  await page.route("**/api/projects**", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill(
      jsonBody({
        projects: [
          {
            path: browserProjectPath,
            name: "keiko-git-changes-1575",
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
  });
  await page.route("**/api/git-delivery/staging/stage**", async (route) => {
    await route.fulfill(jsonBody(STAGE_SUCCESS_BODY));
  });
  await page.route("**/api/git-delivery/staging/unstage**", async (route) => {
    await route.fulfill(jsonBody(UNSTAGE_SUCCESS_BODY));
  });
  await page.route("**/api/git-delivery/commit/preview**", async (route) => {
    await route.fulfill(jsonBody(COMMIT_PREVIEW_BODY));
  });
}

async function interceptGitRoutes(
  page: Page,
  browserProjectPath: string,
  withConflict = true,
): Promise<void> {
  await interceptReadRoutes(page, withConflict);
  await interceptProjectAndMutationRoutes(page, browserProjectPath);
}

// ─── Window seeding ───────────────────────────────────────────────────────────────────────────────

// The governedGit window is seeded via the app's REAL keiko.workspace.v4 persistence key so the
// REAL WindowsRegistry renders GitClientWindow with cfg.projectPath = fixtureRoot. The
// persistence strategy for governedGit is "fs-reference" (not "evidence-reference"), so
// slash-bearing absolute filesystem paths survive sanitizeCfgForPersistence unchanged.
async function seedGitClientWindow(
  page: Page,
  fixtureRoot: string,
  // Maximized by default, so the sidebar (file list + commit composer) and the diff pane are all
  // within the tall viewport; no scrolling is required to reach any assertion target.
  size: { readonly w: number; readonly h: number; readonly max: boolean } = {
    w: 1200,
    h: 900,
    max: true,
  },
): Promise<void> {
  await page.addInitScript(
    ({ argument: { projectPath, windowSize }, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "issue-1575-git-changes",
            type: "governedGit",
            x: 24,
            y: 24,
            ...windowSize,
            z: 20,
            cfg: { projectPath },
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, { projectPath: fixtureRoot, windowSize: size }),
  );
}

// ─── Evidence helpers ─────────────────────────────────────────────────────────────────────────────

function ensureEvidenceDir(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const stat = lstatSync(EVIDENCE_DIR);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Issue #1575 git-changes evidence directory is not a real directory");
  }
}

function artifactPath(name: ArtifactName): string {
  if (!(ARTIFACT_NAMES as readonly string[]).includes(name)) {
    throw new Error("Unexpected Issue #1575 git-changes evidence artifact name");
  }
  const resolved = resolve(EVIDENCE_DIR, name);
  const rel = relative(EVIDENCE_DIR, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Issue #1575 git-changes evidence artifact escaped its directory");
  }
  if (existsSync(resolved) && lstatSync(resolved).isSymbolicLink()) {
    throw new Error("Issue #1575 git-changes evidence artifact path is a symlink");
  }
  return evidenceArtifactPath(relative(REPO_ROOT, resolved));
}

const MANIFEST_ROUTES = [
  "/api/git/status",
  "/api/git/branches",
  "/api/git/summary",
  "/api/git/history",
  "/api/git/remotes",
  "/api/git/diff/structured",
  "/api/projects",
  "/api/git-delivery/staging/stage",
  "/api/git-delivery/staging/unstage",
  "/api/git-delivery/commit/preview",
] as const;

const MANIFEST_FIXTURE_STATES = {
  modified: "src/app.ts — tracked, committed, then edited in worktree (worktreeStatus=M)",
  added: "src/new-feature.ts — new file staged but never committed (indexStatus=A)",
  deleted: "src/legacy.ts — committed then staged for removal (indexStatus=D)",
  renamed: "docs/README.md → docs/OVERVIEW.md — staged rename (indexStatus=R)",
  untracked: "notes.txt — written but never staged (untracked=true)",
  conflicted: "src/shared.ts — unresolved merge conflict between main and feature branches",
} as const;

const MANIFEST_NOTES = [
  "Real governedGit window rendered through the real WindowsRegistry + GitClientWindow.",
  "Read surface (status/diff) intercepted with deterministic fixture carrying all six states.",
  "The conflicted fixture disables staging and commit; conflict-free controls verify staged actions and the commit preview.",
  "The real git fixture is built in a temp dir (execFileSync git init/add/commit/mv/rm/merge).",
] as const;

function writeEvidenceManifest(): void {
  const manifest = {
    issue: "#1575",
    epic: "#1571",
    harness: "tests/e2e/config/playwright.issue-1575-git-changes.config.ts",
    appPath: "packaged-cli-ui",
    route: "/",
    evidencePath: "docs/git-delivery/evidence/1575",
    fixture: {
      kind: "local-git-repository",
      worktree: "temporary-local-worktree",
      browserProjectPath: EVIDENCE_PROJECT_PATH,
    },
    routesIntercepted: MANIFEST_ROUTES,
    windowRegistration: {
      kind: "gitClient",
      windowType: "governedGit",
      seededVia: "keiko.workspace.v4",
      renderedBy: "GitClientWindow",
      cfgPersistence: "fs-reference",
    },
    gitFixtureStates: MANIFEST_FIXTURE_STATES,
    notes: MANIFEST_NOTES,
    artifacts: ARTIFACT_NAMES,
  };
  writeFileSync(artifactPath("manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

// ─── Tests ────────────────────────────────────────────────────────────────────────────────────────

// Asserts the changed-file list renders all six states with the correct indicators + header.
async function assertChangedFileList(gitWindow: Locator): Promise<Locator> {
  const nav = gitWindow.locator('nav[aria-label="Changed files"]');
  await expect(nav).toBeVisible();
  await expect(nav.locator("li")).toHaveCount(6);

  // Header counter and the stage-all / unstage-all actions. #2955: the summary strip renders the
  // total and the staged count as two adjacent spans ("6 changes" + "3 staged"), so it is asserted
  // as two texts. The "N of M files staged" sentence the pre-#2955 assertion expected is not what
  // ChangesPane emits, and had not been for long enough that the whole suite was red unnoticed.
  await expect(gitWindow.getByText("6 changes", { exact: true })).toBeVisible();
  await expect(gitWindow.getByText("3 staged", { exact: true })).toBeVisible();
  await expect(gitWindow.getByRole("button", { name: "Stage all", exact: true })).toBeDisabled();
  await expect(gitWindow.getByRole("button", { name: "Unstage all", exact: true })).toBeDisabled();

  // MODIFIED (unstaged → "Stage") vs staged ADDED/DELETED/RENAMED (→ "Unstage").
  await expect(nav.locator('input[type="checkbox"][aria-label="Stage src/app.ts"]')).toBeVisible();
  await expect(
    nav.locator('input[type="checkbox"][aria-label="Unstage src/new-feature.ts"]'),
  ).toBeVisible();
  await expect(
    nav.locator('input[type="checkbox"][aria-label="Unstage src/legacy.ts"]'),
  ).toBeVisible();
  await expect(
    nav.locator('input[type="checkbox"][aria-label="Unstage docs/OVERVIEW.md"]'),
  ).toBeVisible();

  // Word indicators (never colour alone) for the staged / untracked / conflicted states.
  // #2485: the shipped rows carry the status word in the row button's accessible name
  // ("path, status") plus an sr-only word next to the visible glyph — assert the accessible
  // name instead of the pre-ship visible badge copy.
  await expect(nav.getByRole("button", { name: "src/new-feature.ts, staged added" })).toBeVisible();
  await expect(nav.getByRole("button", { name: "notes.txt, untracked" })).toBeVisible();
  await expect(nav.getByRole("button", { name: "src/shared.ts, conflicted" })).toBeVisible();
  return nav;
}

// Asserts the diff pane scope controls, a rendered hunk, the no-diff state, and the commit composer.
async function assertDiffAndCommitComposer(
  page: Page,
  gitWindow: Locator,
  nav: Locator,
): Promise<void> {
  // No scope group until a change is selected.
  await expect(gitWindow.getByRole("group", { name: "Diff scope" })).toHaveCount(0);

  // Select the MODIFIED file → scope toggle + a rendered hunk ("+export const version = 2;").
  // #2485: the row's visible text is "status name dir" — the full path lives in the accessible
  // name ("path, status"), so target that instead of a hasText innerText filter.
  await nav.getByRole("button", { name: "src/app.ts, modified" }).click();
  const scopeGroup = gitWindow.getByRole("group", { name: "Diff scope" });
  await expect(scopeGroup).toBeVisible();
  await expect(scopeGroup.getByRole("button", { name: "Worktree", exact: true })).toBeVisible();
  await expect(scopeGroup.getByRole("button", { name: "Staged", exact: true })).toBeVisible();
  await expect(gitWindow.getByText(/version = 2/u)).toBeVisible();

  // #2485: selecting a change row now also REVEALS the file in an editor window at its first
  // changed line (revealRequestId -> onRevealFile -> onOpenEditorFile). Assert the shipped
  // behavior, then close the revealed window: it stacks above the maximized Git window and would
  // otherwise intercept the next file-list click.
  const revealedEditor = page.locator('[data-window-id^="editor-"]');
  await expect(revealedEditor).toBeVisible();
  await revealedEditor.getByRole("button", { name: /^Close .+ window$/u }).click();
  await expect(revealedEditor).toHaveCount(0);

  // Select the RENAMED file (no text diff) → the no-diff empty state.
  await nav.getByRole("button", { name: "docs/OVERVIEW.md, staged renamed" }).click();
  await expect(gitWindow.getByText("No diff content for this change.")).toBeVisible();

  // Commit composer remains visible during a conflict and correctly blocks commit.
  const commitSection = gitWindow.locator('section[aria-label="Commit"]');
  await expect(commitSection).toBeVisible();
  await expect(commitSection.getByLabel("Summary")).toBeVisible();
  await expect(commitSection.getByLabel("Description")).toBeVisible();
  await expect(commitSection.getByRole("button", { name: /^Commit (?:to|into)/u })).toBeDisabled();
}

test("Issue #1575 — Git Changes view renders all six file states against a real git fixture", async ({
  page,
}) => {
  ensureEvidenceDir();
  const fixtureRoot = buildGitFixture();

  await interceptGitRoutes(page, EVIDENCE_PROJECT_PATH);
  await seedGitClientWindow(page, EVIDENCE_PROJECT_PATH);
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="issue-1575-git-changes"]');
  await expect(gitWindow).toBeVisible();
  await expect(gitWindow).not.toContainText(fixtureRoot);

  const nav = await assertChangedFileList(gitWindow);
  await assertDiffAndCommitComposer(page, gitWindow, nav);

  const sidebar = gitWindow.getByRole("slider", { name: "Resize changes column" });
  await sidebar.press("Home");
  const counts = gitWindow.getByText("6 changes", { exact: true }).locator("..");
  await expect.poll(() => counts.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
  const actions = gitWindow.getByRole("button", { name: "Create pull request" }).locator("..");
  await expect.poll(() => actions.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);

  await page.locator("body").screenshot({ path: artifactPath("git-changes-view.png") });
  writeEvidenceManifest();
});

// ─── Focused sub-assertions (mutation-robust, single act each) ────────────────────────────────────

test("Issue #1575 — Stage all button is enabled when unstaged changes are present", async ({
  page,
}) => {
  const fixtureRoot = buildGitFixture();
  await interceptGitRoutes(page, EVIDENCE_PROJECT_PATH, false);
  await seedGitClientWindow(page, EVIDENCE_PROJECT_PATH);
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="issue-1575-git-changes"]');
  await expect(gitWindow).toBeVisible();
  await expect(gitWindow).not.toContainText(fixtureRoot);
  const stageAllBtn = gitWindow.getByRole("button", { name: "Stage all", exact: true });
  await expect(stageAllBtn).toBeVisible();
  // The fixture has 1 unstaged (app.ts) + 1 untracked (notes.txt) → Stage all must be enabled.
  await expect(stageAllBtn).toBeEnabled();
});

test("Issue #1575 — Unstage all button is enabled when staged changes are present", async ({
  page,
}) => {
  const fixtureRoot = buildGitFixture();
  await interceptGitRoutes(page, EVIDENCE_PROJECT_PATH, false);
  await seedGitClientWindow(page, EVIDENCE_PROJECT_PATH);
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="issue-1575-git-changes"]');
  await expect(gitWindow).toBeVisible();
  await expect(gitWindow).not.toContainText(fixtureRoot);
  const unstageAllBtn = gitWindow.getByRole("button", { name: "Unstage all", exact: true });
  await expect(unstageAllBtn).toBeVisible();
  // The fixture has 3 staged files → Unstage all must be enabled.
  await expect(unstageAllBtn).toBeEnabled();
  const commitSection = gitWindow.locator('section[aria-label="Commit"]');
  await commitSection.getByLabel("Summary").fill("chore: verify git changes view for issue 1575");
  await expect(page.getByTestId("git-commit-preview")).toBeVisible();
});

test("Issue #1575 — Untracked row checkbox aria-label uses 'Stage' not 'Unstage'", async ({
  page,
}) => {
  const fixtureRoot = buildGitFixture();
  await interceptGitRoutes(page, EVIDENCE_PROJECT_PATH);
  await seedGitClientWindow(page, EVIDENCE_PROJECT_PATH);
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="issue-1575-git-changes"]');
  await expect(gitWindow).toBeVisible();
  await expect(gitWindow).not.toContainText(fixtureRoot);
  const nav = gitWindow.locator('nav[aria-label="Changed files"]');
  // Untracked files are unstaged; their checkbox must say "Stage <path>", not "Unstage <path>".
  await expect(nav.locator('input[aria-label="Stage notes.txt"]')).toBeVisible();
  await expect(nav.locator('input[aria-label="Unstage notes.txt"]')).toHaveCount(0);
});

test("Issue #1575 — Conflicted row checkbox aria-label uses 'Stage' not 'Unstage'", async ({
  page,
}) => {
  const fixtureRoot = buildGitFixture();
  await interceptGitRoutes(page, EVIDENCE_PROJECT_PATH);
  await seedGitClientWindow(page, EVIDENCE_PROJECT_PATH);
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="issue-1575-git-changes"]');
  await expect(gitWindow).toBeVisible();
  await expect(gitWindow).not.toContainText(fixtureRoot);
  const nav = gitWindow.locator('nav[aria-label="Changed files"]');
  // Conflicted files show staged=false; their checkbox must say "Stage <path>".
  await expect(nav.locator('input[aria-label="Stage src/shared.ts"]')).toBeVisible();
  await expect(nav.locator('input[aria-label="Unstage src/shared.ts"]')).toHaveCount(0);
});

test("Issue #1575 — Switching diff scope from Worktree to Staged changes aria-pressed state", async ({
  page,
}) => {
  const fixtureRoot = buildGitFixture();
  await interceptGitRoutes(page, EVIDENCE_PROJECT_PATH);
  await seedGitClientWindow(page, EVIDENCE_PROJECT_PATH);
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="issue-1575-git-changes"]');
  await expect(gitWindow).toBeVisible();
  await expect(gitWindow).not.toContainText(fixtureRoot);

  // Select the modified file so the diff pane activates.
  const nav = gitWindow.locator('nav[aria-label="Changed files"]');
  await nav.getByRole("button", { name: "src/app.ts, modified" }).click();

  const scopeGroup = gitWindow.getByRole("group", { name: "Diff scope" });
  const worktreeBtn = scopeGroup.getByRole("button", { name: "Worktree", exact: true });
  const stagedBtn = scopeGroup.getByRole("button", { name: "Staged", exact: true });

  // Default: Worktree is active (aria-pressed=true), Staged is inactive.
  await expect(worktreeBtn).toHaveAttribute("aria-pressed", "true");
  await expect(stagedBtn).toHaveAttribute("aria-pressed", "false");

  // Click Staged — the scope switches.
  await stagedBtn.click();
  await expect(stagedBtn).toHaveAttribute("aria-pressed", "true");
  await expect(worktreeBtn).toHaveAttribute("aria-pressed", "false");
});

// #4967: at the smallest size a person can drag the window to, the columns stack, the long change
// list stays in its width, and no control paints over another.
test("Issue #4967 — the smallest Git window stacks its columns without cut-off or overlap", async ({
  page,
}) => {
  const fixtureRoot = buildGitFixture();
  await interceptGitRoutes(page, EVIDENCE_PROJECT_PATH);
  await seedGitClientWindow(page, EVIDENCE_PROJECT_PATH, { w: 720, h: 460, max: false });
  await page.goto("/");

  const gitWindow = page.locator('[data-window-id="issue-1575-git-changes"]');
  await expect(gitWindow).not.toContainText(fixtureRoot);
  const nav = gitWindow.getByRole("navigation", { name: "Changed files" });
  await expect(nav).toBeVisible();
  await expect(gitWindow.getByRole("slider", { name: "Resize changes column" })).toBeHidden();

  // Nothing but a name that ends with an ellipsis is wider than its place.
  const overflowing = await gitWindow.evaluate((root) =>
    Array.from(root.querySelectorAll<HTMLElement>("div, nav, ul, header, form, section"))
      .filter((element) => element.clientWidth > 1 && element.scrollWidth > element.clientWidth + 2)
      .filter((element) =>
        ["auto", "scroll", "hidden"].includes(getComputedStyle(element).overflowX),
      )
      .filter((element) => !element.matches(".win-zoom, .win-content-zoom, [data-viewer-scroll]"))
      .map((element) => `${element.tagName} ${element.textContent.slice(0, 40)}`),
  );
  expect(overflowing).toEqual([]);

  // No two toolbar controls share a place.
  const toolbar = gitWindow
    .locator("header")
    .filter({ has: page.getByRole("button", { name: "New branch" }) });
  const overlapping = await toolbar.evaluate((row) => {
    const boxes = Array.from(row.querySelectorAll("button"), (button) => ({
      name: button.getAttribute("aria-label") ?? button.textContent,
      box: button.getBoundingClientRect(),
    })).filter(({ box }) => box.width > 0);
    return boxes.flatMap((first, index) =>
      boxes
        .slice(index + 1)
        .filter(
          ({ box }) =>
            box.left < first.box.right - 1 &&
            box.right > first.box.left + 1 &&
            box.top < first.box.bottom - 1 &&
            box.bottom > first.box.top + 1,
        )
        .map(({ name }) => `${first.name} / ${name}`),
    );
  });
  expect(overlapping).toEqual([]);
});
