import { randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { activateWindow } from "../../../../tests/e2e/support/window-chrome.ts";
import { activeSession, createChatRecord } from "../chat/session.mjs";
import { waitForChatTurn } from "../chat/turn-answer.mjs";
import { check, failureCode, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { observedModel } from "../models/observed-model.mjs";
import { assertCreated, capsules } from "../pods/create.mjs";
import { holdDiagnosticSecret } from "../qualification/installed.mjs";
import { observeChatTurns } from "./evidence.mjs";
import { connectFiles } from "./fixture.mjs";

const standard = 16;
const smaller = 3;
const chatWindowId = "source-limit-chat";
const title = "Files source limit";
const headers = { "X-Keiko-CSRF": "1" };
const groundedPath = "/api/chats/messages/grounded";

function createSources(root, capacity) {
  return Array.from({ length: capacity + 1 }, (_, index) => {
    const number = String(index + 1).padStart(2, "0");
    const folder = "source-" + number;
    const file = "witness-" + number + ".ts";
    const fact = "LIMITCASE" + randomBytes(6).toString("hex").toUpperCase();
    mkdirSync(join(root, folder));
    writeFileSync(
      join(root, folder, file),
      "export const sourceLimitWitness = " + JSON.stringify(fact) + ";\n",
      { flag: "wx" },
    );
    return { folder, file, fact, id: "files-" + number };
  });
}

function arrangement(sources, chat, root) {
  const windows = sources.map(({ id }, index) => ({
    id,
    type: "files",
    cfg: { root, rootBinding: "coding-repository" },
    x: 30 + (3 - (index % 4)) * 485,
    y: 40 + Math.floor(index / 4) * 375,
    w: 430,
    h: 335,
    z: index + 10,
    max: false,
  }));
  return [
    ...windows,
    {
      id: chatWindowId,
      type: "chat",
      cfg: { chatId: chat.id, title: chat.title, projectPath: root },
      x: 2160,
      y: 40,
      w: 680,
      h: 720,
      z: 40,
      max: false,
    },
  ];
}

async function seed(session, root, chat, sources) {
  const { page, theme } = session;
  await page.setViewportSize({ width: 2910, height: 1940 });
  const { storageKeys } = await workspaceStorageArgs(page, null);
  const init = await page.addInitScript(
    ({ keys, windows }) => {
      globalThis.localStorage.setItem(keys.workspace, JSON.stringify(windows));
      globalThis.localStorage.setItem(keys.connections, "[]");
    },
    { keys: storageKeys, windows: arrangement(sources, chat, root) },
  );
  try {
    await page.goto("/");
  } finally {
    await init.dispose();
  }
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function fixture(session, capacity) {
  const { page, modelId } = session;
  const config = await page.request.get("/api/config");
  check(config.ok(), "files-source-limit-config");
  const { effectiveGroundingLimits } = await config.json();
  check(
    effectiveGroundingLimits?.maxConnectedSources === capacity &&
      effectiveGroundingLimits.maxLocalKnowledgeSources === capacity,
    "files-source-limit-effective",
  );
  const root = realpathSync(session.projectPath);
  const sources = createSources(root, capacity);
  const created = await page.request.post("/api/chats", {
    headers,
    data: { projectPath: root, title, selectedModel: modelId },
  });
  check(created.status() === 201, "files-source-limit-chat");
  const { chat } = await created.json();
  await seed(session, root, chat, sources);
  const bound = page.locator('[data-window-id="' + chatWindowId + '"]');
  await expect(bound.getByRole("textbox", { name: "Chat message" })).toBeVisible();
  return { page, chat, root, sources, bound };
}

async function readChat({ page, chat, root }) {
  const reply = await page.request.get("/api/chats", {
    params: { projectPath: root, id: chat.id },
  });
  check(reply.ok(), "files-source-limit-read");
  const loaded = (await reply.json()).chats.find(({ id }) => id === chat.id);
  check(loaded, "files-source-limit-chat");
  return loaded;
}

async function canonical(control) {
  return (await readChat(control)).connectedScopes ?? [];
}

function assertSources(scopes, root, admitted) {
  check(scopes.length === admitted.length, "files-source-limit-count");
  check(
    scopes.every(
      (scope) =>
        scope.kind === "directory" && scope.root === root && scope.relativePaths.length === 1,
    ),
    "files-source-limit-selection",
  );
  check(
    isDeepStrictEqual(
      scopes.map((scope) => scope.relativePaths[0]).sort(),
      admitted.map(({ folder }) => folder).sort(),
    ),
    "files-source-limit-selection",
  );
}

async function current(control, admitted) {
  let scopes;
  await expect(async () => {
    scopes = await canonical(control);
    assertSources(scopes, control.root, admitted);
  }).toPass({ timeout: 5000 });
  return scopes;
}

async function bind({ page, root, bound }, source, select = true) {
  const files = page.locator('[data-window-id="' + source.id + '"]');
  if (select) {
    await files.locator('.tr-dir-enter[data-path="' + source.folder + '"]').click();
    const path = files.getByRole("textbox", {
      name: /^(?:Current folder path|Folder path — open any folder on this machine)$/u,
    });
    await expect(path).toHaveValue(join(root, source.folder));
  }
  await connectFiles(files, bound);
}

function assertRefusal(before, after, declined) {
  check(
    !after.some(({ relativePaths }) => relativePaths.includes(declined.folder)),
    "files-source-limit-admitted-overflow",
  );
  check(isDeepStrictEqual(after, before), "files-source-limit-changed-sources");
}

function assertServerLimit(status, error, message) {
  check(
    status === 400 && error?.code === "INVALID_REQUEST" && error.message === message,
    "files-source-limit-server-refusal",
  );
}

function patchSources({ page, chat }, data) {
  return page.request.patch("/api/chats", {
    headers,
    params: { id: chat.id },
    data,
  });
}

async function verifyServerRefusal(response, message) {
  const { error } = await response.json();
  assertServerLimit(response.status(), error, message);
  await mustReject("files-source-limit-server-refusal", () =>
    assertServerLimit(200, error, message),
  );
  await mustReject("files-source-limit-server-refusal", () =>
    assertServerLimit(response.status(), { ...error, message: "Invalid scope" }, message),
  );
}

async function rejectOverCapacityAtServer(control, before, declined, capacity) {
  const response = await patchSources(control, {
    connectedScopes: [
      ...before,
      {
        kind: "directory",
        root: control.root,
        relativePaths: [declined.folder],
        connectedAtMs: Date.now(),
      },
    ],
  });
  await verifyServerRefusal(
    response,
    `Field "connectedScopes" must contain at most ${capacity} sources.`,
  );
  assertRefusal(before, await canonical(control), declined);
}

async function createBoundaryPod(page) {
  const displayName = "Mixed source boundary";
  const response = await page.request.post(capsules, { headers, data: { displayName } });
  check(response.status() === 201, "files-source-limit-draft-pod");
  const { capsule } = await response.json();
  assertCreated({ displayName }, capsule, displayName);
  return { kind: "capsule", capsuleId: capsule.id, connectedAtMs: Date.now() };
}

function assertMixedSources(loaded, files, pods) {
  check(isDeepStrictEqual(loaded.connectedScopes, files), "files-source-limit-mixed-files");
  check(isDeepStrictEqual(loaded.localKnowledgeScopes, pods), "files-source-limit-mixed-pods");
}

async function proveCombinedLimit(session, { page, root }, registeredFiles, capacity) {
  const chat = await createChatRecord({ ...session, projectPath: root }, "Mixed source boundary");
  const control = { page, chat, root };
  const pods = [await createBoundaryPod(page)];
  const files = registeredFiles.slice(0, -1);
  const admitted = await patchSources(control, {
    connectedScopes: files,
    localKnowledgeScopes: pods,
  });
  check(admitted.status() === 200, "files-source-limit-mixed-admission");
  assertMixedSources(await readChat(control), files, pods);
  const refused = await patchSources(control, { connectedScopes: registeredFiles });
  await verifyServerRefusal(
    refused,
    `A chat may connect at most ${capacity} sources in total (folders, files, repositories, and knowledge connectors combined).`,
  );
  const unchanged = await readChat(control);
  assertMixedSources(unchanged, files, pods);
  await mustReject("files-source-limit-mixed-files", () =>
    assertMixedSources({ ...unchanged, connectedScopes: registeredFiles }, files, pods),
  );
  await mustReject("files-source-limit-mixed-pods", () =>
    assertMixedSources({ ...unchanged, localKnowledgeScopes: [] }, files, pods),
  );
}

async function atCapacity(control, capacity) {
  const admitted = control.sources.slice(0, capacity);
  const declined = control.sources[capacity];
  await current(control, []);
  for (const [index, source] of admitted.entries()) {
    await bind(control, source);
    await current(control, admitted.slice(0, index + 1));
  }
  const before = await current(control, admitted);
  await bind(control, declined);
  const notice = control.page.locator("[data-connection-notice]");
  await expect(notice).toContainText("Source limit reached");
  await expect(notice).toContainText(
    "This chat already has " + capacity + " of " + capacity + " connected sources.",
  );
  assertRefusal(before, await canonical(control), declined);
  await rejectOverCapacityAtServer(control, before, declined, capacity);
  return { admitted, declined, before };
}

function assertCited(answer, source) {
  check(answer.content.includes(source.fact), "files-source-limit-fact");
  check(
    answer.citations.some(({ scopePath }) => scopePath.split(/[\\/]/u).at(-1) === source.file),
    "files-source-limit-citation",
  );
}

function observeSourceSend(composer) {
  const key = Symbol.for("keiko.release-lab.files-source-send");
  const document = composer.ownerDocument;
  const observation = {
    focusedComposer: document.activeElement === composer,
    trustedEnter: 0,
    handledEnter: 0,
  };
  const keydown = (event) => {
    if (!event.isTrusted || event.key !== "Enter" || event.target !== composer) return;
    observation.trustedEnter++;
    if (event.defaultPrevented) observation.handledEnter++;
  };
  document.addEventListener("keydown", keydown);
  globalThis[key] = () => {
    document.removeEventListener("keydown", keydown);
    Reflect.deleteProperty(globalThis, key);
    return observation;
  };
}

export function sourceSendDisposition(keypress, observation) {
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  return {
    keypress:
      keypress.status === "fulfilled"
        ? "completed"
        : keypress.reason?.name === "TimeoutError"
          ? "timed-out"
          : "failed",
    observation: observation && {
      focusedComposer: observation.focusedComposer === true,
      trustedEnter: count(observation.trustedEnter),
      handledEnter: count(observation.handledEnter),
    },
  };
}

export function assertSourceSendGesture(gesture) {
  check(
    gesture.keypress === "completed" &&
      gesture.observation?.focusedComposer === true &&
      gesture.observation.trustedEnter === 1 &&
      gesture.observation.handledEnter === 1,
    "files-source-limit-send-gesture",
  );
}

async function attemptGroundedReply(page, composer, turns) {
  await composer.evaluate(observeSourceSend);
  const [reply, keypress] = await Promise.allSettled([
    waitForChatTurn(
      page,
      (request) => new URL(request.url()).pathname === groundedPath && turns.has(request),
    ),
    page.keyboard.press("Enter"),
  ]);
  const [probe] = await Promise.allSettled([
    page.evaluate(() => globalThis[Symbol.for("keiko.release-lab.files-source-send")]?.() ?? null),
  ]);
  return { reply, keypress, probe };
}

export function sourceSendTimeout(reply, keypress, probe) {
  const failures = [reply, keypress, probe]
    .filter(({ status }) => status === "rejected")
    .map(({ reason }) => reason);
  if (failures.length === 0) return undefined;
  const cause =
    failures.length === 1 ? failures[0] : new AggregateError(failures, "Send witnesses failed");
  check(
    reply.status === "rejected" &&
      probe.status === "fulfilled" &&
      failures.every((error) => error?.name === "TimeoutError"),
    "files-source-limit-send-observation",
    { cause },
  );
  return cause;
}

async function groundedReply({ page, bound, composer }, observed, turns) {
  const send = bound.getByRole("button", { name: "Send message", exact: true });
  await expect(bound.getByLabel("Grounding mode")).toHaveText("Multiple sources");
  await expect(send).toBeEnabled();
  const { reply, keypress, probe } = await attemptGroundedReply(page, composer, turns);
  const error = sourceSendTimeout(reply, keypress, probe);
  const gesture = sourceSendDisposition(keypress, probe.value);
  if (!error) {
    assertSourceSendGesture(gesture);
    await mustReject("files-source-limit-send-gesture", () =>
      assertSourceSendGesture({
        ...gesture,
        observation: { ...gesture.observation, trustedEnter: 0 },
      }),
    );
    return reply.value;
  }
  const traffic = turns.observations();
  const cause = new Error(
    `Browser Chat dispatches ${JSON.stringify(traffic)}. Send gesture ${JSON.stringify(gesture)}`,
    { cause: error },
  );
  check(
    traffic.every(({ status }) => status !== "malformed"),
    "files-source-limit-malformed-dispatch",
    { cause },
  );
  check(traffic.length <= 1, "files-source-limit-duplicate-dispatch", { cause });
  classifySourceTimeout(traffic[0]?.path, observed, cause);
}

export function classifySourceTimeout(turnPath, observed, error) {
  const options = { cause: error };
  check(turnPath, "files-source-limit-send-not-dispatched", options);
  check(turnPath === groundedPath, "files-source-limit-grounding-route", options);
  check(
    observed.some(({ chat }) => chat),
    "files-source-limit-model-not-reached",
    options,
  );
  check(
    observed.some(({ chat, found }) => chat && found[0]),
    "files-source-limit-model-witness-absent",
    options,
  );
  check(
    observed.every(({ found }) => !found[1]),
    "files-source-limit-model-sources",
    options,
  );
  check(false, "files-source-limit-answer-still-waiting", options);
}

async function answerFromLast({ page, chat, bound }, admitted, declined, observer) {
  const source = admitted.at(-1);
  const question =
    "What exact value does sourceLimitWitness have in " +
    source.folder +
    "/" +
    source.file +
    "? Cite that file.";
  holdDiagnosticSecret(question);
  const composer = bound.getByRole("textbox", { name: "Chat message", exact: true });
  await composer.fill(question);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText(question);
  const observed = observer.arm([source.fact, declined.fact]);
  const turns = observeChatTurns(page, chat.id);
  const exercise = async () => {
    const reply = await groundedReply({ page, bound, composer }, observed, turns);
    await verifySourceAnswer(bound, reply, source, declined, observed);
    check(
      turns.has(reply.request()) && turns.observations().length === 1,
      "files-source-limit-duplicate-dispatch",
    );
  };
  await withCaseCleanup(exercise(), turns.stop);
}

async function answerInFullScreen(control, boundary, observer) {
  const { bound } = control;
  const fullScreen = bound.getByRole("button", { name: /^Full screen .+ window$/u });
  await activateWindow(bound);
  await fullScreen.click();
  const send = async () => {
    await expect(bound).toHaveAttribute("data-max", "true");
    await answerFromLast(control, boundary.admitted, boundary.declined, observer);
  };
  await withCaseCleanup(send(), async () => {
    await bound.getByRole("button", { name: /^Restore .+ window$/u }).click();
    await expect(bound).toHaveAttribute("data-max", "false");
  });
}

async function verifySourceAnswer(bound, reply, source, declined, observed) {
  check(reply.ok(), "files-source-limit-answer");
  const answer = await reply.json();
  assertCited(answer, source);
  assertProviderSources(observed);
  await mustReject("files-source-limit-model-sources", () =>
    assertProviderSources(observed.map((row) => ({ ...row, chat: false }))),
  );
  await mustReject("files-source-limit-model-sources", () =>
    assertProviderSources([...observed, { chat: false, found: [false, true] }]),
  );
  await expect(bound.locator('[data-role="assistant"] .chat-msg-content')).toContainText(
    source.fact,
  );
  await mustReject("files-source-limit-fact", () => assertCited(answer, declined));
}

function assertProviderSources(observed) {
  check(
    observed.some(({ chat, found }) => chat && found[0]) &&
      observed.every(({ found }) => !found[1]),
    "files-source-limit-model-sources",
  );
}

async function replaceSource(control, { admitted, declined, before }) {
  const removed = admitted[0];
  const label = "uses " + removed.folder + "/";
  const { page } = control;
  await page.getByRole("button", { name: "Remove connection: " + label, exact: true }).click();
  await page
    .getByRole("button", {
      name: "Confirm removal of connection: " + label + ". Activate again to remove.",
      exact: true,
    })
    .click();
  const retained = admitted.slice(1);
  const room = await current(control, retained);
  check(
    isDeepStrictEqual(
      room,
      before.filter(({ relativePaths }) => !relativePaths.includes(removed.folder)),
    ),
    "files-source-limit-disturbed-retained",
  );
  await bind(control, declined, false);
  const filled = await current(control, [...retained, declined]);
  check(
    isDeepStrictEqual(
      filled.filter(({ relativePaths }) => !relativePaths.includes(declined.folder)),
      room,
    ),
    "files-source-limit-disturbed-retained",
  );
  await mustReject("files-source-limit-admitted-overflow", () =>
    assertRefusal(before, filled, declined),
  );
}

async function qualify(options, model, capacity) {
  const root = join(options.root, capacity === standard ? "standard" : "configured");
  mkdirSync(root, { mode: 0o700 });
  const limits =
    capacity === standard
      ? {}
      : {
          KEIKO_GROUNDING_MAX_CONNECTED_SOURCES: String(capacity),
          KEIKO_GROUNDING_MAX_LOCAL_KNOWLEDGE_SOURCES: String(capacity),
        };
  const env = () => ({ ...model.childEnvironment(), ...limits });
  const session = await activeSession({ ...options, root, configPath: model.configPath, env });
  return withCaseCleanup(checkSourceLimit(session, model, capacity), session.stop);
}

async function checkSourceLimit(session, model, capacity) {
  const control = await fixture(session, capacity);
  const boundary = await atCapacity(control, capacity);
  await qualifyIndependent([
    ["File-only grounded answer", () => answerInFullScreen(control, boundary, model)],
    ["Reuse the freed source slot", () => replaceSource(control, boundary)],
    [
      "Combined Files and Knowledge Pod limit",
      () => proveCombinedLimit(session, control, boundary.before, capacity),
    ],
  ]);
  return session.modelSha256;
}

async function qualifyIndependent(checks) {
  const results = [];
  const failures = [];
  for (const [phase, run] of checks) {
    try {
      results.push(await run());
    } catch (error) {
      failures.push(new Error(phase, { cause: error }));
    }
  }
  if (failures.length > 0)
    check(false, failureCode(failures[0].cause), {
      cause:
        failures.length === 1
          ? failures[0]
          : new AggregateError(failures, "Source-limit phases failed"),
    });
  return results;
}

async function qualifySourceLimits(options, model) {
  const [modelSha256, configured] = await qualifyIndependent([
    ["Default source limit", () => qualify(options, model, standard)],
    ["Configured source limit", () => qualify(options, model, smaller)],
  ]);
  check(configured === modelSha256, "files-source-limit-model");
  return { status: "passed", negativeControl: "passed", modelSha256 };
}

export async function sourceLimit(options) {
  const model = await observedModel(options.configPath, options.root, options.modelCredentials);
  return withCaseCleanup(qualifySourceLimits(options, model), model.stop);
}
