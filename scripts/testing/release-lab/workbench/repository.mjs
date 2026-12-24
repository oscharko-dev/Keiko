import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { codingWorkbenchWindowId } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  WORKBENCH_SLOT_HEADER,
  parseWorkbenchSlot,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { expect } from "@playwright/test";
import semver from "semver";
import { sha256 } from "../../../lib/digest.mjs";
import {
  activateWindow,
  clickWindowChromeButton,
} from "../../../../tests/e2e/support/window-chrome.ts";
import { activate, localProfile } from "../chat/session.mjs";
import { assertDraft, logRows } from "../chat/draft-evidence.mjs";
import { assertTheme } from "../desktop/chat.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";

const startPath = "/api/coding-workbench/runtime/runs";
const activeWorkspacePath = "/api/task-workspaces/active";
const startWaitMs = 30000;
const mode = "supervised-coding";
const source = "The marker has not been written.\n";
const locationLabels = { local: "Local", worktree: "New local worktree" };

function git(root, args, home) {
  return execFileSync("git", args, {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    },
    encoding: "utf8",
    timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function commitRepositoryFixture(dir, home, message) {
  git(
    dir,
    [
      "-c",
      "user.name=Keiko lab",
      "-c",
      "user.email=lab@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      message,
    ],
    home,
  );
}

export function createCodingRepository(parent, label, home) {
  const dir = join(parent, label);
  mkdirSync(dir);
  git(dir, ["init", "-b", "main"], home);
  writeFileSync(join(dir, "marker.txt"), source, { flag: "wx" });
  git(dir, ["add", "marker.txt"], home);
  commitRepositoryFixture(dir, home, "Seed release lab fixture");
  return realpathSync(dir);
}

export async function registerCodingRepository(page, parent, label, home) {
  const path = createCodingRepository(parent, label, home);
  const response = await page.request.post("/api/projects", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { path, name: label },
  });
  check(response.ok(), "repo-register", {
    cause: new Error(`Project registration returned HTTP ${response.status()}`),
  });
  return path;
}

async function availableLocations(page) {
  const reply = await page.request.get("/api/coding-workbench/runtime/readiness", {
    params: { requestedMode: mode },
  });
  check(reply.ok(), "repo-readiness-request");
  const record = await reply.json();
  check(
    record.runtimeAvailable && record.toolProfile === "native" && record.runtimeVersion,
    "repo-native-runtime-required",
  );
  const locations = record.executionLocations ?? ["local", "worktree"];
  check(
    locations.includes("worktree") &&
      (process.platform === "win32" ? !locations.includes("local") : locations.includes("local")),
    "repo-location-policy",
  );
  return locations;
}

async function openRepositoryWorkbench(page) {
  const frames = page.locator('section[aria-label="Coding Workbench"][data-state]');
  const launcher = page.getByRole("button", { name: "Coding Workbench", exact: true });
  const count = await frames.count();
  await launcher.click();
  await expect(frames).toHaveCount(count + 1);
  return frames.last();
}

async function chooseWorkbenchLocation(frame, { repository, location }, locations) {
  const page = frame.page();
  await chooseCodingRepository(frame, repository);
  const workIn = frame.getByRole("combobox", { name: "Work in", exact: true });
  if (locations.length === 1) {
    await expect(workIn).toBeDisabled();
  } else {
    await workIn.click();
    const options = page.getByRole("listbox", { name: "Work in" });
    await expect(
      options.getByRole("option", { name: locationLabels.local, exact: true }),
    ).toBeVisible();
    await options.getByRole("option", { name: locationLabels[location], exact: true }).click();
  }
  await expect(workIn).toContainText(locationLabels[location]);
}

async function registeredRepositoryName(page, repository) {
  const response = await page.request.get("/api/projects");
  check(response.ok(), "repo-picker-catalog", {
    cause: new Error(`Project catalogue returned HTTP ${response.status()}`),
  });
  const { projects } = await response.json();
  const matches = projects.filter(({ path }) => path === repository);
  const [project] = matches;
  check(
    matches.length === 1 &&
      project.available === true &&
      project.workspaceAvailable === true &&
      project.readable !== false,
    "repo-picker-registration-unavailable",
  );
  return project.name || basename(repository);
}

export async function chooseCodingRepository(frame, repository) {
  holdDiagnosticSecret(repository);
  const page = frame.page();
  const label = await registeredRepositoryName(page, repository);
  const windowId = await frame.evaluate((element) =>
    element
      .closest('[data-window-id][aria-roledescription="window"]')
      ?.getAttribute("data-window-id"),
  );
  check(windowId, "repo-picker-workbench-window");
  await activateWindow(page.locator(`[data-window-id=${JSON.stringify(windowId)}]`));
  const repo = frame.getByRole("combobox", { name: "Choose coding repository", exact: true });
  await expect(repo).toBeEnabled();
  await repo.click();
  await expect(repo).toHaveAttribute("aria-expanded", "true");
  const id = await repo.getAttribute("aria-controls");
  check(id, "repo-picker-menu-id");
  const menu = page.getByRole("listbox").and(page.locator(`[id=${JSON.stringify(id)}]`));
  const match = menu
    .getByRole("option")
    .filter({ has: page.getByText(label, { exact: true }) })
    .filter({ has: page.getByText(repository, { exact: true }) });
  await expect(match).toBeVisible();
  await match.click();
  await expect(repo).toHaveAttribute("aria-expanded", "false");
  await expect(repo).toContainText(label);
}

async function chooseSupervised(page) {
  const settings = page.getByRole("region", { name: /^Settings/u });
  await settings.getByRole("button", { name: "Security", exact: true }).click();
  const selected = settings.getByRole("radio", { name: "Supervised workspace", exact: true });
  const [saved] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        response.url().endsWith("/api/memory/autonomy-policy"),
    ),
    selected.click(),
  ]);
  check(saved.ok(), "repo-mode-choice");
  await expect(selected).toBeChecked();
  await clickWindowChromeButton(settings, "Close Settings window");
}

function matchesRepositoryRequest(request, scope, path, method) {
  const header = request.headers()[WORKBENCH_SLOT_HEADER];
  const slot = header === undefined ? 0 : parseWorkbenchSlot(header);
  return (
    slot === scope.slot && request.method() === method && request.url() === scope.baseURL + path
  );
}

export function matchesRepositoryStart(request, scope) {
  return matchesRepositoryRequest(request, scope, startPath, "POST");
}

function repositoryActiveBinding(payload, scope) {
  const active = payload?.active;
  if (active === null) return { state: "none" };
  const instance = active?.instance;
  if (
    typeof instance?.repositoryRoot !== "string" ||
    typeof instance.workspaceId !== "string" ||
    active.binding?.workspaceId !== instance.workspaceId
  )
    return { state: "invalid" };
  const locations = scope.location === "local" ? ["local"] : ["worktree", undefined];
  return {
    state: "attached",
    repositoryMatches: instance.repositoryRoot === scope.repository,
    locationMatches: locations.includes(instance.executionLocation),
    healthy: instance.health === "healthy",
  };
}

async function observeRepositoryBinding(response, status, scope) {
  try {
    const binding = repositoryActiveBinding(await response.json(), scope);
    if (status.bindingResponse === response)
      status.binding = { status: response.status(), ...binding };
  } catch {
    if (status.bindingResponse === response)
      status.binding = { status: response.status(), state: "invalid" };
  }
}

