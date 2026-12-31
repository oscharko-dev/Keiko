import { selectWorkbenchAction } from "./support/workbench-frame-actions.js";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import type { CodingSafeActivityTool } from "@oscharko-dev/keiko-contracts";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";
import {
  activeWorkspace,
  FIXTURE_RUN_ID,
} from "./support/coding-workbench-live-runtime-fixtures.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expectComposerControlsToFit } from "./support/chat-composer.js";
import {
  RUN_CHANNEL_READS,
  refuseLostSessionReads,
  WORKBENCH_SESSION_READS,
} from "./support/lost-browser-session.js";

const MODES = [
  {
    locale: "en",
    width: 1280,
    height: 720,
    // A size at which the dock is taller than its space once the session is lost.
    overflowing: { width: 390, height: 540 },
    connect: "Connect browser",
    choose: "Choose coding repository",
    authority: "Run authority",
    draft: "Task instructions",
    attention: "This browser is not connected.",
    skillsUnavailable: "The approved skills could not be read.",
    mcpUnavailable: "The MCP servers could not be read.",
    checkoutUnavailable: "The selected checkout could not be opened.",
    gitStatusUnavailable: "This folder's Git status could not be read",
  },
  {
    locale: "de",
    width: 390,
    height: 860,
    overflowing: { width: 390, height: 600 },
    connect: "Browser verbinden",
    choose: "Coding-Repository auswählen",
    authority: "Rechte für diesen Lauf",
    draft: "Aufgabenanweisungen",
    attention: "Dieser Browser ist nicht verbunden.",
    skillsUnavailable: "Die freigegebenen Skills konnten nicht gelesen werden.",
    mcpUnavailable: "Die MCP-Server konnten nicht gelesen werden.",
    checkoutUnavailable: "Der gewählte Checkout konnte nicht geöffnet werden.",
    gitStatusUnavailable: "Der Git-Status dieses Ordners konnte nicht gelesen werden",
  },
] as const;

async function installRepositoryCatalog(page: Page): Promise<void> {
  await page.route("**/api/projects**", (route) =>
    route.fulfill({
      json: {
        projects: [
          {
            path: "/e2e/fixture-repo",
            name: "fixture-repo",
            favorite: false,
            createdAt: 1,
            lastOpenedAt: 1,
            available: true,
            workspaceAvailable: true,
          },
        ],
      },
    }),
  );
}

// The composer's draft lives on the server and outlives a test. One that arrives between Playwright's
// selection and its insertion is kept in front of the new text, so a test types only after the read.
function savedDraftRead(page: Page): () => Promise<void> {
  const read = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname.startsWith("/api/coding-workbench/drafts/"),
  );
  return async (): Promise<void> => {
    await (await read).finished();
    await framePainted(page);
  };
}

// The dock follows its end before the browser paints. A box read between two frames, such as right
// after a draft was filled in, would measure a layout nobody sees.
async function framePainted(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            resolve();
          }),
        );
      }),
  );
}

// The draft lives on the server and can still hold the text of the case before. Writing the same text
// over it selects it first, and the browser scrolls to its first line although nothing changed: the
// dock takes that for a person. So the draft is emptied before a case states its own.
async function stateDraft(draft: Locator, text: string): Promise<void> {
  await draft.fill("");
  await expect(draft).toHaveValue("");
  await draft.fill(text);
  await expect(draft).toHaveValue(text);
}

// A dock that scrolls snaps to whole pixels, so half a pixel is not a movement.
async function expectUnmoved(control: Locator, y: number): Promise<void> {
  const box = await control.boundingBox();
  expect(Math.abs((box?.y ?? Number.NaN) - y)).toBeLessThanOrEqual(0.5);
}

