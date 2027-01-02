import { execFileSync } from "node:child_process";
import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { cleanupEditorWorkspaces, createGitEditorWorkspace } from "./support/editorWorkspace.js";
import { expect, test, type Page, type Route } from "@playwright/test";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

// Issue #478 (Epic #470) — browser evidence that the governed merge command center cannot bypass the
// readiness/approval gates (AC1/AC2/AC4/AC5). This drives the REAL packaged CLI UI (page.goto("/")) and
// the REAL window registry. The Git window loads its registered checkout and opens its Merge action.
// The merge routes are intercepted with deterministic governed JSON (no real gh/GitHub) so the assertion is
// stable; the integration/contract suites already prove the routes enforce policy. The browser proof here
// is narrower and load-bearing: a not-mergeable PR leaves the merge button disabled (no client-side "merge
// anyway" escape), and a mergeable-but-high-risk PR can reach the governed execute route ONLY after the
// strategy is chosen from the preview's eligible set, the explicit high-risk confirmation is given, and the
// server-issued approval claim has been minted for exactly the command execute then repeats.

const REPO = resolve(process.cwd());
const EVIDENCE_DIR = resolve(REPO, "docs", "git-delivery", "evidence", "478");
const ARTIFACT_NAMES = ["manifest.json", "governed-merge-block.png"] as const;
type ArtifactName = (typeof ARTIFACT_NAMES)[number];

const PREVIEW_ROUTE = "**/api/git-delivery/merge/preview";
const APPROVE_ROUTE = "**/api/git-delivery/merge/approve";
const EXECUTE_ROUTE = "**/api/git-delivery/merge/execute";

// PR 99 is a not-mergeable (conflicting) PR; PR 42 is mergeable but policy-gated as high risk.
const BLOCKED_PR = "99";
const MERGEABLE_PR = "42";

// The provider head the preview's readiness decision was made against. The card forwards it as
// `expectedHeadRefHash`, so the merge is pinned to that exact head (the provider `sha` guard).
const HEAD_REF_HASH = "0123456789abcdef0123456789abcdef01234567";

// The server-issued approval claim `/merge/approve` mints after the explicit high-risk confirmation.
const APPROVAL_CLAIM = {
  schemaVersion: "1",
  approvalId: "gda_issue478",
  approvalToken: "token-issue-478",
} as const;

interface PostedRequest {
  readonly prExternalId?: unknown;
  readonly baseBranchName?: unknown;
  readonly mergeStrategy?: unknown;
  readonly expectedHeadRefHash?: unknown;
  readonly approval?: unknown;
}

function readPosted(route: Route): PostedRequest {
  const raw = route.request().postData();
  if (raw === null) return {};
  try {
    return JSON.parse(raw) as PostedRequest;
  } catch {
    return {};
  }
}

function previewBody(pr: string): unknown {
  const mergeable = pr === MERGEABLE_PR;
  return {
    schemaVersion: "1",
    actionKind: "merge",
    baseBranchName: "main",
    headBranchName: "claude/issue-478-merge-governance",
    prExternalId: pr,
    riskClass: "protected-or-merge",
    riskSeverity: 3,
    requestedStrategy: "squash",
    eligibleStrategies: ["squash", "provider-default"],
    selectedDefaultStrategy: "squash",
    requestedStrategyEligible: true,
    mergeAuthority: "available",
    policyOutcome: "approval-gated",
    requiresApproval: true,
    headRefHash: HEAD_REF_HASH,
    readiness: {
      mergeable,
      blockers: mergeable
        ? []
        : [
            {
              code: "conflicts",
              severity: "blocking",
              remediation: "user-actionable",
              actionHint: "resolve-conflicts",
            },
          ],
    },
    recommendation: mergeable ? "needs-approval" : "blocked",
  };
}

function approveBody(): unknown {
  return { schemaVersion: "1", approval: APPROVAL_CLAIM, expiresAt: "2099-01-01T00:00:00.000Z" };
}