function observeRepositoryStart(page, scope) {
  const status = { control: null, binding: { state: "unseen" } };
  const onRequest = (request) => {
    if (status.armed && !status.request && matchesRepositoryStart(request, scope))
      status.request = request;
  };
  const onResponse = (response) => {
    const request = response.request();
    if (request === status.request) status.response = response;
    if (!matchesRepositoryRequest(request, scope, activeWorkspacePath, "GET")) return;
    status.bindingResponse = response;
    status.binding = { status: response.status(), state: response.ok() ? "reading" : "refused" };
    if (response.ok()) void observeRepositoryBinding(response, status, scope);
  };
  const onFinished = (request) => {
    if (request === status.request) status.finished = true;
  };
  const onFailed = (request) => {
    if (request === status.request) status.failed = true;
  };
  const listeners = [
    ["request", onRequest],
    ["response", onResponse],
    ["requestfinished", onFinished],
    ["requestfailed", onFailed],
  ];
  for (const [event, listener] of listeners) page.on(event, listener);
  return {
    status,
    close: () => {
      for (const [event, listener] of listeners) page.off(event, listener);
    },
  };
}

const checkoutNoticeCodes = {
  "Preparing the selected checkout…": "preparing",
  "The selected checkout could not be opened. Choose a branch in Git, then try again.":
    "checkout-error",
  "Reconnect this repository in Git, then choose Retry.": "unbound",
  "The workspace is read-only while a Coding run starts.": "run-starting",
  "The workspace is read-only while another Coding operation uses it.": "slot-held",
  "The workspace is read-only while Undo is available for a Coding run.": "retained-undo",
};

function readRepositoryStartControl(button, noticeCodes) {
  const workbench = button.closest("section[data-state]");
  const notices = workbench?.querySelectorAll('output, [role="alert"]') ?? [];
  const checkout = Array.from(notices)
    .filter((notice) => notice.checkVisibility({ visibilityProperty: true }))
    .map(
      (notice) =>
        Object.hasOwn(noticeCodes, notice.textContent.trim()) &&
        noticeCodes[notice.textContent.trim()],
    )
    .find(Boolean);
  return {
    enabled: !button.disabled && button.getAttribute("aria-disabled") === "false",
    checkout: checkout || null,
  };
}

function startWaitRemaining(end) {
  const remaining = Math.floor(end - performance.now());
  check(remaining > 0, "repo-start-deadline");
  return remaining;
}

function repositoryStartEvidence(status, scope) {
  return {
    slot: scope.slot,
    location: scope.location,
    control: status.control,
    clicked: status.clicked === true,
    dispatched: status.request !== undefined,
    responseStatus: status.response?.status() ?? null,
    finished: status.finished === true,
    requestFailed: status.failed === true,
    activeBinding: status.binding,
  };
}

async function observeStartFromComposer(frame, scope, status) {
  const start = frame.getByRole("button", { name: "Start coding run", exact: true });
  const end = performance.now() + startWaitMs;
  let phase = "repo-start-ui-readiness";
  try {
    await expect
      .poll(
        async () => {
          status.control = await start.evaluate(readRepositoryStartControl, checkoutNoticeCodes, {
            timeout: startWaitRemaining(end),
          });
          return status.control.enabled;
        },
        { timeout: startWaitRemaining(end) },
      )
      .toBe(true);
    phase = "repo-start-click";
    status.armed = true;
    await start.click({ timeout: startWaitRemaining(end) });
    status.clicked = true;
    phase = "repo-start-undispatched";
    await expect
      .poll(() => Boolean(status.request), { timeout: startWaitRemaining(end) })
      .toBe(true);
    phase = "repo-start-reply-wait";
    await expect
      .poll(() => Boolean(status.finished || status.failed), { timeout: startWaitRemaining(end) })
      .toBe(true);
  } catch {
    check(false, phase, {
      cause: new Error(JSON.stringify(repositoryStartEvidence(status, scope))),
    });
  }
}

function matchesRepositoryIntent(request, task, repository) {
  try {
    const intent = request.postDataJSON();
    return intent?.taskIntent === task && intent.expectedWorkspace?.root === repository;
  } catch {
    return false;
  }
}

async function startMarker(frame, marker, scope, status) {
  const page = frame.page();
  const task =
    "Replace the contents of marker.txt with exactly " +
    marker +
    " followed by a newline. Do not edit any other file or commit the change.";
  holdDiagnosticSecret(task);
  await frame.getByLabel("Task instructions", { exact: true }).fill(task);
  await observeStartFromComposer(frame, scope, status);
  const { response: start } = status;
  const details = { cause: new Error(JSON.stringify(repositoryStartEvidence(status, scope))) };
  check(status.finished && !status.failed && start, "repo-start-transport-failed", details);
  check(start.ok(), "repo-start-refused", details);
  check(
    matchesRepositoryIntent(status.request, task, scope.repository),
    "repo-start-intent",
    details,
  );
  const started = await start.json().catch(() => undefined);
  const runId = started?.runId ?? started?.snapshot?.runId;
  check(typeof runId === "string" && runId.length > 0, "repo-run-id", details);
  await Promise.all([
    expect
      .poll(
        async () => {
          const response = await page.request.get(startPath + "/" + encodeURIComponent(runId));
          check(response.ok(), "repo-run-read");
          const body = await response.json();
          return (body.snapshot ?? body).state;
        },
        { timeout: 120000 },
      )
      .toBe("succeeded"),
    expect(frame).toHaveAttribute("data-state", "succeeded", { timeout: 120000 }),
  ]);
}

function markerAt(root) {
  const file = join(root, "marker.txt");
  const stat = lstatSync(file);
  check(stat.isFile() && stat.size <= 1024, "repo-marker-fixture-shape");
  return readFileSync(file, "utf8");
}

export function assertMarker(working, base, peer, marker, location) {
  check(working.replaceAll("\r\n", "\n") === marker + "\n", "repo-marker-location");
  check(peer === source, "repo-peer-changed");
  check(base === (location === "local" ? working : source), "repo-base-changed");
}

function worktreePaths(repository, home) {
  const paths = git(repository, ["worktree", "list", "--porcelain"], home)
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => realpathSync(line.slice(9)));
  return paths.sort();
}

function insideFixture(path, scratch) {
  const member = relative(realpathSync(scratch), path);
  check(
    member && member !== ".." && !member.startsWith(".." + sep) && !isAbsolute(member),
    "repo-worktree-outside-fixture",
  );
}

function peerState(peer, home) {
  const worktrees = worktreePaths(peer, home).map((path) => {
    insideFixture(path, join(home, ".."));
    return {
      path,
      head: git(path, ["rev-parse", "HEAD"], home),
      status: git(path, ["status", "--porcelain", "-z", "--untracked-files=all"], home),
      markerSha256: sha256(markerAt(path)),
    };
  });
  return {
    worktrees,
    refs: git(peer, ["for-each-ref", "--format=%(refname) %(objectname)"], home),
  };
}

export function assertUnchangedPeer(before, after) {
  check(isDeepStrictEqual(before, after), "repo-peer-changed");
}

async function rejectUnchangedPeer(before, after) {
  const [first, ...others] = after.worktrees;
  for (const change of [
    { status: first.status + "?? other.txt\0" },
    { markerSha256: "f".repeat(64) },
  ])
    await mustReject("repo-peer-changed", () =>
      assertUnchangedPeer(before, { ...after, worktrees: [{ ...first, ...change }, ...others] }),
    );
}

function locate(repository, location, home) {
  const paths = worktreePaths(repository, home);
  if (location === "local") return repository;
  const other = paths.filter((path) => path !== repository);
  check(other.length === 1, "repo-worktree-count");
  insideFixture(other[0], join(home, ".."));
  return other[0];
}

