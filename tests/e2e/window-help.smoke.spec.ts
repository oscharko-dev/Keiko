// Window help button smoke (#4649, #4650).
//
// Chat, Local Knowledge, Files and the Coding Workbench carry a help button (a question mark)
// directly under their close button. It must never cover one of the window's own controls, also at
// the smallest size a person can drag the window to; it must work from the keyboard; and a click or
// F1 opens one "Help · <window>" guide per topic. The minimum size comes from the product's own
// resize clamp: the journey drags each window's corner far past it instead of restating the sizes.
//
// Tagged @smoke so every engine in the required browser lanes proves the layout.

import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { formatViolations, runAxe, seriousOrCritical } from "./support/axe.js";
import { fakeDictationMediaInit } from "./support/dictation-media.js";

test.use({ viewport: { width: 1600, height: 1000 } });

const HELP_WINDOWS = [
  { id: "e2e-help-chat", type: "chat", title: "Chat", x: 20, y: 20 },
  { id: "e2e-help-knowledge", type: "localKnowledge", title: "Local Knowledge", x: 740, y: 20 },
  { id: "e2e-help-files", type: "files", title: "Files", x: 20, y: 470 },
  { id: "e2e-help-coding", type: "coding", title: "Coding Workbench", x: 740, y: 470 },
] as const;

interface Overlap {
  readonly window: string;
  readonly control: string;
}

type HelpWindow = (typeof HELP_WINDOWS)[number];

