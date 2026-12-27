import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { codingWorkbenchWindowId } from "@oscharko-dev/keiko-contracts/bff-wire";
import { expect } from "@playwright/test";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { activateWindow } from "../../../../tests/e2e/support/window-chrome.ts";
import { arrangeChat, assertTheme, readLayout } from "../desktop/chat.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { chooseCodingRepository, registerCodingRepository } from "../workbench/repository.mjs";
import { assertDraft, evidence, logRows } from "./draft-evidence.mjs";

function put(page, path) {
  return page.waitForResponse(
    (response) => response.url().endsWith(path) && response.request().method() === "PUT",
  );
}

async function current(page, path) {
  const response = await page.request.get(path);
  check(response.status() === 200, "draft-read");
  return response.json();
}

async function seed(leader, path, text) {
  const input = leader.getByRole("textbox", { name: "Chat message" });
  const [response] = await Promise.all([put(leader, path), input.fill(text)]);
  check(response.status() === 200, "initial-draft-write");
  assertDraft({ text, revision: 1 }, await response.json());
  return input;
}

// Hold a real server acknowledgement. No fabricated status, revision or body is returned.
async function competingClear(second, leader, path, local, original) {
  const input = second.getByRole("textbox", { name: "Chat message" });
  await second.goto("/");
  await expect(input).toHaveText(original);
  const saved = Promise.withResolvers();
  const release = Promise.withResolvers();
  await second.route(
    "**" + path,
    async (route) => {
      try {
        const response = await route.fetch();
        check(route.request().method() === "PUT" && response.status() === 200, "concurrent-clear");
        saved.resolve(await response.json());
        await release.promise;
        await route.fulfill({ response });
      } catch (error) {
        saved.reject(error);
        await route.abort();
      }
    },
    { times: 1 },
  );
  const cleared = put(second, path);
  try {
    await input.fill("");
    const ack = await Promise.race([
      saved.promise,
      cleared.then(() => {
        throw new Error("early-clear-ack");
      }),
    ]);
    assertDraft({ text: "", revision: 2 }, ack);
    const [response] = await Promise.all([put(leader.page, path), leader.input.fill(local)]);
    check(response.status() === 409, "stale-draft-accepted");
    await expect(leader.input).toHaveText(local);
    await expect(leader.page.getByText(/^Another window changed the saved draft/u)).toBeVisible();
    assertDraft(ack, await current(leader.page, path));
  } finally {
    release.resolve();
    await cleared;
  }
}

export async function resolveChoice(page, path, input, keep, local) {
  const button = page.getByRole("button", {
    name: keep ? "Keep this draft" : "Use saved draft",
    exact: true,
  });
  if (keep) {
    const [reply] = await Promise.all([put(page, path), button.click()]);
    check(reply.status() === 200, "draft-choice-rejected");
  } else await button.click();
  const expected = keep ? { text: local, revision: 3 } : { text: "", revision: 2 };
  await expect(input).toHaveText(expected.text);
  await expect(button).toHaveCount(0);
  assertDraft(expected, await current(page, path));
  return expected;
}

/** @public Named assertion bound by the release-lab contract inventory. */
export async function rejectStale(page, path, local, expected) {
  const reply = await page.request.put(path, {
    headers: { "X-Keiko-CSRF": "1" },
    data: { text: local, expectedRevision: 1 },
  });
  check(reply.status() === 409, "draft-tombstone-lost");
  assertDraft(expected, await current(page, path));
  await mustReject("wrong-draft-revision", () =>
    assertDraft(expected, { revision: 1, text: local }),
  );
}

async function observeConflict(desktop, options, { keep, original, local }) {
  const { page, context } = desktop;
  const { chatId } = await arrangeChat(
    page,
    options.root,
    keep ? "keep" : "replace",
    options.theme,
  );
  const path = "/api/chats/" + encodeURIComponent(chatId) + "/draft";
  const input = await seed(page, path, original);
  const second = await context.newPage();
  await competingClear(second, { page, input }, path, local, original);
  await second.close();
  const expected = await resolveChoice(page, path, input, keep, local);
  await desktop.restart();
  await page.reload();
  await expect(input).toBeVisible();
  await expect(input).toHaveText(expected.text);
  await rejectStale(page, path, local, expected);
}

