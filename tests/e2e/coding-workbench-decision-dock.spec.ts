import { expect, test, type Locator, type Page } from "@playwright/test";
import type { CodingWorkbenchNativeActionChange } from "@oscharko-dev/keiko-contracts";
import { workbenchEditSessionId } from "@oscharko-dev/keiko-contracts/editor-agent";
import { FIXTURE_RUN_ID } from "./support/coding-workbench-live-runtime-fixtures.js";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";
import { readToEnd } from "./support/decision-card.js";

// The dock is bound to a share of the window and a card opens at its title. In a laptop-sized window
// the answers of a waiting decision were below what the dock showed, with nothing pointing at them.

const LONG_FILE = "src/settings/defaults.ts";
const LONG_PATCH = [
  `diff --git a/${LONG_FILE} b/${LONG_FILE}`,
  `--- a/${LONG_FILE}`,
  `+++ b/${LONG_FILE}`,
  "@@ -1,1 +1,80 @@",
  "-export const DEFAULTS = {};",
  ...Array.from(
    { length: 80 },
    (_, line) => `+export const DEFAULT_${String(line)} = ${String(line)};`,
  ),
  "",
].join("\n");

async function offerQuestion(page: Page, multiple: boolean): Promise<void> {
  const options = Array.from({ length: 12 }, (_, index) => ({
    label: `Place ${String(index + 1)}`,
    description: "Keeps the setting beside the code that reads it.",
  }));
  await page.route(`**/runs/${FIXTURE_RUN_ID}/questions*`, (route) =>
    route.fulfill({
      json: {
        session: "active",
        questions: [
          {
            id: "que_storage",
            questions: [
              {
                question: "Where should the settings live?",
                header: "Storage",
                options,
                multiple,
              },
            ],
          },
        ],
      },
    }),
  );
}

async function offerLongEdit(page: Page): Promise<void> {
  const event = {
    schemaVersion: "1",
    eventId: "event-long-edit",
    type: "action",
    action: {
      schemaVersion: "1",
      actionId: "action-long-edit",
      idempotencyKey: "action-long-edit",
      sessionId: workbenchEditSessionId(FIXTURE_RUN_ID),
      type: "applyChangeset",
      requiresReview: true,
      changeset: {
        patch: LONG_PATCH,
        files: [{ file: LONG_FILE, expectedContentHash: "a".repeat(64) }],
      },
    },
  };
  await page.route("**/api/editor/agent/events*", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: `event: editor-agent:action\ndata: ${JSON.stringify(event)}\n\n`,
    }),
  );
}

// The same long change as the governed edit, asked by OpenCode's own edit tool: without file headers.
const NATIVE_EDIT: readonly CodingWorkbenchNativeActionChange[] = [
  { path: LONG_FILE, status: "modified", patch: LONG_PATCH.slice(LONG_PATCH.indexOf("@@")) },
  { path: "src/settings/index.ts", previousPath: "src/settings.ts", status: "modified", patch: "" },
  { path: "src/settings/legacy.ts", status: "deleted", patch: "@@ -1,1 +0,0 @@\n-export {};\n" },
];

interface Decision {
  readonly name: string;
  readonly state: "awaiting-approval" | "running";
  readonly offer?: (page: Page) => Promise<void>;
  readonly nativeEdit?: readonly CodingWorkbenchNativeActionChange[];
  readonly title: string;
  readonly answers: readonly [string, string];
}

const DECISIONS: readonly Decision[] = [
  { name: "push", state: "awaiting-approval", title: "Push", answers: ["Allow once", "Deny"] },
  {
    name: "long edit",
    state: "running",
    offer: offerLongEdit,
    title: "Review the proposed file change",
    answers: ["Apply change", "Reject change"],
  },
  {
    name: "native edit",
    state: "awaiting-approval",
    nativeEdit: NATIVE_EDIT,
    title: "May Keiko change these 3 files?",
    answers: ["Allow once", "Deny"],
  },
  {
    name: "question with many answers",
    state: "running",
    offer: (page) => offerQuestion(page, true),
    title: "Where should the settings live?",
    answers: ["Send answer", "Reject question"],
  },
];

// The third is what a 1440 x 900 screen leaves at 200 % zoom; in the last one the chips wrap.
const WINDOWS = [
  { width: 900, height: 640 },
  { width: 1280, height: 720 },
  { width: 720, height: 450 },
  { width: 390, height: 490 },
] as const;