async function seedHelpWindows(
  page: Page,
  windows: readonly HelpWindow[] = HELP_WINDOWS,
): Promise<void> {
  await page.addInitScript(
    ({ argument: windows, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify(
          windows.map((win, index) => ({
            id: win.id,
            type: win.type,
            x: win.x,
            y: win.y,
            w: 700,
            h: 420,
            z: index + 1,
            cfg: {},
            max: false,
          })),
        ),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, windows),
  );
}

function windowFrame(page: Page, id: string): Locator {
  return page.locator(`.window[data-window-id="${id}"]`);
}

function helpButton(page: Page, id: string): Locator {
  return windowFrame(page, id).getByRole("button", { name: /^Help for / });
}

// A point on the window's resize handle for `edge` that the pointer really reaches: neighbouring
// handles and connection ports overlap the ends and the middle of an edge.
async function handleGrabPoint(
  page: Page,
  id: string,
  edge: "e" | "s",
): Promise<{ readonly x: number; readonly y: number }> {
  const point = await windowFrame(page, id)
    .locator(`.wz-${edge}`)
    .evaluate((handle) => {
      const box = handle.getBoundingClientRect();
      const horizontal = box.width > box.height;
      for (let step = 1; step < 20; step += 1) {
        const x = horizontal ? box.left + (box.width * step) / 20 : box.left + box.width / 2;
        const y = horizontal ? box.top + box.height / 2 : box.top + (box.height * step) / 20;
        if (document.elementFromPoint(x, y) === handle) return { x, y };
      }
      return null;
    });
  if (point === null) throw new Error(`No reachable point on ${id}'s ${edge} resize handle`);
  return point;
}

// Drags the east and south edges onto the window's own top-left corner; the product clamps the
// size to the type minimum. The pointer stays inside the viewport, where the browser reports it.
async function shrinkToMinimum(page: Page, id: string): Promise<void> {
  for (const edge of ["e", "s"] as const) {
    const frame = await windowFrame(page, id).boundingBox();
    if (frame === null) throw new Error(`Window ${id} has no bounding box`);
    const start = await handleGrabPoint(page, id, edge);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(
      edge === "e" ? frame.x + 4 : start.x,
      edge === "s" ? frame.y + 4 : start.y,
      { steps: 10 },
    );
    await page.mouse.up();
  }
}

// Every visible control and heading in a window whose box intersects that window's help button.
async function helpButtonOverlaps(page: Page): Promise<readonly Overlap[]> {
  return page.evaluate(() => {
    const overlaps: { window: string; control: string }[] = [];
    // Controls a person operates and the headings next to the button. A focusable scroll region or
    // status container is a surface the button legitimately sits on, not a control it covers.
    const selector = [
      "button",
      "a[href]",
      "input",
      "select",
      "textarea",
      "summary",
      "[role='button']",
      "[role='link']",
      "[role='tab']",
      "[role='checkbox']",
      "[role='switch']",
      "[role='combobox']",
      "[role='menuitem']",
      "h1",
      "h2",
      "h3",
      "h4",
    ].join(", ");
    const measurable = (control: HTMLElement, button: HTMLElement): boolean => {
      if (control === button || control.closest("[role='tooltip']") !== null) return false;
      const box = control.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && getComputedStyle(control).visibility !== "hidden";
    };
    const intersects = (a: DOMRect, b: DOMRect): boolean =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
    const describe = (control: HTMLElement): string =>
      `${control.tagName} ${control.getAttribute("aria-label") ?? control.textContent.trim().slice(0, 40)}`;
    for (const button of document.querySelectorAll<HTMLElement>(
      'button[aria-label^="Help for "]',
    )) {
      const frame = button.closest<HTMLElement>(".window");
      if (frame === null) continue;
      const help = button.getBoundingClientRect();
      for (const control of frame.querySelectorAll<HTMLElement>(selector)) {
        if (!measurable(control, button)) continue;
        if (!intersects(help, control.getBoundingClientRect())) continue;
        overlaps.push({ window: frame.dataset.windowId ?? "", control: describe(control) });
      }
    }
    return overlaps;
  });
}

test("window help @smoke — the help button never covers a control, also at minimum size", async ({
  page,
}) => {
  await seedHelpWindows(page);
  await page.goto("/");
  for (const win of HELP_WINDOWS) {
    await expect(helpButton(page, win.id)).toBeVisible({ timeout: 30_000 });
  }
  expect(await helpButtonOverlaps(page)).toEqual([]);

  for (const win of HELP_WINDOWS) {
    const frame = windowFrame(page, win.id);
    const before = await frame.boundingBox();
    await shrinkToMinimum(page, win.id);
    // A positive control: the drags really shrank the window to its clamp.
    await expect
      .poll(async () => (await frame.boundingBox())?.width ?? Infinity)
      .toBeLessThan(before?.width ?? 0);
    // A type whose minimum height is the seeded height (the Workbench) keeps it.
    await expect
      .poll(async () => (await frame.boundingBox())?.height ?? Infinity)
      .toBeLessThanOrEqual(before?.height ?? 0);
  }
  // A window too small for its content shows no help button (Chat turns compact, Files shows its
  // "too small" card); the two whose minimum still shows their content must keep it, clear.
  await expect(helpButton(page, "e2e-help-knowledge")).toBeVisible();
  await expect(helpButton(page, "e2e-help-coding")).toBeVisible();
  expect(await helpButtonOverlaps(page)).toEqual([]);
});

// The column kept free for the help button narrows the window's own header. Its buttons must move to
// the next row before they cover the heading, at every width between the minimum and a wide window.
test("window help @smoke — the Knowledge Pods heading stays clear of its buttons", async ({
  page,
}) => {
  await seedHelpWindows(page);
  await page.goto("/");
  await expect(helpButton(page, "e2e-help-knowledge")).toBeVisible({ timeout: 30_000 });
  const frame = windowFrame(page, "e2e-help-knowledge");
  await expect(
    frame.getByRole("heading", { level: 1, name: "Knowledge Pods", exact: true }),
  ).toBeVisible();
  const measured = await frame.evaluate((element: HTMLElement) => {
    const heading = element.querySelector("h1");
    const toolbar = heading?.parentElement;
    if (!heading || !toolbar) throw new Error("The Knowledge Pods toolbar is missing");
    const text = document.createRange();
    text.selectNodeContents(heading);
    const buttons = [...toolbar.querySelectorAll<HTMLElement>("button")];
    const widths: number[] = [];
    const covered: number[] = [];
    for (let width = 360; width <= 760; width += 10) {
      element.style.width = `${String(width)}px`;
      widths.push(element.getBoundingClientRect().width);
      const title = text.getBoundingClientRect();
      const hit = buttons.some((button) => {
        const box = button.getBoundingClientRect();
        return (
          Math.min(title.right, box.right) - Math.max(title.left, box.left) > 0.5 &&
          Math.min(title.bottom, box.bottom) - Math.max(title.top, box.top) > 0.5
        );
      });
      if (hit) covered.push(width);
    }
    return { buttons: buttons.length, distinctWidths: new Set(widths).size, covered };
  });
  // Positive controls: there were buttons to hit, and the window really took every width.
  expect(measured.buttons).toBeGreaterThanOrEqual(2);
  expect(measured.distinctWidths).toBe(41);
  expect(measured.covered).toEqual([]);
});

// The other left-rail windows with a guide (#4650), cascaded so each window's east and south resize
// handles stay reachable: the topmost window sits furthest left and every lower one reaches further
// right and down than the windows above it. The Prompt Enhancer keeps nothing across a reload, so
// the journey opens it from the left rail instead of seeding it.
const RAIL_HELP_WINDOWS = [
  "chatHistory",
  "codingHistory",
  "memoria",
  "quality",
  "governedGit",
  "editor",
  "figma",
  "settings",
].map((type, index, all) => ({
  id: `e2e-help-${type}`,
  type,
  x: 20 + index * 60,
  y: 20 + index * 30,
  z: all.length - index,
}));

async function seedRailHelpWindows(page: Page): Promise<void> {
  await page.addInitScript(
    ({ argument: windows, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify(windows.map((win) => ({ ...win, w: 900, h: 600, cfg: {}, max: false }))),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, RAIL_HELP_WINDOWS),
  );
}

test("window help @smoke — every left-rail guide's button stays clear at minimum size", async ({
  page,
}) => {
  await seedRailHelpWindows(page);
  await page.goto("/");
  for (const win of RAIL_HELP_WINDOWS) {
    await expect(helpButton(page, win.id)).toBeAttached({ timeout: 30_000 });
  }
  expect(await helpButtonOverlaps(page)).toEqual([]);

  await page
    .locator("nav.rail-left")
    .getByRole("button", { name: "Prompt Enhancer", exact: true })
    .click();
  const enhancer = page.locator('.window[aria-label^="Prompt Enhancer"]');
  await expect(enhancer.getByRole("button", { name: /^Help for / })).toBeVisible();
  const enhancerId = await enhancer.getAttribute("data-window-id");
  if (enhancerId === null) throw new Error("The Prompt Enhancer window has no id");
  expect(await helpButtonOverlaps(page)).toEqual([]);

  for (const id of [enhancerId, ...RAIL_HELP_WINDOWS.map((win) => win.id)]) {
    const frame = windowFrame(page, id);
    const before = await frame.boundingBox();
    await shrinkToMinimum(page, id);
    await expect
      .poll(async () => (await frame.boundingBox())?.width ?? Infinity)
      .toBeLessThan(before?.width ?? 0);
  }
  expect(await helpButtonOverlaps(page)).toEqual([]);
});

// On a phone-wide screen the product fits a window below the size a person can drag it to, so the
// minimum-size journeys above never see it. Settings has the widest row of controls at its top edge,
// right where the help button sits (#4656).
test("window help @smoke — the Settings tabs stay clear of the help button on a narrow screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 860 });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(settings.getByRole("button", { name: /^Help for / })).toBeVisible({
    timeout: 30_000,
  });
  // Positive control: the window is narrower than the row its tabs would need.
  expect((await settings.boundingBox())?.width ?? Infinity).toBeLessThanOrEqual(390);
  const tabs = settings.locator(".set-tab");
  expect(await tabs.count()).toBeGreaterThan(1);
  expect(await helpButtonOverlaps(page)).toEqual([]);
  // The last tab is the one the button used to cover: a real click must reach it.
  await tabs.last().click();
  await expect(tabs.last()).toHaveAttribute("aria-pressed", "true");
});