async function selectAndStartRepository(frame, scope, locations, peer, home, marker) {
  const { status, close } = observeRepositoryStart(frame.page(), scope);
  try {
    await chooseWorkbenchLocation(frame, scope, locations);
    const before = peerState(peer, home);
    await startMarker(frame, marker, scope, status);
    return before;
  } finally {
    close();
  }
}

async function exercise({ page, baseURL }, repo, peer, location, locations, home) {
  const frame = await openRepositoryWorkbench(page);
  const id = await frame.evaluate((content) =>
    content.closest("[data-window-id]")?.getAttribute("data-window-id"),
  );
  const slot =
    id === codingWorkbenchWindowId(0) ? 0 : parseWorkbenchSlot(id?.slice("coding-slot-".length));
  check(slot !== undefined && id === codingWorkbenchWindowId(slot), "repo-window-id");
  const marker = "LAB" + randomBytes(5).toString("hex");
  const scope = { baseURL, slot, location, repository: repo };
  const before = await selectAndStartRepository(frame, scope, locations, peer, home, marker);
  const workspace = locate(repo, location, home);
  const working = markerAt(workspace);
  const base = markerAt(repo);
  const untouched = markerAt(peer);
  assertMarker(working, base, untouched, marker, location);
  const after = peerState(peer, home);
  assertUnchangedPeer(before, after);
  check(
    git(workspace, ["status", "--porcelain", "-z", "--untracked-files=all"], home) ===
      " M marker.txt\0",
    "repo-unexpected-workspace-effects",
  );
  await mustReject("repo-marker-location", () =>
    assertMarker(untouched, base, working, marker, location),
  );
  await rejectUnchangedPeer(before, after);
  return { id, path: repo };
}

function origins(stateDir) {
  return logRows(stateDir).filter(
    (row) =>
      row.op === "client.coding-workbench.interaction" && row.interaction === "repository-resolved",
  );
}

export function assertRepositoryOrigins(rows, paths) {
  check(
    rows.length === 6 && [1, 3, 4, 5].every((index) => rows[index].repositorySource === "window"),
    "repo-origin-count",
  );
  check(
    new Set(rows.map((row) => row.correlationId)).size === rows.length &&
      rows.every(
        (row) =>
          row.correlationId &&
          row.level === "info" &&
          row.loss === "none" &&
          row.completeness === "complete" &&
          ["window", "shell", "none"].includes(row.repositorySource),
      ),
    "repo-origin-evidence",
  );
  const projection = JSON.stringify(rows);
  check(
    paths.every((path) => !projection.includes(JSON.stringify(path).slice(1, -1))),
    "repo-origin-disclosure",
  );
}

function assertRestoredRepositories(observed, expected) {
  check(isDeepStrictEqual(observed, expected), "repo-restored-selection");
}

async function waitSavedRepositories(page, windows, excluded = []) {
  await expect
    .poll(async () => {
      const response = await page.request.get("/api/workspace/state");
      if (!response.ok()) return false;
      const { workspace } = await response.json();
      const saved = new Map(workspace.windows.map(({ id, cfg }) => [id, cfg?.repositoryPath]));
      return (
        windows.every(({ id, path }) => saved.get(id) === path) &&
        excluded.every((id) => !saved.has(id))
      );
    })
    .toBe(true);
}

async function restoreRepositories(page, windows) {
  await waitSavedRepositories(page, windows);
  await page.reload();
  const combos = page.getByRole("combobox", { name: "Choose coding repository", exact: true });
  await expect(combos).toHaveCount(windows.length);
  const expected = windows.map(({ path }) => basename(path));
  const observed = await Promise.all(
    windows.map(async ({ id }, index) => {
      const combo = combos.and(page.locator(`[data-window-id=${JSON.stringify(id)}] *`));
      await expect(combo).toHaveText(expected[index]);
      return (await combo.innerText()).trim();
    }),
  );
  assertRestoredRepositories(observed, expected);
  if (windows.length === 2)
    await mustReject("repo-restored-selection", () =>
      assertRestoredRepositories([...observed].reverse(), expected),
    );
}

async function closePersistedRepositoryWindow(page, first, second) {
  const frame = page.locator(`[data-window-id=${JSON.stringify(first.id)}]`);
  await clickWindowChromeButton(frame, "Close Coding Workbench window");
  await expect(frame).toHaveCount(0);
  await waitSavedRepositories(page, [second], [first.id]);
}

export async function verifyRepositoryOrigins(page, stateDir, start, windows) {
  const [first, second] = windows;
  await expect.poll(() => origins(stateDir).length).toBe(start + 3);
  await restoreRepositories(page, windows);
  await expect.poll(() => origins(stateDir).length).toBe(start + 5);
  await closePersistedRepositoryWindow(page, first, second);
  await restoreRepositories(page, [second]);
  await expect.poll(() => origins(stateDir).length).toBe(start + 6);
  const paths = windows.map(({ path }) => path);
  const rows = origins(stateDir).slice(start);
  assertRepositoryOrigins(rows, paths);
  await rejectMissingOrigin(rows, paths);
}

export async function rejectMissingOrigin(rows, paths) {
  await mustReject("repo-origin-count", () => assertRepositoryOrigins(rows.slice(1), paths));
  const reassigned = rows.map((row, index) =>
    index === 1 ? { ...row, repositorySource: "shell" } : row,
  );
  await mustReject("repo-origin-count", () => assertRepositoryOrigins(reassigned, paths));
}

async function prepareRepositoryPage(page) {
  await enableWorkspaceSync(page);
  await page.goto("/");
}

async function enableWorkspaceSync(page) {
  // Use the ordinary server synchronization path in a controlled Chromium profile.
  await page.addInitScript(() =>
    Object.defineProperty(globalThis.navigator, "webdriver", {
      configurable: true,
      get: () => false,
    }),
  );
}

async function observeRepositoryLocation(options, session, profile, stateDir) {
  const { page } = session;
  const home = join(options.root, "git-home");
  mkdirSync(home);
  const first = await registerCodingRepository(page, options.root, "release-first", home);
  const second = await registerCodingRepository(page, options.root, "release-second", home);
  await prepareRepositoryPage(page);
  await assertTheme(page, options.theme);
  const configured = await page.request.get("/api/models");
  check(configured.ok(), "repo-model-profile-not-configured");
  check(
    (await configured.json()).models.some(({ id }) => id === profile.modelId),
    "repo-model-profile-not-configured",
  );
  const locations = await availableLocations(page);
  await activate(page, profile.modelId, options.artifact.productVersion);
  await chooseSupervised(page);
  const start = origins(stateDir).length;
  const firstWindow = await exercise(session, first, second, "worktree", locations, home);
  await expect.poll(() => origins(stateDir).length).toBe(start + 1);
  await restoreRepositories(page, [firstWindow]);
  await expect.poll(() => origins(stateDir).length).toBe(start + 2);
  const secondWindow = await exercise(
    session,
    second,
    first,
    locations.includes("local") ? "local" : "worktree",
    locations,
    home,
  );
  await verifyRepositoryOrigins(page, stateDir, start, [firstWindow, secondWindow]);
  return { status: "passed", negativeControl: "passed", modelSha256: profile.modelSha256 };
}

export async function repositoryLocation(options) {
  const profile = localProfile(options.configPath);
  const stateDir = join(options.root, "state");
  const session = await startInstalledDesktop({
    ...options,
    stateDir,
  });
  return withCaseCleanup(
    observeRepositoryLocation(options, session, profile, stateDir),
    session.stop,
  );
}

