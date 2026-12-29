// Issue #495, Epic #491 — composer dictation browser smoke. Drives the REAL app composer in headless
// Chromium through the documented Studio path (Left Rail → Chat History → New). Two flows:
//   1. No-voice deployment: /api/voice/capability reports unavailable → the composer loads with NO
//      microphone affordance and stays fully text-capable (AC1).
//   2. STT-enabled deployment: /api/voice/capability is stubbed to advertise speech-to-text and
//      /api/voice/transcribe returns a deterministic transcript; a fake MediaRecorder is injected so
//      no real microphone/provider is touched (privacy contract: no real audio leaves the host). The
//      user dictates, stops, and edits the automatically inserted transcript in the composer
//      (AC2/AC3), then a denied-permission run proves the composer survives the failure (AC4).
//
// Tagged @smoke so the Studio browser quality gate exercises it. The required `ci` check does not run
// Playwright; the executable AC coverage that runs in `ci` lives in the keiko-ui vitest suites.

import { expect, test, type Page, type Response } from "@playwright/test";
import { openReadyChatComposer } from "./support/ready-chat-composer.js";
import { fakeDictationMediaInit } from "./support/dictation-media.js";
import { evidenceScreenshotPath } from "./support/evidence.js";
import { installLiveCodingWorkbenchRuntime } from "./support/coding-workbench-live-runtime.js";

const STT_CAPABILITY = {
  voice: {
    available: true,
    profile: "speech-to-text",
    capabilities: { speechToText: true, speechOutput: false, realtimeVoice: false },
    transport: { websocketControl: true, webrtcMedia: false },
    providerLocality: "azure-foundry",
  },
};

const NO_VOICE_CAPABILITY = {
  voice: {
    available: false,
    profile: "none",
    capabilities: { speechToText: false, speechOutput: false, realtimeVoice: false },
    transport: { websocketControl: false, webrtcMedia: false },
    reason: "no-voice-provider",
  },
};

const FULL_VOICE_CAPABILITY = {
  voice: {
    available: true,
    profile: "full-realtime",
    capabilities: { speechToText: true, speechOutput: true, realtimeVoice: true },
    transport: { websocketControl: true, webrtcMedia: true },
    availableVoicePersonas: ["neutral"],
    providerLocality: "azure-foundry",
  },
};

// Each flow is a top-level helper so the test wiring stays well under the max-lines-per-function gate.
async function noVoiceFlow(page: Page): Promise<void> {
  await page.route("**/api/voice/capability", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify(NO_VOICE_CAPABILITY) }),
  );
  await openReadyChatComposer(page);
  const composer = page.getByRole("textbox", { name: "Chat message" }).first();
  await composer.fill("plain typed message");
  await expect(composer).toHaveText("plain typed message");
  await expect(page.getByRole("button", { name: "Dictate a message" })).toHaveCount(0);
}

async function dictateInsertFlow(page: Page): Promise<void> {
  await page.addInitScript(fakeDictationMediaInit("grant"));
  await page.route("**/api/voice/capability", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify(STT_CAPABILITY) }),
  );
  await page.route("**/api/voice/transcribe", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ transcript: "dictated hello from the smoke test", confidence: 0.9 }),
    }),
  );
  await openReadyChatComposer(page);

  const composer = page.getByRole("textbox", { name: "Chat message" }).first();
  await composer.fill("Existing draft.");
  const mic = page.getByRole("button", { name: "Dictate a message" });
  await expect(mic).toBeVisible();
  await mic.click();
  const stop = page.getByRole("button", { name: "Stop dictation" });
  await expect(stop).toBeVisible();
  await stop.click();

  await expect(composer).toHaveText("Existing draft. dictated hello from the smoke test");
  await expect(composer).toBeFocused();
  await expect(page.getByRole("textbox", { name: "Review your dictation" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Insert transcript into the message" }),
  ).toHaveCount(0);
  await composer.fill("Existing draft. dictated hello, edited");
  await expect(composer).toHaveText("Existing draft. dictated hello, edited");
  await page.screenshot({
    path: evidenceScreenshotPath("docs/voice/evidence/495-dictation-insert.png"),
    fullPage: true,
  });
}

async function deniedPermissionFlow(page: Page): Promise<void> {
  await page.addInitScript(fakeDictationMediaInit("deny"));
  await page.route("**/api/voice/capability", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify(STT_CAPABILITY) }),
  );
  await openReadyChatComposer(page);

  await page.getByRole("button", { name: "Dictate a message" }).click();
  // Scope to the dictation error text — Next.js also renders an empty role="alert" route announcer.
  await expect(page.getByText(/Microphone access was denied/u)).toBeVisible();
  const composer = page.getByRole("textbox", { name: "Chat message" }).first();
  await composer.fill("still typing fine");
  await expect(composer).toHaveText("still typing fine");
}

test("composer dictation @smoke — no-voice composer is usable with no mic (AC1)", async ({
  page,
}) => {
  await noVoiceFlow(page);
});

test("composer dictation @smoke — stop inserts into the editable draft (AC2/AC3)", async ({
  page,
}) => {
  await dictateInsertFlow(page);
});

test("composer dictation @smoke — denied permission does not break the composer (AC4)", async ({
  page,
}) => {
  await deniedPermissionFlow(page);
});

test("coding workbench dictation @smoke — full voice capability still uses STT only", async ({
  page,
}) => {
  const workbench = await installLiveCodingWorkbenchRuntime(page);
  await page.addInitScript(fakeDictationMediaInit("grant"));
  await page.route("**/api/voice/capability", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify(FULL_VOICE_CAPABILITY) }),
  );
  let transcriptionCalls = 0;
  await page.route("**/api/voice/transcribe", (route) => {
    transcriptionCalls += 1;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ transcript: "inspect this repository", confidence: 0.9 }),
    });
  });
  const voiceRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      path.startsWith("/api/voice/") &&
      path !== "/api/voice/capability" &&
      path !== "/api/voice/transcribe"
    )
      voiceRequests.push(path);
  });
  await workbench.open();
  await page.getByRole("button", { name: "Dictate a message" }).click();
  const saved = page.waitForResponse(isWorkbenchDraftSave);
  await page.getByRole("button", { name: "Stop dictation" }).click();
  // #3907: the Workbench composer inserts the transcript like Chat, without a review preview.
  await expect(page.getByRole("textbox", { name: "Task instructions" })).toHaveValue(
    "inspect this repository",
  );
  await expect(page.getByRole("textbox", { name: "Review your dictation" })).toHaveCount(0);
  await expect(page.getByText(/live dictation connection/iu)).toHaveCount(0);
  expect(transcriptionCalls).toBe(1);
  expect(voiceRequests).toEqual([]);
  // Leave no draft behind for the journeys that open the same window later.
  await saved;
  const cleared = page.waitForResponse(isWorkbenchDraftSave);
  await page.getByRole("textbox", { name: "Task instructions" }).fill("");
  await cleared;
});

function isWorkbenchDraftSave(response: Response): boolean {
  return (
    response.request().method() === "PUT" &&
    new URL(response.url()).pathname.startsWith("/api/coding-workbench/drafts/")
  );
}
