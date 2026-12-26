import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { URL, URLSearchParams } from "node:url";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { expect } from "@playwright/test";
import semver from "semver";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { activateWindow } from "../../../../tests/e2e/support/window-chrome.ts";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { readJson } from "../qualification/installed.mjs";
import { carriedTurnRequests, isCarriedAnswer } from "./turn-answer.mjs";

const headers = { "X-Keiko-CSRF": "1" };

function local(provider) {
  const url = new URL(provider.baseUrl);
  return (
    ["http:", "https:"].includes(url.protocol) &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
    !url.username &&
    !url.password
  );
}

// Operator-provided test profile only. The installed process reads it directly. Never copy a
// provider credential to a fixture, a Playwright trace or a result.
function modelProfiles(configPath, count) {
  check(isAbsolute(configPath), "missing-local-profile");
  const config = readJson(configPath);
  const models = config.capabilities.filter((model) => model.kind === "chat" && model.streaming);
  check(models.length === count && config.providers.every(local), "local-profile-required");
  const profiles = models.map((model) => modelIdentity(config, model));
  check(
    new Set(profiles.map((profile) => profile.modelSha256)).size === count,
    "shared-deployment",
  );
  return profiles;
}

function modelIdentity(config, model) {
  const provider = config.providers.find((item) => item.modelId === model.id);
  check(
    provider && /^[0-9a-f]{64}$/u.test(provider.deploymentIdentitySha256),
    "unidentified-deployment",
  );
  const modelSha256 = createHash("sha256").update(provider.deploymentIdentitySha256).digest("hex");
  return { modelId: model.id, modelSha256 };
}

export function localProfile(configPath) {
  return modelProfiles(configPath, 1)[0];
}

// Match the existing installed context deadline for the first rail interaction.
const settingsOpenMs = 25000;

function mountedSettingsReadiness() {
  const reads = new Map();
  for (const entry of globalThis.performance.getEntriesByType("resource")) {
    if (entry.initiatorType !== "fetch") continue;
    const url = new globalThis.URL(entry.name);
    if (url.origin !== globalThis.location.origin || url.searchParams.has("settleStartup"))
      continue;
    reads.set(url.pathname, entry.responseStatus);
  }
  const toggle = globalThis.document.querySelector('nav.rail-left button[aria-label="Settings"]');
  const workspace = globalThis.document.querySelector("main.workspace");
  return {
    catalogLoaded: reads.get("/api/models") === 200,
    projectsLoaded: reads.get("/api/projects") === 200,
    railEnabled: Boolean(
      workspace?.checkVisibility() &&
      toggle?.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      }) &&
      !toggle.disabled &&
      !toggle.closest('[inert], [hidden], [aria-hidden="true"]'),
    ),
  };
}

export function settingsModelReadiness(payload, modelId) {
  if (!Array.isArray(payload?.models)) return { model: "invalid", startupPending: null };
  // Both installed routes omit the flag once startup discovery and probes have settled.
  const pending = payload.startupReadinessPending;
  const startupPending =
    pending === undefined || typeof pending === "boolean" ? pending === true : null;
  const matches = payload.models.filter((model) => model?.id === modelId && model.kind === "chat");
  return { model: matches.length === 1 ? "configured" : "absent", startupPending };
}

async function configuredSettingsModel(page, modelId, timeout) {
  const unavailable = { model: "unavailable", startupPending: null };
  try {
    // The passive route returns configured models without starting their readiness probes.
    const response = await page.request.get("/api/models", { timeout });
    if (response.status() !== 200) return unavailable;
    return settingsModelReadiness(await response.json(), modelId);
  } catch {
    return unavailable;
  }
}

export function assertSettingsActivationReady(observed) {
  const { catalogLoaded, projectsLoaded, railEnabled, model, startupPending } = observed;
  check(
    catalogLoaded &&
      projectsLoaded &&
      railEnabled &&
      model === "configured" &&
      startupPending === false,
    "settings-activation-readiness",
    {
      cause: new Error(
        JSON.stringify({ catalogLoaded, projectsLoaded, railEnabled, model, startupPending }),
      ),
    },
  );
}

