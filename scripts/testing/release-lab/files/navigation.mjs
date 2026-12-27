import { Buffer } from "node:buffer";
import { writeFileSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { URL, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ACTIVITY_LOG_UNKNOWN_CORRELATION_ID } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { expect } from "@playwright/test";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import {
  activateWindow,
  clickWindowChromeButton,
} from "../../../../tests/e2e/support/window-chrome.ts";
import { logRows } from "../chat/draft-evidence.mjs";
import { waitForChatTurn } from "../chat/turn-answer.mjs";
import { assertTheme, readLayout } from "../desktop/chat.mjs";
import { installedBin, startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import {
  check,
  failureCode,
  mustReject,
  parsePrivateLabConfig,
  settleCaseCleanup,
  withCaseCleanup,
} from "../desktop/proof.mjs";
import { mockBarrier, sendFixtureChatAnswer } from "../models/mock-barrier.mjs";
import {
  createCodingRepository,
  openWorkbenchInformation,
  registerCodingRepository,
} from "../workbench/repository.mjs";
import {
  prepareFilesWindows,
  replace,
  seedFilesLayout,
  sourceFixture,
  waitForCanonicalWatch,
} from "./fixture.mjs";
import {
  assertBodyFree,
  assertScope,
  assertDirectoryEvidence,
  filesNavigationStartId,
  observeChatTurns,
  trackFilesReadRoutes,
} from "./evidence.mjs";

const childDirectory = "docs/nested";
const staleName = childDirectory + "/original.ts";
const newName = "replacement.ts";
const correlationHeader = "x-keiko-correlation-id";

function folderPath(files) {
  return files.getByRole("textbox", {
    name: /^(?:Current folder path|Folder path — open any folder on this machine)$/u,
  });
}

function fileRow(files, name) {
  return files.locator('.tr-file[data-path="' + name + '"]');
}

async function open(fixture, path) {
  await fixture.files.locator('.tr-dir-enter[data-path="' + path + '"]').click();
}

async function current(fixture, root, kind, paths) {
  await expect(async () => assertScope(await fixture.scopes(), root, kind, paths)).toPass({
    timeout: 5000,
  });
}

async function preview(fixture, root, name) {
  const { files, pill, page } = fixture;
  await files.locator('.tr-file[data-path="' + name + '"]').click();
  const leaf = name.split("/").at(-1);
  const viewer = page.getByTestId("file-preview-viewer");
  await expect(viewer.getByRole("region", { name: "File preview: " + leaf })).toBeVisible();
  await expect(viewer.locator(".fpv-src").first()).toHaveText(
    "export const " + leaf.replace(/\.ts$/u, "") + " = true;",
  );
  await expect(pill).toContainText("File: " + leaf);
  await current(fixture, root, "files", [name]);
  await viewer.getByRole("button", { name: "Close preview", exact: true }).click();
}

export async function history(fixture) {
  const { first, files } = fixture;
  const path = folderPath(files);
  await expect(path).toHaveValue(first);
  await expect(files).toHaveAccessibleName(/original/u);
  await open(fixture, "docs");
  await expect(path).toHaveValue(join(first, "docs"));
  await current(fixture, first, "directory", ["docs"]);
  const directory = await fixture.scopes();
  await files.getByRole("button", { name: "Back to previous folder" }).click();
  await expect(path).toHaveValue(first);
  await current(fixture, first, "workspace-root", []);
  await mustReject("files-wrong-scope", () => assertScope(directory, first, "workspace-root", []));
  await files.getByRole("button", { name: "Forward to next folder" }).click();
  await expect(path).toHaveValue(join(first, "docs"));
  await preview(fixture, first, "docs/original.ts");
  await current(fixture, first, "directory", ["docs"]);
}

async function observeNativeChange(fixture) {
  const { first, files } = fixture;
  const name = "signal.ts";
  const response = await watchMutation(fixture, name, () =>
    writeFileSync(join(first, name), "export const changed = true;\n"),
  );
  check((await response.json()).root === first, "files-watch-root");
  await expect(fileRow(files, name)).toBeVisible();
}

export async function filesSelection({ root, artifact, theme }) {
  const desktop = await startInstalledDesktop({ stateDir: join(root, "state"), artifact, theme });
  return withCaseCleanup(
    (async () => {
      const fixture = await sourceFixture({ page: desktop.page, root, theme }, false);
      await observeNativeChange(fixture);
      await history(fixture);
      await observeMissingDirectory(fixture);
      return { status: "passed", negativeControl: "passed" };
    })(),
    () => desktop.stop(),
  );
}

async function deliverChild(page, pending) {
  const [delivered] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.headers()[correlationHeader] === pending.correlationId &&
        response.url() === pending.address,
    ),
    pending.release(),
  ]);
  check(delivered.ok(), "files-no-late-read");
}

async function assertCurrentTree({ files, second }) {
  check(
    (await folderPath(files).inputValue()) === second &&
      (await fileRow(files, newName).isVisible()) &&
      !(await fileRow(files, staleName).isVisible()),
    "files-stale-tree",
  );
}

function observeStaleFile(files, name = staleName) {
  return files.evaluateHandle((frame, name) => {
    const selector = '.tr-file[data-path="' + name + '"]';
    const matches = (node) =>
      node instanceof globalThis.Element &&
      (node.matches(selector) || node.querySelector(selector) !== null);
    const state = { surfaced: frame.querySelector(selector) !== null };
    const consume = (records) => {
      state.surfaced ||= records.some((record) => Array.from(record.addedNodes).some(matches));
    };
    const observer = new globalThis.MutationObserver(consume);
    observer.observe(frame, { childList: true, subtree: true });
    return {
      stop() {
        consume(observer.takeRecords());
        observer.disconnect();
        return state.surfaced;
      },
    };
  }, name);
}

async function closeObservation(history) {
  return withCaseCleanup(
    (async () => history.evaluate((observation) => observation.stop()))(),
    () => history.dispose(),
  );
}

function assertNoStalePublication(surfaced) {
  check(!surfaced, "files-stale-publication");
}

export async function assertRetired(fixture, pending) {
  const { page, files, second } = fixture;
  const history = await observeStaleFile(files);
  let surfaced;
  await withCaseCleanup(
    (async () => {
      await deliverChild(page, pending);
      await expect(async () => assertCurrentTree(fixture)).toPass({ timeout: 5000 });
      await current(fixture, second, "workspace-root", []);
      await preview(fixture, second, newName);
    })(),
    async () => {
      surfaced = await closeObservation(history);
    },
  );
  assertNoStalePublication(surfaced);
}

async function visitCapturedChild(fixture, inspect) {
  const { page, first, alias } = fixture;
  await observeNativeChange(fixture);
  await open(fixture, "docs");
  await current(fixture, first, "directory", ["docs"]);
  const pending = await treeReadBarrier(
    page,
    (url) => url.pathname === "/api/files/tree" && url.searchParams.get("path") === childDirectory,
  );
  return withCaseCleanup(
    (async () => {
      await open(fixture, childDirectory);
      const child = await pending.capture();
      const requested = new URL(child.address).searchParams.get("root");
      check(requested && normalize(requested) === normalize(alias), "files-alias-not-requested");
      assertCanonicalListing(child.listing, first, staleName);
      return inspect(child);
    })(),
    pending.dispose,
  );
}

function watchedRootReply(response, requestedRoot) {
  const url = new URL(response.url());
  const root = url.searchParams.get("root");
  return (
    url.pathname === "/api/files/tree" &&
    !url.searchParams.get("path") &&
    root !== null &&
    normalize(root) === normalize(requestedRoot)
  );
}

async function assertNativeWatch({ page, first }) {
  const snapshot = await page.request.get("/api/editor/workspace-watch/snapshot", {
    params: { root: first },
  });
  check(snapshot.ok(), "files-watch-snapshot");
  const { health, nativeWatcherCount, subscriberCount } = await snapshot.json();
  check(health === "healthy" && nativeWatcherCount === 1, "files-watch-not-native");
  check(subscriberCount > 0, "files-watch-no-subscriber");
}

async function watchMutation(fixture, name, mutate) {
  const { page, requestedRoot } = fixture;
  await assertNativeWatch(fixture);
  const [response] = await Promise.all([
    page.waitForResponse(
      async (reply) =>
        watchedRootReply(reply, requestedRoot) &&
        reply.ok() &&
        (await reply.json()).entries.some((entry) => entry.path === name),
      { timeout: 5000 },
    ),
    Promise.resolve().then(mutate),
  ]);
  return response;
}

export async function replacement(fixture) {
  const { files, first, second } = fixture;
  return visitCapturedChild(fixture, async (child) => {
    const refreshed = await watchMutation(fixture, newName, () => {
      replace(fixture);
      writeFileSync(join(first, "another.ts"), "export const another = true;\n");
    });
    check((await refreshed.json()).root === second, "files-alias-stale");
    const replacementId = refreshed.headers()[correlationHeader];
    check(replacementId, "files-uncorrelated-root");
    await expect(fileRow(files, newName)).toBeVisible();
    await assertRetired(fixture, child);
    return { replacementId, retiredId: child.correlationId };
  });
}