/**
 * Tabs through the card and returns every stop that the pinned answers cover. A diff taller than the
 * room above them is a stop too: it only has to fill that room.
 */
async function walkFocus(page: Page, bar: Locator): Promise<string[]> {
  const covered: string[] = [];
  let last = -1;
  for (;;) {
    await page.keyboard.press("Tab");
    const stop = await bar.evaluate((answers) => {
      const focused = document.activeElement;
      const node = answers.closest("form, section");
      const dock = answers.closest("[data-decision]")?.getBoundingClientRect();
      if (node === null || dock === undefined || focused === null) return null;
      if (focused === node || !node.contains(focused)) return null;
      const box = focused.getBoundingClientRect();
      const bar = answers.getBoundingClientRect();
      const before = answers.compareDocumentPosition(focused) & Node.DOCUMENT_POSITION_PRECEDING;
      const [top, bottom] = before ? [dock.top, bar.top] : [bar.bottom, dock.bottom];
      const shown = Math.min(box.bottom, bottom) - Math.max(box.top, top);
      return {
        index: [...node.querySelectorAll("*")].indexOf(focused),
        name: `${focused.tagName} ${focused.textContent.slice(0, 40)}`,
        covered: !answers.contains(focused) && shown < Math.min(box.height, bottom - top) - 1,
      };
    });
    if (stop === null) break;
    expect(stop.index, "focus follows the order of the card").toBeGreaterThan(last);
    last = stop.index;
    if (stop.covered) covered.push(stop.name);
  }
  expect(last, "Tab reaches the card").toBeGreaterThan(-1);
  return covered;
}

/** How far the row of a card's answers reaches over that card's title, in pixels. */
async function titleCovered(dock: Locator, title: string, answer: string): Promise<number> {
  const heading = await dock.getByRole("heading", { name: title, exact: true }).boundingBox();
  const row = await dock
    .getByRole("button", { name: answer, exact: true })
    .locator("xpath=..")
    .boundingBox();
  if (heading === null || row === null) throw new Error("Missing decision card geometry.");
  return Math.max(0, Math.round(heading.y + heading.height - row.y));
}

/** Whether a press on the button's middle lands on the button itself. */
async function reachable(button: Locator): Promise<boolean> {
  return button.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return node.contains(hit);
  });
}

for (const decision of DECISIONS) {
  for (const { width, height } of WINDOWS) {
    const size = `${String(width)}x${String(height)}`;
    test(`${decision.name}: title and answers are in view at once ${size} @smoke`, async ({
      page,
      browserName,
    }) => {
      await page.setViewportSize({ width, height });
      const fixture = await installLiveCodingWorkbenchRuntime(page, {
        initialState: decision.state,
        nativeEdit: decision.nativeEdit,
      });
      // A failed read above the conversation gives way to the decision (#4947).
      await page.route(`**/runs/${FIXTURE_RUN_ID}/skills`, (route) =>
        route.fulfill({ status: 500, json: { error: { code: "INTERNAL" } } }),
      );
      await decision.offer?.(page);
      await fixture.open();
      await expect(fixture.workbench.getByTestId("coding-skills-unread")).toBeAttached();

      const dock = fixture.workbench.locator('[data-decision="true"]');
      const title = dock.getByRole("heading", { name: decision.title, exact: true });
      const answers = decision.answers.map((name) =>
        dock.getByRole("button", { name, exact: true }),
      );
      await expect(title).toBeInViewport({ ratio: 1 });
      expect(await titleCovered(dock, decision.title, decision.answers[0])).toBe(0);
      for (const answer of answers) await expect(answer).toBeInViewport({ ratio: 1 });
      // Nothing lies over an answer, also over a yes that still waits for the card to be read.
      for (const answer of answers) expect(await reachable(answer)).toBe(true);

      // The conversation keeps a readable rest above the dock.
      const log = await fixture.workbench.getByRole("log").boundingBox();
      expect(log?.height ?? 0).toBeGreaterThanOrEqual(48);

      // The pinned bar hides what scrolls under it, in both themes.
      const bar = dock.getByRole("button", { name: decision.answers[0] }).locator("xpath=..");
      for (const theme of ["light", "dark"]) {
        await page.evaluate((next) => {
          document.documentElement.setAttribute("data-theme", next);
        }, theme);
        const alpha = await bar.evaluate((node) => {
          const canvas = document.createElement("canvas").getContext("2d");
          if (canvas === null) return undefined;
          // A colour the canvas cannot read leaves this one, which is not opaque.
          canvas.fillStyle = "rgba(0, 0, 0, 0)";
          canvas.fillStyle = getComputedStyle(node).backgroundColor;
          canvas.fillRect(0, 0, 1, 1);
          return canvas.getImageData(0, 0, 1, 1).data[3];
        });
        expect(alpha, `opaque in ${theme}`).toBe(255);
      }

      // The answers are in view already: reaching them moves nothing away.
      for (const answer of decision.answers) {
        await dock.getByRole("button", { name: answer, exact: true }).focus();
        await expect(title, `the title stays at ${answer}`).toBeInViewport({ ratio: 1 });
      }

      // Engines differ in what Tab stops at, so the reference engine alone walks the card.
      if (browserName !== "chromium") return;
      await title.focus();
      expect(await walkFocus(page, bar), "focus under the pinned answers").toEqual([]);
    });
  }
}