function executeBody(pr: string): unknown {
  if (pr !== MERGEABLE_PR) {
    return {
      schemaVersion: "1",
      status: "blocked",
      actionKind: "merge",
      policyOutcome: "approval-gated",
      blockReason: "protected-branch",
      mergeable: false,
      readinessBlockers: [
        {
          code: "conflicts",
          severity: "blocking",
          remediation: "user-actionable",
          actionHint: "resolve-conflicts",
        },
      ],
    };
  }
  return {
    schemaVersion: "1",
    status: "succeeded",
    actionKind: "merge",
    policyOutcome: "approval-gated",
    mergeable: true,
    merged: true,
    branchDeleted: false,
  };
}

async function fulfilJson(route: Route, body: unknown): Promise<void> {
  await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
}

interface RouteLedger {
  previewBodies: PostedRequest[];
  approveBodies: PostedRequest[];
  executeBodies: PostedRequest[];
  // The order in which the approval mint and the execute call reached the governed routes.
  mutationOrder: ("approve" | "execute")[];
}

async function interceptGovernedMergeRoutes(page: Page, ledger: RouteLedger): Promise<void> {
  await page.route(PREVIEW_ROUTE, async (route) => {
    const posted = readPosted(route);
    ledger.previewBodies.push(posted);
    const pr = typeof posted.prExternalId === "string" ? posted.prExternalId : "";
    await fulfilJson(route, previewBody(pr));
  });
  await page.route(APPROVE_ROUTE, async (route) => {
    ledger.approveBodies.push(readPosted(route));
    ledger.mutationOrder.push("approve");
    await fulfilJson(route, approveBody());
  });
  await page.route(EXECUTE_ROUTE, async (route) => {
    const posted = readPosted(route);
    ledger.executeBodies.push(posted);
    ledger.mutationOrder.push("execute");
    const pr = typeof posted.prExternalId === "string" ? posted.prExternalId : "";
    await fulfilJson(route, executeBody(pr));
  });
}

const GIT_WINDOW_ID = "issue-478-governed-git";

// Merge acts on a server: the Git window keeps it disabled for a repository without a remote. Every
// governed route is intercepted, so the reserved address is never contacted.
function createMergeWorkspace(): string {
  const { root } = createGitEditorWorkspace();
  execFileSync("git", ["remote", "add", "origin", "https://git.invalid/keiko/merge-fixture.git"], {
    cwd: root,
  });
  return root;
}

async function seedGitWindow(page: Page, root: string): Promise<void> {
  const project = await page.request.post("/api/projects", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { path: root, name: "Governed merge fixture" },
  });
  expect(project.ok(), await project.text()).toBe(true);
  await page.addInitScript(
    ({ argument: { root, id }, storageKeys }) => {
      window.localStorage.setItem("keiko.locale", "en");
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id,
            type: "governedGit",
            x: 24,
            y: 24,
            w: 600,
            h: 860,
            z: 20,
            cfg: { projectPath: root },
            max: true,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, { root, id: GIT_WINDOW_ID }),
  );
}

function ensureEvidenceDir(): void {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const stat = lstatSync(EVIDENCE_DIR);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Issue #478 merge-governance evidence directory is not a real directory");
  }
}

test("the Git window opens its Merge pane from a registered checkout", async ({ page }) => {
  await seedGitWindow(page, createMergeWorkspace());
  await page.goto("/");
  const git = page.locator(`[data-window-id="${GIT_WINDOW_ID}"]`);
  await expect(git.getByRole("button", { name: "Branch: main" })).toBeVisible();
  await git.getByRole("button", { name: "Merge…", exact: true }).click();
  await expect(git.getByRole("region", { name: "Merge", exact: true })).toBeVisible();
  await expect(git.getByLabel("Pull request number")).toBeEditable();
});

function artifactPath(name: ArtifactName): string {
  if (!ARTIFACT_NAMES.includes(name)) {
    throw new Error("Unexpected Issue #478 merge-governance evidence artifact");
  }
  const resolved = resolve(EVIDENCE_DIR, name);
  const rel = relative(EVIDENCE_DIR, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Issue #478 merge-governance evidence artifact escaped its directory");
  }
  if (existsSync(resolved) && lstatSync(resolved).isSymbolicLink()) {
    throw new Error("Issue #478 merge-governance evidence artifact path is a symlink");
  }
  return resolved;
}