async function waitForSettingsActivation(page, modelId, end) {
  const unread = { model: "unread", startupPending: null };
  let observed = {
    catalogLoaded: false,
    projectsLoaded: false,
    railEnabled: false,
    ...unread,
  };
  try {
    await expect(async () => {
      // The passive lab read uses the paired API request context. Both timings belong to the
      // installed document's own bootstrap calls.
      const view = await page.evaluate(mountedSettingsReadiness);
      observed = { ...view, ...unread };
      const remaining = Math.floor(end - performance.now());
      if (view.catalogLoaded && view.projectsLoaded && view.railEnabled && remaining > 0) {
        const model = await configuredSettingsModel(page, modelId, remaining);
        observed = { ...(await page.evaluate(mountedSettingsReadiness)), ...model };
      }
      assertSettingsActivationReady(observed);
    }).toPass({ timeout: settingsOpenMs });
  } catch (error) {
    assertSettingsActivationReady(observed);
    throw error;
  }
}

export async function openSettingsWhenReady(page, modelId) {
  await page.bringToFront();
  const end = performance.now() + settingsOpenMs;
  await waitForSettingsActivation(page, modelId, end);
  const toggle = page
    .locator("nav.rail-left")
    .getByRole("button", { name: "Settings", exact: true });
  const remaining = () => {
    const timeout = Math.floor(end - performance.now());
    check(timeout > 0, "settings-activation-open-deadline");
    return timeout;
  };
  if ((await toggle.getAttribute("aria-pressed", { timeout: remaining() })) !== "true")
    await toggle.click({ timeout: remaining() });
  const settings = page.getByRole("region", { name: /^Settings/u });
  await activateWindow(settings);
  return settings;
}

// The model list changed with 1.6.0; its release candidates already have the new one.
export function usesLegacyModelList(version) {
  return version !== undefined && semver.lt(version, "1.6.0-0");
}

export async function activate(page, modelId, version) {
  const settings = await openSettingsWhenReady(page, modelId);
  if (usesLegacyModelList(version)) {
    const row = settings
      .locator(".ml-row")
      .filter({ has: page.getByText(modelId, { exact: true }) });
    await row.locator("button.ml-check:not(.secondary)").click();
    await expect(row.getByTestId("model-deactivate-" + modelId)).toBeVisible({ timeout: 30000 });
    return;
  }
  const row = settings
    .locator("li[data-model-row]")
    .filter({ has: page.getByTestId("model-status-" + modelId) });
  await row.getByRole("button", { name: "Activate", exact: true }).click();
  await expect(row.getByTestId("model-status-" + modelId)).toHaveText(/^Active/u, {
    timeout: 30000,
  });
}

function assertChatActivation(report, modelId) {
  const probes = report?.probes?.filter(({ name }) => name === "chat");
  check(
    report?.modelId === modelId && probes?.length === 1 && probes[0].status === "passed",
    "model-activation-unverified",
  );
}

export async function activateOnServer(page, modelId) {
  const response = await page.request.post("/api/gateway/readiness", {
    headers,
    data: { modelId, options: { probes: ["chat"] } },
  });
  check(response.ok(), "model-activation-refused");
  const report = await response.json();
  assertChatActivation(report, modelId);
  await mustReject("model-activation-unverified", () =>
    assertChatActivation(
      {
        ...report,
        probes: report.probes.map((probe) =>
          probe.name === "chat" ? { ...probe, status: "failed" } : probe,
        ),
      },
      modelId,
    ),
  );
}