const correlationHeader = "x-keiko-correlation-id";
const diagnosticPath = "/api/diagnostics/client";
const originOperation = "client.coding-workbench.interaction";
const metadataModel = "cold-workbench-fixture";
const consoleEventFields = new Set([
  "ts",
  "schemaVersion",
  "registryVersion",
  "schemaDigest",
  "catalogDigest",
  "buildClass",
  "releaseClass",
  "platformClass",
  "productVersion",
  "compatibilityState",
  "writerCapability",
  "pid",
  "instanceId",
  "seq",
  "level",
  "category",
  "op",
  "correlationId",
  "completeness",
  "loss",
  "interaction",
  "repositorySource",
  "documentRef",
]);

function coldWindow(page, id) {
  const frame = page.locator(
    `[data-window-id=${JSON.stringify(id)}][aria-roledescription="window"]`,
  );
  return {
    frame,
    task: frame.getByLabel("Task instructions", { exact: true }),
    repository: frame.getByRole("combobox", { name: "Choose coding repository", exact: true }),
  };
}

function draftResponse(page, id, method, origin = new URL(page.url()).origin) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    const request = response.request();
    return (
      url.origin === origin &&
      url.pathname === "/api/coding-workbench/drafts/" + encodeURIComponent(id) &&
      request.method() === method &&
      request.resourceType() === "fetch" &&
      request.frame() === page.mainFrame()
    );
  });
}

function knownCorrelation(id) {
  return isActivityLogCorrelationId(id) && id !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID;
}

async function coldDraftReply(response) {
  const correlation = await response.headerValue(correlationHeader);
  const requestId = await response.request().headerValue(correlationHeader);
  check(
    response.status() === 200 &&
      knownCorrelation(correlation) &&
      (requestId === null || requestId === correlation),
    "workbench-cold-draft-response",
  );
  const { text, revision } = await response.json();
  check(
    typeof text === "string" && Number.isSafeInteger(revision) && revision > 0,
    "workbench-cold-draft-shape",
  );
  return { text, revision, correlation };
}

async function saveColdDraft(page, id, task, text, revision) {
  holdDiagnosticSecret(text);
  const [response] = await Promise.all([draftResponse(page, id, "PUT"), task.fill(text)]);
  const saved = await coldDraftReply(response);
  assertDraft({ text, revision }, saved);
  return saved;
}

async function workspaceState(page) {
  const result = await page.request.get("/api/workspace/state");
  check(result.ok(), "workbench-cold-workspace-read");
  const { workspace } = await result.json();
  check(/^[a-f0-9]{64}$/u.test(workspace.storageId), "workbench-cold-storage-id");
  return workspace;
}

async function assertInactiveGateway(page) {
  const response = await page.request.get("/api/models");
  check(response.ok(), "workbench-cold-model-catalog");
  const { models } = await response.json();
  check(
    Array.isArray(models) &&
      models.length === 1 &&
      models[0].id === metadataModel &&
      models[0].conversationReady !== true &&
      models[0].conversationCheckPending !== true,
    "workbench-cold-gateway-active",
  );
}

async function seedColdWindow(page, id, path, texts) {
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  const { frame, task } = coldWindow(page, id);
  await chooseCodingRepository(frame, path);
  await expect(task).toBeEditable();
  const saves = [];
  for (const [index, text] of texts.entries())
    saves.push(await saveColdDraft(page, id, task, text, index + 1));
  const draft = saves.at(-1);
  check(draft, "workbench-cold-draft-absent");
  return { window: { id, path, label: basename(path), draft }, saves };
}

async function seedColdWorkbench(page, root, theme) {
  const home = join(root, "git-home");
  mkdirSync(home, { mode: 0o700 });
  const first = await registerCodingRepository(page, root, "cold-repository-a", home);
  const second = await registerCodingRepository(page, root, "cold-repository-b", home);
  await prepareRepositoryPage(page);
  await assertTheme(page, theme);
  await assertInactiveGateway(page);
  const seeded = [
    await seedColdWindow(page, codingWorkbenchWindowId(0), first, ["Inventory fixture alpha"]),
    await seedColdWindow(page, codingWorkbenchWindowId(1), second, [
      "Inventory fixture initial",
      "Inventory fixture bravo",
    ]),
  ];
  const windows = seeded.map(({ window }) => window);
  await waitSavedRepositories(page, windows);
  const { storageId } = await workspaceState(page);
  return { storageId, windows, saves: seeded.flatMap(({ saves }) => saves) };
}

function diagnosticUpload(response, baseURL) {
  const url = new URL(response.url());
  const request = response.request();
  if (url.origin !== baseURL || url.pathname !== diagnosticPath || request.method() !== "POST")
    return undefined;
  return request.postDataJSON();
}

function observeOriginUploads(page, baseURL) {
  const uploads = [];
  let malformed = false;
  function observe(response) {
    try {
      const upload = diagnosticUpload(response, baseURL);
      if (upload?.codingWorkbenchInteraction?.interaction === "repository-resolved")
        uploads.push({ response, upload });
    } catch {
      malformed = true;
    }
  }
  page.on("response", observe);
  return {
    async read() {
      await expect.poll(() => uploads.length).toBe(2);
      check(!malformed, "workbench-cold-origin-payload");
      return Promise.all(uploads.map(readOriginUpload));
    },
    stop: () => page.off("response", observe),
  };
}

async function readOriginUpload({ response, upload }) {
  const correlation = await response.headerValue(correlationHeader);
  const requestId = await response.request().headerValue(correlationHeader);
  const { documentRef, codingWorkbenchInteraction } = upload;
  check(
    response.status() === 204 &&
      knownCorrelation(correlation) &&
      knownCorrelation(documentRef) &&
      correlation === requestId &&
      isDeepStrictEqual(codingWorkbenchInteraction, {
        interaction: "repository-resolved",
        repositorySource: "window",
      }),
    "workbench-cold-origin-response",
  );
  return { correlation, documentRef };
}

async function readColdWindow(page, workspace, target, response) {
  const draft = await coldDraftReply(response);
  const { repository, task } = coldWindow(page, target.id);
  await expect(repository).toBeVisible();
  await expect(task).toBeVisible();
  await expect(task).toHaveValue(draft.text);
  const row = workspace.windows.find(({ id }) => id === target.id);
  return {
    id: target.id,
    path: row?.cfg?.repositoryPath,
    label: (await repository.innerText()).trim(),
    draft,
  };
}

async function coldMountCounts(page, windows) {
  return Promise.all(
    windows.map(async ({ id }) => {
      const { frame, task } = coldWindow(page, id);
      return { frames: await frame.count(), composers: await task.count() };
    }),
  );
}

async function readColdBrowserMount(page, origin, windows) {
  const statuses = windows.map(() => null);
  const reads = windows.map(async ({ id }, index) => {
    const response = await draftResponse(page, id, "GET", origin);
    statuses[index] = response.status();
    return response;
  });
  try {
    const [responses] = await Promise.all([Promise.all(reads), page.goto("/")]);
    return responses;
  } catch (error) {
    const mounts = await coldMountCounts(page, windows).catch(() => null);
    check(false, "workbench-cold-browser-read", {
      cause: new Error(JSON.stringify({ statuses, mounts }), { cause: error }),
    });
  }
}