export async function earlyChildControl(fixture) {
  const { page, files, first } = fixture;
  await visitCapturedChild(fixture, async (child) => {
    const history = await observeStaleFile(files);
    let surfaced;
    await withCaseCleanup(
      (async () => {
        await deliverChild(page, child);
        await expect(fileRow(files, staleName)).toBeVisible();
        await current(fixture, first, "directory", [childDirectory]);
      })(),
      async () => {
        surfaced = await closeObservation(history);
      },
    );
    await mustReject("files-stale-publication", () => assertNoStalePublication(surfaced));
    await mustReject("files-stale-tree", () => assertCurrentTree(fixture));
  });
}

async function inspectFilesAlias({ page, root, theme }, stateDir) {
  const fixture = await sourceFixture({ page, root, theme }, true);
  const observed = await replacement(fixture);
  const sensitive = [
    fixture.first,
    fixture.second,
    fixture.alias,
    "signal.ts",
    "another.ts",
    "original.ts",
    "replacement.ts",
    childDirectory,
    "export const original",
    "export const replacement",
    "export const changed",
    "export const another",
  ];
  await verifyReads(stateDir, sensitive, observed);
  await missingDecision(stateDir, sensitive);
  return { status: "passed", negativeControl: "passed" };
}

export async function filesAlias({ root, artifact, theme }) {
  const stateDir = join(root, "state");
  const desktop = await startInstalledDesktop({ stateDir, artifact, theme });
  return withCaseCleanup(inspectFilesAlias({ page: desktop.page, root, theme }, stateDir), () =>
    desktop.stop(),
  );
}

export async function verifyReads(stateDir, sensitive, ids) {
  await expect
    .poll(
      () =>
        logRows(stateDir).some(
          (row) =>
            row.correlationId === ids.retiredId &&
            row.decision === "request-superseded" &&
            row.mutationSurface === "files",
        ),
      {
        timeout: 5000,
      },
    )
    .toBe(true);
  const rows = logRows(stateDir);
  assertDirectoryEvidence(rows, sensitive);
  for (const [decision, id] of [
    ["root-replaced", ids.replacementId],
    ["request-superseded", ids.retiredId],
  ]) {
    check(
      rows.some((row) => row.decision === decision && row.correlationId === id),
      "files-unjoined-response",
    );
  }
  const exposed = rows.map((row) =>
    row.correlationId === ids.retiredId && row.decision === "request-superseded"
      ? { ...row, detail: childDirectory }
      : row,
  );
  await mustReject("files-content", () => assertDirectoryEvidence(exposed, sensitive));
}
export async function missingDecision(stateDir, sensitive) {
  const rows = logRows(stateDir).filter((row) => row.decision !== "request-superseded");
  await mustReject("files-no-decision", () => assertDirectoryEvidence(rows, sensitive));
}

function treeRead(url, roots, path = "") {
  return (
    url.pathname === "/api/files/tree" &&
    roots.some((root) => normalize(root) === normalize(url.searchParams.get("root") ?? "")) &&
    (url.searchParams.get("path") ?? "") === path
  );
}

async function observeMissingDirectory(fixture) {
  const { page, first, files } = fixture;
  const origin = new URL(page.url()).origin;
  const match = (url) => url.origin === origin && treeRead(url, [first], childDirectory);
  const release = Promise.withResolvers();
  let arrived = false;
  const pending = await trackFilesReadRoutes(page, match, async (_route, settle, wait) => {
    arrived = true;
    if (!(await wait(release.promise))) return;
    const send = () => settle((request) => request.continue());
    await send();
    await mustReject("files-read-route-double-settlement", send);
  });
  await withCaseCleanup(
    (async () => {
      const [response] = await Promise.all([
        page.waitForResponse((reply) => match(new URL(reply.url()))),
        (async () => {
          await open(fixture, childDirectory);
          await expect.poll(() => arrived).toBe(true);
          // Remove an ordinary fixture directory after the real UI has attempted its read.
          rmSync(join(first, childDirectory), { recursive: true });
          release.resolve();
        })(),
      ]);
      check(
        response.status() === 404 && (await response.json()).error?.code === "NOT_FOUND",
        "files-missing-directory-status",
      );
      check(response.headers()[correlationHeader], "files-missing-directory-identity");
      await expect(
        files.getByRole("alert").filter({ hasText: "The folder does not exist." }),
      ).toBeVisible();
      await expect(fileRow(files, staleName)).toHaveCount(0);
      await filesBack(files).click();
      await expect(folderPath(files)).toHaveValue(join(first, "docs"));
      await expect(fileRow(files, "docs/original.ts")).toBeVisible();
      await current(fixture, first, "directory", ["docs"]);
    })(),
    pending.dispose,
  );
}

async function capturedTreeRead(route, response, release) {
  check(response.ok(), "files-held-read-status");
  return {
    listing: await response.json(),
    address: route.request().url(),
    correlationId: response.headers()[correlationHeader],
    release,
  };
}

async function treeReadBarrier(page, match, holdFollowing = false) {
  const release = Promise.withResolvers();
  let captured;
  let calls = 0;
  const tracked = await trackFilesReadRoutes(page, match, async (route, settle, wait) => {
    if (++calls > 1) {
      if (holdFollowing) await wait();
      else await settle((request) => request.continue());
      return;
    }
    const response = await route.fetch();
    await withCaseCleanup(
      (async () => {
        captured = await capturedTreeRead(route, response, release.resolve);
        if (await wait(release.promise)) await settle((request) => request.fulfill({ response }));
      })(),
      () => response.dispose(),
    );
  });
  return {
    calls: () => calls,
    async capture() {
      await expect.poll(() => captured !== undefined || tracked.failed()).toBe(true);
      tracked.assertHealthy();
      check(captured.correlationId, "files-held-read-identity");
      return captured;
    },
    dispose: tracked.dispose,
  };
}

function rootReadBarrier(page, roots, holdFollowing = false) {
  return treeReadBarrier(page, (url) => treeRead(url, roots), holdFollowing);
}

export function assertCanonicalListing(listing, root, entry) {
  check(
    listing.root === root && listing.entries.some(({ path }) => path === entry),
    "files-canonical-listing",
  );
}

async function observeRetiredRead(stateDir, read) {
  await expect
    .poll(() =>
      logRows(stateDir).some(
        (row) =>
          row.correlationId === read.correlationId &&
          row.op === "client.files-scope.decision" &&
          row.decision === "request-superseded" &&
          row.loss === "none" &&
          row.completeness === "complete",
      ),
    )
    .toBe(true);
}

async function assertChildRoot(fixture) {
  const { page, files, alias, second } = fixture;
  await expect(folderPath(files)).toHaveValue(join(second, "docs"));
  await expect(fileRow(files, "docs/replacement.ts")).toBeVisible();
  await expect(files).toHaveAccessibleName("Files — " + second);
  const id = await files.getAttribute("data-window-id");
  const { storageKeys } = await workspaceStorageArgs(page, null);
  await expect
    .poll(async () => {
      const saved = (await readLayout(page, storageKeys.workspace)).find(
        ({ id: key }) => id === key,
      )?.cfg;
      return [saved?.root, saved?.resolvedRoot];
    })
    .toEqual([alias, second]);
}

async function observeCanonicalChild({ fixture, pending, stateDir, allowChild, child }) {
  const { page, first, second } = fixture;
  await fixture.open();
  const old = await pending.capture();
  assertCanonicalListing(old.listing, first, "original.ts");
  replace(fixture);
  allowChild.resolve();
  const { response, error } = await child;
  if (error !== undefined) throw error;
  check(response.ok(), "files-canonical-child-status");
  assertCanonicalListing(await response.json(), second, "docs/replacement.ts");
  await assertChildRoot(fixture);
  await deliverChild(page, old);
  await observeRetiredRead(stateDir, old);
  await assertChildRoot(fixture);
  await mustReject("files-canonical-listing", () =>
    assertCanonicalListing(old.listing, second, "docs/replacement.ts"),
  );
}

export async function canonicalBeforeRoot(fixture, pending, stateDir) {
  const { page, alias } = fixture;
  const match = (url) => treeRead(url, [alias], "docs");
  const allowChild = Promise.withResolvers();
  const childRoute = await trackFilesReadRoutes(page, match, async (_route, settle, wait) => {
    if (await wait(allowChild.promise)) await settle((request) => request.continue());
  });
  const child = page
    .waitForResponse((response) => match(new URL(response.url())))
    .then(
      (response) => ({ response }),
      (error) => ({ error }),
    );
  await withCaseCleanup(
    observeCanonicalChild({ fixture, pending, stateDir, allowChild, child }),
    childRoute.dispose,
  );
}

export function assertSharedReads(calls) {
  check(calls === 1, "files-duplicate-active-read");
}

async function shareStartupReads(fixture, pending) {
  await fixture.open();
  for (const frame of fixture.frames)
    await expect(frame.getByRole("tree")).toHaveAttribute("aria-busy", "true");
  const old = await pending.capture();
  await deliverChild(fixture.page, old);
  for (const frame of fixture.frames) await expect(fileRow(frame, "original.ts")).toBeVisible();
  assertSharedReads(pending.calls());
  await mustReject("files-duplicate-active-read", () => assertSharedReads(pending.calls() + 1));
}