test("a native edit shows its whole change, also large, and is approved once @smoke", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const fixture = await installLiveCodingWorkbenchRuntime(page, {
    initialState: "awaiting-approval",
    nativeEdit: NATIVE_EDIT,
  });
  await fixture.open();
  const dock = fixture.workbench.locator('[data-decision="true"]');
  const change = dock.getByRole("region", { name: "The change Keiko would write" });
  await expect(change).toContainText("export const DEFAULTS = {};");
  await expect(change).toContainText("export const DEFAULT_79 = 79;");
  await expect(change).toContainText("will be deleted");
  await expect(change).toContainText("No line changes.");

  await dock.getByRole("button", { name: "Open large" }).click();
  const viewer = page.getByRole("dialog", { name: "The change Keiko would write" });
  await expect(viewer).toContainText("export const DEFAULT_79 = 79;");
  await page.keyboard.press("1");
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
  await expect(dock.getByRole("button", { name: "Open large" })).toBeFocused();
  expect(fixture.approvalDecisionCount()).toBe(0);
  // The change is longer than the window: its number answers once the end was in view.
  await readToEnd(dock, dock.getByRole("button", { name: "Allow once" }));
  await page.keyboard.press("1");
  await expect.poll(() => fixture.approvalDecisionCount()).toBe(1);
});

// A name without a place to break used to push the words and the counts out of the card.
test("a long file name leaves the kind of change and the counts in sight @smoke", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await installLiveCodingWorkbenchRuntime(page, {
    initialState: "awaiting-approval",
    nativeEdit: [
      {
        path: "src/app/components/desktop/widgets/settings/ApplicationSettingsConfirmationDialog.ts",
        status: "deleted",
        patch: "@@ -1,1 +0,0 @@\n-export {};\n",
      },
    ],
  });
  await fixture.open();
  const change = fixture.workbench.getByRole("region", { name: "The change Keiko would write" });
  await change.scrollIntoViewIfNeeded();
  const card = await change.boundingBox();
  for (const text of [/^will be deleted$/u, /^[-−]1$/u]) {
    const box = await change.getByText(text).first().boundingBox();
    expect(box, String(text)).not.toBeNull();
    expect((box?.x ?? 0) + (box?.width ?? 0), String(text)).toBeLessThanOrEqual(
      (card?.x ?? 0) + (card?.width ?? 0),
    );
  }
});