async function observeColdMount(desktop, page, theme, expected) {
  const tracker = observeOriginUploads(page, desktop.baseURL);
  try {
    await enableWorkspaceSync(page);
    const responses = await readColdBrowserMount(page, desktop.baseURL, expected.windows);
    await assertTheme(page, theme);
    await assertInactiveGateway(page);
    await expect(
      page.getByRole("combobox", { name: "Choose coding repository", exact: true }),
    ).toHaveCount(2);
    await waitSavedRepositories(page, expected.windows);
    const workspace = await workspaceState(page);
    const windows = await Promise.all(
      expected.windows.map((target, i) => readColdWindow(page, workspace, target, responses[i])),
    );
    return { storageId: workspace.storageId, windows, uploads: await tracker.read() };
  } finally {
    tracker.stop();
  }
}

async function waitColdBrowserLayout(page, { storageId, windows }) {
  const layout = windows.map(({ id, path }) => ({ id, path }));
  await expect
    .poll(() =>
      page.evaluate(
        ({ storageId, layout }) => {
          const value = globalThis.localStorage.getItem("keiko.workspace.v4:" + storageId);
          try {
            const saved = JSON.parse(value ?? "[]");
            return (
              Array.isArray(saved) &&
              layout.every(({ id, path }) =>
                saved.some((entry) => entry?.id === id && entry.cfg?.repositoryPath === path),
              )
            );
          } catch {
            return false;
          }
        },
        { storageId, layout },
      ),
    )
    .toBe(true);
}

export function assertColdWorkspaceRestart(storageId, workspace) {
  check(workspace.storageId === storageId, "workbench-cold-store");
  check(
    workspace.revision === 0 &&
      workspace.windows.length === 0 &&
      workspace.connections.length === 0,
    "workbench-cold-cache-not-empty",
  );
}

async function freshWorkbenchPage(desktop, previousPage, artifact, expected) {
  // ADR-0027 keeps the layout in this isolated browser profile, not in the BFF revision cache.
  await waitColdBrowserLayout(previousPage, expected);
  const context = previousPage.context();
  check(context === desktop.context, "workbench-cold-browser-profile");
  await previousPage.close();
  check(previousPage.isClosed() && context.pages().length === 0, "workbench-cold-previous-tab");
  await context.clearCookies();
  const page = await context.newPage();
  check(
    page.url() === "about:blank" && (await context.cookies(desktop.baseURL)).length === 0,
    "workbench-cold-previous-session",
  );
  await desktop.restart({ artifact, page });
  assertColdWorkspaceRestart(expected.storageId, await workspaceState(page));
  return page;
}

export function assertColdWorkbenchRestore(expected, observed) {
  check(observed.storageId === expected.storageId, "workbench-cold-store");
  check(
    expected.windows.length === 2 && observed.windows.length === 2,
    "workbench-cold-window-count",
  );
  for (const [index, saved] of expected.windows.entries()) {
    const seen = observed.windows[index];
    check(seen?.id === saved.id, "workbench-cold-window-id");
    assertDraft(saved.draft, seen.draft);
    check(seen.path === saved.path && seen.label === saved.label, "workbench-cold-repository");
  }
}

export async function proveColdWorkbenchRestore(desktop, options, expected) {
  const { artifact, theme } = options;
  const page = await freshWorkbenchPage(desktop, desktop.page, artifact, expected);
  const observed = await observeColdMount(desktop, page, theme, expected);
  assertColdWorkbenchRestore(expected, observed);
  return { page, observed };
}

export async function rejectColdWorkbenchChanges(expected, changed, actual) {
  const [first, previous] = expected.windows;
  const [, updated] = changed.windows;
  await mustReject("wrong-draft-revision", () =>
    assertColdWorkbenchRestore(
      { ...expected, windows: [first, { ...updated, draft: previous.draft }] },
      actual,
    ),
  );
  await mustReject("workbench-cold-repository", () =>
    assertColdWorkbenchRestore(
      { ...expected, windows: [first, { ...previous, draft: updated.draft }] },
      actual,
    ),
  );
}

export async function rejectChangedColdWorkbenchRepository(desktop, options, page, expected) {
  const { artifact, theme } = options;
  const [first, second] = expected.windows;
  const { frame, task } = coldWindow(page, second.id);
  await chooseCodingRepository(frame, first.path);
  const saved = await saveColdDraft(
    page,
    second.id,
    task,
    "Inventory fixture changed second draft",
    second.draft.revision + 1,
  );
  const changed = {
    ...expected,
    windows: [first, { ...second, path: first.path, label: first.label, draft: saved }],
  };
  await waitSavedRepositories(page, changed.windows);
  const fresh = await freshWorkbenchPage(desktop, page, artifact, changed);
  const actual = await observeColdMount(desktop, fresh, theme, changed);
  assertColdWorkbenchRestore(changed, actual);
  await rejectColdWorkbenchChanges(expected, changed, actual);
  return { ...actual, saved };
}

function metadataResponse(path) {
  if (path === "/models" || path === "/v1/models") return { data: [{ id: metadataModel }] };
  if (["/model/info", "/v1/model/info", "/model_group/info", "/v1/model_group/info"].includes(path))
    return {
      data: [{ model_name: metadataModel, model_info: { mode: "chat", max_model_len: 8192 } }],
    };
}

async function coldMetadataFixture(root) {
  const requests = { metadata: 0, inference: 0 };
  const server = createServer((request, response) => {
    request.resume();
    const body = request.method === "GET" ? metadataResponse(request.url) : undefined;
    if (body === undefined) {
      requests.inference += 1;
      response.writeHead(503).end();
    } else {
      requests.metadata += 1;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    }
  });
  const stop = async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    const configPath = join(root, "cold-metadata.json");
    const baseUrl = "http://127.0.0.1:" + String(server.address().port) + "/v1";
    writeFileSync(
      configPath,
      JSON.stringify({
        providers: [{ modelId: metadataModel, baseUrl }],
        capabilities: [],
      }),
      { flag: "wx", mode: 0o600 },
    );
    const key = randomBytes(24).toString("hex");
    holdDiagnosticSecret(key);
    return {
      configPath,
      env: { KEIKO_MODEL_COLD_WORKBENCH_FIXTURE_API_KEY: key },
      requests,
      stop,
    };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), stop);
  }
}

function draftJournalInstance(draft, rows, action) {
  const entries = rows.filter(({ correlationId }) => correlationId === draft.correlation);
  const lifecycle = entries.filter(
    (row) =>
      row.op === "chat.draft.operation" &&
      row.surface === "coding-workbench" &&
      row.action === action,
  );
  const [started, completed] = lifecycle;
  check(
    lifecycle.length === 2 &&
      started.phase === "started" &&
      completed.phase === "completed" &&
      completed.httpStatus === 200 &&
      lifecycle.every((row) => row.loss === "none" && row.completeness === "complete") &&
      /^[a-f0-9]{8}$/u.test(completed.instanceId) &&
      started.instanceId === completed.instanceId,
    "workbench-cold-draft-journal",
  );
  return completed.instanceId;
}

function originJournal(upload, rows, instanceId) {
  const matching = rows.filter(({ correlationId }) => correlationId === upload.correlation);
  const [entry] = matching;
  check(
    matching.length === 1 &&
      entry.documentRef === upload.documentRef &&
      entry.instanceId === instanceId &&
      entry.level === "info" &&
      entry.category === "diagnostic" &&
      entry.repositorySource === "window" &&
      entry.loss === "none" &&
      entry.completeness === "complete" &&
      Object.keys(entry).every((key) => consoleEventFields.has(key)),
    "workbench-cold-origin-journal",
  );
}

function mountedOriginJournal(observed, rows, instanceId) {
  const [first, second] = observed.uploads;
  check(
    first.correlation !== second.correlation && first.documentRef === second.documentRef,
    "workbench-cold-origin-document",
  );
  const mounted = rows.filter(
    (entry) =>
      entry.op === originOperation &&
      entry.interaction === "repository-resolved" &&
      entry.documentRef === first.documentRef,
  );
  check(mounted.length === 2, "workbench-cold-origin-count");
  for (const upload of observed.uploads) originJournal(upload, mounted, instanceId);
  return first.documentRef;
}