// How far the region that scrolls around a control is from its end. One that holds everything without
// scrolling would prove nothing, so it is an error.
function distanceFromScrollEnd(control: Element): number {
  for (let region = control.parentElement; region !== null; region = region.parentElement) {
    const scrolls = ["auto", "scroll"].includes(getComputedStyle(region).overflowY);
    if (scrolls && region.scrollHeight > region.clientHeight) {
      return region.scrollHeight - region.clientHeight - region.scrollTop;
    }
  }
  throw new Error("Nothing around the control scrolls");
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

// The window loses its session once it has read what it shows. From that refusal on it withholds its
// reads (#4947), so the saved draft and the repository catalog have to be read before it.
async function loseSessionOnDemand(
  page: Page,
): Promise<{ readonly asked: Promise<void>; readonly lose: () => void }> {
  const gate = deferred();
  await refuseLostSessionReads(page, WORKBENCH_SESSION_READS, gate.promise);
  await page.route("**/api/coding-workbench/app-session/browser", (route) =>
    route.fulfill({ json: { state: "unavailable" } }),
  );
  const asked = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/workspaces",
  );
  return { asked: asked.then(() => undefined), lose: gate.resolve };
}

test("active Workbench composer actions fit beside its context controls @smoke", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
  await fixture.open();
  const composer = fixture.workbench.locator(".cmp-bar");
  const stop = composer.getByRole("button", { name: "Stop run" });
  await expect(stop).toBeVisible();
  await expectComposerControlsToFit(composer);
  await stop.click({ trial: true });
  fixture.assertValidRequests();
});

test("a restored linked repository shows its registration and the verified checkout branch", async ({
  page,
}) => {
  const instance = activeWorkspace().instance;
  const alias = "/e2e/linked-repository";
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await page.route("**/api/projects", (route) =>
    route.fulfill({
      json: {
        projects: [
          {
            path: alias,
            workspaceRoot: instance.repositoryRoot,
            name: "Linked fixture",
            favorite: false,
            createdAt: 1,
            lastOpenedAt: 1,
            available: true,
            workspaceAvailable: true,
          },
        ],
      },
    }),
  );
  await page.addInitScript(
    ({ argument: { path, branch }, storageKeys }) => {
      localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "coding-linked-repository",
            type: "coding",
            x: 64,
            y: 40,
            w: 940,
            h: 680,
            z: 10,
            max: false,
            cfg: {
              repositoryPath: path,
              targetBranch: branch,
              targetBranchRoot: path,
              executionLocation: "worktree",
              executionLocationRoot: path,
            },
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { path: alias, branch: instance.baseBranch }),
  );
  const branches = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/git/branches" &&
      url.searchParams.get("root") === instance.repositoryRoot &&
      response.ok()
    );
  });
  await page.goto("/");
  const restored = page.locator('[data-window-id="coding-linked-repository"]');
  await expect(
    restored.getByRole("heading", { name: "Coding Workbench", exact: true }),
  ).toBeVisible();
  await branches;
  await expect(restored.getByRole("combobox", { name: "Choose coding repository" })).toContainText(
    "Linked fixture",
  );
  await expect(restored.getByRole("combobox", { name: "Choose coding branch" })).toContainText(
    instance.taskBranch,
  );
  fixture.assertValidRequests();
});

test("the task menu stays inside a window whose header wraps @smoke", async ({ page }) => {
  await page.setViewportSize({ width: 340, height: 860 });
  const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
  await fixture.open();
  await fixture.workbench.getByRole("button", { name: "Task actions", exact: true }).click();
  const menu = await fixture.workbench.getByRole("menu", { name: "Task actions" }).boundingBox();
  const frame = await fixture.workbench.boundingBox();
  if (menu === null || frame === null) throw new Error("Missing menu geometry.");
  expect(menu.x).toBeGreaterThanOrEqual(frame.x);
  await selectWorkbenchAction(fixture.workbench, "information");
  await expect(page.getByRole("dialog", { name: "Coding Workbench information" })).toBeVisible();
});

// The run holds the person's request, which then stands in its own line above the transcript.
async function sendRequestToRun(
  page: Page,
  text: string,
  tools: readonly CodingSafeActivityTool[] = [],
): Promise<void> {
  const occurredAt = new Date().toISOString();
  const message = {
    messageId: "message-1",
    role: "user",
    occurredAt,
    segments: [{ kind: "text", text, truncated: false }],
    truncated: false,
  };
  const feed = {
    schemaVersion: "1",
    availability: "available",
    runId: FIXTURE_RUN_ID,
    updatedAt: occurredAt,
    turns: [{ turnId: "turn-1", messages: [message], tools, truncated: false }],
    truncated: false,
    droppedEventCount: 0,
  };
  await page.route("**/api/coding-workbench/app-session/channel", (route) =>
    route.fulfill({ json: { schemaVersion: "1", content: { kind: "safe-activity", feed } } }),
  );
}