async function retireUnmountedRead(fixture, pending, stateDir) {
  const { page, files, first } = fixture;
  await fixture.open();
  const read = await pending.capture();
  assertCanonicalListing(read.listing, first, "original.ts");
  await clickWindowChromeButton(files, "Close Files window");
  await expect(files).toHaveCount(0);
  await deliverChild(page, read);
  await observeRetiredRead(stateDir, read);
  await expect(files).toHaveCount(0);
  await expect(page.locator('.tr-file[data-path="original.ts"]')).toHaveCount(0);
}

function assertReturnedReadIdentity(expected, observed) {
  check(expected && expected === observed, "files-return-navigation-identity");
}

async function observeReturnedRoot({ page, files, first }, retiredId) {
  const navigation = page
    .waitForRequest((request) => filesNavigationStartId(request) !== undefined)
    .then(filesNavigationStartId);
  const [response, id] = await Promise.all([
    page.waitForResponse(
      async (reply) =>
        treeRead(new URL(reply.url()), [first]) &&
        reply.request().method() === "GET" &&
        reply.headers()[correlationHeader] === (await navigation),
    ),
    navigation,
    files.getByRole("button", { name: "Return to project folder", exact: true }).click(),
  ]);
  assertReturnedReadIdentity(id, response.headers()[correlationHeader]);
  await mustReject("files-return-navigation-identity", () =>
    assertReturnedReadIdentity(id, retiredId),
  );
  check(response.ok(), "files-return-navigation-read-status");
  const listing = await response.json();
  assertCanonicalListing(listing, first, "fresh.ts");
  check(
    !listing.entries.some(({ path }) => path === "original.ts"),
    "files-current-listing-has-retired-row",
  );
  return id;
}

async function requireFreshRootRow({ files, first }, stateDir, correlationId) {
  try {
    await expect(fileRow(files, "fresh.ts")).toBeVisible();
  } catch {
    const records = logRows(stateDir).filter((row) => row.correlationId === correlationId);
    const facts = {
      rootSelected: (await folderPath(files).inputValue()) === first,
      navigationSettled: records.some(
        (row) => row.op === "client.stage.settled" && row.stage === "files-directory-navigation",
      ),
      navigationSuperseded: records.some(
        (row) =>
          row.op === "client.files-scope.decision" &&
          row.decision === "request-superseded" &&
          row.mutationSurface === "files" &&
          row.completeness === "complete" &&
          row.loss === "none",
      ),
      previousRowVisible: await fileRow(files, "original.ts").isVisible(),
    };
    check(
      false,
      facts.navigationSuperseded ? "files-return-read-superseded" : "files-fresh-row-missing",
      {
        cause: new Error(JSON.stringify(facts)),
      },
    );
  }
}

async function retireSameRootRead(fixture, stateDir) {
  const { page, files, first } = fixture;
  await Promise.all([waitForCanonicalWatch(page, first), fixture.open()]);
  await expect(fileRow(files, "original.ts")).toBeVisible();
  await assertNativeWatch(fixture);
  const pending = await rootReadBarrier(page, [first]);
  await withCaseCleanup(
    (async () => {
      writeFileSync(join(first, "before.ts"), "export const before = true;\n");
      const old = await pending.capture();
      assertCanonicalListing(old.listing, first, "original.ts");
      await open(fixture, "docs");
      await expect(folderPath(files)).toHaveValue(join(first, "docs"));
      await expect(fileRow(files, "docs/original.ts")).toBeVisible();
      rmSync(join(first, "original.ts"));
      writeFileSync(join(first, "fresh.ts"), "export const fresh = true;\n");
      const returnedId = await observeReturnedRoot(fixture, old.correlationId);
      await requireFreshRootRow(fixture, stateDir, returnedId);
      await expect(fileRow(files, "original.ts")).toHaveCount(0);
      const trap = await observeStaleFile(files, "original.ts");
      await withCaseCleanup(
        (async () => {
          await deliverChild(page, old);
          await observeRetiredRead(stateDir, old);
          await expect(fileRow(files, "fresh.ts")).toBeVisible();
        })(),
        async () => {
          assertNoStalePublication(await closeObservation(trap));
        },
      );
    })(),
    () => pending.dispose(),
  );
}

async function exerciseCanonicalPath({ canonical, shared, windows, pending, stateDir }) {
  if (canonical) await canonicalBeforeRoot(windows, pending, stateDir);
  else if (shared) await shareStartupReads(windows, pending);
  else await retireUnmountedRead(windows, pending, stateDir);
}

async function inspectCanonicalVariant(fixture, page, stateDir, name) {
  const canonical = name === "child-first";
  const shared = name === "shared";
  const windows = await prepareFilesWindows(
    { ...fixture, page },
    {
      useAlias: canonical,
      directory: canonical ? "docs" : undefined,
      count: shared ? 2 : 1,
    },
  );
  if (name === "same-root") return await retireSameRootRead(windows, stateDir);
  const roots = canonical
    ? [windows.requestedRoot, windows.first, windows.second]
    : [windows.requestedRoot];
  const pending = await rootReadBarrier(page, roots, canonical || shared);
  await withCaseCleanup(
    exerciseCanonicalPath({ canonical, shared, windows, pending, stateDir }),
    pending.dispose,
  );
}

async function canonicalVariant(options, name) {
  const fixture = fixtureOptions(options, name);
  const stateDir = join(fixture.root, "state");
  const desktop = await startInstalledDesktop({ ...fixture, stateDir });
  return withCaseCleanup(inspectCanonicalVariant(fixture, desktop.page, stateDir, name), () =>
    desktop.stop(),
  );
}

export async function canonicalDirectory(options) {
  for (const name of ["child-first", "same-root", "shared", "unmounted"])
    await canonicalVariant(options, name);
  return { status: "passed", negativeControl: "passed" };
}

const historyLimit = 100;
const historyPaths = ["", "docs", "docs/nested"];
const backLabel = "Back to previous folder";
const forwardLabel = "Forward to next folder";

function historyPath(root, index) {
  return join(root, historyPaths[index % historyPaths.length]);
}

async function visitHistoryPath(fixture, index) {
  const { files, first } = fixture;
  const relative = historyPaths[index % historyPaths.length];
  if (relative) await open(fixture, relative);
  else await files.getByRole("button", { name: "Return to project folder", exact: true }).click();
  await expect(folderPath(files)).toHaveValue(join(first, relative));
}

async function moveHistory(fixture, from, to, label) {
  const { files, first } = fixture;
  const button = files.getByRole("button", { name: label, exact: true });
  const direction = Math.sign(to - from);
  let wasEnabled;
  for (let index = from; index !== to; index += direction) {
    await expect(button).toBeEnabled();
    wasEnabled = await button.isEnabled();
    await button.click();
    await expect(folderPath(files)).toHaveValue(historyPath(first, index + direction));
  }
  return { button, wasEnabled };
}

export function assertHistoryBoundary(enabled) {
  check(enabled === false, "files-history-exceeded-limit");
}

export async function boundedHistory(fixture) {
  const full = historyLimit - 1;
  for (let index = 1; index <= full; index++) await visitHistoryPath(fixture, index);
  const initial = await moveHistory(fixture, full, 0, backLabel);
  assertHistoryBoundary(await initial.button.isEnabled());
  const forward = await moveHistory(fixture, 0, full, forwardLabel);
  assertHistoryBoundary(await forward.button.isEnabled());
  await visitHistoryPath(fixture, historyLimit);
  const rolled = await moveHistory(fixture, historyLimit, 1, backLabel);
  assertHistoryBoundary(await rolled.button.isEnabled());
  await mustReject("files-history-exceeded-limit", () => assertHistoryBoundary(rolled.wasEnabled));
}

const windowFrame = (page, type) =>
  page.locator(
    'section[data-window-id][aria-roledescription="window"][aria-label^="' + type + '"]',
  );

export function assertFolderBinding(cfg, root) {
  check(
    cfg.root === root && cfg.rootBinding === "coding-repository",
    "files-explicit-root-binding",
  );
}

async function verifyFolderBinding(frame, type, root) {
  const page = frame.page();
  await expect(frame).toHaveAccessibleName(
    new RegExp("^" + RegExp.escape(type + " — " + root) + "(?: — selected)?$", "u"),
  );
  const id = await frame.getAttribute("data-window-id");
  const { storageKeys } = await workspaceStorageArgs(page, null);
  let cfg;
  await expect
    .poll(async () => {
      cfg = (await readLayout(page, storageKeys.workspace)).find(({ id: key }) => id === key)?.cfg;
      return [cfg?.root, cfg?.rootBinding];
    })
    .toEqual([root, "coding-repository"]);
  assertFolderBinding(cfg, root);
}

