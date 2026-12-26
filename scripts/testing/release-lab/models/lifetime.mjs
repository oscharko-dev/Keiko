import { createHash, randomBytes } from "node:crypto";
import semver from "semver";
import { join } from "node:path";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  isActivityLogCorrelationId,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { expect } from "@playwright/test";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import {
  activeSession,
  completedReply,
  openChat,
  openSettingsWhenReady,
  usesLegacyModelList,
} from "../chat/session.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import { waitForChatTurn } from "../chat/turn-answer.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import { prepareModelWarmup } from "./observed-model.mjs";
import { activationEvidence, assertActive, assertRestoredModelAnswer } from "./persistence.mjs";

async function active(page, id) {
  const response = await page.request.get("/api/models");
  check(response.ok(), "models-unavailable");
  const { models } = await response.json();
  const matches = models.filter((item) => item.id === id);
  check(matches.length === 1, "model-missing");
  return matches[0].conversationReady === true;
}

async function settingsRow(session, expected, version) {
  const { page, modelId, theme } = session;
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  const settings = await openSettingsWhenReady(page, modelId);
  if (usesLegacyModelList(version)) {
    const row = settings
      .locator(".ml-row")
      .filter({ has: page.getByText(modelId, { exact: true }) });
    await expect(row.getByTestId("model-deactivate-" + modelId)).toBeVisible();
    assertActive(expected, await active(page, modelId));
    return row;
  }
  const status = settings.getByTestId("model-status-" + modelId);
  await expect(status).toHaveText(expected ? /^Active/u : /^Not active/u);
  assertActive(expected, await active(page, modelId));
  return settings
    .locator("li[data-model-row]")
    .filter({ has: page.getByTestId("model-status-" + modelId) });
}

export async function restoreActivation(session, artifact) {
  check(session.profiles.length > 0, "model-missing");
  await session.restart({ artifact });
  for (const profile of session.profiles)
    await settingsRow({ ...session, ...profile }, true, artifact.productVersion);
}

export async function deactivateAndRestart(session, artifact) {
  const { page, modelId } = session;
  const row = await settingsRow(session, true);
  await expect(row).toHaveCount(1);
  const menu = row.getByTestId("model-menu-" + modelId);
  await expect(menu).toBeEnabled();
  await menu.click();
  const [reply] = await Promise.all([
    page.waitForResponse(
      (item) =>
        item.url().endsWith("/api/gateway/readiness/deactivation") &&
        item.request().method() === "POST",
    ),
    page.getByRole("menuitem", { name: /^Deactivate/u }).click(),
  ]);
  check(reply.ok(), "deactivate-refused");
  await expect(row.getByRole("button", { name: "Activate", exact: true })).toBeVisible();
  await session.restart({ artifact });
  await settingsRow(session, false);
  await mustReject("model-activation-state", async () =>
    assertActive(true, await active(page, modelId)),
  );
}

export async function modelLifetime(options) {
  const { previousArtifact, artifact } = options;
  check(semver.lt(previousArtifact.productVersion, artifact.productVersion), "missing-upgrade");
  // Warm each deployment immediately before its Settings check. The lab process owns these
  // provider calls, so the installed lifecycle log observes only the product's own requests.
  const warmup = await prepareModelWarmup(options.configPath, options.modelCredentials);
  const session = await activeSession({
    ...options,
    artifact: previousArtifact,
    modelCount: 2,
    activateInSettings: true,
    beforeModelActivation: warmup.beforeActivation,
  });
  const dispatches = await withCaseCleanup(
    exerciseModelLifetime(session, warmup, previousArtifact, artifact),
    session.stop,
  );
  const rows = logRows(join(options.root, "state"));
  const { productVersion } = artifact;
  await proveRestoredDispatches(
    rows,
    previousArtifact.productVersion,
    productVersion,
    dispatches,
    session.settingsActivations,
  );
  const identity = session.profiles
    .map((profile) => profile.modelSha256)
    .sort()
    .join(":");
  const modelSha256 = createHash("sha256").update(identity).digest("hex");
  return { status: "passed", negativeControl: "passed", modelSha256 };
}

async function exerciseModelLifetime(session, warmup, previousArtifact, artifact) {
  warmup.requireComplete(session.profiles.map(({ modelId }) => modelId));
  await restoreActivation(session, previousArtifact);
  await restoreActivation(session, artifact);
  const dispatches = await useRestoredModels(session);
  await deactivateAndRestart(session, artifact);
  await settingsRow({ ...session, ...session.profiles[1] }, true, artifact.productVersion);
  return dispatches;
}

async function proveRestoredDispatches(rows, previous, current, dispatches, settings) {
  activationEvidence(rows, previous, current, dispatches, settings);
  await mustReject("missing-restored-dispatch", () =>
    activationEvidence(
      rows,
      previous,
      current,
      [
        dispatches[0],
        { ...dispatches[1], correlationId: dispatches[1].correlationId + "-unrelated" },
      ],
      settings,
    ),
  );
  const repeatedModel = rows.map((row) =>
    row.op === "gateway.stream.started" && row.correlationId === dispatches[1].correlationId
      ? { ...row, modelId: dispatches[0].modelId }
      : row,
  );
  await mustReject("restored-provider-mismatch", () =>
    activationEvidence(repeatedModel, previous, current, dispatches, settings),
  );
  await mustReject("missing-explicit-activation", () =>
    activationEvidence(rows, previous, current, dispatches, [
      settings[0],
      { ...settings[1], modelId: settings[0].modelId },
    ]),
  );
}

async function useRestoredModels(session) {
  const dispatches = [];
  for (const profile of session.profiles) {
    const chat = await openChat({ ...session, ...profile }, "Activation continuity");
    dispatches.push(
      await withCaseCleanup(sendRestoredTurn(chat, profile), () => chat.page.close()),
    );
  }
  return dispatches;
}

async function sendRestoredTurn(chat, profile) {
  const chooser = chat.region.locator('.cmp-model [aria-haspopup="listbox"]');
  await expect(chooser).toContainText(profile.modelId);
  const answer = "OK" + randomBytes(4).toString("hex").toUpperCase();
  holdDiagnosticSecret(answer);
  await chat.composer.fill("Return only " + answer + ".");
  const [response] = await Promise.all([
    waitForChatTurn(
      chat.page,
      (request) =>
        request.url().endsWith("/api/desktop/chat/stream") &&
        request.postDataJSON().chatId === chat.chat.id,
    ),
    chat.send.click(),
  ]);
  check(
    response.ok() && response.request().postDataJSON().modelId === profile.modelId,
    "restored-model-dispatch",
  );
  const messages = await completedReply(chat, 1, answer);
  assertRestoredModelAnswer(messages.at(-1)?.content, answer);
  const correlation = await response.headerValue("X-Keiko-Correlation-Id");
  const requested = await response.request().headerValue("X-Keiko-Correlation-Id");
  check(
    isActivityLogCorrelationId(correlation) &&
      correlation !== ACTIVITY_LOG_UNKNOWN_CORRELATION_ID &&
      (requested === null || requested === correlation),
    "restored-stream-correlation",
  );
  return { correlationId: correlation, modelId: profile.modelId };
}
