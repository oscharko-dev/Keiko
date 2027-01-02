// The composer keeps ONE row of controls at every supported window width, in the Coding Workbench
// while a task runs and in Chat with a voice conversation on offer, and hides nothing on the way:
// what leaves the row stands behind the plus (design-system/components.html#composer-narrow).
import { expect, test, type Locator, type Page } from "@playwright/test";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";
import { openChatComposer } from "./support/chat-composer.js";
import { activateChatModel } from "./support/chat-model-activation.js";
import { fakeDictationMediaInit } from "./support/dictation-media.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const WIDTHS = [1000, 760, 640, 520, 440, 400, 360, 330] as const;

const FULL_VOICE = {
  voice: {
    available: true,
    profile: "full-realtime",
    capabilities: { speechToText: true, speechOutput: true, realtimeVoice: true },
    transport: { websocketControl: true, webrtcMedia: true },
    availableVoicePersonas: ["male", "female", "neutral"],
    providerLocality: "azure-foundry",
  },
} as const;
const DICTATION_ONLY = {
  voice: {
    ...FULL_VOICE.voice,
    profile: "speech-to-text",
    capabilities: { speechToText: true, speechOutput: false, realtimeVoice: false },
    transport: { websocketControl: true, webrtcMedia: false },
  },
} as const;

interface RowFacts {
  readonly controls: number;
  readonly rows: number;
  readonly outside: readonly string[];
  readonly overlaps: number;
}

async function setWindowWidth(frame: Locator, width: number): Promise<void> {
  await frame.evaluate(async (node, value) => {
    node.style.width = `${String(value)}px`;
    for (let i = 0; i < 4; i += 1) await new Promise((done) => requestAnimationFrame(done));
  }, width);
}

/** Every visible control of the row, measured: one centre line, inside the row, none over another. */
async function rowFacts(bar: Locator): Promise<RowFacts> {
  return bar.evaluate((node) => {
    const frame = node.getBoundingClientRect();
    const boxes = [...node.querySelectorAll<HTMLElement>("button")]
      .map((button) => ({
        name: button.getAttribute("aria-label") ?? button.textContent,
        box: button.getBoundingClientRect(),
      }))
      .filter(({ box }) => box.width > 1 && box.height > 1);
    const centres = boxes.map(({ box }) => (box.top + box.bottom) / 2).sort((a, b) => a - b);
    let rows = 0;
    let last = Number.NEGATIVE_INFINITY;
    for (const centre of centres) {
      if (centre - last > 6) rows += 1;
      last = centre;
    }
    const overlaps = boxes.filter(({ box: a }, i) =>
      boxes.slice(i + 1).some(({ box: b }) => a.left < b.right - 1 && b.left < a.right - 1),
    ).length;
    const outside = boxes
      .filter(({ box }) => box.left < frame.left - 1 || box.right > frame.right + 1)
      .map(({ name }) => name);
    return { controls: boxes.length, rows, outside, overlaps };
  });
}

/** Project, location and branch above the input of a new task: one line, inside the window. */
async function placeRow(frame: Locator): Promise<{ rows: number; cut: readonly string[] }> {
  return frame.locator("[data-task-place]").evaluate((node) => {
    const edge = node.getBoundingClientRect().right + 1;
    // A branch that a narrow strip takes behind "…" has no box of its own.
    const chips = [...node.querySelectorAll<HTMLElement>("[role=combobox]")].filter(
      (chip) => chip.getClientRects().length > 0,
    );
    const tops = new Set(chips.map((chip) => Math.round(chip.getBoundingClientRect().top)));
    const cut = chips.filter((chip) => chip.getBoundingClientRect().right > edge);
    return { rows: tops.size, cut: cut.map((chip) => chip.getAttribute("aria-label") ?? "") };
  });
}

async function expectOneRow(bar: Locator, width: number): Promise<void> {
  const facts = await rowFacts(bar);
  expect(facts.controls, `controls at ${String(width)} px`).toBeGreaterThan(3);
  expect({ width, rows: facts.rows, outside: facts.outside, overlaps: facts.overlaps }).toEqual({
    width,
    rows: 1,
    outside: [],
    overlaps: 0,
  });
}