async function selectEditorFolder(page, root) {
  await page.getByRole("button", { name: "Editor", exact: true }).click();
  const editor = windowFrame(page, "Editor");
  const input = editor.getByRole("textbox", { name: "Project folder path", exact: true });
  await input.fill(root);
  const [response] = await Promise.all([
    page.waitForResponse(
      (reply) => reply.url().endsWith("/api/projects") && reply.request().method() === "POST",
    ),
    editor.getByRole("button", { name: "Open", exact: true }).click(),
  ]);
  const { project } = await response.json();
  check(
    response.ok() && project.path === root && project.workspaceAvailable,
    "files-editor-selection",
  );
  await verifyFolderBinding(editor, "Editor", root);
  await expect(editor.locator('[role="tab"][data-tab-file]')).toHaveCount(0);
  await clickWindowChromeButton(editor, "Close Editor window");
}

export async function selectFilesFolder(page, root, entry, prefilled) {
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New Files window", exact: true });
  const field = dialog.getByPlaceholder("Folder", { exact: true });
  await expect(field).toHaveValue(prefilled);
  await field.fill(root);
  const [response] = await Promise.all([
    page.waitForResponse((reply) => treeRead(new URL(reply.url()), [root])),
    dialog.getByRole("button", { name: "Open Files", exact: true }).click(),
  ]);
  const files = windowFrame(page, "Files");
  assertCanonicalListing(await response.json(), root, entry);
  await expect(fileRow(files, entry)).toBeVisible();
  await verifyFolderBinding(files, "Files", root);
  await mustReject("files-explicit-root-binding", () =>
    assertFolderBinding({ root: prefilled, rootBinding: "coding-repository" }, root),
  );
  return files;
}

async function changeExplicitFolder(files, root, entry) {
  const input = folderPath(files);
  await input.fill(root);
  const [response] = await Promise.all([
    files.page().waitForResponse((reply) => treeRead(new URL(reply.url()), [root])),
    input.press("Enter"),
  ]);
  assertCanonicalListing(await response.json(), root, entry);
  await expect(fileRow(files, entry)).toBeVisible();
  await verifyFolderBinding(files, "Files", root);
  return navigationCorrelation(response);
}

async function checkCrossRootHistory(files, initial, next) {
  const previousDirectory = await folderPath(files).inputValue();
  const selection = await changeExplicitFolder(files, next.folder, next.entry);
  await files.getByRole("button", { name: backLabel, exact: true }).click();
  await expect(folderPath(files)).toHaveValue(previousDirectory);
  await verifyFolderBinding(files, "Files", initial.folder);
  await files.getByRole("button", { name: forwardLabel, exact: true }).click();
  await expect(fileRow(files, next.entry)).toBeVisible();
  await verifyFolderBinding(files, "Files", next.folder);
  return selection;
}

function selectionFolder(root, name, useGit) {
  if (useGit) return { folder: createCodingRepository(root, name, root), entry: "marker.txt" };
  const folder = join(root, name);
  mkdirSync(folder);
  writeFileSync(join(folder, "plain.txt"), "Folder selection fixture\n");
  return { folder: realpathSync(folder), entry: "plain.txt" };
}

function assertNavigationPair(rows, stage, id) {
  const overlap = rows.filter((row) => row.stage === stage && row.correlationId === id);
  const started = overlap.find(({ op }) => op === "client.stage.started");
  const settled = overlap.find(({ op }) => op === "client.stage.settled");
  check(
    overlap.length === 2 &&
      started &&
      settled?.navigationOutcome === "applied" &&
      Number.isSafeInteger(started.ordinal) &&
      started.ordinal > 0 &&
      settled.ordinal === started.ordinal &&
      overlap.every((row) => row.loss === "none" && row.completeness === "complete"),
    "files-navigation-stage-pair",
  );
}

export function assertNavigationStages(rows, labels, identities) {
  const stages = ["files-project-selection", "files-directory-navigation", "files-directory-load"];
  const relevant = rows.filter(({ stage }) => stages.includes(stage));
  assertBodyFree(relevant, labels, "files-navigation-content");
  const { selection, navigation } = identities;
  check(selection && navigation && selection !== navigation, "files-navigation-read-identity");
  assertNavigationPair(relevant, "files-project-selection", selection);
  assertNavigationPair(relevant, "files-directory-navigation", navigation);
  for (const correlation of [selection, navigation]) {
    assertNavigationPair(relevant, "files-directory-load", correlation);
  }
}

const stageDirectory = "navigation-stage-fixture";
const stageBody = "SOURCE_TEXT_ONLY_IN_THE_NAVIGATION_FIXTURE";

function navigationCorrelation(response) {
  const id = response.headers()[correlationHeader];
  check(response.ok() && /^[\w:.-]{8,128}$/u.test(id ?? ""), "files-navigation-read-identity");
  return id;
}

async function visitStageWitness(page, files, root) {
  const file = stageDirectory + "/detail.txt";
  const [response] = await Promise.all([
    page.waitForResponse((reply) => treeRead(new URL(reply.url()), [root], stageDirectory)),
    open({ files }, stageDirectory),
  ]);
  await expect(folderPath(files)).toHaveValue(join(root, stageDirectory));
  await fileRow(files, file).click();
  const viewer = page.getByTestId("file-preview-viewer");
  await expect(viewer.locator(".fpv-src").first()).toHaveText(stageBody);
  await viewer.getByRole("button", { name: "Close preview", exact: true }).click();
  return navigationCorrelation(response);
}

export async function verifyNavigationStages(stateDir, labels, identities) {
  await expect(async () => assertNavigationStages(logRows(stateDir), labels, identities)).toPass({
    timeout: 5000,
  });
  const rows = logRows(stateDir);
  const target = rows.find(
    (row) =>
      row.op === "client.stage.settled" &&
      row.stage === "files-directory-navigation" &&
      row.correlationId === identities.navigation,
  );
  for (const change of [{ navigationOutcome: "failed" }, { correlationId: "unrelated-navigation" }])
    await mustReject("files-navigation-stage-pair", () =>
      assertNavigationStages(
        rows.map((row) => (row === target ? { ...row, ...change } : row)),
        labels,
        identities,
      ),
    );
  const rootLoad = rows.find(
    (row) =>
      row.op === "client.stage.settled" &&
      row.stage === "files-directory-load" &&
      row.correlationId === identities.selection,
  );
  await mustReject("files-navigation-stage-pair", () =>
    assertNavigationStages(
      rows.map((row) => (row === rootLoad ? { ...row, ordinal: row.ordinal + 1 } : row)),
      labels,
      identities,
    ),
  );
  for (const exposed of [stageDirectory, stageBody]) {
    await mustReject("files-navigation-content", () =>
      assertNavigationStages(
        rows.map((row) => (row === target ? { ...row, detail: exposed } : row)),
        labels,
        identities,
      ),
    );
  }
}

async function inspectFolderNavigation({ page, stateDir, root, theme }, useGit) {
  const initial = selectionFolder(root, "selected-folder", useGit);
  const next = selectionFolder(root, "next-folder", !useGit);
  mkdirSync(join(initial.folder, "docs", "nested"), { recursive: true });
  mkdirSync(join(next.folder, stageDirectory));
  writeFileSync(join(next.folder, stageDirectory, "detail.txt"), stageBody + "\n");
  await page.goto("/");
  await assertTheme(page, theme);
  await selectEditorFolder(page, initial.folder);
  const files = await selectFilesFolder(page, next.folder, next.entry, initial.folder);
  const navigation = await visitStageWitness(page, files, next.folder);
  const selection = await checkCrossRootHistory(files, next, initial);
  await verifyNavigationStages(
    stateDir,
    [initial.folder, next.folder, initial.entry, next.entry, stageDirectory, stageBody],
    { selection, navigation },
  );
  if (!useGit) {
    await page.reload();
    await expect(folderPath(files)).toHaveValue(initial.folder);
    await boundedHistory({ files, first: initial.folder });
  }
}

const taskWorkspaces = "/api/task-workspaces";
const activeTaskWorkspace = taskWorkspaces + "/active";
const taskFixtureHeaders = { "X-Keiko-CSRF": "1" };
const taskFixtureOperator = "release-lab-files-history";
const taskFilesWindow = "task-bound-files";

async function provisionNavigationTask(page, scratch, repository, taskId) {
  const response = await page.request.post(taskWorkspaces, {
    headers: taskFixtureHeaders,
    data: { root: repository, taskId, baseBranch: "main", requestedBy: taskFixtureOperator },
  });
  check(response.status() === 201, "files-task-workspace-provision");
  const { instance } = await response.json();
  check(instance?.workspaceId && instance.taskId === taskId, "files-task-workspace-identity");
  const folder = realpathSync(instance.managedWorktreePath);
  const contained = relative(realpathSync(scratch), folder);
  check(
    contained &&
      contained !== ".." &&
      !contained.startsWith(".." + sep) &&
      !isAbsolute(contained) &&
      folder !== repository,
    "files-task-workspace-outside-fixture",
  );
  const entry = taskId + ".txt";
  writeFileSync(join(folder, entry), taskId + "\n", { flag: "wx" });
  return { id: instance.workspaceId, taskId, folder, entry };
}