async function toolLabelsFit(row: Locator): Promise<boolean> {
  return row.evaluate((summary) => {
    const title = summary.querySelector("p");
    const outcome = summary.querySelector("span[data-state]");
    if (title === null || outcome === null) return false;
    const bounds = summary.getBoundingClientRect();
    if (bounds.left < -1 || bounds.right > window.innerWidth + 1) return false;
    const textRects = (label: Element): DOMRect[] => {
      const range = document.createRange();
      range.selectNodeContents(label);
      return [...range.getClientRects()];
    };
    const titles = textRects(title);
    const outcomes = textRects(outcome);
    if (titles.length === 0 || outcomes.length === 0) return false;
    const outcomeLeft = Math.min(...outcomes.map((rect) => rect.left));
    const titleRight = title.getBoundingClientRect().right;
    return (
      titles.every(
        (rect) =>
          rect.left >= bounds.left - 1 && rect.right <= Math.min(outcomeLeft, titleRight + 1),
      ) && outcomes.every((rect) => rect.right <= bounds.right + 1)
    );
  });
}

for (const { locale } of MODES) {
  test(`check outcome and action both fit in a narrow Workbench ${locale} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 650 });
    await page.addInitScript((language) => {
      localStorage.setItem("keiko.locale", language);
    }, locale);
    const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
    await sendRequestToRun(page, "Run the checks.", [
      {
        callId: "check-unavailable",
        tool: "keiko_verification",
        state: "failed",
        occurredAt: new Date().toISOString(),
        presentation: { verificationOutcome: "runner-unavailable" },
      },
    ]);
    await fixture.open();
    const card = fixture.workbench.locator('details[data-tool-state="runner-unavailable"]');
    const summary = card.locator("summary");
    await expect(summary).toContainText(
      locale === "de" ? "Prüfprogramm nicht verfügbar" : "Check runner unavailable",
    );
    await expect(summary).toContainText(locale === "de" ? "Prüfung ausführen" : "Run check");
    await expect.poll(() => toolLabelsFit(summary)).toBe(true);
    await page.setViewportSize({ width: 360, height: 650 });
    await expect(summary).toBeVisible();
    await expect.poll(() => toolLabelsFit(summary)).toBe(true);
    const initiallyOpen = (await card.getAttribute("open")) !== null;
    await summary.press("Enter");
    if (initiallyOpen) await expect(card).not.toHaveAttribute("open", "");
    else await expect(card).toHaveAttribute("open", "");
    fixture.assertValidRequests();
  });
}

// A failed read stands below the header. In a short window it gives way: it used to take the header's
// height and pushed the input out of view (#4947).
for (const { locale } of MODES) {
  const german = locale === "de";
  test(`a failed skills read leaves the input and Stop in view in a short window ${locale} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 490 });
    await page.addInitScript((language) => {
      localStorage.setItem("keiko.locale", language);
    }, locale);
    const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
    await page.route(`**/api/coding-workbench/runtime/runs/${FIXTURE_RUN_ID}/skills`, (route) =>
      route.fulfill({ status: 500, json: { error: { code: "INTERNAL" } } }),
    );
    await sendRequestToRun(page, "Repair the short window.");
    const draftRead = savedDraftRead(page);
    await fixture.open();
    await draftRead();
    await expect(
      fixture.workbench.getByRole("log").getByText("Repair the short window."),
    ).toBeAttached();

    const notice = fixture.workbench.getByTestId("coding-skills-unread");
    await expect(notice).toBeAttached();
    const draft = fixture.workbench.getByRole("textbox", {
      name: german ? "Aufgabenanweisungen" : "Task instructions",
    });
    await stateDraft(draft, "Keep the whole document for the next turn.\n".repeat(30).trimEnd());
    await expect(draft).toBeInViewport({ ratio: 1 });
    await expect(
      fixture.workbench.getByRole("button", {
        name: german ? "Lauf anhalten" : "Stop run",
        exact: true,
      }),
    ).toBeInViewport({ ratio: 1 });
    // What gave way is still reachable: its room holds the whole button.
    const retry = notice.getByRole("button", { name: german ? "Erneut versuchen" : "Try again" });
    const room = fixture.workbench.getByTestId("coding-head-notices");
    // The transcript holds the request; its line above does not take the room of the button.
    const requestLine = fixture.workbench.locator("details", {
      hasText: "Repair the short window.",
    });
    await expect(requestLine).toBeAttached();
    await expect(requestLine).toBeHidden();
    for (const height of [490, 440]) {
      await page.setViewportSize({ width: 390, height });
      await expect
        .poll(() => room.evaluate((node) => node.scrollHeight > node.clientHeight))
        .toBe(true);
      await expect(async () => {
        // The room still shrinks while the composer's own hints arrive; the person scrolls again.
        await retry.scrollIntoViewIfNeeded();
        await framePainted(page);
        await expect(retry).toBeInViewport({ ratio: 1, timeout: 500 });
      }).toPass({ timeout: 15_000 });
      await retry.click({ trial: true });
    }
  });
}