/** What a control opens stays between the sides of its window. */
async function expectInside(panel: Locator, frame: Locator): Promise<void> {
  const [inner, outer] = [await panel.boundingBox(), await frame.boundingBox()];
  if (inner === null || outer === null) throw new Error("A panel or its window is not shown.");
  expect(inner.x).toBeGreaterThanOrEqual(outer.x);
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
}

async function openWorkbench(page: Page, state: "running" | "paused" | null): Promise<Locator> {
  await installLiveCodingWorkbenchRuntime(page, state === null ? {} : { initialState: state });
  await page.addInitScript(fakeDictationMediaInit("grant"));
  await page.route("**/api/voice/capability", (route) => route.fulfill({ json: DICTATION_ONLY }));
  await page.route(/runtime\/readiness/u, async (route) => {
    const mode =
      new URL(route.request().url()).searchParams.get("requestedMode") ?? "governed-assist";
    await route.fulfill({
      json: {
        schemaVersion: "1",
        requestedMode: mode,
        deploymentCeiling: "autonomous-delivery",
        effectiveMode: mode,
        runtimeAvailable: true,
        selectableAgents: ["build", "plan"],
        runtimeEvidenceClass: "platform-qualified",
        podTools: true,
        promptInputs: { delivery: true, references: true, commands: true, mentions: true },
        toolProfile: "native",
        knowledgePodTools: true,
      },
    });
  });
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      localStorage.setItem(
        argument.key,
        JSON.stringify([
          {
            id: "composer-row",
            type: "coding",
            x: 8,
            y: 8,
            w: 1000,
            h: 640,
            z: 10,
            cfg: {
              repositoryPath: "/workspace",
              targetBranch: "issue/4950-a-branch-with-a-long-name",
              targetBranchRoot: "/workspace",
              executionLocation: "worktree",
              executionLocationRoot: "/workspace",
            },
            max: false,
          },
        ]),
      );
      localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, { key: "keiko.workspace.v4" }),
  );
  await page.goto("/");
  const frame = page.locator('[data-window-id="composer-row"]');
  await expect(frame.locator(".cmp-box .cmp-bar").first()).toBeVisible({ timeout: 20_000 });
  return frame;
}

test.use({ viewport: { width: 1200, height: 800 } });

for (const state of [null, "running", "paused"] as const) {
  test(`the Workbench composer keeps one row at every width (${state ?? "new task"}) @smoke`, async ({
    page,
  }) => {
    const frame = await openWorkbench(page, state);
    const bar = frame.locator(".cmp-box .cmp-bar").first();
    await expect(bar.getByRole("button", { name: /Dictate|dictation/iu })).toBeVisible();
    for (const width of WIDTHS) {
      await setWindowWidth(frame, width);
      await expectOneRow(bar, width);
      const mode = bar.getByRole("combobox", { name: "Run authority" });
      await expect(mode).toContainText("Build");
      await expect(mode).toHaveAttribute("title", /Build · /u);
      // Where the task works stays in view, before and during the run (#composer-place).
      expect(await placeRow(frame), `place at ${String(width)} px`).toEqual({ rows: 1, cut: [] });
      if (state !== null) {
        await expect(bar.getByRole("button", { name: "Stop run", exact: true })).toBeVisible();
      }
    }
  });
}

test("a long draft of a new task keeps project, location and branch in view @smoke", async ({
  page,
}) => {
  const frame = await openWorkbench(page, null);
  const draft = frame.getByRole("textbox", { name: "Task instructions" });
  await draft.fill(Array.from({ length: 30 }, (_, line) => `Line ${String(line)}`).join("\n"));
  await expect
    .poll(() => draft.evaluate((node) => node.scrollHeight > node.clientHeight))
    .toBe(true);
  const chips = frame.locator("[data-task-place]").getByRole("combobox");
  await expect(chips).toHaveCount(3);
  for (const chip of await chips.all()) {
    await expect(chip).toBeInViewport({ ratio: 1 });
  }
  await expect(draft).toBeInViewport({ ratio: 1 });
});