test("window help @smoke — keyboard, click and F1 open one guide per topic", async ({ page }) => {
  await seedHelpWindows(page);
  await page.goto("/");
  const filesHelp = helpButton(page, "e2e-help-files");
  await expect(filesHelp).toBeVisible({ timeout: 30_000 });

  // The button is a native, focusable control with an accessible name and a tooltip description.
  await expect(filesHelp).toHaveAccessibleName("Help for Files");
  const tooltipId = await filesHelp.getAttribute("aria-describedby");
  expect(tooltipId).toMatch(/.+/);
  await expect(page.locator(`[id="${tooltipId ?? ""}"][role="tooltip"]`)).toContainText(
    "Help · Files",
  );
  await filesHelp.focus();
  await expect(filesHelp).toBeFocused();

  await page.keyboard.press("Enter");
  const filesGuide = page.getByRole("region", { name: /^Help · Files/ });
  await expect(filesGuide).toBeVisible();

  // A second request for the same topic focuses the open guide instead of opening another.
  await helpButton(page, "e2e-help-files").focus();
  await page.keyboard.press("Space");
  await expect(page.getByRole("region", { name: /^Help · Files/ })).toHaveCount(1);

  // F1 inside a window opens that window's guide as a separate Help window.
  await windowFrame(page, "e2e-help-knowledge").dispatchEvent("pointerdown", {
    button: 0,
    isPrimary: true,
  });
  await windowFrame(page, "e2e-help-knowledge").focus();
  await page.keyboard.press("F1");
  await expect(page.getByRole("region", { name: /^Help · Local Knowledge/ })).toBeVisible();
  await expect(page.locator('.window[data-window-id^="help"]')).toHaveCount(2);

  const violations = seriousOrCritical(await runAxe(page, ".window"));
  expect(violations, formatViolations(violations)).toEqual([]);
});