export function assertColdDraftLogPrivate(rows, windows, saves) {
  const privateValues = [...windows.map(({ path }) => path), ...saves.map(({ text }) => text)];
  const projected = JSON.stringify(rows);
  check(
    privateValues.every((value) => !projected.includes(JSON.stringify(value).slice(1, -1))),
    "workbench-cold-log-disclosure",
  );
}

function verifyColdWorkbenchJournal({ original, restored, changed }, rows, requests) {
  const phases = [
    { drafts: original.saves, action: "save" },
    { drafts: restored.windows.map(({ draft }) => draft), action: "read" },
    { drafts: changed.windows.map(({ draft }) => draft), action: "read" },
  ];
  const names = phases.map(({ drafts, action }) => {
    const instances = drafts.map((draft) => draftJournalInstance(draft, rows, action));
    check(new Set(instances).size === 1, "workbench-cold-draft-instance");
    return instances[0];
  });
  check(new Set(names).size === 3, "workbench-cold-bff-reused");
  check(
    draftJournalInstance(changed.saved, rows, "save") === names[1],
    "workbench-cold-control-save-instance",
  );
  const restoredDocument = mountedOriginJournal(restored, rows, names[1]);
  const changedDocument = mountedOriginJournal(changed, rows, names[2]);
  check(restoredDocument !== changedDocument, "workbench-cold-document-reused");
  assertColdDraftLogPrivate(rows, original.windows, [...original.saves, changed.saved]);
  check(
    requests.inference === 0 && rows.every(({ op }) => op !== "chat.request.dispatch"),
    "workbench-cold-inference",
  );
}

async function exerciseColdWorkbench(options, desktop) {
  const { root, theme } = options;
  const original = await seedColdWorkbench(desktop.page, root, theme);
  const { page, observed: restored } = await proveColdWorkbenchRestore(desktop, options, original);
  const changed = await rejectChangedColdWorkbenchRepository(desktop, options, page, original);
  return { original, restored, changed };
}

async function withColdWorkbench(options, fixture, stateDir) {
  const desktop = await startInstalledDesktop({
    artifact: options.previousArtifact,
    stateDir,
    theme: options.theme,
    configPath: fixture.configPath,
    env: fixture.env,
  });
  return withCaseCleanup(exerciseColdWorkbench(options, desktop), desktop.stop);
}

export async function installedColdWorkbenchRestore(options) {
  const { artifact, previousArtifact, root } = options;
  check(
    previousArtifact &&
      previousArtifact.bin !== artifact.bin &&
      semver.lt(previousArtifact.productVersion, artifact.productVersion),
    "workbench-cold-artifact-pair",
  );
  const stateDir = join(root, "state");
  const fixture = await coldMetadataFixture(root);
  const observed = await withCaseCleanup(
    withColdWorkbench(options, fixture, stateDir),
    fixture.stop,
  );
  verifyColdWorkbenchJournal(observed, logRows(stateDir), fixture.requests);
  const { restored, changed } = observed;
  return {
    status: "passed",
    negativeControl: "passed",
    coldWorkbenchRestore: {
      previousVersion: previousArtifact.productVersion,
      currentVersion: artifact.productVersion,
      restoredWindows: restored.windows.length,
      draftReads: restored.windows.length + changed.windows.length,
      originReports: restored.uploads.length + changed.uploads.length,
      sameStore: true,
      changedRepositoryRejected: true,
      changedDraftRejected: true,
      metadataRequests: fixture.requests.metadata,
      inferenceRequests: fixture.requests.inference,
    },
  };
}

const consentRepository = "approval-reconnect-fixture";
const consentAwaiting = "coding-runtime.approval.waiting";
const consentDecided = "coding-runtime.approval.decided";
const consentPolicy = "coding-runtime.native-policy.decided";

function seedApprovalEdits({ repositories, root }) {
  const repository = repositories.get(consentRepository);
  check(repository, "workbench-approval-fixture");
  insideFixture(repository, root);
  const home = join(root, "git-home");
  const edits = [
    { path: "marker.txt", before: source, after: "The first decision was applied.\n" },
    {
      path: "approval-second.txt",
      before: "The second decision awaits review.\n",
      after: "The second decision was applied.\n",
    },
  ];
  const peer = edits[1];
  writeFileSync(join(repository, peer.path), peer.before, { flag: "wx", mode: 0o600 });
  git(repository, ["add", "--", peer.path], home);
  commitRepositoryFixture(repository, home, "Seed two approval targets");
  for (const { path, before, after } of edits) {
    for (const value of [path, before, after]) holdDiagnosticSecret(value);
  }
  return { repository, home, edits };
}

function approvalTurn(provider, fixtureAnswer, edits) {
  const turn = provider.turn();
  turn.task =
    "Propose the two disposable file edits in order and respect each approval decision. " +
    turn.marker;
  holdDiagnosticSecret(turn.task);
  turn.proposed = 0;
  turn.receipts = 0;
  const ids = edits.map((_, index) => "call_approval_" + turn.marker.replaceAll("-", "") + index);
  turn.respond = (response, body) => {
    const receipts = (body.messages ?? [])
      .filter(({ role, tool_call_id }) => role === "tool" && ids.includes(tool_call_id))
      .map(({ tool_call_id }) => tool_call_id);
    check(
      isDeepStrictEqual(receipts, ids.slice(0, receipts.length)),
      "workbench-approval-tool-receipts",
    );
    const index = receipts.length;
    turn.receipts = Math.max(turn.receipts, index);
    if (index === edits.length)
      return fixtureAnswer(response, body, { content: "Approval exercise complete." });
    if (!body.tools?.some(({ function: tool }) => tool?.name === "edit"))
      return fixtureAnswer(response, body, { content: "Approval exercise" });
    check(turn.proposed === index, "workbench-approval-repeated-tool");
    const { path, before: oldString, after: newString } = edits[index];
    turn.proposed++;
    return fixtureAnswer(response, body, {
      tool_calls: [
        {
          index: 0,
          id: ids[index],
          type: "function",
          function: { name: "edit", arguments: JSON.stringify({ path, oldString, newString }) },
        },
      ],
    });
  };
  return turn;
}

async function approvalWorkspace({ page, root }, repository) {
  let workspace;
  await expect
    .poll(async () => {
      const reply = await page.request.get(activeWorkspacePath);
      check(reply.ok(), "workbench-approval-workspace");
      const { active } = await reply.json();
      const { instance, binding } = active ?? {};
      if (
        instance?.repositoryRoot !== repository ||
        instance.lifecycleState !== "active" ||
        instance.health !== "healthy" ||
        typeof instance.workspaceId !== "string" ||
        binding?.workspaceId !== instance.workspaceId ||
        typeof instance.managedWorktreePath !== "string"
      )
        return false;
      workspace = { id: instance.workspaceId, root: realpathSync(instance.managedWorktreePath) };
      return true;
    })
    .toBe(true);
  insideFixture(workspace.root, root);
  holdDiagnosticSecret(workspace.root);
  return workspace;
}

function approvalFiles(worktree, edits) {
  return edits.map(({ path }) => {
    const file = join(worktree, path);
    const stat = lstatSync(file);
    check(stat.isFile() && stat.size <= 1024, "workbench-approval-fixture-file");
    return sha256(readFileSync(file));
  });
}