for (const { locale } of MODES) {
  const german = locale === "de";
  test(`the short Workbench keeps the draft and Stop above the workspace edge ${locale} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 490 });
    await page.addInitScript((language) => {
      localStorage.setItem("keiko.locale", language);
    }, locale);
    const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
    await page.route(`**/api/coding-workbench/runtime/runs/${FIXTURE_RUN_ID}/mcp`, (route) =>
      route.fulfill({ json: { session: "active" } }),
    );
    const draftRead = savedDraftRead(page);
    await fixture.open();
    await draftRead();

    const draft = fixture.workbench.getByRole("textbox", {
      name: german ? "Aufgabenanweisungen" : "Task instructions",
    });
    const longDraft = "Keep the whole document for the next turn.\n".repeat(30).trimEnd();
    await stateDraft(draft, longDraft);
    await expect(draft).toHaveValue(longDraft);
    await expect(draft).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() => draft.evaluate((node) => node.scrollHeight > node.clientHeight))
      .toBe(true);

    const stop = fixture.workbench.getByRole("button", {
      name: german ? "Lauf anhalten" : "Stop run",
      exact: true,
    });
    await expect(stop).toBeInViewport({ ratio: 1 });
    const target = await stop.boundingBox();
    if (target === null) throw new Error("Missing Stop button geometry.");
    const hit = await stop.evaluate(
      (node, box) =>
        node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
      target,
    );
    expect(hit).toBe(true);

    // Narrow, the gauge stands behind the plus as a line of text; its button is there in a wider row.
    await page.setViewportSize({ width: 900, height: 490 });
    const speed = fixture.workbench.getByRole("button", {
      name: german ? /^Modellgeschwindigkeit/u : /^Model speed/u,
    });
    await speed.hover();
    const tip = page
      .getByRole("tooltip")
      .filter({ hasText: german ? "Noch keine Antwort gemessen." : "No answer measured yet." });
    await expect(tip).toBeInViewport({ ratio: 1 });
    await tip.hover();
    await expect(tip).toBeVisible();
    await expect(draft).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(tip).toBeHidden();
    await expect(draft).toBeFocused();
    await expect(fixture.workbench).toHaveAttribute("data-state", "running");
    fixture.assertValidRequests();
  });
}

// At 200 % zoom a laptop screen leaves this much room. The dock follows its end, so whatever does not
// fit is scrolled away at its top, and that was the draft.
for (const { width, height } of [
  { width: 720, height: 450 },
  { width: 1024, height: 480 },
]) {
  test(`draft stays visible in a short window ${String(width)}x${String(height)} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
    await fixture.open();
    const draft = fixture.workbench.locator("textarea");
    await expect(draft).toBeInViewport({ ratio: 1 });
    await expect(fixture.workbench.getByRole("combobox").first()).toBeInViewport({ ratio: 1 });
  });
}