// A person can change the interface language while a guide is open. The same window then shows the
// other language's text, without being opened again (#4651).
test("window help @smoke — an open guide follows the interface language", async ({ page }) => {
  await seedHelpWindows(page);
  await page.goto("/");
  await expect(helpButton(page, "e2e-help-files")).toBeVisible({ timeout: 30_000 });
  await helpButton(page, "e2e-help-files").press("Enter");
  const guide = page.locator('.window[data-window-id^="help"]');
  await expect(guide).toHaveAccessibleName(/^Help · Files/u);

  // The guide links to the Settings guide under the same name, so the rail is named here.
  await page.locator(".rail").getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.locator('.window[data-window-id^="settings"]');
  await settings.getByRole("button", { name: "General", exact: true }).click();
  await settings.getByRole("combobox", { name: "Interface language" }).click();
  await page.getByRole("option", { name: "Deutsch" }).click();

  await expect(guide).toHaveAccessibleName(/^Hilfe · Dateien/u);
  await expect(guide.getByRole("heading", { level: 1 })).toHaveText(
    "Dateien durchsuchen und öffnen",
  );
  await expect(guide.locator("li img, li figure")).toHaveCount(0);
  await expect(guide).toHaveCount(1);
});

function orbButton(guide: Locator): Locator {
  return guide.getByRole("button", { name: "Read aloud & ask" });
}

