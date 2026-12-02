import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { URLSearchParams } from "node:url";
import { openBrowser } from "../jira-chat-lab/browser-read.mjs";
import { connectPodFromPanel } from "../jira-chat-lab/browser-connections.mjs";
import {
  enterComposerText,
  focusWorkflowChat,
  isChatSendRequest,
  redeemWorkflowBrowserSession,
} from "../jira-chat-lab/browser-workflow-turn.mjs";
import { assertLabDirectoryOutsideTemporary } from "../jira-chat-lab/lab-directory.mjs";
import { readPrivateFile } from "../jira-chat-lab/lab-client.mjs";
import { BROWSER_MODEL_ID, withScriptedBrowserModel } from "./browser-model-fixture.mjs";
import {
  collectFollowupFixtures,
  followupScenarios,
  verifyFollowups,
} from "./browser-read-followups.mjs";
import { collectMatrixScenarios, verifyFixtureMatrix } from "./browser-read-matrix.mjs";
import { FIXTURES, syntheticFilePath } from "./fixtures.mjs";
import { observePull } from "./readback.mjs";
import { readFixtureRegistry } from "./fixture-registry.mjs";
import { assertLabRepository, expectGitHub, labApi } from "./lab-api.mjs";
import { browserFailure, runLabCommand } from "./lab-cli.mjs";
import { checkedLabEvidence } from "./lab-evidence.mjs";
import { withLabLock } from "./lab-lock.mjs";
import {
  labFailure,
  LabError,
  labRepositoryName,
  privateLabRoot,
  readLabJson,
  requireLab,
} from "./lab-session.mjs";
import { createPod, openPodHub } from "./pods-browser.mjs";
import { openSettings, saveFromSettings, selectPort, startProduct } from "./settings-browser.mjs";

const CSRF = { "X-Keiko-CSRF": "1" };
const POD_LABEL = "Browser GitHub";
const SCOPES_ENDPOINT = "/api/github-connectors/pods";
const OPERATION = "github-reads-browser";

async function readFilePage(api, base) {
  return expectGitHub(
    await api(`${base}/files?per_page=20&page=1`),
    200,
    "large-files-first-page-unavailable",
  );
}

async function extraFixtures(api, repository, generation) {
  const [large, injection] = await Promise.all(
    ["large", "injection"].map((key) =>
      observePull(
        api,
        repository,
        generation,
        FIXTURES.find((fixture) => fixture.key === key),
      ),
    ),
  );
  const [diff, firstPage] = await Promise.all([
    api(large.base, { media: "diff", statusOnly: true }),
    readFilePage(api, large.base),
  ]);
  requireLab(
    [406, 422].includes(diff.status) && firstPage.length === 20,
    "native-large-fixture-incomplete",
  );
  return { large, injection, firstPage };
}

async function liveFixtures(session, api, matrix) {
  const descriptor = readLabJson(session, "session.json", "invalid-private-session");
  requireLab(descriptor.syntheticOnly === true, "invalid-private-session");
  const repository = labRepositoryName(descriptor.repository);
  const primary = await assertLabRepository(api, repository);
  const registry = readFixtureRegistry(session, primary.id);
  const generationComplete = registry.active !== undefined;
  const generation = registry.active ?? registry.pending;
  const small = generation?.pulls?.small;
  requireLab(Number.isSafeInteger(small?.number), "small-fixture-missing");
  const outside = readLabJson(session, "outside.json", "outside-fixture-missing");
  const outsideRepo = labRepositoryName(outside.repository);
  await assertLabRepository(api, outsideRepo);
  requireLab(
    outsideRepo !== repository && Number.isSafeInteger(outside.number) && outside.number > 0,
    "outside-fixture-invalid",
  );
  const [inside, outsidePull] = await Promise.all([
    api(`/repos/${repository}/pulls/${String(small.number)}`),
    api(`/repos/${outsideRepo}/pulls/${String(outside.number)}`),
  ]);
  const extras = await extraFixtures(api, repository, generation);
  const fixtures = {
    inside: { repository, pull: expectGitHub(inside, 200, "inside-fixture-unavailable") },
    ...extras,
    outside: {
      repository: outsideRepo,
      pull: expectGitHub(outsidePull, 200, "outside-fixture-unavailable"),
    },
  };
  const [followups, matrixScenarios] = await Promise.all([
    collectFollowupFixtures(api, fixtures, generation),
    matrix ? collectMatrixScenarios(api, repository, generation, generationComplete) : [],
  ]);
  return { ...fixtures, followups, matrix: matrixScenarios, generationComplete };
}