// One question with one choice is answered by its options themselves: they are the list that scrolls,
// and the row below them, which only rejects the question, is not pinned over them.
for (const { width, height } of WINDOWS) {
  test(`a question answered by its options starts with them ${String(width)}x${String(height)} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
    await offerQuestion(page, false);
    await fixture.open();

    const dock = fixture.workbench.locator('[data-decision="true"]');
    await expect(
      dock.getByRole("heading", { name: "Where should the settings live?" }),
    ).toBeInViewport({ ratio: 1 });
    const first = dock.getByRole("button", { name: /Place 1\b/u });
    await expect(first).toBeInViewport({ ratio: 0.5 });
    await expect(dock.getByRole("button", { name: "Reject question" })).not.toBeInViewport();
  });
}

for (const { width, height } of WINDOWS) {
  test(`a missing answer is named where it was sent ${String(width)}x${String(height)} @smoke`, async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width, height });
    const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
    await offerQuestion(page, true);
    await fixture.open();
    const dock = fixture.workbench.locator('[data-decision="true"]');
    const send = dock.getByRole("button", { name: "Send answer" });
    await send.click();
    await expect(dock.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect(dock.getByRole("button", { name: "Reject question" })).toBeInViewport({
      ratio: 1,
    });
    const heading = "Where should the settings live?";
    await expect(dock.getByRole("heading", { name: heading })).toBeInViewport({ ratio: 1 });
    expect(await titleCovered(dock, heading, "Send answer")).toBe(0);

    if (browserName !== "chromium") return;
    await dock.getByRole("heading", { name: heading }).focus();
    expect(await walkFocus(page, send.locator("xpath=..")), "focus under the row").toEqual([]);
  });
}

// The answers of a card further down reach the end of the dock before its title does.
for (const { width, height } of WINDOWS) {
  test(`two waiting decisions keep both titles free ${String(width)}x${String(height)} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const fixture = await installLiveCodingWorkbenchRuntime(page, { initialState: "running" });
    await offerQuestion(page, true);
    await offerLongEdit(page);
    await fixture.open();
    const dock = fixture.workbench.locator('[data-decision="true"]');
    await expect(dock.getByRole("button", { name: "Send answer" })).toBeAttached();
    await expect(dock.getByRole("button", { name: "Apply change" })).toBeAttached();
    const end = await dock.evaluate((node) => node.scrollHeight - node.clientHeight);
    const steps = Math.ceil(end / 60);
    for (let step = 0; step <= steps; step += 1) {
      const top = Math.min(end, step * 60);
      await dock.evaluate((node, to) => {
        node.scrollTop = to;
      }, top);
      const covered = [
        await titleCovered(dock, "Where should the settings live?", "Send answer"),
        await titleCovered(dock, "Review the proposed file change", "Apply change"),
      ];
      expect(covered, `scrolled by ${String(top)}`).toEqual([0, 0]);
    }
  });
}

/** The server no longer has the worktree this window worked in; the returned list collects its writes. */
async function loseWorktree(page: Page): Promise<string[]> {
  const writes: string[] = [];
  await page.route("**/api/task-workspaces**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (route.request().method() !== "GET") {
      if (!pathname.endsWith("/reconciliation")) writes.push(pathname);
      await route.fallback();
      return;
    }
    await route.fulfill({
      json: pathname.endsWith("/active") ? { active: null } : { instances: [] },
    });
  });
  return writes;
}

/** Git answers for the window's folder that it does not serve it. */
async function refuseBranches(page: Page, state: string, reason: string): Promise<void> {
  await page.route("**/api/git/branches**", async (route) => {
    const root = new URL(route.request().url()).searchParams.get("root");
    await route.fulfill({
      json: { schemaVersion: "1", root, state, available: false, reason, branches: [] },
    });
  });
}

/**
 * The layout of an older Keiko, which did not record where a window worked. `chosen`: the person
 * picked "Worktree" there while the window followed a project, so it names no repository either.
 */
async function forgetWorkPlace(page: Page, chosen = false): Promise<void> {
  await page.addInitScript((choice) => {
    const recorded = new Set([
      "executionLocation",
      "followedWorktreeRoots",
      "followedWorktreeTasks",
      "localWorkRoots",
      "workPlacesRecorded",
      ...(choice ? ["executionLocationRoot", "repositoryPath", "repositoryPinned"] : []),
    ]);
    // The key carries the owner of the layout behind this name.
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith("keiko.workspace.v4")) continue;
      const layout: unknown = JSON.parse(localStorage.getItem(key) ?? "null", (name, value) => {
        if (recorded.has(name)) return undefined;
        if (choice && name === "cfg")
          return { ...(value as object), executionLocation: "worktree" };
        return value as unknown;
      });
      localStorage.setItem(key, JSON.stringify(layout));
    }
  }, chosen);
}

const PLACE_QUESTIONS = {
  lost: {
    en: "This worktree is no longer available",
    de: "Dieser Worktree ist nicht mehr verfügbar",
  },
  unknown: {
    en: "Where should the next run work?",
    de: "Wo soll der nächste Lauf arbeiten?",
  },
  folder: {
    en: "Work directly in this folder?",
    de: "Direkt in diesem Ordner arbeiten?",
  },
} as const;
const PLACE_ANSWERS = {
  en: ["New worktree", "Work in Local"],
  de: ["Neuer Worktree", "Lokal arbeiten"],
} as const;
const PLACE_CASES = (["lost", "unknown", "folder"] as const).flatMap((question) =>
  (["en", "de"] as const).map((locale) => ({ question, locale })),
);