function observeApprovalTransport({ page, baseURL }) {
  const reviews = [];
  const decisions = [];
  const documents = new WeakMap();
  let document = 0;
  function record(response) {
    const generation = documents.get(response.request());
    if (generation !== undefined) reviews.push({ response, generation });
  }
  function observe(request) {
    const { origin, pathname } = new URL(request.url());
    if (origin !== baseURL || request.frame() !== page.mainFrame()) return;
    if (request.isNavigationRequest()) document++;
    const match =
      /^\/api\/coding-workbench\/runtime\/runs\/run-\d+\/(approval-review|approvals)$/u.exec(
        pathname,
      );
    if (match?.[1] === "approval-review" && request.method() === "GET")
      documents.set(request, document);
    if (match?.[1] === "approvals" && request.method() === "POST") decisions.push(request);
  }
  page.on("response", record);
  page.on("request", observe);
  return {
    reviews,
    decisions,
    get document() {
      return document;
    },
    close: () => {
      page.off("response", record);
      page.off("request", observe);
    },
  };
}

function liveApprovalRequest(live, workspaceId) {
  const requestId = live.pendingPermission?.requestId;
  check(
    live.state === "awaiting-approval" &&
      live.requestedMode === "governed-assist" &&
      live.effectiveMode === "governed-assist" &&
      live.workspaceId === workspaceId &&
      typeof requestId === "string" &&
      requestId.length > 0,
    "workbench-approval-live-request",
  );
  return requestId;
}

async function reviewResources(wire, path, requestId) {
  for (const { response, generation } of wire.reviews.toReversed()) {
    if (generation !== wire.document || !response.ok() || new URL(response.url()).pathname !== path)
      continue;
    const { session, pending } = await response.json();
    if (
      session === "active" &&
      pending?.requestId === requestId &&
      pending.nativeAction?.permission === "edit"
    )
      return pending.nativeAction.resources;
  }
  return [];
}

async function readApprovalWidget(trial, edit) {
  const { driver, frame, page, runId, wire, workspace } = trial;
  const card = frame.getByRole("region", { name: "File change", exact: true });
  await expect(card).toHaveCount(1);
  await expect(card.getByRole("button", { name: "Approve once", exact: true })).toBeEnabled();
  const live = await driver.fixtureRunSnapshot(page, runId);
  const requestId = liveApprovalRequest(live, workspace.id);
  const names = await reviewResources(
    wire,
    driver.fixtureRunPath(runId, "/approval-review"),
    requestId,
  );
  check(
    names.length === 1 && [edit.path, join(workspace.root, edit.path)].includes(names[0]),
    "workbench-approval-widget-target",
  );
  const listOptions = {
    name: "Requested command, paths, or addresses",
    exact: true,
  };
  const items = card.getByRole("list", listOptions).getByRole("listitem");
  await expect
    .poll(
      async () =>
        (await items.evaluateAll(
          (nodes, resource) => nodes.length === 1 && nodes[0].textContent === resource,
          names[0],
        )) && (await items.first().isVisible()),
      { message: "workbench-approval-widget-visible-resource" },
    )
    .toBe(true);
  const matchingResource = page.getByRole("list", listOptions).getByText(names[0], { exact: true });
  return {
    requestId,
    revision: live.revision,
    targetDigest: sha256(JSON.stringify(names)),
    card: card.filter({ has: matchingResource }),
  };
}

async function decideApprovalWidget({ page, baseURL, driver, runId, wire }, widget, decision) {
  const url = baseURL + driver.fixtureRunPath(runId, "/approvals");
  const before = wire.decisions.length;
  const label = decision === "approved" ? "Approve once" : "Deny";
  const [reply] = await Promise.all([
    page.waitForResponse(
      (response) => response.url() === url && response.request() === wire.decisions[before],
    ),
    widget.card.getByRole("button", { name: label, exact: true }).click(),
  ]);
  check(
    reply.ok() && wire.decisions.length === before + 1,
    "workbench-approval-decision-transport",
  );
  const { requestId, expectedRevision, decision: verdict } = reply.request().postDataJSON();
  check(
    requestId === widget.requestId &&
      verdict === decision &&
      Number.isSafeInteger(expectedRevision) &&
      expectedRevision >= widget.revision,
    "workbench-approval-decision-owner",
  );
  const body = await reply.json();
  check((body.snapshot ?? body).runId === runId, "workbench-approval-decision-run");
  const correlation = await reply.request().headerValue(correlationHeader);
  check(
    knownCorrelation(correlation) && (await reply.headerValue(correlationHeader)) === correlation,
    "workbench-approval-decision-correlation",
  );
  return {
    requestId,
    expectedRevision,
    decision,
    correlation,
    resourceDigest: widget.targetDigest,
  };
}

export function assertWorkbenchApprovalFile(edit, observed, allowed) {
  check(observed === sha256(allowed ? edit.after : edit.before), "workbench-approval-file-effect");
}

function verifiedApprovalFiles(worktree, edits, firstApproved) {
  const observed = approvalFiles(worktree, edits);
  assertWorkbenchApprovalFile(edits[0], observed[0], firstApproved);
  assertWorkbenchApprovalFile(edits[1], observed[1], false);
  return observed;
}

function completeConsentRow(row) {
  return row.completeness === "complete" && row.loss === "none";
}

function assertConsentDecision(start, end, decision, expected) {
  check(
    start.requestId === decision.requestId &&
      end.requestId === decision.requestId &&
      start.permissionKind === "workspace-write" &&
      start.actionClass === "workspace-write" &&
      start.revision <= decision.expectedRevision &&
      end.revision > decision.expectedRevision &&
      end.decision === decision.decision &&
      end.decision === expected &&
      [start, end].every(completeConsentRow),
    "workbench-approval-ledger",
  );
}

function assertConsentPolicy(rows, decision, instance, allowed) {
  const policy = rows.filter((row) => row.requestId === decision.requestId);
  check(
    policy.length === 1 &&
      policy[0].instanceId === instance &&
      completeConsentRow(policy[0]) &&
      policy[0].permission === "edit" &&
      policy[0].mode === "governed-assist" &&
      policy[0].effect === "ask" &&
      allowed.includes(policy[0].outcome) &&
      policy[0].resourceDigest === decision.resourceDigest,
    "workbench-approval-policy",
  );
}

export function assertWorkbenchApprovalLedger(runId, decisions, rows) {
  const waiting = rows.filter((row) => row.runId === runId && row.op === consentAwaiting);
  const settled = rows.filter((row) => row.runId === runId && row.op === consentDecided);
  check(waiting.length === 2 && settled.length === 2, "workbench-approval-count");
  check(
    decisions.length === 2 &&
      decisions[0].requestId !== decisions[1].requestId &&
      decisions[0].correlation !== decisions[1].correlation &&
      decisions[0].resourceDigest !== decisions[1].resourceDigest,
    "workbench-approval-identity",
  );
  const policy = rows.filter(
    (row) =>
      row.op === consentPolicy && decisions.some(({ requestId }) => requestId === row.requestId),
  );
  check(
    [...waiting, ...settled, ...policy].every((row) => row.correlationId === runId),
    "workbench-approval-run-correlation",
  );
  const instance = waiting[0].instanceId;
  check(
    /^[a-f0-9]{8}$/u.test(instance) &&
      [...waiting, ...settled].every((row) => row.instanceId === instance),
    "workbench-approval-reconnect-instance",
  );
  for (const [index, decision] of decisions.entries()) {
    const granted = index === 0;
    assertConsentDecision(
      waiting[index],
      settled[index],
      decision,
      granted ? "approved" : "denied",
    );
    assertConsentPolicy(policy, decision, instance, granted ? ["allowed", "approved"] : ["denied"]);
  }
}