// With little content below it, the start of the transcript is near its end as well. Home still
// holds it there: the next change of the window's size must not pull the reader down.
async function expectStartHeldNearEnd(page: Page, log: Locator): Promise<void> {
  const original = page.viewportSize();
  if (original === null) throw new Error("The page has no viewport.");
  const overflow = (): Promise<number> =>
    log.evaluate((node) => node.scrollHeight - node.clientHeight);
  const resizeBy = async (change: number): Promise<void> => {
    const size = page.viewportSize();
    if (size === null) throw new Error("The page has no viewport.");
    await page.setViewportSize({ width: size.width, height: size.height + change });
  };
  // A region follows within 64 px of its end. The way back to the newest step takes some of that once
  // Home paused, so little is left to spare. Notices come and go: the size is found until it holds.
  await expect(async () => {
    const surplus = await overflow();
    if (surplus < 8 || surplus > 24) await resizeBy(surplus - 16);
    await page.keyboard.press("End");
    expect(await log.evaluate((node) => node.scrollTop)).toBeGreaterThanOrEqual(8);
    await page.keyboard.press("Home");
    await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBe(0);
    await framePainted(page);
    expect(await overflow()).toBeGreaterThan(8);
    expect(await overflow()).toBeLessThanOrEqual(64);
  }).toPass();
  const before = await log.evaluate((node) => node.clientHeight);
  await resizeBy(-8);
  await expect.poll(() => log.evaluate((node) => node.clientHeight)).not.toBe(before);
  // The region answers a new size in the same frame; two frames later nothing is left to come.
  await framePainted(page);
  expect(await log.evaluate((node) => node.scrollTop)).toBe(0);
  await page.setViewportSize(original);
}