// The Keiko orb (#4653): summoned from a guide it lands in the workspace, reads the guide step by
// step and goes home again. There is one orb, so a second guide takes it over.
test("window help @smoke — the Keiko orb reads a guide and moves to another one", async ({
  page,
  browserName,
}) => {
  await seedHelpWindows(page);
  await page.goto("/");
  await expect(helpButton(page, "e2e-help-files")).toBeVisible({ timeout: 30_000 });
  await helpButton(page, "e2e-help-files").focus();
  await page.keyboard.press("Enter");
  const filesGuide = page.getByRole("region", { name: /^Help · Files/ });

  await orbButton(filesGuide).focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("dialog", { name: /^Keiko reads: / });
  const orb = page.locator("[data-orb-state]");
  await expect(panel.getByRole("button", { name: "Pause reading" })).toBeFocused();
  // The orb lands at its full size and begins to read on its own.
  await expect(orb).toHaveAttribute("data-orb-state", "reading");
  await expect
    .poll(() =>
      orb.evaluate((node: HTMLElement) => node.getBoundingClientRect().width - node.offsetWidth),
    )
    .toBeCloseTo(0, 0);
  // The mascot's module loads under the served CSP. Only this engine draws WebGL without a GPU.
  if (browserName === "chromium") {
    await expect(orb.locator("[data-live] canvas")).toBeVisible();
  }

  const currentStep = filesGuide.locator("[aria-current='step']");
  const steps = filesGuide.locator("ol > li");
  await panel.getByRole("button", { name: "Next step" }).press("Enter");
  await expect(steps.nth(0)).toHaveAttribute("aria-current", "step");
  await panel.getByRole("button", { name: "Next step" }).press("Enter");
  await panel.getByRole("button", { name: "Pause reading" }).press("Enter");
  await expect(steps.nth(1)).toHaveAttribute("aria-current", "step");
  await expect(steps.nth(1)).toBeInViewport();
  await panel.getByRole("button", { name: "Previous step" }).press("Enter");
  await expect(steps.nth(0)).toHaveAttribute("aria-current", "step");
  await expect(currentStep).toHaveCount(1);

  const violations = seriousOrCritical(await runAxe(page, "main"));
  expect(violations, formatViolations(violations)).toEqual([]);

  // F1 in another window opens its guide, which takes the orb over.
  await windowFrame(page, "e2e-help-knowledge").focus();
  await page.keyboard.press("F1");
  const knowledgeGuide = page.getByRole("region", { name: /^Help · Local Knowledge/ });
  await orbButton(knowledgeGuide).focus();
  await page.keyboard.press("Enter");
  await expect(orb).toHaveCount(1);
  await expect(orbButton(filesGuide)).toHaveAttribute("aria-expanded", "false");
  await expect(orbButton(knowledgeGuide)).toHaveAttribute("aria-expanded", "true");
  await expect(currentStep).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(orb).toHaveCount(0);
  await expect(orbButton(knowledgeGuide)).toBeFocused();
});

/** A configured chat model; without an activation the catalog leaves `conversationReady` out. */
function chatModel(id: string, activated: boolean): Record<string, unknown> {
  return {
    id,
    kind: "chat",
    ...(activated ? { conversationReady: true } : {}),
    contextWindow: 8192,
    maxOutputTokens: 1024,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: true,
    costClass: "low",
    latencyClass: "fast",
    throughputHint: "E2E help question fixture.",
    preferredUseCases: ["Help questions"],
    knownLimitations: [],
  };
}

async function mockModels(page: Page, models: readonly Record<string, unknown>[]): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/models",
    (route) => route.fulfill({ json: { models } }),
  );
}

async function openFilesOrb(page: Page): Promise<{ guide: Locator; panel: Locator }> {
  await seedHelpWindows(page);
  await page.goto("/");
  await expect(helpButton(page, "e2e-help-files")).toBeVisible({ timeout: 30_000 });
  await helpButton(page, "e2e-help-files").press("Enter");
  const guide = page.getByRole("region", { name: /^Help · Files/ });
  await orbButton(guide).press("Enter");
  return { guide, panel: page.getByRole("dialog", { name: /^Keiko reads: / }) };
}

// The voice cases read what the page reports. A Files window on this repository also watches the
// traces Playwright writes into it, and its reports use up the page's budget for diagnostics.
async function openKnowledgeOrb(page: Page): Promise<{ guide: Locator; panel: Locator }> {
  const id = "e2e-help-knowledge";
  await seedHelpWindows(
    page,
    HELP_WINDOWS.filter((win) => win.id === id),
  );
  await page.goto("/");
  await expect(helpButton(page, id)).toBeVisible({ timeout: 30_000 });
  await helpButton(page, id).press("Enter");
  const guide = page.getByRole("region", { name: /^Help · Local Knowledge/ });
  await orbButton(guide).press("Enter");
  return { guide, panel: page.getByRole("dialog", { name: /^Keiko reads: / }) };
}

interface AskedQuestion {
  readonly question: string;
  readonly topic: string;
  readonly history: readonly unknown[];
}