async function openGovernedMergeWindow(page: Page, ledger: RouteLedger): Promise<string> {
  await interceptGovernedMergeRoutes(page, ledger);
  const root = createMergeWorkspace();
  await seedGitWindow(page, root);
  await page.goto("/");
  const git = page.locator(`[data-window-id="${GIT_WINDOW_ID}"]`);
  await expect(git.getByRole("button", { name: "Branch: main" })).toBeVisible();
  await git.getByRole("button", { name: "Merge…", exact: true }).click();
  await expect(git.getByRole("region", { name: "Merge", exact: true })).toBeVisible();
  await expect(page.getByTestId("gm-empty")).toHaveCount(0);
  return root;
}

async function fillTarget(page: Page, pr: string): Promise<void> {
  await page.getByLabel("Repository (owner/repo)").fill("oscharko-dev/Keiko");
  await page.getByLabel("Pull request number").fill(pr);
  await page.getByLabel("Head branch", { exact: true }).fill("claude/issue-478-merge-governance");
  await page.getByLabel("Base branch", { exact: true }).fill("main");
}

// The no-bypass proof: a not-mergeable PR surfaces the governed readiness block AND keeps the Merge button
// disabled — there is no client-side path to the execute route.
async function assertNotMergeableIsBlocked(page: Page, ledger: RouteLedger): Promise<void> {
  await fillTarget(page, BLOCKED_PR);
  await page.getByRole("button", { name: "Preview", exact: true }).click();

  const readiness = page.getByTestId("gm-readiness");
  await expect(readiness).toBeVisible();
  await expect(readiness.getByText(/Resolve them on GitHub or in Git/u)).toBeVisible();
  const technical = readiness.locator("details");
  await expect(technical.getByText(/blocker: conflicts.*resolve-conflicts/u)).toBeHidden();
  await technical.getByText("Technical details").click();
  await expect(technical.getByText(/blocker: conflicts.*resolve-conflicts/u)).toBeVisible();

  // The only merge affordance must be disabled — no approval mint or execute request is reachable.
  await expect(page.getByTestId("gm-submit")).toBeDisabled();
  expect(ledger.approveBodies).toHaveLength(0);
  expect(ledger.executeBodies).toHaveLength(0);
  expect(ledger.mutationOrder).toEqual([]);
}

// Positive control: a mergeable PR reaches succeeded through the governed execute route, but ONLY after the
// strategy is chosen from the preview's eligible set (AC2) and the explicit high-risk confirmation is given
// (AC1) — so the block above is policy/readiness talking, not a blanket merge failure. The approval-gated
// policy additionally requires the card to mint a claim via /merge/approve and attach it to the IDENTICAL
// command it then sends to /merge/execute (the server binds the claim to that exact typed command).
async function assertMergeableReachesGovernedExecute(
  page: Page,
  ledger: RouteLedger,
): Promise<void> {
  await page.getByLabel("Pull request number").fill(MERGEABLE_PR);
  await page.getByRole("button", { name: "Preview", exact: true }).click();

  // The strategy selector is populated from the preview's eligible strategies (AC2).
  const strategy = page.getByTestId("gm-strategy");
  await expect(strategy).toBeEnabled();
  await expect(strategy.locator("option")).toHaveCount(2);

  // High-risk confirmation gates the Merge button until explicitly checked (AC1).
  await expect(page.getByTestId("gm-submit")).toBeDisabled();
  const approval = page.getByTestId("gm-approval");
  const confirmation = "I confirm this high-risk merge";
  await approval.getByText(confirmation, { exact: true }).click();
  await expect(approval.getByRole("checkbox", { name: confirmation })).toBeChecked();
  await expect(page.getByTestId("gm-submit")).toBeEnabled();
  // Confirming alone mints nothing and merges nothing: only the explicit Merge click reaches the routes.
  expect(ledger.approveBodies).toHaveLength(0);
  expect(ledger.executeBodies).toHaveLength(0);

  await page.getByTestId("gm-submit").click();
  const outcome = page.getByTestId("gm-outcome");
  await expect(outcome).toBeVisible();
  await expect(outcome.getByText("GitHub merged the pull request.")).toBeVisible();

  expect(ledger.approveBodies).toHaveLength(1);
  expect(ledger.executeBodies).toHaveLength(1);
  expect(ledger.mutationOrder).toEqual(["approve", "execute"]);
  const executed = ledger.executeBodies[0];
  expect(executed?.prExternalId).toBe(MERGEABLE_PR);
  expect(executed?.approval).toEqual(APPROVAL_CLAIM);
  // The merge is pinned to the exact head the readiness decision was made against.
  expect(executed?.expectedHeadRefHash).toBe(HEAD_REF_HASH);
  // Execute repeats the approved command byte for byte; the claim is the only addition.
  expect({ ...executed, approval: undefined }).toEqual(ledger.approveBodies[0]);
}