for (const { question, locale } of PLACE_CASES) {
  for (const { width, height } of WINDOWS) {
    const size = `${String(width)}x${String(height)}`;
    test(`${question} place of work: question and answers are in view at once ${locale} ${size} @smoke`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      const fixture = await installLiveCodingWorkbenchRuntime(page);
      await fixture.open();
      await loseWorktree(page);
      if (question !== "lost") await forgetWorkPlace(page);
      if (question === "folder") await refuseBranches(page, "unavailable", "not-a-repository");
      await page.evaluate((next) => {
        localStorage.setItem("keiko.locale", next);
      }, locale);
      await page.reload();

      const title = PLACE_QUESTIONS[question][locale];
      const notice = page.getByTestId("coding-worktree-lost");
      await expect(notice.getByText(title, { exact: true })).toBeInViewport({ ratio: 1 });
      const answers = PLACE_ANSWERS[locale].slice(question === "folder" ? 1 : 0);
      await expect(notice.getByRole("button")).toHaveCount(answers.length);
      for (const name of answers) {
        const answer = notice.getByRole("button", { name, exact: true });
        await expect(answer).toBeInViewport({ ratio: 1 });
        await answer.click({ trial: true });
        await answer.focus();
        await expect(notice.getByText(title, { exact: true })).toBeInViewport({ ratio: 1 });
      }
    });
  }
}

/** Types the draft and waits until the server has stored it: under `page.route` a reload cuts it off. */
async function saveDraft(page: Page, workbench: Locator, text: string): Promise<void> {
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname.startsWith("/api/coding-workbench/drafts/") &&
      (response.request().postData() ?? "").includes(`"text":${JSON.stringify(text)}`),
  );
  await workbench.getByLabel("Task instructions").fill(text);
  expect((await saved).ok()).toBe(true);
}

// #4931: the server lets go of a worktree it cannot open any more. The window used to take "Local"
// as its default then and bound the person's own checkout, so the next run worked there unasked.
test("a window whose worktree is gone asks where to work and binds nothing @smoke", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await fixture.open();
  const start = fixture.workbench.getByRole("button", { name: "Start coding run" });
  await saveDraft(page, fixture.workbench, "Continue");
  await expect(start).not.toHaveAttribute("aria-disabled", "true");

  const writes = await loseWorktree(page);
  await page.reload();

  const notice = fixture.workbench.getByTestId("coding-worktree-lost");
  await expect(notice).toContainText("This worktree is no longer available");
  await expect(notice.getByRole("button", { name: "New worktree" })).toBeInViewport({ ratio: 1 });
  await expect(notice.getByRole("button", { name: "Work in Local" })).toBeInViewport({ ratio: 1 });
  await expect(fixture.workbench.getByLabel("Task instructions")).toHaveValue("Continue");
  await expect(start).toHaveAttribute("aria-disabled", "true");
  expect(writes).toEqual([]);

  // The draft lives on the server and outlives this test.
  await saveDraft(page, fixture.workbench, "");
});

// The window followed a project whose worktree is gone, so it shows the folder Keiko was started
// from. The worktree chosen for the other project is no choice for this one.
for (const [folder, title] of [
  ["repository", "Where should the next run work?"],
  ["ordinary folder", "Work directly in this folder?"],
] as const) {
  test(`an older worktree choice opens nothing in the ${folder} Keiko was started from @smoke`, async ({
    page,
  }) => {
    const fixture = await installLiveCodingWorkbenchRuntime(page);
    await fixture.open();
    const writes = await loseWorktree(page);
    await forgetWorkPlace(page, true);
    if (folder !== "repository") await refuseBranches(page, "unavailable", "not-a-repository");
    await page.reload();

    await expect(fixture.workbench.getByTestId("coding-worktree-lost")).toContainText(title);
    expect(writes).toEqual([]);
  });
}

test("a repository of another account is named once, without a question it cannot answer @smoke", async ({
  page,
}) => {
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await fixture.open();
  const writes = await loseWorktree(page);
  await forgetWorkPlace(page);
  await refuseBranches(page, "unsafe", "unsafe-repository");
  await page.reload();

  const cause = "Git does not open this repository because its folder belongs to another account.";
  await expect(fixture.workbench.getByRole("alert").filter({ hasText: cause })).toHaveCount(1);
  await expect(fixture.workbench.getByTestId("coding-worktree-lost")).toHaveCount(0);
  await expect(fixture.workbench.getByText(/could not be opened/u)).toHaveCount(0);
  expect(writes).toEqual([]);
});