// Questions about a guide (#4654): the answer names its step, which the guide then marks; a question
// the guide does not cover says so; and the next question carries the one before it.
test("window help @smoke — the Keiko orb answers a question about the guide", async ({ page }) => {
  const asked: AskedQuestion[] = [];
  await mockModels(page, [chatModel("e2e-chat-model", true)]);
  await page.route(
    (url) => url.pathname === "/api/desktop/help/answer",
    async (route) => {
      asked.push(route.request().postDataJSON() as AskedQuestion);
      await route.fulfill({
        json:
          asked.length === 1
            ? { source: { kind: "step", step: 2 }, answer: "That is in the second step." }
            : { source: { kind: "none" }, answer: "" },
      });
    },
  );
  const { guide, panel } = await openFilesOrb(page);
  const field = panel.getByRole("textbox", { name: "Question about this guide" });

  await field.fill("How does this work?");
  await field.press("Enter");
  // The caption shows the answer; the live region next to it says question, answer and source.
  await expect(panel.getByText("That is in the second step.", { exact: true })).toBeVisible();
  await expect(panel.getByRole("status")).toContainText(/How does this work\?.*Source: Step 2 of /);
  await expect(panel.getByText(/^Source: Step 2 of /)).toBeVisible();
  await expect(guide.locator("ol > li").nth(1)).toHaveAttribute("aria-current", "step");
  await expect(guide.locator("[aria-current='step']")).toHaveCount(1);
  const violations = seriousOrCritical(await runAxe(page, "main"));
  expect(violations, formatViolations(violations)).toEqual([]);

  await field.fill("Delete all my files.");
  await panel.getByRole("button", { name: "Send question" }).press("Enter");
  await expect(panel.getByText(/^This guide does not cover that\./)).toBeVisible();
  await expect(guide.locator("[aria-current='step']")).toHaveCount(0);
  expect(asked.map(({ topic, question, history }) => [topic, question, history.length])).toEqual([
    ["files", "How does this work?", 0],
    ["files", "Delete all my files.", 1],
  ]);
});

test("window help @smoke — without an active chat model the Keiko orb reads and leads to the settings", async ({
  page,
}) => {
  await mockModels(page, [chatModel("e2e-chat-model", false)]);
  const { panel } = await openFilesOrb(page);
  await expect(page.locator("[data-orb-state]")).toHaveAttribute("data-orb-state", "reading");
  await expect(panel.getByText(/^To answer questions, Keiko needs an active chat/)).toBeVisible();
  await expect(panel.getByRole("textbox")).toHaveCount(0);
  await panel.getByRole("button", { name: "Open model settings" }).press("Enter");
  await expect(page.locator('.window[data-window-id^="settings"]')).toBeVisible();
});

declare global {
  interface Window {
    /** How loud the fake microphone is; the test speaks by raising it. */
    __micLevel?: number;
    /** The words Keiko is saying now end when the test says so. */
    __finishSpeaking?: () => void;
  }
}

// A microphone whose loudness the test sets, and a player that ends when the test says so: the orb's
// own voice detector, recorder and playback run on them without any audio hardware (#4655).
const VOICE_MEDIA_INIT = `${fakeDictationMediaInit("grant")}
  window.__micLevel = 0;
  window.AudioContext = class {
    constructor() { this.state = "running"; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createAnalyser() {
      return { fftSize: 0, getFloatTimeDomainData: (samples) => samples.fill(window.__micLevel) };
    }
    close() { return Promise.resolve(); }
  };
  window.Audio = class extends EventTarget {
    constructor() { super(); this.duration = 1; this.currentTime = 0; this.paused = true; }
    play() {
      this.paused = false;
      window.__finishSpeaking = () => this.onended?.();
      this.onplaying?.();
      return Promise.resolve();
    }
    pause() { this.paused = true; }
  };
`;

/** The gateway's answer about voice; which half it offers decides what the orb shows. */
function voiceOffer(speaks: boolean, listens: boolean): Record<string, unknown> {
  const profile = speaks ? "speech-output" : "speech-to-text";
  return {
    available: speaks || listens,
    profile: speaks || listens ? profile : "none",
    capabilities: { speechToText: listens, speechOutput: speaks, realtimeVoice: false },
    transport: { websocketControl: false, webrtcMedia: false },
    availableVoicePersonas: speaks ? ["neutral"] : [],
  };
}

