// Issue #2215 (Epic #2092 closeout) — end-to-end evidence for the run → verify → problems → jump →
// fix → rerun loop, driven against the REAL BFF (no mocked contracts, no mocked AuthorityEnvelope),
// following the shape of editor-manual-pins.spec.ts (top-level `test(...)` blocks, real-BFF
// fixtures via ./support/editorWorkspace.js). Executed by the CI Studio browser gate (chromium is the
// reference browser).
//
// Every scenario drives the run through the ACTUAL UI affordance (Issue #2212's command-palette run
// actions), never a direct `page.request.post(...)` to the verification route — a broken command
// wire-up (wrong params, unwired onClick, a disabled-state gate that never clears) must fail this
// suite, which a REST-only spec would never catch (Issue #2215 fix-up, audit-confirmed defect: the
// prior version bypassed the UI affordance entirely). It covers three code paths the epic adds: a
// file-targeted run, a workspace-scoped run, and a cancel-mid-run — each observing the run through
// the same user-visible signals a human relies on (the status bar, the workspace problems panel), and
// the "jump to the exact line" claim is proven by asserting the actual post-click cursor position and
// visible source line (mirroring editor-baseline-1377.spec.ts's F12/Shift+F12 verification pattern) —
// not merely that some editor surface remained visible, which would pass even if the jump were broken.

import { artifactUnderTest } from "./support/artifact-under-test.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  openVerificationEditor,
  runPaletteCommand,
  PALETTE_CHORD,
} from "./support/editor-verification.js";
import { expect, test, type Locator, type Page } from "@playwright/test";

import {
  EDITOR_SELECTORS,
  cleanupEditorWorkspaces,
  createEditorWorkspace,
  firstPane,
} from "./support/editorWorkspace.js";
import {
  verificationInstallEnv,
  VERIFICATION_REGISTRY_PORT,
} from "./support/verification-install-env.js";
import { verificationLock } from "./support/verification-registry.js";
import { replaceEditorBuffer } from "./support/editor-chord.js";
import { clickWindowChromeButton } from "./support/window-chrome.js";

const FAILING_TEST = "src/sum.test.ts";
const SOURCE = "src/sum.ts";
const FAILING_TEST_BODY =
  "import { sum } from './sum';\n" +
  "import { test, expect } from 'vitest';\n" +
  "test('sum', () => { expect(sum(1, 1)).toBe(2); });\n";
const BROKEN_SOURCE = "export const sum = (a: number, b: number): number => a - b;\n";
const FIXED_SOURCE = "export const sum = (a: number, b: number): number => a + b;\n";
const PACKAGE_JSON = JSON.stringify(
  {
    name: "keiko-editor-verification-e2e",
    private: true,
    type: "module",
    scripts: {
      build: "node scripts/block-build.mjs",
      test: "vitest run",
      typecheck: "tsc --noEmit",
    },
    devDependencies: { typescript: "*", vitest: "*" },
    // The pinned graph includes repository overrides, including the PostCSS nanoid range.
    overrides: (
      JSON.parse(readFileSync("package.json", "utf8")) as { overrides: Record<string, unknown> }
    ).overrides,
  },
  null,
  2,
);
const TSCONFIG = JSON.stringify(
  {
    compilerOptions: {
      module: "ESNext",
      moduleResolution: "Bundler",
      noEmit: true,
      strict: true,
      target: "ES2022",
    },
    include: ["src/**/*.ts"],
  },
  null,
  2,
);
const BLOCKING_BUILD = "setInterval(() => undefined, 1_000);\n";
// vitest's default reporter stack-frames a failing assertion at the `expect(...)` call site — the
// third line of the (deliberately minimal) failing-test fixture above.
const FAILING_LINE = 3;

function workspace(): { readonly root: string } {
  const registry = verificationInstallEnv(VERIFICATION_REGISTRY_PORT).npm_config_registry;
  if (!registry) throw new Error("Missing editor verification registry");
  const fixture = createEditorWorkspace([
    { path: "package.json", content: `${PACKAGE_JSON}\n` },
    { path: "package-lock.json", content: `${verificationLock(registry, PACKAGE_JSON)}\n` },
    { path: "tsconfig.json", content: `${TSCONFIG}\n` },
    { path: "scripts/block-build.mjs", content: BLOCKING_BUILD },
    { path: SOURCE, content: BROKEN_SOURCE },
    { path: FAILING_TEST, content: FAILING_TEST_BODY },
  ]);
  // The fixture deliberately ships NO node_modules: the orchestrator's own dependency bootstrap
  // (ADR-0043 D17) installs the two devDependencies declared above, confined to the approved registry
  // by its egress proxy, and the scripts then run against that tree with network:none. Seeding the
  // repository's own installation instead — as a symlink or a copy — cannot work: the install
  // directory check fails closed on a node_modules whose real path leaves the workspace, and a copied
  // tree carries workspace packages that `installedTreeRefusal` cannot prove came from the registry,
  // which refuses the bootstrap after an otherwise successful install.
  return fixture;
}