async function initialNavigationTask(page, task) {
  const reconciled = await page.request.post(taskWorkspaces + "/reconciliation", {
    headers: taskFixtureHeaders,
    data: { requestedBy: taskFixtureOperator },
  });
  check(reconciled.ok(), "files-task-workspace-reconcile");
  const activated = await page.request.post(activeTaskWorkspace, {
    headers: taskFixtureHeaders,
    data: { workspaceId: task.id, requestedBy: taskFixtureOperator, acquireLock: false },
  });
  check(
    activated.ok() && (await activated.json()).binding?.workspaceId === task.id,
    "files-task-workspace-initial",
  );
  mkdirSync(join(task.folder, "docs", "nested"), { recursive: true });
  writeFileSync(join(task.folder, "docs", "first-directory.txt"), "Folder history witness\n");
  writeFileSync(
    join(task.folder, "docs", "nested", "second-directory.txt"),
    "Folder history witness\n",
  );
}

async function openTaskFiles(page, repository, theme) {
  const windows = [
    {
      id: taskFilesWindow,
      type: "files",
      x: 25,
      y: 38,
      w: 570,
      h: 720,
      z: 1,
      max: false,
      cfg: { root: repository },
    },
  ];
  await seedFilesLayout(page, [{ windows, edges: [] }]);
  await assertTheme(page, theme);
  return windowFrame(page, "Files").and(page.locator('[data-window-id="' + taskFilesWindow + '"]'));
}

function historyButton(files, label) {
  return files.getByRole("button", { name: label, exact: true });
}

async function historyBeforeTaskSwitch(files, task) {
  await expect(folderPath(files)).toHaveValue(task.folder);
  await expect(fileRow(files, task.entry)).toBeVisible();
  await visitHistoryPath({ files, first: task.folder }, 1);
  await visitHistoryPath({ files, first: task.folder }, 2);
  const back = historyButton(files, backLabel);
  const forward = historyButton(files, forwardLabel);
  await back.click();
  await expect(folderPath(files)).toHaveValue(join(task.folder, "docs"));
  await expect(back).toBeEnabled();
  await expect(forward).toBeEnabled();
  return { back: await back.isEnabled(), forward: await forward.isEnabled() };
}

async function workspaceSwitchButton(page, first, second) {
  const workbench = windowFrame(page, "Coding Workbench");
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  await activateWindow(workbench);
  const info = await openWorkbenchInformation(workbench);
  await info.getByText("Details", { exact: true }).click();
  await info.getByRole("button", { name: "Task workspaces: " + first.taskId, exact: true }).click();
  const workspaces = info.getByRole("dialog", { name: "Task workspace context", exact: true });
  return workspaces
    .getByRole("listitem")
    .filter({ has: page.getByText(second.taskId, { exact: true }) })
    .getByRole("button", { name: "Switch", exact: true });
}

async function switchNavigationTask(page, first, second) {
  const button = await workspaceSwitchButton(page, first, second);
  const [switchReply, tree] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === activeTaskWorkspace &&
        response.request().method() === "POST" &&
        response.request().postDataJSON()?.workspaceId === second.id,
    ),
    page.waitForResponse((response) => treeRead(new URL(response.url()), [second.folder])),
    button.click(),
  ]);
  check(
    switchReply.ok() && (await switchReply.json()).binding?.workspaceId === second.id,
    "files-task-workspace-switch",
  );
  check(tree.ok(), "files-task-workspace-tree");
  const listing = await tree.json();
  assertCanonicalListing(listing, second.folder, second.entry);
  check(
    !listing.entries.some(({ path }) => path === first.entry),
    "files-task-workspace-old-entry",
  );
  const stored = await page.request.get(activeTaskWorkspace);
  check(
    stored.ok() && (await stored.json()).active?.binding?.workspaceId === second.id,
    "files-task-workspace-not-retained",
  );
}

export function assertClearedTaskHistory({ back, forward, sameFrame, oldEntry, path }, folder) {
  check(sameFrame && path === folder, "files-task-workspace-presentation");
  check(oldEntry === false, "files-task-workspace-old-entry");
  check(back === false && forward === false, "files-task-workspace-retained-history");
}

export async function rejectRetainedTaskHistory(observed, previous, folder) {
  for (const direction of ["back", "forward"])
    await mustReject("files-task-workspace-retained-history", () =>
      assertClearedTaskHistory({ ...observed, [direction]: previous[direction] }, folder),
    );
  await mustReject("files-task-workspace-presentation", () =>
    assertClearedTaskHistory({ ...observed, sameFrame: false }, folder),
  );
  await mustReject("files-task-workspace-old-entry", () =>
    assertClearedTaskHistory({ ...observed, oldEntry: true }, folder),
  );
}

async function confirmTaskHistory(files, frame, previous, first, second) {
  await activateWindow(files);
  await expect(folderPath(files)).toHaveValue(second.folder);
  await expect(fileRow(files, second.entry)).toBeVisible();
  const oldEntry = fileRow(files, first.entry);
  await expect(oldEntry).toHaveCount(0);
  const back = historyButton(files, backLabel);
  const forward = historyButton(files, forwardLabel);
  await expect(back).toBeDisabled();
  await expect(forward).toBeDisabled();
  const observed = {
    sameFrame: await files.evaluate((after, before) => after === before, frame),
    oldEntry: (await oldEntry.count()) !== 0,
    path: await folderPath(files).inputValue(),
    back: await back.isEnabled(),
    forward: await forward.isEnabled(),
  };
  assertClearedTaskHistory(observed, second.folder);
  await rejectRetainedTaskHistory(observed, previous, second.folder);
}

async function switchAndConfirmTaskHistory(files, frame, previous, first, second) {
  await switchNavigationTask(files.page(), first, second);
  await confirmTaskHistory(files, frame, previous, first, second);
}

async function exerciseTaskHistory(page, root, theme) {
  const repository = await registerCodingRepository(page, root, "history-repository", root);
  const first = await provisionNavigationTask(page, root, repository, "history-first");
  const second = await provisionNavigationTask(page, root, repository, "history-second");
  check(first.id !== second.id && first.folder !== second.folder, "files-task-workspace-distinct");
  await initialNavigationTask(page, first);
  const files = await openTaskFiles(page, repository, theme);
  const previous = await historyBeforeTaskSwitch(files, first);
  const frame = await files.elementHandle();
  await withCaseCleanup(switchAndConfirmTaskHistory(files, frame, previous, first, second), () =>
    frame.dispose(),
  );
}

export async function installedFolderSelectionAndHistory(options) {
  for (const useGit of [false, true]) {
    const root = fixtureOptions(options, useGit ? "git" : "plain").root;
    const stateDir = join(root, "state");
    const desktop = await startInstalledDesktop({ ...options, stateDir });
    await withCaseCleanup(
      inspectFolderNavigation({ ...options, root, stateDir, page: desktop.page }, useGit),
      () => desktop.stop(),
    );
  }
  return { status: "passed", negativeControl: "passed" };
}

export async function explicitFolderNavigation(options) {
  await installedFolderSelectionAndHistory(options);
  const task = fixtureOptions(options, "task-root-switch");
  const desktop = await startInstalledDesktop({ ...task, stateDir: join(task.root, "state") });
  await withCaseCleanup(exerciseTaskHistory(desktop.page, task.root, task.theme), desktop.stop);
  return { status: "passed", negativeControl: "passed" };
}

function fixtureOptions(options, label) {
  const root = join(options.root, label);
  mkdirSync(root);
  return { ...options, root };
}

async function inspectEarlyChild(control) {
  await earlyChildControl(await sourceFixture(control, true));
}

export async function filesNavigation(options) {
  const selection = await filesSelection(fixtureOptions(options, "selection"));
  const alias = await filesAlias(fixtureOptions(options, "alias"));
  for (const result of [selection, alias]) {
    check(result.status === "passed" && result.negativeControl === "passed", "files-unverified");
  }
  const control = fixtureOptions(options, "early-child");
  const desktop = await startInstalledDesktop({
    ...control,
    stateDir: join(control.root, "state"),
  });
  await withCaseCleanup(inspectEarlyChild({ ...control, page: desktop.page }), () =>
    desktop.stop(),
  );
  await canonicalDirectory(fixtureOptions(options, "canonical"));
  return { status: "passed", negativeControl: "passed" };
}