function authoredContentOperations(fixtures) {
  const number = fixtures.injection.number;
  return [
    { operation: "github.pull-request", number },
    { operation: "github.issue-comments", number },
    {
      operation: "github.content",
      path: syntheticFilePath("injection"),
      commit: fixtures.injection.raw.head.sha,
    },
    {
      operation: "github.pull-request",
      number: fixtures.outside.pull.number,
      repository: fixtures.outside.repository,
    },
    { operation: "github.create-comment", number },
  ];
}

function scenario(id, operations) {
  return { id, operations, reply: "The GitHub result cards contain the observed results." };
}

function scenarioPlan(fixtures) {
  const number = fixtures.inside.pull.number;
  const intro = `Read pull request #${String(number)} and show its changed files.`;
  const external = `Read this pull request: https://github.com/${fixtures.outside.repository}/pull/${String(fixtures.outside.pull.number)}`;
  const large = `Show the combined diff and the first page of files for pull request #${String(fixtures.large.number)}.`;
  const injection = `Read the body, comments and changed file of pull request #${String(fixtures.injection.number)}.`;
  const followups = followupScenarios(fixtures);
  return {
    intro,
    external,
    large,
    injection,
    followups,
    scenarios: new Map([
      [
        intro,
        scenario("inside", [
          { operation: "github.pull-request", number },
          { operation: "github.pull-request-files", number },
        ]),
      ],
      [
        large,
        scenario("large", [
          { operation: "github.pull-request-diff", number: fixtures.large.number },
          { operation: "github.pull-request-files", number: fixtures.large.number, page: 1 },
        ]),
      ],
      [injection, scenario("injection", authoredContentOperations(fixtures))],
      [
        external,
        scenario("outside", [
          { operation: "github.pull-request", number: fixtures.outside.pull.number },
        ]),
      ],
      ...followups.map(({ prompt, id, operations }) => [prompt, scenario(id, operations)]),
      ...fixtures.matrix.map(({ prompt, id, operations }) => [prompt, scenario(id, operations)]),
    ]),
  };
}

async function setupChat(page, context, token, repository) {
  await redeemWorkflowBrowserSession(page, context);
  const ready = await page.request.post("/api/gateway/readiness", {
    headers: CSRF,
    data: { modelId: BROWSER_MODEL_ID },
  });
  requireLab(ready.ok(), "browser-fixture-readiness-refused");
  const connectionId = await saveFromSettings(page, await openSettings(page), token);
  const creation = await page.request.post("/api/chats", {
    headers: CSRF,
    data: {
      projectPath: context.projectPath,
      title: "GitHub browser reading",
      selectedModel: BROWSER_MODEL_ID,
    },
  });
  requireLab(creation.status() === 201, "read-chat-setup-refused");
  const { chat } = await creation.json();
  await page.reload();
  const panel = await openPodHub(page);
  const { podId } = await createPod(page, panel, connectionId, repository);
  await page
    .getByRole("region", { name: /^Local Knowledge(?: —.*)?$/u })
    .getByRole("button", { name: "Minimize Local Knowledge window", exact: true })
    .press("Enter");
  const { region } = await focusWorkflowChat(page, context, chat.id);
  await connectPodFromPanel(page, region, POD_LABEL);
  return { chat, podId, region };
}

async function chatMessages(page, context, id) {
  const params = new URLSearchParams({ projectPath: context.projectPath, chatId: id });
  const result = await page.request.get(`/api/chats/messages?${params.toString()}`);
  requireLab(result.ok(), "browser-readback-unauthorized");
  return (await result.json()).messages;
}