async function openEditorFor(page: Page, root: string): Promise<Locator> {
  return openVerificationEditor(page, root, SOURCE, [SOURCE, FAILING_TEST]);
}

// Waits for the workspace Problems panel (Issue #2213) to render at least one row — the user-visible
// proof that a run reached a terminal state and its failure was aggregated, without reading the SSE
// wire directly.
async function awaitProblemsRow(page: Page): Promise<Locator> {
  const panel = page.locator(`[data-testid="problems-list"]`);
  await expect(panel).toBeVisible({ timeout: 30_000 });
  const row = page.locator(`[data-testid="problems-row"]`).first();
  await expect(row).toBeVisible();
  return row;
}

async function openProblems(page: Page): Promise<void> {
  await runPaletteCommand(page, "Open Problems");
  // The filter exists in both empty and populated states, so it proves the project-bound panel
  // opened without presuming the result that each scenario asserts immediately afterwards.
  await expect(page.locator(`[data-testid="problems-filter-severity"]`)).toBeVisible();
}

async function awaitRunCompletion(pane: Locator): Promise<void> {
  const runField = pane.locator(`${EDITOR_SELECTORS.statusBar} [data-field="run"]`);
  // A confirmation goes after four seconds; a failed outcome stays until it is closed.
  // Wait for one of the closed terminal states without requiring the transient "starting" label:
  // a healthy stream may advance to step-started before Playwright's first locator poll. The
  // terminal state still proves that the subscriber observed the complete run lifecycle.
  await expect(runField).toHaveText(/^Verification: (?:passed|failed|cancelled)$/u, {
    timeout: 30_000,
  });
}

test.afterEach(() => {
  cleanupEditorWorkspaces();
});

test("running tests for the active file through the command palette streams to the problems panel and jumps to the exact failing line", async ({
  page,
}) => {
  const ws = workspace();
  const workspaceLocator = await openEditorFor(page, ws.root);
  const pane = firstPane(workspaceLocator);

  // Drives the SAME "Run Tests for File" affordance a human clicks — never the verification route
  // directly. src/sum.ts (the active file) resolves to its src/sum.test.ts counterpart.
  await runPaletteCommand(page, "Run Tests for File");
  await awaitRunCompletion(pane);
  await openProblems(page);

  const row = await awaitProblemsRow(page);
  await expect(row).toContainText(/sum\.(ts|test\.ts)/);
  await expect(row).toHaveAccessibleName(new RegExp(`at line ${String(FAILING_LINE)}$`));

  await row.click();

  // Proves the click actually navigated — not merely that some editor surface stayed visible
  // (the vacuous assertion this test previously made; a broken failure-location parser or reveal
  // flow would leave the cursor at its pre-click position and this would fail).
  await expect(pane.locator(`${EDITOR_SELECTORS.statusBar} [data-field="cursor"]`)).toHaveAttribute(
    "aria-label",
    new RegExp(`^Line ${String(FAILING_LINE)}, column \\d+$`),
  );
  await expect(
    workspaceLocator.locator(`${EDITOR_SELECTORS.tabHit}[aria-selected="true"]`),
  ).toContainText(FAILING_TEST);

  // The failed outcome is still in the status bar; the person closes it there.
  const runField = pane.locator(`${EDITOR_SELECTORS.statusBar} [data-field="run"]`);
  await expect(runField).toHaveText("Verification: failed");
  await pane.locator(EDITOR_SELECTORS.statusBar).getByRole("button", { name: "Dismiss" }).click();
  await expect(runField).toHaveCount(0);
});

test("running a workspace typecheck through the command palette exercises the non-file-targeted path", async ({
  page,
}) => {
  const ws = workspace();
  const workspaceLocator = await openEditorFor(page, ws.root);
  const pane = firstPane(workspaceLocator);

  await runPaletteCommand(page, "Run Typecheck");
  await awaitRunCompletion(pane);

  // The command becomes available again once idle — proving the run genuinely reached a terminal
  // state (not merely that the UI stopped showing a spinner for an unrelated reason).
  await page.keyboard.press(PALETTE_CHORD);
  await page.getByRole("combobox", { name: "Command query" }).fill(">Run Typecheck");
  await expect(page.getByRole("option").filter({ hasText: "Run Typecheck" }).first()).toBeVisible();
  await page.keyboard.press("Escape");
});