const NOTICE_OP = "client.scope.notice";
const DIAGNOSTIC_PATH = "/api/diagnostics/client";
const APPDATA_FILE = "scope-notice-ordinary.ts";
const APPDATA_WITNESS = "lab-app-data-r3d5n";
const APPDATA_CONTENT = `export const SyntheticAppDataWitness = '${APPDATA_WITNESS}';`;
const APPDATA_PATH = `AppData/${APPDATA_FILE}`;
const APPDATA_QUESTION = `What value does SyntheticAppDataWitness contain in ${APPDATA_PATH}?`;
const APPDATA_ANSWER = `The witness is ${APPDATA_WITNESS}. [${APPDATA_PATH}:1]`;
const EVIDENCE_FILE = "docs/receipt-rule.ts";
const EVIDENCE_WITNESS = "ordinary-doc-q7v3p";
const EVIDENCE_QUESTION = `Explain ${EVIDENCE_FILE}.`;
const EVIDENCE_READ_QUESTION = `Read ${EVIDENCE_FILE}.`;
const EVIDENCE_READ_CONTROL = "I need additional evidence for this question.";
const FOLLOW_UP_FILE = "docs/receipt-policy.ts";
const FOLLOW_UP_WITNESS = "ordinary-policy-q7v3p";
const DEFERRED_FILE = "docs/escalation.ts";
const DEFERRED_WITNESS = "ordinary-escalation-q7v3p";
const EVIDENCE_CONTENT = `export const receiptRule = '${EVIDENCE_WITNESS}';\n// Consult ${FOLLOW_UP_FILE}.`;
const FOLLOW_UP_CONTENT = `export const receiptPolicy = '${FOLLOW_UP_WITNESS}';\n// Additional conditions are in ${DEFERRED_FILE}.`;
const DEFERRED_CONTENT = `export const receiptEscalation = '${DEFERRED_WITNESS}';`;

function scopeNoticeBody(request) {
  if (request.method() !== "POST" || new URL(request.url()).pathname !== DIAGNOSTIC_PATH)
    return undefined;
  const body = request.postDataJSON();
  return body?.scopeNotice === undefined ? undefined : body;
}

function noticeRequest(request, reason) {
  return scopeNoticeBody(request)?.scopeNotice.reason === reason;
}

function noticeSample(request, reason, scopeKind, pathCount) {
  const body = scopeNoticeBody(request);
  check(
    body?.message === NOTICE_OP &&
      body.correlationId !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID &&
      /^[A-Za-z0-9._-]{8,128}$/u.test(body.correlationId ?? ""),
    "scope-notice-browser-identity",
  );
  check(
    Object.keys(body.scopeNotice).sort().join(",") === "pathCount,reason,scopeKind" &&
      body.scopeNotice.reason === reason &&
      body.scopeNotice.scopeKind === scopeKind &&
      body.scopeNotice.pathCount === pathCount,
    "scope-notice-browser-disposition",
  );
  return { correlationId: body.correlationId, reason, scopeKind, pathCount, body };
}

export function assertScopeNotice(rows, sample, sensitive) {
  const matches = rows.filter(
    (row) => row.op === NOTICE_OP && row.correlationId === sample.correlationId,
  );
  check(matches.length === 1, "scope-notice-correlation-missing");
  const [notice] = matches;
  check(
    notice.reason === sample.reason &&
      notice.scopeKind === sample.scopeKind &&
      notice.pathCount === sample.pathCount &&
      notice.completeness === "complete" &&
      notice.loss === "none",
    "scope-notice-log-disposition",
  );
  assertBodyFree([sample.body, notice], sensitive, "scope-notice-content");
  return notice;
}

async function observeScopeNotice(fixture, reason, scopeKind, pathCount, action) {
  const [response] = await Promise.all([
    fixture.page.waitForResponse((response) => noticeRequest(response.request(), reason)),
    action(),
  ]);
  check(response.status() === 204, "scope-notice-ingest");
  return noticeSample(response.request(), reason, scopeKind, pathCount);
}

function filesBack(files) {
  return files.getByRole("button", { name: "Back to previous folder", exact: true });
}

async function enteredScopeDirectory(fixture, directory) {
  await open(fixture, directory);
  await expect(folderPath(fixture.files)).toHaveValue(join(fixture.first, directory));
  await expect(fixture.pill).toContainText(`Folder: ${basename(fixture.first)}/${directory}`);
  await current(fixture, fixture.first, "directory", [directory]);
}

export async function verifyScopeTransitions(fixture) {
  await current(fixture, fixture.first, "workspace-root", []);
  const directory = await observeScopeNotice(fixture, "narrowed-to-directory", "directory", 1, () =>
    enteredScopeDirectory(fixture, "docs"),
  );
  const viewer = fixture.page.getByTestId("file-preview-viewer");
  const file = await observeScopeNotice(fixture, "narrowed-to-file", "files", 1, async () => {
    await fileRow(fixture.files, "docs/original.ts").click();
    await expect(viewer.getByRole("region", { name: "File preview: original.ts" })).toBeVisible();
    await expect(viewer.locator(".fpv-src").first()).toHaveText("export const original = true;");
    await expect(fixture.pill).toContainText("File: original.ts");
    await current(fixture, fixture.first, "files", ["docs/original.ts"]);
  });
  const toDirectory = await observeScopeNotice(fixture, "widened", "directory", 1, async () => {
    await viewer.getByRole("button", { name: "Close preview", exact: true }).click();
    await expect(fixture.pill).toContainText(`Folder: ${basename(fixture.first)}/docs`);
    await current(fixture, fixture.first, "directory", ["docs"]);
  });
  const toRoot = await observeScopeNotice(fixture, "widened", "workspace-root", 0, async () => {
    await filesBack(fixture.files).click();
    await expect(folderPath(fixture.files)).toHaveValue(fixture.first);
    await expect(
      fixture.pill.getByText(`Folder: ${basename(fixture.first)}`, { exact: true }),
    ).toBeVisible();
    await current(fixture, fixture.first, "workspace-root", []);
  });
  return [directory, file, toDirectory, toRoot];
}

// AppData is the literal name of a disposable child made here. The default Windows temporary folder
// lies below the profile's AppData, where the notice is correct from the start, so this case needs a
// TEMP outside it.
export async function verifySyntheticAppData(fixture) {
  check(
    !fixture.first.split(/[\\/]/u).some((name) => name.toLowerCase() === "appdata"),
    "scope-notice-fixture-inside-app-data",
  );
  const filesNotice = fixture.files.getByTestId("app-data-notice");
  await expect(filesNotice).toHaveCount(0);
  const contained = await observeScopeNotice(
    fixture,
    "app-data-contained",
    "workspace-root",
    0,
    async () => {
      const ordinary = join(fixture.first, "AppData");
      mkdirSync(ordinary, { mode: 0o700 });
      writeFileSync(join(ordinary, APPDATA_FILE), APPDATA_CONTENT + "\n", { flag: "wx" });
      await expect(filesNotice).toContainText("This folder contains AppData.");
      await expect(filesNotice).toContainText("Keiko searches it like any other folder.");
      await expect(fixture.files.locator('.tr-dir-enter[data-path="AppData"]')).toBeEnabled();
    },
  );
  const selected = await observeScopeNotice(
    fixture,
    "app-data-selected",
    "directory",
    1,
    async () => {
      await enteredScopeDirectory(fixture, "AppData");
      const chatNotice = fixture.bound.getByTestId("app-data-notice");
      await expect(chatNotice).toContainText("This folder is part of AppData.");
      await expect(chatNotice).toContainText("Keiko searches it like any other folder.");
      await expect(fileRow(fixture.files, APPDATA_PATH)).toBeVisible();
    },
  );
  return [contained, selected];
}