async function observeSettingsActivation(page, modelId, version) {
  const origin = new URL(page.url()).origin;
  const replies = [];
  const observe = (response) => {
    const url = new URL(response.url());
    if (
      url.origin === origin &&
      url.pathname === "/api/gateway/readiness" &&
      response.request().method() === "POST"
    )
      replies.push(response);
  };
  page.on("response", observe);
  try {
    await activate(page, modelId, version);
  } finally {
    page.off("response", observe);
  }
  const [reply] = replies;
  check(
    replies.length === 1 && reply.ok() && reply.request().postDataJSON()?.modelId === modelId,
    "settings-activation-request",
  );
  const correlationId = await reply.headerValue("x-keiko-correlation-id");
  const sent = await reply.request().headerValue("x-keiko-correlation-id");
  check(
    isActivityLogCorrelationId(correlationId) &&
      correlationId !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID &&
      (sent === null || sent === correlationId),
    "settings-activation-correlation",
  );
  return { correlationId, modelId };
}

async function activateProfiles(page, profiles, options) {
  if (options.activateInSettings) {
    const activations = [];
    for (const profile of profiles) {
      await options.beforeModelActivation?.(profile.modelId);
      activations.push(
        await observeSettingsActivation(page, profile.modelId, options.artifact.productVersion),
      );
    }
    return activations;
  }
  for (const { modelId } of profiles) await activateOnServer(page, modelId);
  return [];
}

export async function activeSession(options) {
  const profiles = modelProfiles(options.configPath, options.modelCount ?? 1);
  const desktop = await startInstalledDesktop({
    ...options,
    stateDir: join(options.root, "state"),
  });
  try {
    const { page } = desktop;
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", options.theme);
    const settingsActivations = await activateProfiles(page, profiles, options);
    const projectPath = join(options.root, "project");
    mkdirSync(projectPath);
    const created = await page.request.post("/api/projects", {
      headers,
      data: { path: projectPath, name: "Release lab" },
    });
    check(created.ok(), "project-create");
    return {
      ...desktop,
      ...profiles[0],
      profiles,
      projectPath,
      settingsActivations,
      theme: options.theme,
    };
  } catch (error) {
    return withCaseCleanup(Promise.reject(error), desktop.stop);
  }
}

async function chatPage(session, chat) {
  const page = await session.context.newPage();
  const args = await workspaceStorageArgs(
    page,
    { chatId: chat.id, title: chat.title },
    session.baseURL,
  );
  const seed = await page.addInitScript(({ argument, storageKeys }) => {
    globalThis.localStorage.setItem(
      storageKeys.workspace,
      JSON.stringify([
        {
          id: "release-chat",
          type: "chat",
          cfg: argument,
          x: 64,
          y: 40,
          w: 900,
          h: 760,
          z: 10,
          max: false,
        },
      ]),
    );
    globalThis.localStorage.removeItem(storageKeys.connections);
  }, args);
  await page.goto("/");
  await seed.dispose();
  await expect(page.locator("html")).toHaveAttribute("data-theme", session.theme);
  return page;
}

export async function createChatRecord(session, title) {
  const { projectPath, modelId } = session;
  const response = await session.page.request.post("/api/chats", {
    headers,
    data: { projectPath, title, selectedModel: modelId },
  });
  check(response.status() === 201, "chat-create");
  return (await response.json()).chat;
}

export async function openChat(session, title) {
  return resumeChat(session, await createChatRecord(session, title));
}

export async function resumeChat(session, chat) {
  const { projectPath } = session;
  const page = await chatPage(session, chat);
  const region = page.getByRole("region", { name: "Chat — " + chat.title });
  const composer = region.getByRole("textbox", { name: "Chat message" });
  const send = region.getByRole("button", { name: "Send message", exact: true });
  await expect(composer).toBeVisible();
  const messages = async () => {
    const params = new URLSearchParams({ chatId: chat.id, projectPath });
    const saved = await page.request.get("/api/chats/messages?" + params.toString());
    check(saved.ok(), "chat-history");
    return (await saved.json()).messages;
  };
  return { page, chat, region, composer, send, messages };
}

function normalizedRenderedText(text) {
  return text
    .replace(/[\u200b\u00ad]/gu, "")
    .trim()
    .replace(/\s+/gu, " ");
}