interface HelpEvidence {
  readonly action: string;
  readonly voice?: { readonly state?: string };
  readonly turn?: Readonly<Record<string, unknown>>;
}

interface VoiceTraffic {
  readonly spoken: string[];
  readonly transcribed: string[];
  readonly evidence: HelpEvidence[];
}

const VOICE_QUESTION = "Where do I start?";
const VOICE_ANSWER = "Start with the second step.";

async function mockVoice(page: Page, speaks: boolean, listens: boolean): Promise<VoiceTraffic> {
  const traffic: VoiceTraffic = { spoken: [], transcribed: [], evidence: [] };
  await page.addInitScript(VOICE_MEDIA_INIT);
  await mockModels(page, [chatModel("e2e-chat-model", true)]);
  const answers: Record<string, (body: string) => Record<string, unknown>> = {
    "/api/voice/capability": () => ({ voice: voiceOffer(speaks, listens) }),
    "/api/voice/speak": (body) => {
      traffic.spoken.push((JSON.parse(body) as { text: string }).text);
      return { audio: "QUJD", mimeType: "audio/mpeg" };
    },
    "/api/voice/transcribe": (body) => {
      traffic.transcribed.push((JSON.parse(body) as { mimeType: string }).mimeType);
      return { transcript: VOICE_QUESTION };
    },
    "/api/desktop/help/answer": () => ({
      source: { kind: "step", step: 2 },
      answer: VOICE_ANSWER,
    }),
  };
  await page.route(
    (url) => url.pathname in answers,
    (route) => {
      const answer = answers[new URL(route.request().url()).pathname];
      return route.fulfill({ json: answer?.(route.request().postData() ?? "") });
    },
  );
  page.on("request", (request) => {
    if (!request.url().endsWith("/api/diagnostics/client")) return;
    const { windowHelp } = request.postDataJSON() as { windowHelp?: HelpEvidence };
    if (windowHelp !== undefined) traffic.evidence.push(windowHelp);
  });
  return traffic;
}

async function askAloud(page: Page, panel: Locator): Promise<void> {
  await panel.getByRole("button", { name: "Talk to Keiko" }).press("Enter");
  await expect(page.locator("[data-orb-state]")).toHaveAttribute(
    "data-orb-state",
    /listening|reading/,
  );
  const pause = panel.locator("[data-pausing]");
  await expect(pause).toHaveAttribute("data-pausing", "false");
  await expect(panel.getByRole("radio", { name: "Medium 2 s" })).toBeChecked();
  await panel.getByText("Short 1.2 s", { exact: true }).click();
  await expect(panel.getByRole("radio", { name: "Short 1.2 s" })).toBeChecked();
  await page.evaluate(() => {
    window.__micLevel = 0.5;
  });
  // Hearing the person holds the reading; only then does silence start the pause.
  await expect(panel.getByRole("button", { name: "Continue reading" })).toBeVisible();
  // The pause lasts 1.2 s, less than a slow poll may skip, so the page itself says that it began.
  await pause.evaluate(
    (bar) =>
      new Promise<void>((resolve) => {
        new MutationObserver((_changes, observer) => {
          if (bar.getAttribute("data-pausing") !== "true") return;
          observer.disconnect();
          resolve();
        }).observe(bar, { attributes: true, attributeFilter: ["data-pausing"] });
        window.__micLevel = 0;
      }),
  );
}