async function conflict(options, keep) {
  const stateDir = join(options.root, keep ? "keep" : "replace");
  const desktop = await startInstalledDesktop({
    artifact: options.artifact,
    stateDir,
    theme: options.theme,
  });
  const original = randomUUID();
  const local = randomUUID();
  await withCaseCleanup(observeConflict(desktop, options, { keep, original, local }), () =>
    desktop.stop(),
  );
  const lines = logRows(stateDir);
  evidence(lines, [original, local]);
  await mustReject("draft-body-in-log", () =>
    evidence([...lines, { body: local }], [original, local]),
  );
}

export async function draftConflicts(options) {
  await conflict(options, true);
  await conflict(options, false);
  return { status: "passed", negativeControl: "passed" };
}

function workbenchSlot(page, slot) {
  const id = codingWorkbenchWindowId(slot);
  const frame = page.locator('[data-window-id="' + id + '"][aria-roledescription="window"]');
  const input = frame.getByLabel("Task instructions", { exact: true });
  return { id, page, frame, input, path: "/api/coding-workbench/drafts/" + id };
}

async function openDraftSlot(page, slot, repository) {
  const window = workbenchSlot(page, slot);
  const [read] = await Promise.all([
    page.waitForResponse(
      (reply) => reply.url().endsWith(window.path) && reply.request().method() === "GET",
    ),
    page.getByRole("button", { name: "Coding Workbench", exact: true }).click(),
  ]);
  check(read.ok(), "workbench-draft-initial-read");
  assertDraft({ text: "", revision: 0 }, await read.json());
  await chooseCodingRepository(window.frame, repository);
  await expect(window.input).toBeEditable();
  return { ...window, repository };
}

async function writeWorkbench(window, text, revision) {
  await activateWindow(window.frame);
  const [reply] = await Promise.all([put(window.page, window.path), window.input.fill(text)]);
  check(reply.ok(), "workbench-draft-write");
  const draft = { text, revision };
  assertDraft(draft, await reply.json());
  return draft;
}

async function restorePeer(desktop, context, [leader, sibling], theme) {
  const page = await context.newPage();
  await desktop.pair(page);
  const { storageKeys } = await workspaceStorageArgs(page, null, desktop.baseURL);
  let windows;
  await expect
    .poll(async () => {
      windows = await readLayout(leader.page, storageKeys.workspace);
      return windows
        .filter(({ id }) => id === leader.id || id === sibling.id)
        .map(({ id, cfg }) => [id, cfg?.repositoryPath]);
    })
    .toEqual(
      expect.arrayContaining([
        [leader.id, leader.repository],
        [sibling.id, sibling.repository],
      ]),
    );
  const seed = await page.addInitScript(
    ({ key, layout, mode }) => {
      globalThis.localStorage.setItem(key, JSON.stringify(layout));
      globalThis.localStorage.setItem("keiko.theme", mode);
    },
    { key: storageKeys.workspace, layout: windows, mode: theme },
  );
  try {
    await page.goto("/");
  } finally {
    await seed.dispose();
  }
  await assertTheme(page, theme);
  return workbenchSlot(page, 0);
}

export function assertConflict(reply) {
  check(reply.status() === 409, "workbench-stale-draft-accepted");
}

async function raceWorkbenchDraft(leader, peer, staleText, peerText) {
  await activateWindow(leader.frame);
  const pattern = "**" + leader.path;
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hold = async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    arrived.resolve(route.request().postDataJSON());
    await release.promise;
    return route.continue();
  };
  await leader.page.route(pattern, hold);
  const reply = put(leader.page, leader.path);
  const pending = Promise.race([
    arrived.promise,
    reply.then(() => {
      throw new Error("workbench-stale-draft-not-held");
    }),
  ]);
  try {
    const [submission] = await Promise.all([pending, leader.input.fill(staleText)]);
    check(
      submission.expectedRevision === 1 && submission.text === staleText,
      "workbench-draft-base",
    );
    const winner = await writeWorkbench(peer, peerText, 2);
    release.resolve();
    const response = await reply;
    assertConflict(response);
    const correlation = await response.headerValue("X-Keiko-Correlation-Id");
    check(correlation, "workbench-draft-conflict-identity");
    assertDraft(winner, await current(leader.page, leader.path));
    await expect(leader.input).toHaveValue(staleText);
    await expect(leader.frame.getByRole("alert")).toContainText(
      "Another window changed the saved draft",
    );
    return { winner, correlation };
  } finally {
    release.resolve();
    await leader.page.unroute(pattern, hold);
  }
}