export async function assertRenderedReply(reply, expected) {
  const contents = await reply.allTextContents();
  check(
    contents.length === 1 &&
      normalizedRenderedText(contents[0]).includes(normalizedRenderedText(expected)),
    "chat-rendered-reply-witness",
  );
}

export async function waitForRenderedReply(reply, expected, timeout = 5000) {
  await expect(() => assertRenderedReply(reply, expected)).toPass({ timeout });
}

export async function completedReply(chat, replyCount, expected) {
  const replies = chat.region.locator('[data-role="assistant"] .chat-msg-content');
  let saved;
  await Promise.all([
    waitForRenderedReply(replies.last(), expected, 30000),
    expect
      .poll(
        async () => {
          saved = await chat.messages();
          const assistant = saved.filter((message) => message.role === "assistant");
          return assistant.length === replyCount && assistant.at(-1)?.content.includes(expected);
        },
        { timeout: 30000 },
      )
      .toBe(true),
  ]);
  return saved;
}

function observeStreamInBrowser({ url, maximum }) {
  const nativeFetch = globalThis.fetch;
  const captures = new Map();
  globalThis.__keikoLabTransportStreams = captures;
  async function copy(response, capture) {
    let reader;
    const decoder = new globalThis.TextDecoder();
    let bytes = 0;
    try {
      reader = response.clone().body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maximum) {
          capture.status = "overflow";
          void reader.cancel().catch(() => undefined);
          return;
        }
        capture.body += decoder.decode(value, { stream: true });
      }
      capture.body += decoder.decode();
      capture.status = "complete";
    } catch {
      capture.status = "read-failed";
    } finally {
      reader?.releaseLock();
    }
  }
  globalThis.fetch = async (input, init) => {
    const response = await Reflect.apply(nativeFetch, globalThis, [input, init]);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : "GET");
    if (response.url !== url || method !== "POST" || !response.body) return response;
    const id = response.headers.get("X-Keiko-Correlation-Id");
    if (!id) return response;
    const prior = captures.get(id);
    if (prior) prior.duplicate = true;
    else {
      const capture = { id, status: "pending", body: "", duplicate: false };
      captures.set(id, capture);
      void copy(response, capture);
    }
    return response;
  };
}

function assertStreamWitness(capture, id) {
  check(
    capture?.id === id && capture.status === "complete" && capture.duplicate === false,
    "gateway-stream-wire-unavailable",
  );
  return capture.body;
}

/** The stream a turn's answer carried to the page, read to its end. */
export async function readInstalledStream(page, answer) {
  const id = await answer.headerValue("X-Keiko-Correlation-Id");
  check(id, "gateway-stream-wire-correlation");
  const observed = isCarriedAnswer(answer)
    ? await carriedStream(answer, id)
    : await capturedStream(page, id);
  const body = assertStreamWitness(observed, id);
  await mustReject("gateway-stream-wire-unavailable", () =>
    assertStreamWitness({ ...observed, duplicate: true }, id),
  );
  return { id, body };
}

/** Frames on the page's stream are observed for every page, and only a whole answer is returned. */
async function carriedStream(answer, id) {
  const body = await answer.text();
  return { id, status: "complete", duplicate: carriedTurnRequests(answer) !== 1, body };
}

async function capturedStream(page, id) {
  let observed;
  await expect
    .poll(async () => {
      observed = await page.evaluate((correlation) => {
        const captures = globalThis.__keikoLabTransportStreams;
        const capture = captures?.get(correlation);
        if (capture && capture.status !== "pending") captures.delete(correlation);
        return capture;
      }, id);
      return observed?.status ?? "pending";
    })
    .not.toBe("pending");
  return observed;
}

export async function observeInstalledStream(page, path) {
  await page.evaluate(observeStreamInBrowser, {
    url: new URL(path, page.url()).href,
    maximum: 1024 ** 2,
  });
}