function writeEvidenceManifest(ledger: RouteLedger): void {
  const manifest = {
    issue: "#478",
    epic: "#470",
    harness: "tests/e2e/config/playwright.issue-478-merge-governance.config.ts",
    appPath: "packaged-cli-ui",
    route: "/",
    evidencePath: "docs/git-delivery/evidence/478",
    generatedAt: new Date().toISOString(),
    governedRoutes: [
      "/api/git-delivery/merge/preview",
      "/api/git-delivery/merge/approve",
      "/api/git-delivery/merge/execute",
    ],
    windowRegistration: {
      kind: "governedGit",
      seededVia: "keiko.workspace.v4",
      renderedBy: "GovernedMergeCard",
    },
    assertions: {
      packagedUiLoaded: true,
      governedWindowMountedFromRegistry: true,
      notMergeablePrSurfacesReadinessBlock: true,
      mergeButtonDisabledWhenNotMergeable: true,
      noExecuteRequestReachableWhenBlocked: true,
      noApprovalMintedWhenBlocked: true,
      eligibleStrategiesPopulatedFromPreview: true,
      highRiskConfirmationGatesExecute: true,
      approvalMintedOnlyAfterExplicitMergeClick: true,
      executeCarriesMintedApprovalForApprovedCommand: true,
      executePinnedToPreviewedHead: true,
      browserReachedGovernedMergeExecuteRoute: true,
      mergeableReachesSucceeded: true,
    },
    requestLedger: {
      previewRequests: ledger.previewBodies.length,
      approveRequests: ledger.approveBodies.length,
      executeRequests: ledger.executeBodies.length,
    },
    notes: [
      "The packaged Git window opens GovernedMergeCard from its Merge toolbar action.",
      "Merge routes intercepted with governed JSON for determinism; routing enforcement is proven by the integration/route/contract suites.",
      "The Merge button stays disabled while readiness blocks the action. An eligible strategy and explicit high-risk confirmation enable it. The browser sends the server-issued approval from /merge/approve to /merge/execute and shows a plain-language result with the original values in Technical details.",
    ],
    artifacts: ARTIFACT_NAMES,
  };
  writeFileSync(artifactPath("manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

test.afterEach(cleanupEditorWorkspaces);

test("Issue #478 — browser merge path cannot bypass governed readiness/approval gates", async ({
  page,
}) => {
  ensureEvidenceDir();
  const ledger: RouteLedger = {
    previewBodies: [],
    approveBodies: [],
    executeBodies: [],
    mutationOrder: [],
  };

  const root = await openGovernedMergeWindow(page, ledger);
  await assertNotMergeableIsBlocked(page, ledger);
  // The workspace toolbar includes the absolute checkout path. Capture the complete Merge region.
  const panel = page.getByRole("region", { name: "Merge", exact: true });
  const contents = await panel.evaluate((node) =>
    [node.textContent, ...Array.from(node.querySelectorAll("input"), (input) => input.value)].join(
      "\n",
    ),
  );
  expect(contents).not.toContain(root);
  expect(contents).not.toMatch(/\/private\/|\/var\/folders\/|\/Users\/|[A-Za-z]:\\/u);
  await expect(panel.getByTestId("gm-submit")).toBeInViewport({ ratio: 1 });
  await panel.screenshot({ path: artifactPath("governed-merge-block.png") });
  await assertMergeableReachesGovernedExecute(page, ledger);

  writeEvidenceManifest(ledger);
});