// A yes is offered only for what the person could see: while text of the card is still hidden
// behind the pinned answers, allowing waits and "Read on" leads to it.
const ALLOW_DECISIONS = DECISIONS.filter((decision) => !decision.name.startsWith("question"));
const SMALL_WINDOWS = [...WINDOWS, { width: 612, height: 454 }];

/** Boxes in the card that hide text of their own, which "Read on" could not lead past. */
async function hiddenBoxes(bar: Locator): Promise<string[]> {
  return bar.evaluate((answers) => {
    const card = answers.closest("form, section");
    const hidden: string[] = [];
    for (const node of card?.querySelectorAll<HTMLElement>("*") ?? []) {
      if (node.clientHeight <= 1) continue;
      const style = getComputedStyle(node);
      const tall = style.overflowY !== "visible" && node.scrollHeight > node.clientHeight + 1;
      const wide = style.overflowX !== "visible" && node.scrollWidth > node.clientWidth + 1;
      if (tall || wide) hidden.push(node.className);
    }
    return hidden;
  });
}

/** Whether the end of the card's text stands in view, above the pinned answers. */
async function endInView(bar: Locator): Promise<boolean> {
  return bar.evaluate((answers) => {
    const end = answers.previousElementSibling?.matches("[data-decision-end]")
      ? answers.previousElementSibling
      : null;
    const dock = answers.closest("[data-decision]");
    if (end === null || dock === null) return false;
    const mark = end.getBoundingClientRect();
    const view = dock.getBoundingClientRect();
    return mark.top >= view.top - 1 && mark.bottom <= answers.getBoundingClientRect().top + 1;
  });
}

for (const decision of ALLOW_DECISIONS) {
  for (const { width, height } of SMALL_WINDOWS) {
    test(`${decision.name}: allowing waits for the end of the card ${String(width)}x${String(height)} @smoke`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      const fixture = await installLiveCodingWorkbenchRuntime(page, {
        initialState: decision.state,
        nativeEdit: decision.nativeEdit,
      });
      await decision.offer?.(page);
      await fixture.open();
      const dock = fixture.workbench.locator('[data-decision="true"]');
      const allow = dock.getByRole("button", { name: decision.answers[0], exact: true });
      await expect(allow).toBeVisible();
      const bar = allow.locator("..");
      const readOn = dock.getByRole("button", { name: "Read on" });
      const held = async (): Promise<boolean> =>
        (await allow.getAttribute("aria-disabled")) === "true";

      await expect.poll(async () => (await held()) || (await endInView(bar))).toBe(true);
      expect(await hiddenBoxes(bar), "text that only its own box scrolls to").toEqual([]);
      // The long changes never fit these windows: there the yes must wait, or this test is empty.
      if (decision.name !== "push") expect(await held()).toBe(true);
      if (await held()) {
        await expect(readOn).toBeInViewport({ ratio: 1 });
        await allow.focus();
        await page.keyboard.press("1");
        await page.keyboard.press("Enter");
        await allow.click({ force: true });
        expect(fixture.approvalDecisionCount(), "nothing is allowed unseen").toBe(0);
        // Every step moves on; the card ends within a bounded number of them.
        await readToEnd(dock, allow);
        await expect.poll(() => endInView(bar)).toBe(true);
        await expect(allow).not.toHaveAttribute("aria-disabled", "true");
        await expect(readOn).toBeHidden();
      }
    });
  }
}

// A change too large to show at once is paged: beside the yes it says which part is on screen.
// Many files, so that the one shown can stand far down the file list.
const PAGED_EDIT: readonly CodingWorkbenchNativeActionChange[] = Array.from(
  { length: 30 },
  (_, file) => ({
    path: `src/generated/table-${String(file + 1)}.ts`,
    status: "added",
    patch: `@@ -0,0 +1,100 @@\n${"+export const ROW = 1;\n".repeat(100)}`,
  }),
);