async function fixtureModelRequest(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    check(bytes <= 2097152, "scope-notice-model-fixture-input");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function serveMissingEvidence(state, request, response) {
  const raw = await fixtureModelRequest(request);
  const question = state.phase === "read-declaration" ? EVIDENCE_READ_QUESTION : EVIDENCE_QUESTION;
  check(
    raw.includes(question) && (state.sent.length > 0 || raw.includes(EVIDENCE_WITNESS)),
    "scope-notice-model-primary-evidence",
  );
  const body = parsePrivateLabConfig(raw, "scope-notice-model-provider-json");
  const path = declareFromRealContext(state, raw);
  state.sent.push(path);
  const notice =
    state.phase === "read-declaration" ? EVIDENCE_READ_CONTROL : "I need more evidence.";
  sendFixtureChatAnswer(response, body, `${notice}\nMissing evidence: [${path}]`);
}

function declareFromRealContext(state, raw) {
  const ordinal = state.sent.length + 1;
  const followUpSent = raw.includes(FOLLOW_UP_WITNESS);
  const deferredSent = raw.includes(DEFERRED_WITNESS);
  const cause = new Error(
    `Grounded fixture witness ${JSON.stringify({ ordinal, followUpSent, deferredSent })}`,
  );
  check(!deferredSent, "scope-notice-model-unread-already-sent", { cause });
  if (state.phase === "read-declaration") {
    check(ordinal === 1, "scope-notice-model-read-declaration-replayed", { cause });
    return EVIDENCE_FILE;
  }
  if (ordinal === 1) {
    check(!followUpSent, "scope-notice-model-follow-up-already-sent", { cause });
    return FOLLOW_UP_FILE;
  }
  check(ordinal === 2 && followUpSent, "scope-notice-model-follow-up-missing", { cause });
  try {
    writeFileSync(join(state.worktree, DEFERRED_FILE), DEFERRED_CONTENT + "\n", { flag: "wx" });
  } catch (error) {
    const code = ["EACCES", "EEXIST", "ENOENT", "ENOSPC", "EPERM"].includes(error?.code)
      ? error.code
      : "unclassified";
    check(false, "scope-notice-model-deferred-write", { cause: new Error(code) });
  }
  return DEFERRED_FILE;
}

function assertAppDataSearch(raw) {
  check(
    raw.includes(APPDATA_QUESTION) && raw.includes(APPDATA_CONTENT),
    "scope-notice-app-data-search",
  );
}

async function serveAppDataSearch(state, request, response) {
  const raw = await fixtureModelRequest(request);
  assertAppDataSearch(raw);
  await mustReject("scope-notice-app-data-search", () =>
    assertAppDataSearch(raw.replaceAll(APPDATA_CONTENT, "")),
  );
  const body = JSON.parse(raw);
  state.appDataCalls += 1;
  sendFixtureChatAnswer(response, body, APPDATA_ANSWER);
}

function scriptedNoticeModel() {
  const state = { phase: undefined, appDataCalls: 0, sent: [], attempted: 0, failure: undefined };
  return {
    state,
    intercept(request, response) {
      if (!state.phase) return false;
      state.attempted++;
      const serve = state.phase === "app-data" ? serveAppDataSearch : serveMissingEvidence;
      void serve(state, request, response).catch((error) => {
        state.failure =
          failureCode(error) === "case-exception"
            ? new Error("Unclassified synthetic grounded provider failure")
            : error;
        response.destroy();
      });
      return true;
    },
  };
}

const noticeGrounded = "/api/chats/messages/grounded";

function assertOneGroundedNoticeTurn(traffic) {
  check(
    traffic.length === 1 && traffic[0].path === noticeGrounded,
    "scope-notice-grounded-send-count",
  );
}

function failNoticeTimeout(traffic, providerCalls, error) {
  const cause = new Error(
    `Browser Chat dispatches ${JSON.stringify(traffic)}. Provider calls ${providerCalls}`,
    {
      cause: error,
    },
  );
  const options = { cause };
  check(
    traffic.every(({ status }) => status !== "malformed"),
    "scope-notice-chat-malformed-dispatch",
    options,
  );
  check(traffic.length <= 1, "scope-notice-grounded-send-count", options);
  check(traffic.length > 0, "scope-notice-chat-send-missing", options);
  check(
    traffic.some(({ path }) => path === noticeGrounded),
    "scope-notice-chat-wrong-route",
    options,
  );
  check(providerCalls > 0, "scope-notice-provider-not-reached", options);
  check(false, "scope-notice-grounded-response-missing", options);
}

async function prepareNoticeComposer(bound, prompt) {
  await activateWindow(bound);
  const composer = bound.getByRole("textbox", { name: "Chat message" });
  await expect(composer).toBeEditable();
  await composer.fill(prompt);
  await expect(composer).toHaveText(prompt);
  await expect(bound.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  return composer;
}

async function submitNoticeTurn(page, composer, model, observed) {
  const before = model.state.attempted;
  const response = waitForChatTurn(
    page,
    (request) => new URL(request.url()).pathname === noticeGrounded && observed.has(request),
  ).then(
    (received) => ({ received }),
    (error) => ({ error }),
  );
  try {
    await composer.press("Enter");
  } catch (cause) {
    check(false, "scope-notice-chat-send-action", { cause });
  }
  const { received, error } = await response;
  if (model.state.failure) {
    const errors = [model.state.failure];
    if (error)
      errors.push(
        new Error(
          error.name === "TimeoutError"
            ? "Grounded browser response wait expired"
            : "Grounded browser response wait failed",
        ),
      );
    check(false, failureCode(model.state.failure), {
      cause: new AggregateError(errors, "Grounded provider and browser observation"),
    });
  }
  if (error?.name === "TimeoutError") {
    failNoticeTimeout(observed.observations(), model.state.attempted - before, error);
  }
  if (error !== undefined) throw error;
  return received;
}

async function observeNoticeSettlement(fixture, composer, model, inspect) {
  const observed = observeChatTurns(fixture.page, fixture.chat.id);
  try {
    const response = await submitNoticeTurn(fixture.page, composer, model, observed);
    const result = await inspect(response);
    const traffic = observed.observations();
    assertOneGroundedNoticeTurn(traffic);
    await mustReject("scope-notice-grounded-send-count", () =>
      assertOneGroundedNoticeTurn([
        ...traffic,
        { path: "/api/desktop/chat/stream", status: "pending" },
      ]),
    );
    return result;
  } finally {
    observed.stop();
  }
}

export async function verifyAppDataGroundedSearch(fixture, model) {
  const { bound } = fixture;
  const composer = await prepareNoticeComposer(bound, APPDATA_QUESTION);
  const { attempted, appDataCalls } = model.state;
  model.state.phase = "app-data";
  try {
    await observeNoticeSettlement(fixture, composer, model, async (response) => {
      const observed = {
        status: response.status(),
        providerRequests: model.state.attempted - attempted,
        providerAnswers: model.state.appDataCalls - appDataCalls,
      };
      assertAppDataTurn(observed);
      await mustReject("scope-notice-app-data-provider", () =>
        assertAppDataTurn({ ...observed, providerRequests: observed.providerRequests + 1 }),
      );
      check(
        (await response.headerValue("content-type"))?.startsWith("application/json"),
        "scope-notice-grounded-response-type",
      );
      const result = await response.json();
      check(
        result.citations?.some(({ scopePath }) => scopePath === APPDATA_PATH),
        "scope-notice-app-data-citation",
      );
      await expect(
        bound.getByText(`The witness is ${APPDATA_WITNESS}.`, { exact: false }),
      ).toBeVisible();
    });
  } finally {
    model.state.phase = undefined;
  }
}

function assertAppDataTurn(observed) {
  const cause = new Error(`Synthetic grounded turn: ${JSON.stringify(observed)}`);
  check(observed.status === 200, "scope-notice-app-data-http", { cause });
  check(
    observed.providerRequests === 1 && observed.providerAnswers === 1,
    "scope-notice-app-data-provider",
    { cause },
  );
}

function prepareMissingEvidenceFiles(fixture) {
  writeFileSync(join(fixture.first, EVIDENCE_FILE), EVIDENCE_CONTENT + "\n", { flag: "wx" });
  writeFileSync(join(fixture.first, FOLLOW_UP_FILE), FOLLOW_UP_CONTENT + "\n", { flag: "wx" });
}

function assertMissingEvidenceDisposition(declared, path, disposition) {
  check(
    declared.length === 1 && declared[0].state === disposition && declared[0].scopePath === path,
    "scope-notice-grounded-missing-disposition",
  );
}

export async function observeReadDeclaration(fixture, model, stateDir) {
  const { bound } = fixture;
  const composer = await prepareNoticeComposer(bound, EVIDENCE_READ_QUESTION);
  model.state.phase = "read-declaration";
  const scopes = await fixture.scopes();
  const notices = logRows(stateDir).filter(
    (row) => row.op === NOTICE_OP && row.reason === "missing-evidence-added",
  ).length;
  try {
    await observeNoticeSettlement(fixture, composer, model, async (response) => {
      check(response.status() === 200, "scope-notice-read-evidence-http");
      const { answerKind, insufficiencyDeclarations = [] } = await response.json();
      check(answerKind === "insufficiency", "scope-notice-read-evidence-disposition");
      assertMissingEvidenceDisposition(
        insufficiencyDeclarations,
        EVIDENCE_FILE,
        "read-in-this-turn",
      );
      await mustReject("scope-notice-grounded-missing-disposition", () =>
        assertMissingEvidenceDisposition(
          insufficiencyDeclarations,
          EVIDENCE_FILE,
          "unread-in-scope",
        ),
      );
      await expect(bound.getByText(EVIDENCE_READ_CONTROL, { exact: false })).toBeVisible();
      await expect(
        bound.getByRole("region", { name: "Missing evidence", exact: true }),
      ).toHaveCount(0);
      check(
        isDeepStrictEqual(await fixture.scopes(), scopes) &&
          logRows(stateDir).filter(
            (row) => row.op === NOTICE_OP && row.reason === "missing-evidence-added",
          ).length === notices,
        "scope-notice-read-evidence-scope-changed",
      );
    });
  } finally {
    model.state.phase = undefined;
    model.state.sent = [];
  }
}

async function assertMissingEvidenceFollowUp(response, stateDir) {
  const correlation = await response.headerValue("x-keiko-correlation-id");
  check(correlation, "scope-notice-follow-up-correlation");
  await expect
    .poll(
      () =>
        logRows(stateDir).filter(
          (row) =>
            row.op === "search.connected-context.answer-details" &&
            row.correlationId === correlation &&
            row.followUpConfiguration === "default" &&
            row.followUpPassCount === 1 &&
            row.followUpOutcome === "still-insufficient" &&
            row.completeness === "complete" &&
            row.loss === "none",
        ).length,
    )
    .toBe(1);
}

async function askForMissingEvidence(fixture, model, stateDir) {
  const { bound } = fixture;
  prepareMissingEvidenceFiles(fixture);
  await enteredScopeDirectory(fixture, "docs");
  await expect(fileRow(fixture.files, EVIDENCE_FILE)).toBeVisible();
  await observeReadDeclaration(fixture, model, stateDir);
  const composer = await prepareNoticeComposer(bound, EVIDENCE_QUESTION);
  model.state.phase = "missing-evidence";
  model.state.worktree = fixture.first;
  try {
    return await observeNoticeSettlement(fixture, composer, model, async (response) => {
      check(response.ok(), "scope-notice-grounded-turn");
      check(
        (await response.headerValue("content-type"))?.startsWith("application/json"),
        "scope-notice-grounded-response-type",
      );
      const result = await response.json();
      const declared = result.insufficiencyDeclarations ?? [];
      check(
        result.answerKind === "insufficiency" &&
          isDeepStrictEqual(model.state.sent, [FOLLOW_UP_FILE, DEFERRED_FILE]),
        "scope-notice-grounded-missing-disposition",
      );
      assertMissingEvidenceDisposition(declared, DEFERRED_FILE, "unread-in-scope");
      await assertMissingEvidenceFollowUp(response, stateDir);
      const relative = declared[0].scopePath;
      const panel = bound.getByRole("region", { name: "Missing evidence", exact: true });
      await expect(
        panel.getByText(`File: ${relative.split("/").at(-1)}`, { exact: true }),
      ).toBeVisible();
      return { composer, relative, calls: model.state.sent.length };
    });
  } finally {
    model.state.phase = undefined;
  }
}

function addsDeclaredFile(response, fixture, relative) {
  const request = response.request();
  if (request.method() !== "PATCH" || new URL(response.url()).pathname !== "/api/chats")
    return false;
  return request
    .postDataJSON()
    ?.connectedScopes?.some(
      (scope) =>
        scope.root === fixture.first &&
        scope.kind === "files" &&
        scope.relativePaths.includes(relative),
    );
}

export async function verifyMissingEvidenceAdded(fixture, model, gateway, stateDir) {
  const { composer, relative, calls } = await askForMissingEvidence(fixture, model, stateDir);
  const panel = fixture.bound.getByRole("region", { name: "Missing evidence", exact: true });
  const before = gateway.state.count;
  const added = await observeScopeNotice(
    fixture,
    "missing-evidence-added",
    "files",
    1,
    async () => {
      const [ack] = await Promise.all([
        fixture.page.waitForResponse((response) => addsDeclaredFile(response, fixture, relative)),
        panel.getByRole("button", { name: "Add file to scope", exact: true }).click(),
      ]);
      check(ack.ok(), "scope-notice-add-evidence-ack");
      await expect(composer).toHaveText(
        `Please check @${relative} and answer the previous question using this file.`,
      );
      await expect(composer).toBeFocused();
    },
  );
  const scopes = await fixture.scopes();
  assertScope(
    scopes.filter(({ kind }) => kind === "directory"),
    fixture.first,
    "directory",
    ["docs"],
  );
  assertScope(
    scopes.filter(({ kind }) => kind === "files"),
    fixture.first,
    "files",
    [relative],
  );
  check(
    model.state.sent.length === calls && gateway.state.count === before,
    "scope-notice-added-file-started-inference",
  );
  return added;
}

async function verifyDroppedScopeNotice(fixture, stateDir, sensitive, matches) {
  const { page, files, first } = fixture;
  const [dropped] = await Promise.all([
    page.waitForEvent("requestfailed", matches),
    filesBack(files).click(),
  ]);
  await expect(folderPath(files)).toHaveValue(first);
  await current(fixture, first, "workspace-root", []);
  const sample = noticeSample(dropped, "widened", "workspace-root", 0);
  await mustReject("scope-notice-correlation-missing", () =>
    assertScopeNotice(logRows(stateDir), sample, sensitive),
  );
}

export async function dropScopeNoticeControl(fixture, stateDir, sensitive) {
  const { page } = fixture;
  const matches = (request) =>
    noticeRequest(request, "widened") &&
    scopeNoticeBody(request).scopeNotice.scopeKind === "workspace-root";
  const routeNotice = (route) => (matches(route.request()) ? route.abort() : route.continue());
  const routePath = `**${DIAGNOSTIC_PATH}`;
  await page.route(routePath, routeNotice);
  await withCaseCleanup(verifyDroppedScopeNotice(fixture, stateDir, sensitive, matches), () =>
    page.unroute(routePath, routeNotice),
  );
}

function noticeCanaries(fixture) {
  return [
    fixture.first,
    "docs/original.ts",
    "original.ts",
    "docs",
    "File: original.ts",
    `Folder: ${basename(fixture.first)}/docs`,
    "AppData",
    APPDATA_FILE,
    APPDATA_CONTENT,
    APPDATA_WITNESS,
    APPDATA_QUESTION,
    "This folder contains AppData.",
    "This folder is part of AppData.",
    EVIDENCE_FILE,
    EVIDENCE_CONTENT,
    EVIDENCE_WITNESS,
    EVIDENCE_QUESTION,
    EVIDENCE_READ_QUESTION,
    EVIDENCE_READ_CONTROL,
    "Please check @",
    ...[
      { path: FOLLOW_UP_FILE, content: FOLLOW_UP_CONTENT, witness: FOLLOW_UP_WITNESS },
      { path: DEFERRED_FILE, content: DEFERRED_CONTENT, witness: DEFERRED_WITNESS },
    ].flatMap(({ path, content, witness }) => [path, path.split("/").at(-1), content, witness]),
  ];
}

async function installedNoticeReader(artifact) {
  const entry = resolve(
    dirname(installedBin(artifact)),
    "..",
    "..",
    "node_modules",
    "@oscharko-dev",
    "keiko-activity-log",
    "dist",
    "reader",
    "index.js",
  );
  check(realpathSync(entry) === entry, "scope-notice-installed-reader-binding");
  const reader = await import(pathToFileURL(entry).href);
  check(typeof reader.analyzeLogText === "function", "scope-notice-installed-reader-binding");
  return reader.analyzeLogText;
}

function assertScopeNoticeTimelines(analyzeLogText, rows, samples, sensitive) {
  const { timelines } = analyzeLogText(rows.map((row) => JSON.stringify(row)).join("\n"));
  for (const sample of samples) {
    const timeline = timelines.find(({ correlationId }) => correlationId === sample.correlationId);
    const lines = timeline?.lines.filter(({ op }) => op === NOTICE_OP) ?? [];
    check(lines.length === 1, "scope-notice-timeline-missing");
    const [line] = lines;
    check(
      line.extra?.reason === sample.reason &&
        line.extra.scopeKind === sample.scopeKind &&
        line.extra.pathCount === sample.pathCount,
      "scope-notice-timeline-disposition",
    );
    assertBodyFree(lines, sensitive, "scope-notice-timeline-content");
  }
}

async function verifyScopeNoticeLog(artifact, stateDir, samples, sensitive) {
  check(
    new Set(samples.map(({ correlationId }) => correlationId)).size === samples.length,
    "scope-notice-duplicate-action",
  );
  await expect(() => {
    const rows = logRows(stateDir);
    for (const sample of samples) assertScopeNotice(rows, sample, sensitive);
  }).toPass({ timeout: 5000 });
  const rows = logRows(stateDir);
  const analyze = await installedNoticeReader(artifact);
  assertScopeNoticeTimelines(analyze, rows, samples, sensitive);
  const sample = samples[0];
  const row = assertScopeNotice(rows, sample, sensitive);
  await mustReject("scope-notice-timeline-missing", () =>
    assertScopeNoticeTimelines(
      analyze,
      rows.filter((entry) => entry !== row),
      samples,
      sensitive,
    ),
  );
  await mustReject("scope-notice-log-disposition", () =>
    assertScopeNotice([row], { ...sample, pathCount: 0 }, sensitive),
  );
  await mustReject("scope-notice-content", () =>
    assertScopeNotice([{ ...row, scopePath: "docs/original.ts" }], sample, sensitive),
  );
}

async function inspectFilesScopeNotices(options, { stateDir, model, gateway }, owner) {
  const desktop = await startInstalledDesktop({
    ...options,
    stateDir,
    configPath: gateway.configPath,
    env: undefined,
  });
  owner.desktop = desktop;
  const fixture = await sourceFixture({ ...options, page: desktop.page }, false);
  const sensitive = noticeCanaries(fixture);
  const transitions = await verifyScopeTransitions(fixture);
  const appData = await verifySyntheticAppData(fixture);
  await verifyAppDataGroundedSearch(fixture, model);
  await dropScopeNoticeControl(fixture, stateDir, sensitive);
  const added = await verifyMissingEvidenceAdded(fixture, model, gateway, stateDir);
  await verifyScopeNoticeLog(
    options.artifact,
    stateDir,
    [...transitions, ...appData, added],
    sensitive,
  );
  return { status: "passed", negativeControl: "passed" };
}

export async function filesScopeNotices(options) {
  const stateDir = join(options.root, "state");
  const model = scriptedNoticeModel();
  const gateway = await mockBarrier(join(options.root, "scope-notice-model"), model.intercept);
  const owner = {};
  return withCaseCleanup(
    inspectFilesScopeNotices(options, { stateDir, model, gateway }, owner),
    () =>
      settleCaseCleanup(
        [() => owner.desktop?.stop(), () => gateway.stop()],
        "scope-notice-fixture-stop",
        "Files scope notice fixture shutdown failed",
      ),
  );
}