async function chooseWorkbenchDraft(leader, winner, staleText, keep) {
  const choice = leader.frame.getByRole("button", {
    name: keep ? "Keep this draft" : "Use saved draft",
    exact: true,
  });
  const expected = keep ? { text: staleText, revision: winner.revision + 1 } : winner;
  if (keep) {
    const [reply] = await Promise.all([put(leader.page, leader.path), choice.click()]);
    check(reply.ok(), "workbench-draft-choice");
  } else await choice.click();
  await expect(choice).toHaveCount(0);
  await expect(leader.input).toHaveValue(expected.text);
  assertDraft(expected, await current(leader.page, leader.path));
  return expected;
}

async function restoreWorkbenchDrafts(page, windows, expected) {
  const [results] = await Promise.all([
    Promise.all(
      windows.map(({ path }) =>
        page.waitForResponse(
          (reply) => reply.url().endsWith(path) && reply.request().method() === "GET",
        ),
      ),
    ),
    page.reload(),
  ]);
  for (const [index, response] of results.entries()) {
    check(response.ok(), "workbench-draft-restart-read");
    assertDraft(expected[index], await response.json());
    await expect(windows[index].input).toHaveValue(expected[index].text);
  }
}

async function observeWorkbenchConflict(
  desktop,
  context,
  { page, leader, sibling, first, second, markers, theme },
) {
  const peer = await restorePeer(desktop, context, [leader, sibling], theme);
  await expect(peer.input).toHaveValue(first.text);
  await expect(workbenchSlot(peer.page, 1).input).toHaveValue(second.text);
  const race = await raceWorkbenchDraft(leader, peer, markers[2], markers[3]);
  assertDraft(second, await current(page, sibling.path));
  return race;
}

export async function workbenchScenario(desktop, { theme, markers, keep, root }) {
  const { page, browser, baseURL } = desktop;
  const home = join(root, "git-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const firstRepository = await registerCodingRepository(page, root, "first", home);
  const secondRepository = await registerCodingRepository(page, root, "second", home);
  await page.goto("/");
  await assertTheme(page, theme);
  const leader = await openDraftSlot(page, 0, firstRepository);
  const first = await writeWorkbench(leader, markers[0], 1);
  const sibling = await openDraftSlot(page, 1, secondRepository);
  const second = await writeWorkbench(sibling, markers[1], 1);
  const context = await browser.newContext({ baseURL, colorScheme: theme, locale: "en-US" });
  const race = await withCaseCleanup(
    observeWorkbenchConflict(desktop, context, {
      page,
      leader,
      sibling,
      first,
      second,
      markers,
      theme,
    }),
    () => context.close(),
  );
  const selected = await chooseWorkbenchDraft(leader, race.winner, markers[2], keep);
  await desktop.restart();
  await restoreWorkbenchDrafts(page, [leader, sibling], [selected, second]);
  await rejectStale(page, leader.path, markers[0], selected);
  return race.correlation;
}

function verifyWorkbenchDraftLog(rows, markers, correlation) {
  evidence(rows, markers, "coding-workbench");
  check(
    rows.filter(
      (row) =>
        row.op === "chat.draft.operation" &&
        row.surface === "coding-workbench" &&
        row.correlationId === correlation &&
        row.action === "save" &&
        row.phase === "rejected" &&
        row.httpStatus === 409,
    ).length === 1,
    "workbench-draft-conflict-evidence",
  );
}

export async function workbenchDrafts(options) {
  for (const keep of [false, true]) {
    const root = join(options.root, keep ? "workbench-local" : "workbench-saved");
    const stateDir = join(root, "state");
    const desktop = await startInstalledDesktop({ ...options, stateDir });
    const markers = Array.from({ length: 4 }, () => randomUUID());
    const correlation = await withCaseCleanup(
      workbenchScenario(desktop, { theme: options.theme, markers, keep, root }),
      () => desktop.stop(),
    );
    const rows = logRows(stateDir);
    verifyWorkbenchDraftLog(rows, markers, correlation);
    await mustReject("draft-body-in-log", () =>
      verifyWorkbenchDraftLog([...rows, { body: markers[0] }], markers, correlation),
    );
    await mustReject("workbench-stale-draft-accepted", () => assertConflict({ status: () => 200 }));
  }
  return { status: "passed", negativeControl: "passed" };
}