for (const { width, height } of SMALL_WINDOWS) {
  test(`paged edit: the part shown is said beside the answers ${String(width)}x${String(height)} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => {
      localStorage.setItem("keiko.locale", "de");
    });
    const fixture = await installLiveCodingWorkbenchRuntime(page, {
      initialState: "awaiting-approval",
      nativeEdit: PAGED_EDIT,
    });
    await fixture.open();
    const dock = fixture.workbench.locator('[data-decision="true"]');
    const note = dock.getByText(/^Angezeigt: Teil \d+ von 30\. Betroffene Dateien: 30\.$/u);
    const others = dock.getByRole("button", { name: "Weitere Seiten" });
    await expect(note).toBeInViewport({ ratio: 1 });
    await expect(others).toBeInViewport({ ratio: 1 });
    for (const name of ["Einmal erlauben", "Ablehnen", "Weitere Seiten", "Weiterlesen"]) {
      const button = dock.getByRole("button", { name, exact: true });
      await expect(button).toBeInViewport({ ratio: 1 });
      expect(await reachable(button), name).toBe(true);
    }
    expect(await titleCovered(dock, "Darf Keiko diese 30 Dateien ändern?", "Einmal erlauben")).toBe(
      0,
    );
    const last = dock.getByRole("button", { name: /table-30\.ts/u });
    await last.click();
    await others.click();
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport({ ratio: 1 });
    expect(await reachable(last)).toBe(true);
    await expect(note).toHaveText("Angezeigt: Teil 30 von 30. Betroffene Dateien: 30.");
  });
}

async function bottom(target: Locator): Promise<number> {
  const box = await target.boundingBox();
  if (box === null) throw new Error("not rendered");
  return box.y + box.height;
}

// A small screen at 200 % zoom leaves a window too short for a card, its answers and the composer.
for (const decision of DECISIONS) {
  test(`${decision.name}: every answer can be brought into view 450x380 @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 450, height: 380 });
    const fixture = await installLiveCodingWorkbenchRuntime(page, {
      initialState: decision.state,
      nativeEdit: decision.nativeEdit,
    });
    await decision.offer?.(page);
    await fixture.open();
    const dock = fixture.workbench.locator('[data-decision="true"]');
    await expect(dock.getByRole("heading", { name: decision.title, exact: true })).toBeVisible();
    // The whole dock lies inside the window, so scrolling within it reaches all of the card.
    expect(await bottom(dock)).toBeLessThanOrEqual((await bottom(fixture.workbench)) + 1);
    for (const name of decision.answers) {
      const answer = dock.getByRole("button", { name, exact: true });
      await answer.focus();
      await expect(answer).toBeInViewport({ ratio: 1 });
      expect(await reachable(answer), name).toBe(true);
    }
  });
}

test("paged edit: every answer can be brought into view in German 450x380 @smoke", async ({
  page,
}) => {
  await page.setViewportSize({ width: 450, height: 380 });
  await page.addInitScript(() => {
    localStorage.setItem("keiko.locale", "de");
  });
  const fixture = await installLiveCodingWorkbenchRuntime(page, {
    initialState: "awaiting-approval",
    nativeEdit: PAGED_EDIT,
  });
  await fixture.open();
  const dock = fixture.workbench.locator('[data-decision="true"]');
  // "Read on" leaves the row once the card was read to its end, so it is looked at first.
  for (const name of ["Weiterlesen", "Einmal erlauben", "Ablehnen", "Weitere Seiten"]) {
    const button = dock.getByRole("button", { name, exact: true });
    // Focus alone brings it up. A further wheel step moves the window's own content in Firefox, at
    // the end of the card, and takes the button out of view again.
    await button.focus();
    await expect(button).toBeInViewport({ ratio: 1 });
    expect(await reachable(button), name).toBe(true);
  }
});

// Wide but low: the pinned row fits, so the answers of a very large change are there at once.
for (const { width, height } of [
  { width: 800, height: 420 },
  { width: 1280, height: 380 },
]) {
  test(`paged edit: the answers are in view at once ${String(width)}x${String(height)} @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    const fixture = await installLiveCodingWorkbenchRuntime(page, {
      initialState: "awaiting-approval",
      nativeEdit: PAGED_EDIT,
    });
    await fixture.open();
    const dock = fixture.workbench.locator('[data-decision="true"]');
    for (const name of ["Allow once", "Deny", "Other pages"]) {
      const button = dock.getByRole("button", { name, exact: true });
      await expect(button).toBeInViewport({ ratio: 1 });
      expect(await reachable(button), name).toBe(true);
    }
  });
}
