import { expect, test, type Locator, type Page } from "@playwright/test";
import type { CodingWorkbenchNativeActionChange } from "@oscharko-dev/keiko-contracts";
import { workbenchEditSessionId } from "@oscharko-dev/keiko-contracts/editor-agent";
import { FIXTURE_RUN_ID } from "./support/coding-workbench-live-runtime-fixtures.js";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";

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
  { name: "push", state: "awaiting-approval", title: "Push", answers: ["Approve once", "Deny"] },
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
    answers: ["Approve once", "Deny"],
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
      await decision.offer?.(page);
      await fixture.open();

      const dock = fixture.workbench.locator('[data-decision="true"]');
      const title = dock.getByRole("heading", { name: decision.title, exact: true });
      const answers = decision.answers.map((name) =>
        dock.getByRole("button", { name, exact: true }),
      );
      await expect(title).toBeInViewport({ ratio: 1 });
      expect(await titleCovered(dock, decision.title, decision.answers[0])).toBe(0);
      for (const answer of answers) await expect(answer).toBeInViewport({ ratio: 1 });
      for (const answer of answers) await answer.click({ trial: true });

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
  await page.keyboard.press("1");
  await expect.poll(() => fixture.approvalDecisionCount()).toBe(1);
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

// #4931: the server lets go of a worktree it cannot open any more. The window used to take "Local"
// as its default then and bound the person's own checkout, so the next run worked there unasked.
test("a window whose worktree is gone asks where to work and binds nothing @smoke", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const fixture = await installLiveCodingWorkbenchRuntime(page);
  await fixture.open();
  const start = fixture.workbench.getByRole("button", { name: "Start coding run" });
  await fixture.workbench.getByLabel("Task instructions").fill("Continue");
  await expect(start).not.toHaveAttribute("aria-disabled", "true");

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
  await page.reload();

  const notice = fixture.workbench.getByTestId("coding-worktree-lost");
  await expect(notice).toContainText("This worktree is no longer available");
  await expect(notice.getByRole("button", { name: "New worktree" })).toBeInViewport({ ratio: 1 });
  await expect(notice.getByRole("button", { name: "Work in Local" })).toBeInViewport({ ratio: 1 });
  await expect(start).toHaveAttribute("aria-disabled", "true");
  expect(writes).toEqual([]);
});