// What the orb offers follows the gateway for each half on its own: speech output decides whether
// Keiko speaks, speech recognition whether he listens, and the text field is always there (#4655).
for (const { state, speaks, listens } of [
  { state: "both", speaks: true, listens: true },
  { state: "speech-output", speaks: true, listens: false },
  { state: "speech-to-text", speaks: false, listens: true },
  { state: "none", speaks: false, listens: false },
]) {
  test(`window help @smoke — the Keiko orb with voice state ${state} offers the matching controls`, async ({
    page,
  }) => {
    const traffic = await mockVoice(page, speaks, listens);
    const { guide, panel } = await openKnowledgeOrb(page);
    const microphone = panel.getByRole("button", { name: "Talk to Keiko" });
    await expect(page.locator("[data-orb-state]")).toHaveAttribute("data-orb-state", "reading");
    await expect(panel.getByRole("textbox", { name: "Question about this guide" })).toBeEnabled();
    await expect
      .poll(() => traffic.evidence.filter(({ action }) => action === "voice").at(-1)?.voice)
      .toEqual({ state });
    await expect(microphone).toHaveCount(listens ? 1 : 0);
    if (speaks) {
      await expect.poll(() => traffic.spoken[0]).toMatch(/^Hello, I'm Keiko\./);
    } else {
      // Without a voice the guide starts in text, at its own first words.
      await expect(guide.locator("[data-reading]")).toHaveCount(1);
      expect(traffic.spoken).toEqual([]);
    }

    if (listens) {
      await askAloud(page, panel);
      await expect(panel.getByText(VOICE_ANSWER, { exact: true })).toBeVisible();
      expect(traffic.transcribed).toHaveLength(1);
      if (speaks) {
        await expect.poll(() => traffic.spoken.at(-1)).toBe(VOICE_ANSWER);
        await expect(page.locator("[data-orb-state]")).toHaveAttribute(
          "data-orb-state",
          "speaking",
        );
        await page.evaluate(() => window.__finishSpeaking?.());
      }
      // The microphone listens again, and the reading stays where the question held it.
      await expect(page.locator("[data-orb-state]")).toHaveAttribute("data-orb-state", "listening");
      await expect(panel.getByRole("button", { name: "Continue reading" })).toBeVisible();
      await expect
        .poll(() => traffic.evidence.filter(({ action }) => action === "turn").at(-1)?.turn)
        .toMatchObject({ pause: "short", bargeIn: "reading", outcome: "answered" });
      expect(JSON.stringify(traffic.evidence)).not.toContain(VOICE_QUESTION);
    }
    for (const surface of ['.window[data-window-id^="help"]', '[aria-label^="Keiko reads: "]']) {
      const violations = seriousOrCritical(await runAxe(page, surface));
      expect(violations, formatViolations(violations)).toEqual([]);
    }
  });
}

test("window help @smoke — a refused microphone leaves the Keiko orb its text field", async ({
  page,
}) => {
  await mockVoice(page, true, true);
  await page.addInitScript(fakeDictationMediaInit("deny"));
  const { panel } = await openKnowledgeOrb(page);
  await panel.getByRole("button", { name: "Talk to Keiko" }).press("Enter");
  await expect(panel.getByRole("alert")).toContainText("Keiko may not use the microphone.");
  const field = panel.getByRole("textbox", { name: "Question about this guide" });
  await field.fill(VOICE_QUESTION);
  await field.press("Enter");
  await expect(panel.getByText(VOICE_ANSWER, { exact: true })).toBeVisible();
});

test("window help @smoke — the Keiko orb skips its flight with reduced motion", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const flights: string[] = [];
    Object.assign(window, { orbFlights: flights });
    const animate = Reflect.get(Element.prototype, "animate");
    Element.prototype.animate = function (...args): Animation {
      if (this.hasAttribute("data-orb-state")) flights.push("flight");
      return animate.apply(this, args);
    };
  });
  const flights = (): Promise<unknown> =>
    page.evaluate((): unknown => Reflect.get(window, "orbFlights"));
  await seedHelpWindows(page);
  await page.goto("/");
  await expect(helpButton(page, "e2e-help-files")).toBeVisible({ timeout: 30_000 });
  await helpButton(page, "e2e-help-files").press("Enter");
  const guide = page.getByRole("region", { name: /^Help · Files/ });
  const orb = page.locator("[data-orb-state]");
  await orbButton(guide).press("Enter");
  await expect(orb).toHaveAttribute("data-orb-state", "reading");
  await page.keyboard.press("Escape");
  await expect(orb).toHaveCount(0);
  expect(await flights()).toEqual([]);

  // A positive control: with motion allowed the same journey flies out and home.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await orbButton(guide).press("Enter");
  await expect(orb).toHaveAttribute("data-orb-state", "reading");
  await page.keyboard.press("Escape");
  await expect(orb).toHaveCount(0);
  expect(await flights()).toEqual(["flight", "flight"]);
});