for (const mode of MODES) {
  test(`active narrow transcript remains visible with expanded readiness ${mode.locale} @smoke`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 390, height: 860 });
    await page.addInitScript((locale) => {
      localStorage.setItem("keiko.locale", locale);
    }, mode.locale);
    const fixture = await installLiveCodingWorkbenchRuntime(page, {
      initialState: "running",
      eventCount: 100,
      runtimeAvailable: false,
    });
    // Registered after the fixture, whose catch-all sends unanswered reads to the real BFF: the
    // run's private channels meet the ingress refusal that a window without a session meets.
    await refuseLostSessionReads(page, [RUN_CHANNEL_READS]);
    await fixture.open();
    await expect(fixture.workbench).toHaveAttribute("data-state", "running");
    const log = fixture.workbench.getByRole("log");
    // Settle the fixture's channels before measuring keyboard scrolling of the bounded pane.
    await expect(fixture.workbench.getByTestId("coding-workbench-questions")).toHaveAttribute(
      "data-question-state",
      "unpaired",
    );
    await expect(log.locator("[data-activity-state]")).toHaveAttribute(
      "data-activity-state",
      "unavailable",
    );
    await selectWorkbenchAction(fixture.workbench, "information", mode.locale);
    await expect(
      fixture.workbench.getByRole("note").filter({ hasText: mode.skillsUnavailable }),
    ).toBeVisible();
    await expect(log.getByText(mode.mcpUnavailable)).toBeVisible();
    await expect(
      log.getByText(mode.locale === "en" ? "Changes" : "Änderungen", { exact: true }),
    ).toBeAttached();
    const details = fixture.workbench.locator("details").filter({
      has: page.getByTestId("coding-runtime-readiness"),
    });
    await details.locator("summary").click();
    await expect(details).toHaveAttribute("open", "");
    await expect(log).toBeInViewport({ ratio: 1 });
    expect((await log.boundingBox())?.height).toBeGreaterThanOrEqual(48);
    await page.keyboard.press("Escape");
    await expect(log).toHaveAttribute("tabindex", "0");
    await log.focus();
    await expect(log).toBeFocused();
    // Native focus can scroll nested panes; observe their visibility before navigation.
    await expect(log).toBeInViewport({ ratio: 1 });
    // Shorter than the shortest transcript, so its keyboard scrolling never depends on the notices.
    await page.setViewportSize({ width: 390, height: 700 });
    await expect
      .poll(() => log.evaluate((node) => node.scrollHeight - node.clientHeight > 80))
      .toBe(true);
    await page.keyboard.press("Home");
    await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBe(0);
    await expectStartHeldNearEnd(page, log);
    await page.keyboard.press("End");
    await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await expect(log).toBeInViewport({ ratio: 1 });
    expect(await log.evaluate((node) => node.parentElement?.scrollTop)).toBe(0);
    const evidencePath = info.outputPath("body-free-transcript-layout.json");
    await writeFile(
      evidencePath,
      JSON.stringify({
        frame: await fixture.workbench.boundingBox(),
        log: await log.boundingBox(),
        status: await fixture.workbench.getByTestId("coding-runtime-status").boundingBox(),
      }),
    );
    await info.attach("body-free-transcript-layout", {
      path: evidencePath,
      contentType: "application/json",
    });
    fixture.assertValidRequests();
  });
  // Each keystroke measures the draft anew. The input was one line high for that moment, the dock
  // lost its place and took it for a person scrolling up: the controls stayed below the window's edge.
  test(`the composer controls stay in the window while a long draft is typed ${mode.locale} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize(mode.overflowing);
    await page.addInitScript((locale) => {
      localStorage.setItem("keiko.locale", locale);
    }, mode.locale);
    await installRepositoryCatalog(page);
    const session = await loseSessionOnDemand(page);
    await page.goto("/");
    const draftRead = savedDraftRead(page);
    await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
    const region = page.getByRole("region", { name: "Coding Workbench", exact: true });
    await expect(
      region.getByRole("alert").filter({ hasText: mode.gitStatusUnavailable }),
    ).toBeVisible();
    const trigger = region.getByRole("combobox", { name: mode.authority });
    const draft = region.getByRole("textbox", { name: mode.draft });
    await draftRead();
    session.lose();
    await expect(region.getByTestId("coding-runtime-announcement")).toContainText(mode.attention);
    await draft.fill("");
    for (let line = 0; line < 12; line += 1) {
      await draft.press("End");
      await page.keyboard.type(`Line ${String(line)}`);
      await page.keyboard.press("Shift+Enter");
    }
    await page.keyboard.type("last");
    await expect(trigger).toBeInViewport({ ratio: 1 });
    // The whole dock ends at the window's edge, the composer's frame below the controls included.
    await expect
      .poll(() => trigger.evaluate(distanceFromScrollEnd), {
        message: "distance from the dock's end",
      })
      .toBeLessThanOrEqual(1);
    const controls = await trigger.boundingBox();
    const frame = await region.boundingBox();
    if (controls === null || frame === null) throw new Error("The Workbench has no geometry");
    expect(controls.y + controls.height).toBeLessThanOrEqual(frame.y + frame.height);
    await trigger.click({ trial: true });
    // The same long draft keeps the controls in the window at the desktop size.
    await page.setViewportSize({ width: mode.width, height: mode.height });
    await expect(trigger).toBeInViewport({ ratio: 1 });
    await trigger.click({ trial: true });
    await draft.fill("");
  });
  // The dock returns to its end when the browser moved it, never when a person did.
  test(`the dock stays where a person scrolled it while its status changes ${mode.locale}`, async ({
    page,
  }) => {
    await page.setViewportSize(mode.overflowing);
    await page.addInitScript((locale) => {
      localStorage.setItem("keiko.locale", locale);
    }, mode.locale);
    await installRepositoryCatalog(page);
    const session = await loseSessionOnDemand(page);
    await page.goto("/");
    await expect(page.getByRole("button", { name: mode.connect, exact: true })).toBeVisible();
    try {
      const draftRead = savedDraftRead(page);
      await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
      const region = page.getByRole("region", { name: "Coding Workbench", exact: true });
      const trigger = region.getByRole("combobox", { name: mode.authority });
      await expect(
        region.getByRole("alert").filter({ hasText: mode.gitStatusUnavailable }),
      ).toBeVisible();
      await session.asked;
      const draft = region.getByRole("textbox", { name: mode.draft });
      await draftRead();
      await stateDraft(
        draft,
        Array.from({ length: 12 }, (_, line) => `Line ${String(line)}`).join("\n"),
      );
      await expect.poll(() => trigger.evaluate(distanceFromScrollEnd)).toBeLessThanOrEqual(1);
      await framePainted(page);
      // The draft's own text moves first; what is left of the wheel moves the dock.
      await draft.hover({ position: { x: 40, y: 10 } });
      await expect
        .poll(async () => {
          await page.mouse.wheel(0, -200);
          return trigger.evaluate(distanceFromScrollEnd);
        })
        .toBeGreaterThan(10);
      session.lose();
      await expect(region.getByTestId("coding-runtime-announcement")).toContainText(mode.attention);
      await framePainted(page);
      expect(await trigger.evaluate(distanceFromScrollEnd)).toBeGreaterThan(10);
      await draft.fill("");
    } finally {
      session.lose();
    }
  });
  // The draft lives on the server and outlives a test, so each case states its own. Twelve lines fill
  // the narrow dock, where a longer status line has no room left to grow upward.
  // Project, location and branch stand above the input: a long draft takes them out of view, so there
  // the press goes to the chip in the row below it.
  for (const { timing, draftLines, chip, option } of [
    { timing: "during-press", draftLines: 0, chip: "choose", option: "fixture-repo" },
    { timing: "during-press", draftLines: 12, chip: "authority", option: /access|zugriff/u },
    { timing: "settled-control", draftLines: 0, chip: "choose", option: "fixture-repo" },
  ] as const) {
    test(`repository gesture survives real readiness reflow ${mode.locale} ${timing} with ${String(draftLines)} draft lines @smoke`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: mode.width, height: mode.height });
      await page.addInitScript((locale) => {
        localStorage.setItem("keiko.locale", locale);
      }, mode.locale);
      await installRepositoryCatalog(page);
      const session = await loseSessionOnDemand(page);
      await page.goto("/");
      await expect(page.getByRole("button", { name: mode.connect, exact: true })).toBeVisible();
      try {
        const draftRead = savedDraftRead(page);
        await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
        const region = page.getByRole("region", { name: "Coding Workbench", exact: true });
        const trigger = region.getByRole("combobox", { name: mode[chip] });
        await expect(trigger).toBeVisible();
        await expect(trigger).toBeEnabled();
        // #4349: the catalog's fixture folder has no checkout and no Git status, so both reads
        // fail and each adds a notice to the bottom-anchored composer, lifting the selector row.
        // Those notices arrive on their own schedule (Firefox CI answered the Git read during the
        // press); settle them first so the measurement isolates the readiness reflow.
        await expect(
          region.getByRole("alert").filter({ hasText: mode.checkoutUnavailable }),
        ).toBeVisible();
        await expect(
          region.getByRole("alert").filter({ hasText: mode.gitStatusUnavailable }),
        ).toBeVisible();
        await session.asked;
        const draft = region.getByRole("textbox", { name: mode.draft });
        const text = Array.from({ length: draftLines }, (_, line) => `Line ${String(line)}`).join(
          "\n",
        );
        await draftRead();
        await stateDraft(draft, text);
        const announcement = region.getByTestId("coding-runtime-announcement");
        if (timing === "settled-control") {
          session.lose();
          await expect(announcement).toContainText(mode.attention);
        }
        await framePainted(page);
        const before = await trigger.boundingBox();
        if (before === null) throw new Error("Repository trigger has no geometry");
        await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
        await page.mouse.down();
        if (timing === "during-press") {
          session.lose();
          await expect(announcement).toContainText(mode.attention);
        }
        // The pointer is still down.
        await framePainted(page);
        const after = await trigger.boundingBox();
        await page.mouse.up();
        const frame = await region.boundingBox();
        const evidencePath = info.outputPath("body-free-readiness-layout.json");
        await writeFile(
          evidencePath,
          JSON.stringify({
            before,
            after,
            frame,
            status: await region.getByTestId("coding-runtime-status").boundingBox(),
          }),
        );
        await info.attach("body-free-readiness-layout", {
          path: evidencePath,
          contentType: "application/json",
        });
        if (mode.locale === "de") {
          expect(frame?.width).toBeLessThanOrEqual(mode.width);
          expect(frame?.x).toBeGreaterThanOrEqual(0);
        }
        // A dock that scrolls snaps to whole pixels, so half a pixel is not a movement.
        expect(after).toEqual({ ...before, y: expect.any(Number) });
        expect(Math.abs((after?.y ?? Number.NaN) - before.y)).toBeLessThanOrEqual(0.5);
        await expect(trigger).toHaveAttribute("aria-expanded", "true");
        const menu = page.getByRole("listbox", { name: mode[chip] });
        await expect(menu).toBeVisible();
        await expect(menu.getByRole("option", { name: option })).toBeVisible();
        // Opening the list changes the dock once more. The selector stays where it was pressed.
        await framePainted(page);
        await expectUnmoved(trigger, before.y);
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
      } finally {
        session.lose();
      }
    });
  }
}