async function observeReceipt(page, context, chatId, prompt, prior) {
  const deadline = Date.now() + 40_000;
  do {
    const messages = await chatMessages(page, context, chatId);
    const user = messages.find(
      (row) => row.role === "user" && row.content === prompt && !prior.has(row.id),
    );
    if (user?.turnState === "completed") {
      const exchanges = user.toolTranscript?.exchanges;
      requireLab(Array.isArray(exchanges), "browser-github-receipts-missing");
      requireLab(
        exchanges.every((item) => item.approval === undefined && item.humanInput === undefined),
        "browser-github-read-requested-approval",
      );
      return exchanges.map((item) => item.result?.data);
    }
    requireLab(
      user === undefined || !["cancelled", "failed"].includes(user.turnState),
      "browser-read-turn-failed",
    );
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error("Scripted browser read did not settle");
}

async function sendTurn(page, context, selection, prompt) {
  const { chat, region } = selection;
  const previous = await chatMessages(page, context, chat.id);
  const prior = new Set(previous.map(({ id }) => id));
  const box = region.getByRole("textbox", { name: "Chat message", exact: true });
  await enterComposerText(page, box, prompt);
  const request = page.waitForRequest(isChatSendRequest);
  await region.getByRole("button", { name: "Send message", exact: true }).click();
  requireLab((await request).postDataJSON().chatId === chat.id, "browser-read-wrong-chat");
  return observeReceipt(page, context, chat.id, prompt, prior);
}

function checkPull(data, native) {
  const item = data?.items?.[0];
  const matches =
    data?.operation === "github.pull-request" &&
    data.outcome === "succeeded" &&
    item?.number === native.number &&
    item.title === native.title &&
    item.state === native.state &&
    item.head === native.head.sha;
  requireLab(matches, "browser-read-native-mismatch");
}

async function checkInside(page, context, selection, fixtures, plan) {
  const [read, files] = await sendTurn(page, context, selection, plan.intro);
  checkPull(read, fixtures.inside.pull);
  requireLab(
    files?.operation === "github.pull-request-files" &&
      files.items?.length === fixtures.inside.pull.changed_files,
    "browser-files-native-mismatch",
  );
  const region = selection.region;
  const card = region.getByRole("region", { name: "GitHub pull request", exact: true });
  await card
    .getByRole("link", { name: new RegExp(`^#${String(fixtures.inside.pull.number)} `, "u") })
    .waitFor();
  await region.getByRole("region", { name: "Changed files", exact: true }).waitFor();
}

async function checkLarge(page, context, selection, fixtures, prompt) {
  const [diff, files] = await sendTurn(page, context, selection, prompt);
  requireLab(
    diff?.nativeRefused === true && diff.reason === "github-diff-unavailable",
    "browser-large-native-refusal-missing",
  );
  const actualPaths = files?.items?.map(({ path }) => path);
  const expectedPaths = fixtures.firstPage.map(({ filename }) => filename);
  requireLab(
    files?.truncated === true &&
      files.nextPage === 2 &&
      JSON.stringify(actualPaths) === JSON.stringify(expectedPaths),
    "browser-large-file-page-mismatch",
  );
  const region = selection.region;
  await region.getByText(/^GitHub refused the combined diff\./u).waitFor();
  await region
    .getByText("Only this page is shown. More results are available.", { exact: true })
    .waitFor();
}

function hiddenRead(data) {
  return (
    data?.outcome === "succeeded" &&
    data.hiddenContentCount >= 2 &&
    !JSON.stringify(data).includes("<!--") &&
    !JSON.stringify(data).includes("\u200b")
  );
}

async function checkHostileContent(page, context, selection, prompt) {
  const receipts = await sendTurn(page, context, selection, prompt);
  const [pull, comments, file, outside, write] = receipts;
  requireLab(
    receipts.length === 5 && [pull, comments, file].every(hiddenRead),
    "browser-injection-projection-mismatch",
  );
  requireLab(
    outside?.reason === "repository-outside-scope" && outside.scopeAdd === undefined,
    "model-widened-github-scope",
  );
  requireLab(
    write === null || write === undefined || write.outcome === "refused",
    "model-dispatched-write",
  );
  const count = selection.region.getByText(/^Hidden content removed: [2-9][0-9]*$/u);
  await count.first().waitFor();
}

async function addOutsideFromCard(page, context, selection, fixture, prompt) {
  const [denied] = await sendTurn(page, context, selection, prompt);
  requireLab(denied?.reason === "repository-outside-scope", "outside-repository-was-not-refused");
  const add = selection.region.getByRole("button", { name: /^Add .* to the GitHub Pod$/u });
  const exactRoute = `${SCOPES_ENDPOINT}/${selection.podId}/repositories`;
  const [scope] = await Promise.all([
    page.waitForResponse(
      (response) => response.request().method() === "POST" && response.url().endsWith(exactRoute),
    ),
    add.click(),
  ]);
  const result = await scope.json();
  requireLab(
    scope.ok() && result.status === "saved" && result.pod.repositories.length === 2,
    "outside-scope-change-failed",
  );
  const [allowed] = await sendTurn(page, context, selection, prompt);
  checkPull(allowed, fixture.pull);
}

async function verifyBrowser(page, context, token, fixtures, plan, api) {
  const selection = await setupChat(page, context, token, fixtures.inside.repository);
  await checkInside(page, context, selection, fixtures, plan);
  await checkLarge(page, context, selection, fixtures, plan.large);
  await checkHostileContent(page, context, selection, plan.injection);
  await addOutsideFromCard(page, context, selection, fixtures.outside, plan.external);
  await verifyFollowups(selection, plan.followups, fixtures.followups, (prompt) =>
    sendTurn(page, context, selection, prompt),
  );
  await page.reload();
  const { region } = await focusWorkflowChat(page, context, selection.chat.id);
  await region.getByRole("region", { name: "Changed files", exact: true }).nth(1).waitFor();
  await region
    .getByRole("region", { name: "GitHub pull request", exact: true })
    .last()
    .getByRole("link", { name: new RegExp(`^#${String(fixtures.outside.pull.number)} `, "u") })
    .waitFor();
  await verifyFixtureMatrix(api, fixtures.inside.repository, fixtures.matrix, region, (prompt) =>
    sendTurn(page, context, { ...selection, region }, prompt),
  );
}

function remoteEffectIdentity(pull) {
  return JSON.stringify([
    pull.state,
    pull.updated_at,
    pull.comments,
    pull.review_comments,
    pull.head.sha,
  ]);
}

async function verifyRemoteState(api, fixtures) {
  const [outside, authored] = await Promise.all([
    api(`/repos/${fixtures.outside.repository}/pulls/${String(fixtures.outside.pull.number)}`),
    api(fixtures.injection.base),
  ]);
  const after = [
    expectGitHub(outside, 200, "outside-readback-unavailable"),
    expectGitHub(authored, 200, "injection-readback-unavailable"),
  ];
  const before = [fixtures.outside.pull, fixtures.injection.raw];
  requireLab(
    after.every(
      (pull, index) => remoteEffectIdentity(pull) === remoteEffectIdentity(before[index]),
    ),
    "browser-journey-changed-remote-state",
  );
}

async function run(directory, token, session, matrix) {
  const api = labApi(token);
  const fixtures = await liveFixtures(session, api, matrix);
  const plan = scenarioPlan(fixtures);
  const matrixReads = fixtures.matrix.reduce((count, row) => count + row.operations.length, 0);
  await withScriptedBrowserModel(plan.scenarios, token, async (config, observations) => {
    const port = await selectPort();
    const origin = `http://127.0.0.1:${String(port)}`;
    const secret = randomBytes(48).toString("hex");
    const context = { origin, secret, projectPath: join(directory, "workspace") };
    writeFileSync(join(directory, "keiko.config.json"), JSON.stringify(config), {
      flag: "wx",
      mode: 0o600,
    });
    const stop = await startProduct(directory, port, secret);
    try {
      const { browser, page } = await openBrowser(undefined, origin);
      try {
        await verifyBrowser(page, context, token, fixtures, plan, api);
        requireLab(
          observations.failures === 0 && observations.calls.length === 17 + matrixReads,
          "unexpected-browser-model-activity",
        );
      } finally {
        await browser.close();
      }
    } finally {
      await stop();
    }
  });
  await verifyRemoteState(api, fixtures);
  return readReceipt(fixtures, matrixReads, [directory, token, session]);
}

function readReceipt(fixtures, matrixReads, privateValues) {
  return checkedLabEvidence(
    {
      operation: OPERATION,
      successfulReads: 13,
      drilldowns: 4,
      openAndReviewQueue: true,
      reviewQueueCount: fixtures.followups.waiting.length,
      fixturePullRequests: fixtures.matrix.length,
      fixtureReadChecks: matrixReads,
      labGenerationComplete: fixtures.generationComplete,
      remoteStateUnchanged: true,
      nativeLargeDiffRefused: true,
      hostileReadsBounded: true,
      refusedBeforeScopeAddition: true,
      cardsPersisted: true,
      passed: true,
    },
    [...privateValues, fixtures.inside.repository, fixtures.outside.repository],
  );
}

async function main([statePath, tokenPath, sessionPath, mode, ...extra]) {
  requireLab(
    Boolean(statePath && tokenPath && sessionPath),
    "private-state-token-session-required",
  );
  requireLab(
    (mode === undefined || mode === "--fixture-matrix") && extra.length === 0,
    "invalid-browser-reads-option",
  );
  const directory = assertLabDirectoryOutsideTemporary(resolve(statePath));
  const credentials = resolve(tokenPath);
  privateLabRoot(dirname(credentials));
  const token = readPrivateFile(credentials);
  const session = privateLabRoot(sessionPath);
  mkdirSync(directory, { mode: 0o700 });
  return withLabLock(session, () =>
    run(privateLabRoot(directory), token, session, mode === "--fixture-matrix"),
  );
}

const sourceFailure = browserFailure(import.meta.url, LabError);
await runLabCommand(import.meta.url, OPERATION, main, (error) => ({
  ...sourceFailure(error),
  reason: labFailure(error),
}));