async function reopenApprovalWidget(trial, fixture, before) {
  const { page, frame, wire } = trial;
  const id = await frame.evaluate((content) =>
    content.closest("[data-window-id]")?.getAttribute("data-window-id"),
  );
  check(id === codingWorkbenchWindowId(0), "workbench-approval-window");
  const { storageId } = await workspaceState(page);
  await waitColdBrowserLayout(page, { storageId, windows: [{ id, path: fixture.repository }] });
  const beforeDocument = wire.document;
  const reply = await page.reload();
  check(
    reply?.ok() &&
      new URL(reply.url()).origin === trial.baseURL &&
      wire.document === beforeDocument + 1,
    "workbench-approval-reconnect",
  );
  await assertTheme(page, trial.theme);
  const reopened = await readApprovalWidget(trial, fixture.edits[1]);
  check(
    reopened.requestId === before.requestId &&
      reopened.targetDigest === before.targetDigest &&
      reopened.revision >= before.revision &&
      (await frame.evaluate((content) =>
        content.closest("[data-window-id]")?.getAttribute("data-window-id"),
      )) === id,
    "workbench-approval-reconnect-owner",
  );
  check(
    isDeepStrictEqual(await approvalWorkspace(trial, fixture.repository), trial.workspace) &&
      (await workspaceState(page)).storageId === storageId,
    "workbench-approval-reconnect-workspace",
  );
  return reopened;
}

async function waitApprovalJournal(session, runId) {
  let rows;
  await expect
    .poll(() => {
      rows = logRows(session.stateDir);
      return rows.filter((row) => row.runId === runId && row.op === consentDecided).length;
    })
    .toBe(2);
  return rows;
}

export async function proveWorkbenchApprovalReconnect(session, driver, fixture, wire, theme) {
  const { page, baseURL } = session;
  const frame = await driver.openWorkbench(session, consentRepository);
  const workspace = await approvalWorkspace(session, fixture.repository);
  const worktree = workspace.root;
  const [first, second] = fixture.edits;
  verifiedApprovalFiles(worktree, fixture.edits, false);
  const head = git(worktree, ["rev-parse", "HEAD"], fixture.home);
  const turn = approvalTurn(session.provider, driver.fixtureAnswer, fixture.edits);
  const runId = await driver.startFixtureRun(frame, turn);
  const trial = { page, baseURL, frame, root: session.root, workspace, driver, wire, runId, theme };
  const one = await readApprovalWidget(trial, first);
  verifiedApprovalFiles(worktree, fixture.edits, false);
  const approved = await decideApprovalWidget(trial, one, "approved");
  const two = await readApprovalWidget(trial, second);
  check(
    two.requestId !== one.requestId && two.revision > one.revision,
    "workbench-approval-identity",
  );
  verifiedApprovalFiles(worktree, fixture.edits, true);
  const resumed = await reopenApprovalWidget(trial, fixture, two);
  verifiedApprovalFiles(worktree, fixture.edits, true);
  const denied = await decideApprovalWidget(trial, resumed, "denied");
  await expect.poll(() => turn.receipts).toBe(2);
  await expect(frame).toHaveAttribute("data-state", /^(succeeded|failed)$/u);
  check(turn.proposed === 2 && wire.decisions.length === 2, "workbench-approval-count");
  const afterDenial = verifiedApprovalFiles(worktree, fixture.edits, true);
  check(
    git(worktree, ["rev-parse", "HEAD"], fixture.home) === head &&
      git(worktree, ["status", "--porcelain", "-z", "--untracked-files=all"], fixture.home) ===
        " M marker.txt\0",
    "workbench-approval-scope",
  );
  const rows = await waitApprovalJournal(session, runId);
  const decisions = [approved, denied];
  assertWorkbenchApprovalLedger(runId, decisions, rows);
  return { runId, decisions, rows, approvedFile: afterDenial[0], approvedEdit: first };
}

export async function rejectWorkbenchApprovalReconnect({
  runId,
  decisions,
  rows,
  approvedFile,
  approvedEdit,
}) {
  await mustReject("workbench-approval-identity", () =>
    assertWorkbenchApprovalLedger(runId, [decisions[0], decisions[0]], rows),
  );
  await mustReject("workbench-approval-count", () =>
    assertWorkbenchApprovalLedger(runId, decisions, [
      ...rows,
      ...rows.filter(
        (row) => row.op === consentAwaiting && row.requestId === decisions[1].requestId,
      ),
    ]),
  );
  for (const op of [consentAwaiting, consentDecided, consentPolicy]) {
    const wrongCorrelation = rows.map((row) =>
      row.op === op && row.correlationId === runId && row.requestId === decisions[1].requestId
        ? { ...row, correlationId: ACTIVITY_LOG_UNKNOWN_CORRELATION_ID }
        : row,
    );
    await mustReject("workbench-approval-run-correlation", () =>
      assertWorkbenchApprovalLedger(runId, decisions, wrongCorrelation),
    );
  }
  await mustReject("workbench-approval-file-effect", () =>
    assertWorkbenchApprovalFile(approvedEdit, approvedFile, false),
  );
}

async function qualifyWorkbenchApprovalReconnect(session, driver, theme) {
  const fixture = seedApprovalEdits(session);
  const wire = observeApprovalTransport(session);
  const proof = await withCaseCleanup(
    proveWorkbenchApprovalReconnect(session, driver, fixture, wire, theme),
    wire.close,
  );
  await rejectWorkbenchApprovalReconnect(proof);
  return {
    status: "passed",
    negativeControl: "passed",
    approvalReconnect: {
      decisions: 2,
      approved: 1,
      denied: 1,
      changedFiles: 1,
      reconnected: true,
    },
  };
}

export async function installedWorkbenchApprovalReconnect(options) {
  const driver = await import("./chaos.mjs");
  const session = await driver.openInstalledWorkbenchSession(options, [consentRepository]);
  return withCaseCleanup(
    qualifyWorkbenchApprovalReconnect(session, driver, options.theme),
    session.close,
  );
}

/** Opens the information panel from either header: its own button, or the entry in the task menu. */
export async function openWorkbenchInformation(frame) {
  const button = frame.getByRole("button", {
    name: "Open Coding Workbench information",
    exact: true,
  });
  const menu = frame.getByRole("button", { name: "Task actions", exact: true });
  await expect(button.or(menu)).toBeVisible();
  if (await menu.isVisible()) {
    await menu.click();
    await frame.getByRole("menuitem", { name: "Information", exact: true }).click();
  } else await button.click();
  const panel = frame.getByRole("dialog", { name: "Coding Workbench information", exact: true });
  await expect(panel).toBeVisible();
  return panel;
}

/** Reads the readiness facts from the run status, or from the information panel that holds them. */
export async function expectWorkbenchReadiness(frame, text) {
  const inFrame = frame.getByText("Readiness details", { exact: true });
  const menu = frame.getByRole("button", { name: "Task actions", exact: true });
  await expect(inFrame.or(menu).first()).toBeVisible();
  const panel = (await inFrame.isVisible()) ? null : await openWorkbenchInformation(frame);
  const owner = panel ?? frame;
  const facts = owner.getByTestId("coding-runtime-readiness");
  if (!(await facts.isVisible()))
    await owner.getByText("Readiness details", { exact: true }).click();
  await expect(facts).toBeVisible();
  if (text !== undefined) await expect(facts).toContainText(text);
  if (panel === null) return;
  await frame.page().keyboard.press("Escape");
  await expect(panel).toBeHidden();
}