test("a narrow window takes the branch behind the strip's menu @smoke", async ({ page }) => {
  const frame = await openWorkbench(page, null);
  const strip = frame.locator("[data-task-place]");
  const branch = strip.getByRole("combobox", { name: "Choose coding branch" });
  const more = strip.getByRole("button", { name: /^More/u });
  await expect(branch).toBeVisible();
  await expect(more).toBeHidden();
  await setWindowWidth(frame, 330);
  await expect(branch).toBeHidden();
  await more.click();
  const menu = page.getByRole("region", { name: "Branch" });
  const held = menu.getByRole("combobox", { name: "Choose coding branch" });
  await expect(held).toBeEnabled();
  // The list is drawn outside the panel; opening it keeps the panel.
  await held.click();
  await expect(page.getByRole("option", { name: "dev" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeVisible();
  // Also with a long branch name the menu stays within the composer.
  await expectInside(menu, frame.locator(".cmp-box").first());
  // A strip that widens again takes the branch back; the panel does not stay behind.
  await setWindowWidth(frame, 1000);
  await expect(menu).toBeHidden();
  await expect(branch).toBeVisible();
});

test("the field rests at three lines, and at one in a low window @smoke", async ({ page }) => {
  const frame = await openWorkbench(page, null);
  const draft = frame.getByRole("textbox", { name: "Task instructions" });
  const lines = (): Promise<number> =>
    draft.evaluate((node) =>
      Math.round(node.clientHeight / parseFloat(getComputedStyle(node).lineHeight)),
    );
  await expect.poll(lines).toBe(3);
  await frame.evaluate((node) => {
    node.style.height = "420px";
  });
  await expect.poll(lines).toBe(1);
});

test("what leaves the Workbench row stands behind the plus and works there @smoke", async ({
  page,
}) => {
  const frame = await openWorkbench(page, "running");
  const bar = frame.locator(".cmp-box .cmp-bar").first();
  await setWindowWidth(frame, 330);
  await expect(bar.getByRole("button", { name: "Pause run" })).toHaveCount(0);
  await bar.locator("[data-composer-plus]").click();
  const menu = page.getByRole("region", { name: "Add and more" });
  for (const name of ["Attach file", /Connectors/u, "Queue message", "Pause run", /Dictate/u]) {
    await expect(menu.getByRole("button", { name })).toBeVisible();
  }
  // The gauge never vanishes silently: before the first reading its line says so in words.
  await expect(menu).toContainText("Model speed");
  await expect(menu).toContainText("No measurement yet");
  await expectInside(menu, frame);
  const paused = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith("/pause"),
  );
  await menu.getByRole("button", { name: "Pause run" }).click();
  await paused;
});

test("a recording in the narrowest running task takes the room of the model's icon @smoke", async ({
  page,
}) => {
  const frame = await openWorkbench(page, "running");
  const bar = frame.locator(".cmp-box .cmp-bar").first();
  await setWindowWidth(frame, 330);
  const mode = bar.getByRole("combobox", { name: "Run authority" });
  const width = (await mode.boundingBox())?.width ?? 0;
  expect(width).toBeGreaterThan(0);
  await bar.locator("[data-composer-plus]").click();
  const menu = page.getByRole("region", { name: "Add and more" });
  await menu.getByRole("button", { name: /Dictate/u }).click();
  await expect(bar.locator('.cmp-voice[data-recording="true"]')).toBeVisible();
  await expectOneRow(bar, 330);
  await expect(bar.getByRole("button", { name: "Stop run", exact: true })).toBeVisible();
  // The rights keep the room they had before the recording.
  await expect(mode).toBeVisible();
  expect((await mode.boundingBox())?.width).toBe(width);
  await expect(bar.getByRole("combobox")).toHaveCount(1);
  await bar.locator("[data-composer-plus]").click();
  await expect(menu).toContainText("Model");
  await expectInside(menu, frame);
});

test("a press on a chip counts when the chip moves away under the pointer @smoke", async ({
  page,
}) => {
  const frame = await openWorkbench(page, null);
  for (const name of ["Choose coding branch", "Run authority"]) {
    const chip = frame.getByRole("combobox", { name });
    await expect(chip).toBeEnabled();
    const before = await chip.boundingBox();
    if (before === null) throw new Error(`${name} is not shown.`);
    await page.mouse.move(before.x + 6, before.y + before.height / 2);
    await page.mouse.down();
    // A name that arrives late widens the chip in front; here the shift itself stands in for it.
    await chip.evaluate((node) => {
      node.style.position = "relative";
      node.style.left = "40px";
    });
    expect((await chip.boundingBox())?.x).toBeGreaterThan(before.x + 6);
    await page.mouse.up();
    await expect(chip).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
  }
});

test("the choice of how Keiko works marks both choices and stays in the window @smoke", async ({
  page,
}) => {
  const frame = await openWorkbench(page, null);
  await setWindowWidth(frame, 330);
  await frame.getByRole("combobox", { name: "Run authority" }).click();
  const menu = page.getByRole("listbox", { name: "Run authority" });
  const chosen = menu.locator('[aria-selected="true"]');
  await expect(chosen).toHaveText([/^Build/u, /^(?:Ask for approval|Supervised workspace)/u]);
  await expect(chosen.locator("svg")).toHaveCount(2);
  await expectInside(menu, frame);
});

test("Plan and Full access stay readable words in the narrowest window @smoke", async ({
  page,
}) => {
  const frame = await openWorkbench(page, null);
  await setWindowWidth(frame, 330);
  const mode = frame.getByRole("combobox", { name: "Run authority" });
  for (const choice of [/^Plan/u, /^Full access/u]) {
    await mode.click();
    await page.getByRole("option", { name: choice }).click();
  }
  for (const word of ["Plan", "Full access"]) {
    const line = mode.getByText(word, { exact: true });
    await expect(line).toBeVisible();
    expect(await line.evaluate((node) => node.scrollWidth <= node.clientWidth), word).toBe(true);
  }
  // Two lines in the height of the row's other controls.
  const plus = frame.locator("[data-composer-plus]");
  expect((await mode.boundingBox())?.height).toBe((await plus.boundingBox())?.height);
});

for (const realtime of [true, false]) {
  test(`the Chat composer keeps one row at every width (${realtime ? "with" : "without"} a realtime model) @smoke`, async ({
    page,
    request,
  }) => {
    await page.addInitScript(
      `${fakeDictationMediaInit("grant")}window.RTCPeerConnection = window.RTCPeerConnection || class {};`,
    );
    await page.route("**/api/voice/capability", (route) =>
      route.fulfill({ json: realtime ? FULL_VOICE : DICTATION_ONLY }),
    );
    await activateChatModel(request);
    await openChatComposer(page);
    const frame = page.locator(".window", { has: page.locator(".cmp-box") }).last();
    const bar = frame.locator(".cmp-box .cmp-bar").first();
    const conversation = bar.locator(".cmp-voice-dialog-logo");
    for (const width of WIDTHS) {
      await setWindowWidth(frame, width);
      await expectOneRow(bar, width);
      await expect(conversation).toHaveCount(realtime ? 1 : 0);
      await expect(bar.getByRole("button", { name: "Send message" })).toBeVisible();
      // The model keeps its name, shortened where it must be.
      await expect(bar.getByRole("combobox")).toContainText("e2e");
    }
    // With the realtime model the context ring stands behind the plus here; what opens there stays
    // inside the window, and the focus returns to the plus.
    await bar.locator("[data-composer-plus]").click();
    const menu = page.getByRole("region", { name: "Add and more" });
    await expectInside(menu, frame);
    if (!realtime) return;
    await menu.getByRole("button", { name: /Conversation context/u }).click();
    await expectInside(page.getByRole("region", { name: "Conversation context" }), frame);
    await page.keyboard.press("Escape");
    await expect(bar.locator("[data-composer-plus]")).toBeFocused();
  });
}