test("cancelling a run mid-flight through the command palette settles without leaving an orphaned spawn", async ({
  page,
}) => {
  const ws = workspace();
  const workspaceLocator = await openEditorFor(page, ws.root);
  const pane = firstPane(workspaceLocator);

  const cancelledResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      /\/api\/editor\/verification\/runs\/[^/]+$/u.test(response.url()),
  );
  const startedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/editor/verification/runs"),
  );
  await runPaletteCommand(page, "Run Build");
  expect((await startedResponse).ok()).toBe(true);
  await expect(pane.locator(`${EDITOR_SELECTORS.statusBar} [data-field="run"]`)).toHaveText(
    "Verification: build…",
  );
  await runPaletteCommand(page, "Cancel Verification");
  expect((await cancelledResponse).status()).toBe(200);
  await expect(pane.locator(`${EDITOR_SELECTORS.statusBar} [data-field="run"]`)).toHaveText(
    "Verification: cancelled",
  );

  await page.keyboard.press(PALETTE_CHORD);
  await page.getByRole("combobox", { name: "Command query" }).fill(">Run Build");
  await expect(page.getByRole("option").filter({ hasText: "Run Build" }).first()).toBeVisible();
  await page.keyboard.press("Escape");
});

test("fixing and saving in Monaco before rerunning clears the problem", async ({ page }) => {
  const ws = workspace();
  const workspaceLocator = await openEditorFor(page, ws.root);
  const pane = firstPane(workspaceLocator);

  await runPaletteCommand(page, "Run Tests for File");
  await awaitRunCompletion(pane);
  await openProblems(page);
  await awaitProblemsRow(page);

  const problemsWindow = page.getByRole("region", { name: /^Problems/u });
  await clickWindowChromeButton(problemsWindow, "Close Problems window");
  await expect(page.locator(`[data-testid="problems-row"]`)).toHaveCount(0);

  // A real editor edit through the shared Monaco replacement path: it focuses the editor's own
  // input surface, selects the whole buffer with the editor's platform chord and pastes, then waits
  // until the product publishes exactly this buffer. Home/Shift+End on the outer textbox never
  // reached the model on macOS and only sometimes on Linux, leaving Save disabled; the disk assertion
  // below still proves the Save affordance persisted it.
  await replaceEditorBuffer(page, pane, FIXED_SOURCE, ws.root);
  await workspaceLocator.getByRole("button", { name: "Save", exact: true }).click();
  await expect(workspaceLocator.locator(EDITOR_SELECTORS.saveField)).toHaveText("Saved");
  await expect.poll(() => readFileSync(join(ws.root, SOURCE), "utf8")).toBe(FIXED_SOURCE);
  // The first run's failed outcome is still there: close it, so that the wait sees the second run.
  await pane.locator(EDITOR_SELECTORS.statusBar).getByRole("button", { name: "Dismiss" }).click();
  await runPaletteCommand(page, "Run Tests for File");
  await awaitRunCompletion(pane);

  await openProblems(page);
  await expect(page.locator(`[data-testid="problems-empty"]`)).toBeVisible({ timeout: 30_000 });
});

// A failed lint alone would also be consistent with a broken launcher. Run a green command
// first, then make lint fail only after it has actually started.
function verificationProject(): string {
  const manifest = {
    name: "installed-verification-proof",
    private: true,
    scripts: { typecheck: "node check.js", lint: "node lint.js" },
  };
  return createEditorWorkspace([
    { path: "package.json", content: JSON.stringify(manifest) },
    { path: "check.js", content: 'process.stdout.write("checked\\n");' },
    {
      path: "lint.js",
      content:
        'process.stderr.write("check.js\\n  1:1  error  lint finding  example-rule\\n"); process.exitCode = 1;',
    },
  ]).root;
}

async function checkCommand(
  page: Page,
  pane: Locator,
  command: string,
  outcome: string,
): Promise<void> {
  const started = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/editor/verification/runs",
  );
  await runPaletteCommand(page, command);
  expect((await started).ok()).toBe(true);
  await expect(pane.locator(`${EDITOR_SELECTORS.statusBar} [data-field="run"]`)).toHaveText(
    outcome,
    { timeout: 60_000 },
  );
}

test("installed Editor runs a clean check and reports a lint failure without Docker or Podman @installed-verification", async ({
  page,
}) => {
  // Skipped outside the release lab: this journey drives the installed artifact, which only the
  // lab provides.
  test.skip(artifactUnderTest() === undefined, "Requires the installed release-lab artifact.");
  test.setTimeout(180_000);
  const { probeBackends } = await import("@oscharko-dev/keiko-sandbox");
  const { docker, podman } = probeBackends();
  expect({ docker, podman }).toEqual({ docker: false, podman: false });
  const workspace = await openVerificationEditor(page, verificationProject(), "check.js", [
    "check.js",
  ]);
  const pane = firstPane(workspace);
  await checkCommand(page, pane, "Run Typecheck", "Verification: passed");
  await checkCommand(page, pane, "Run Lint", "Verification: failed");
  await runPaletteCommand(page, "Open Problems");
  const finding = page.getByTestId("problems-row").filter({ hasText: "lint finding" });
  await expect(finding).toBeVisible();
  await expect(finding).toContainText("check.js");
});
