import { URL } from "node:url";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@playwright/test";
import { isGroundingScopeIdentity } from "@oscharko-dev/keiko-contracts/bff-wire";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import { connectedScopeFingerprint } from "../../../../packages/keiko-ui/src/app/components/desktop/hooks/workspaceScopeIdentity.ts";
import { activateChatModel } from "../../../../tests/e2e/support/chat-model-activation.ts";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import {
  sourcesNotice,
  sourcesNotUpdated as failed,
  sourcesUpdating as pending,
} from "../desktop/notice-text.mjs";
import { check, failureCode, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import { waitForChatTurn } from "../chat/turn-answer.mjs";
import { mockBarrier } from "../models/mock-barrier.mjs";
import {
  beginResponses,
  firstCancellation,
  responseBarrier,
  secondCancellation,
  verifyRegenerationAdmission,
} from "./active-responses.mjs";
import { connectFiles, independentSources, unboundSource } from "./fixture.mjs";
import {
  assertBodyFree,
  assertScope,
  isChatTurnPath,
  observeChatTurns,
  observeFilesDecisions,
  trackFilesReadRoutes,
} from "./evidence.mjs";
import { failedEdgeRecovery, mountedIdentityBeforeSave } from "./failed-edge.mjs";

const draft = "Keep this draft";
const child = '.tr-dir-enter[data-path="docs"]';
const recoveryDirectory = "docs/nested";
const correlationHeader = "x-keiko-correlation-id";

export function isSingleDirectoryScopeWrite(request, relativePath) {
  if (request.method() !== "PATCH" || new URL(request.url()).pathname !== "/api/chats")
    return false;
  const scopes = request.postDataJSON()?.connectedScopes;
  return (
    Array.isArray(scopes) &&
    scopes.length === 1 &&
    scopes.some(
      (scope) =>
        scope.kind === "directory" &&
        scope.relativePaths.length === 1 &&
        scope.relativePaths[0] === relativePath,
    )
  );
}

async function observeUpdates(page, controls) {
  const origin = new URL(page.url()).origin;
  const holds = new Map(
    controls.map(({ chat }) => {
      const outcome = Promise.withResolvers();
      return [
        chat.id,
        { attempts: [], lookups: new Set(), outcome: outcome.promise, release: outcome.resolve },
      ];
    }),
  );
  const calls = [];
  const record = (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin) return;
    if (request.method() === "GET" && url.pathname === "/api/chats") {
      const id = request.headers()[correlationHeader];
      if (id) holds.get(url.searchParams.get("id"))?.lookups.add(id);
    }
    if (request.method() === "POST" && isChatTurnPath(url.pathname))
      calls.push(request.postDataJSON().chatId);
  };
  const owner = await trackFilesReadRoutes(
    page,
    (url) => url.origin === origin && url.pathname === "/api/chats",
    async (route, settle, wait) => {
      const request = route.request();
      if (!isSingleDirectoryScopeWrite(request, "docs"))
        return settle((handled) => handled.fallback());
      const held = holds.get(new URL(request.url()).searchParams.get("id"));
      if (!held) return settle((handled) => handled.fallback());
      const correlationId = request.headers()[correlationHeader];
      check(correlationId, "files-uncorrelated-scope");
      held.attempts.push(correlationId);
      // Other layout changes can supersede an automatic intent before its queued
      // PATCH returns. Keep every attempt to this old target under the same fault
      // until the user moves to a new directory.
      if (!(await wait(held.outcome))) return;
      const success = await held.outcome;
      await settle((handled) => (success ? handled.continue() : handled.abort("failed")));
    },
  );
  page.on("request", record);
  return {
    holds,
    calls,
    async dispose() {
      page.off("request", record);
      await owner.dispose();
    },
  };
}

async function begin(control, holds) {
  const { files, bound, composer, chat, suffix } = control;
  await expect(bound.locator("[data-source-trigger]")).toContainText("Folder:");
  await composer.fill(draft + suffix);
  await files.locator(child).click();
  await expect.poll(() => holds.get(chat.id).attempts.length).toBeGreaterThan(0);
  await assertHeld(control, pending);
}

export async function assertHeld(control, label) {
  const { bound, composer, send, suffix } = control;
  await expect(sourcesNotice(bound, label)).toBeVisible();
  await expect(send).toHaveAttribute("aria-disabled", "true");
  await expect(send).toHaveAttribute("type", "button");
  await composer.press("Enter");
  await expect(composer).toHaveText(draft + suffix);
}

async function chatFor(page, control) {
  const response = await page.request.get("/api/chats", { params: { projectPath: control.root } });
  check(response.ok(), "files-canonical");
  const { chats } = await response.json();
  const owner = chats.find((c) => c.id === control.chat.id);
  check(owner, "files-canonical-chat");
  return owner;
}

async function scopesFor(page, control) {
  return (await chatFor(page, control)).connectedScopes ?? [];
}

async function canonical(page, control, relativePaths) {
  const scopes = await scopesFor(page, control);
  assertScope(
    scopes,
    control.root,
    relativePaths.length ? "directory" : "workspace-root",
    relativePaths,
  );
  return scopes[0];
}

async function assertReleased({ bound, send, composer, suffix }) {
  await expect(sourcesNotice(bound, pending)).toHaveCount(0);
  await expect(sourcesNotice(bound, failed)).toHaveCount(0);
  await expect(send).toBeEnabled();
  await expect(composer).toHaveText(draft + suffix);
}

async function reconcileHeldSource(page, control) {
  const [recovery] = await Promise.all([
    page.waitForResponse(
      (response) =>
        isSingleDirectoryScopeWrite(response.request(), recoveryDirectory) &&
        new URL(response.url()).searchParams.get("id") === control.chat.id,
      { timeout: 5000 },
    ),
    control.files.locator('.tr-dir-enter[data-path="' + recoveryDirectory + '"]').click(),
  ]);
  check(recovery.ok(), "files-unconfirmed-reconcile");
  await assertReleased(control);
  await canonical(page, control, [recoveryDirectory]);
  return recovery;
}

async function verifyIndependentHolds({ page, controls, barrier, first, second, holds, calls }) {
  await begin(first, holds);
  await firstCancellation(barrier);
  await begin(second, holds);
  await secondCancellation(barrier);
  await assertHeld(first, pending);
  assertAllHeld(await Promise.all(controls.map((control) => control.send.isDisabled())));
  await canonical(page, first, []);
  await canonical(page, second, []);
  const firstWrite = holds.get(first.chat.id);
  const secondWrite = holds.get(second.chat.id);
  firstWrite.release(false);
  await assertHeld(first, failed);
  await assertHeld(second, pending);
  secondWrite.release(true);
  await assertReleased(second);
  await assertHeld(first, failed);
  const stillHeld = await Promise.all(controls.map((control) => control.send.isDisabled()));
  check(stillHeld[0] && !stillHeld[1], "files-dependent-release");
  await mustReject("released-too-early", () => assertAllHeld(stillHeld));
  await canonical(page, first, []);
  const accepted = await canonical(page, second, ["docs"]);
  const secondLookups = [...secondWrite.lookups];
  const recovery = await reconcileHeldSource(page, first);
  check(calls.length === 0, "held-send-escaped");
  await assertReleased(second);
  return {
    first: [...firstWrite.attempts],
    second: [...secondWrite.attempts],
    secondLookups,
    secondFingerprint: connectedScopeFingerprint(accepted),
    recovery: recovery.headers()[correlationHeader],
  };
}

export async function independentHolds(page, controls, barrier) {
  const [first, second] = controls;
  const { holds, calls, dispose } = await observeUpdates(page, controls);
  return withCaseCleanup(
    verifyIndependentHolds({ page, controls, barrier, first, second, holds, calls }),
    dispose,
  );
}

function assertAllHeld(states) {
  check(states.length === 2 && states.every(Boolean), "released-too-early");
}

function intent(decisions, correlationIds, expected, cancelled) {
  const rows = decisions.filter((row) => correlationIds.includes(row.correlationId));
  // The page reports a new intent and the send it cancels in one step, as two requests. Only these
  // two can reach the log the other way round; every other decision follows the intent.
  const inOrder = rows.filter(({ decision }) => decision !== "intent-send-cancelled");
  for (const id of correlationIds) {
    check(
      inOrder.find((row) => row.correlationId === id)?.decision === "intent-pending",
      "files-uncorrelated",
    );
  }
  check(
    rows.every((row) => row.loss === "none" && row.completeness === "complete"),
    "files-unreliable",
  );
  const terminal = rows.filter(({ decision }) =>
    ["intent-applied", "intent-failed", "released"].includes(decision),
  );
  const outcome = terminal.find(({ decision }) => decision === expected);
  check(outcome && terminal.every(({ decision }) => decision === expected), "files-outcomes");
  check(
    new Set(terminal.map(({ correlationId }) => correlationId)).size === terminal.length,
    "files-outcomes",
  );
  if (expected === "intent-failed")
    check(!rows.some(({ decision }) => decision === "acknowledged"), "files-outcomes");
  const stopped = rows.filter(({ decision }) => decision === "intent-send-cancelled");
  check(stopped.length === (cancelled ? 1 : 0), "files-cancellation-evidence");
  if (cancelled) {
    check(
      rows.some(({ decision }) => decision === "intent-send-refused"),
      "files-send-evidence",
    );
    check(decisions.indexOf(stopped[0]) < decisions.indexOf(outcome), "files-cancelled-too-late");
  }
  return { started: decisions.indexOf(inOrder[0]), settled: decisions.indexOf(outcome) };
}

export function assertDecisions(rows, ids) {
  const correlations = [...ids.first, ...ids.second, ids.recovery];
  check(
    ids.first.length > 0 &&
      ids.second.length > 0 &&
      correlations.every(Boolean) &&
      new Set(correlations).size === correlations.length,
    "files-uncorrelated",
  );
  const decisions = rows.filter((row) => row.op === "client.files-scope.decision");
  const first = intent(decisions, ids.first, "intent-failed", true);
  const second = intent(decisions, ids.second, "intent-applied", true);
  const recovered = intent(decisions, [ids.recovery], "intent-applied", false);
  check(
    first.started < second.started &&
      second.started < first.settled &&
      first.settled < second.settled &&
      second.settled < recovered.started,
    "files-intent-order",
  );
}

async function inspectScopeIntentDesktop(desktop, { root, theme, stateDir, barrier, provider }) {
  const controls = await independentSources({ page: desktop.page, root, theme });
  await beginResponses(controls, barrier);
  check(
    barrier.calls.every((call) => !call.cancelled),
    "files-early-provider-close",
  );
  const requestCount = provider.state.count;
  const ids = await independentHolds(desktop.page, controls, barrier);
  await verifyScopeDecisions(stateDir, ids, controls);
  await verifyReload(desktop.page, controls);
  check(provider.state.count === requestCount, "files-provider-replay");
  await verifyRegenerationAdmission({
    root,
    theme,
    stateDir,
    page: desktop.page,
    provider,
  });
}

async function inspectScopeIntentProvider(inputs) {
  const { stateDir, artifact, theme, provider } = inputs;
  const options = { stateDir, artifact, theme, configPath: provider.configPath };
  const desktop = await startInstalledDesktop(options);
  await withCaseCleanup(inspectScopeIntentDesktop(desktop, inputs), () => desktop.stop());
}

export async function scopeIntents({ root, artifact, theme }) {
  const stateDir = join(root, "state");
  const barrier = responseBarrier();
  const provider = await mockBarrier(join(root, "provider"), barrier.intercept);
  await withCaseCleanup(
    inspectScopeIntentProvider({ root, artifact, theme, stateDir, barrier, provider }),
    () => provider.stop(),
  );
  await failedEdgeRecovery({ root: join(root, "failed-edge"), artifact, theme });
  await bindAdmission({ root, artifact, theme });
  await mountedIdentityBeforeSave({ root: join(root, "mounted-identity"), artifact, theme });
  return { status: "passed", negativeControl: "passed" };
}

export async function verifyScopeDecisions(stateDir, ids, controls) {
  await expect
    .poll(() =>
      logRows(stateDir).some(
        (row) => row.correlationId === ids.recovery && row.decision === "intent-applied",
      ),
    )
    .toBe(true);
  const lines = logRows(stateDir);
  const relevant = lines.filter((row) => row.op === "client.files-scope.decision");
  const acknowledged = secondAcknowledgements(relevant, ids);
  const joined = { ...ids, second: [...new Set([...ids.second, ...acknowledged])] };
  assertDecisions(lines, joined);
  check(
    relevant.some(
      (row) => row.decision === "intent-applied" && acknowledged.includes(row.correlationId),
    ),
    "files-unjoined-ack",
  );
  const privateValues = [draft, recoveryDirectory, ...controls.map(({ root }) => root)];
  assertBodyFree(relevant, privateValues, "files-intent-content");
  const exposed = relevant.map((row) =>
    row.correlationId === ids.recovery && row.decision === "intent-applied"
      ? { ...row, detail: recoveryDirectory }
      : row,
  );
  await mustReject("files-intent-content", () =>
    assertBodyFree(exposed, privateValues, "files-intent-content"),
  );
  await mustReject("files-outcomes", () =>
    assertDecisions(
      lines.filter((row) => row.decision !== "intent-failed"),
      joined,
    ),
  );
  await mustReject("files-outcomes", () =>
    assertDecisions(
      lines.filter(
        (row) => row.decision !== "intent-applied" || !joined.second.includes(row.correlationId),
      ),
      joined,
    ),
  );
}

function secondAcknowledgements(rows, { secondLookups, secondFingerprint }) {
  check(secondFingerprint, "files-uncorrelated-scope");
  // An intent can supersede a pending write and acknowledge the same scope on a fresh GET.
  // Join that owner by the observed chat request and the fingerprint from canonical BFF state.
  return rows
    .filter(
      (row) =>
        row.decision === "acknowledged" &&
        row.bindingFingerprint === secondFingerprint &&
        secondLookups.includes(row.correlationId),
    )
    .map((row) => row.correlationId);
}

async function verifyReload(page, controls) {
  for (const { chat, suffix } of controls) {
    await expect
      .poll(async () => {
        const saved = await page.request.get(
          "/api/chats/" + encodeURIComponent(chat.id) + "/draft",
        );
        return saved.ok() && (await saved.json()).text === draft + suffix;
      })
      .toBe(true);
  }
  await page.reload();
  for (const [index, control] of controls.entries()) {
    await assertReleased(control);
    await canonical(page, control, [index === 0 ? recoveryDirectory : "docs"]);
  }
}

function isChatScopeWrite(request, control) {
  const url = new URL(request.url());
  return (
    request.method() === "PATCH" &&
    url.pathname === "/api/chats" &&
    url.searchParams.get("id") === control.chat.id &&
    request.postDataJSON()?.connectedScopes !== undefined
  );
}

function isInitialRoot(scopes, root) {
  return (
    scopes?.length === 1 &&
    scopes[0].kind === "workspace-root" &&
    scopes[0].root === root &&
    scopes[0].relativePaths.length === 0
  );
}

function heldWrite() {
  const held = Promise.withResolvers();
  let claimed = false;
  let arrived;
  return {
    current: () => arrived,
    claim() {
      check(!claimed, "files-bind-duplicate-request");
      claimed = true;
    },
    seen: (value) => {
      arrived = value;
    },
    hold: held.promise,
    release: held.resolve,
  };
}

async function waitForWrite(wire, owner) {
  await expect.poll(() => Boolean(wire.current()) || owner.failed()).toBe(true);
  owner.assertHealthy();
  const arrived = wire.current();
  check(arrived.correlationId, "files-bind-correlation");
  return arrived;
}

async function lateBindCommit(route, correlationId) {
  const response = await route.fetch();
  if (response.status() !== 200 || response.headers()[correlationHeader] !== correlationId) {
    await response.dispose();
    check(false, "files-timeout-write-uncommitted");
  }
  return response;
}

async function deliverScopeWrite(route, wire, commitFirst, settle, wait) {
  wire.claim();
  const request = route.request();
  const correlationId = request.headers()[correlationHeader];
  check(correlationId, "files-bind-correlation");
  const response = commitFirst ? await lateBindCommit(route, correlationId) : undefined;
  try {
    const identity = response && (await response.json()).chat?.groundingScopeIdentity;
    wire.seen({ request, correlationId, identity });
    if (!(await wait(wire.hold))) return;
    if ((await wire.hold) === "fail") return await settle((held) => held.abort("failed"));
    await settle((held) => (response === undefined ? held.continue() : held.fulfill({ response })));
  } finally {
    await response?.dispose();
  }
}

async function bindWires(page, control, commitFirst) {
  const initial = heldWrite();
  const compensation = heldWrite();
  const origin = new URL(page.url()).origin;
  const owner = await trackFilesReadRoutes(
    page,
    (url) =>
      url.origin === origin &&
      url.pathname === "/api/chats" &&
      url.searchParams.get("id") === control.chat.id,
    async (route, settle, wait) => {
      const request = route.request();
      if (!isChatScopeWrite(request, control)) return settle((held) => held.fallback());
      const { connectedScopes } = request.postDataJSON();
      if (isInitialRoot(connectedScopes, control.root))
        return deliverScopeWrite(route, initial, commitFirst, settle, wait);
      if (commitFirst && (connectedScopes === null || connectedScopes?.length === 0))
        return deliverScopeWrite(route, compensation, false, settle, wait);
      check(false, "files-bind-unexpected-write");
    },
  );
  return { initial, compensation, owner, dispose: owner.dispose };
}

async function startInitialBind(control, telemetry) {
  await control.composer.fill(draft + control.suffix);
  await expect(control.send).toBeEnabled();
  const { files, bound } = control;
  await connectFiles(files, bound);
  await expect
    .poll(() => telemetry.rows.some(({ decision }) => decision === "intent-pending"))
    .toBe(true);
}

async function forwardBindWrite(page, wire, { request, correlationId }) {
  const [response] = await Promise.all([
    page.waitForResponse((reply) => reply.request() === request, { timeout: 5000 }),
    Promise.resolve().then(() => wire.release("send")),
  ]);
  check(
    response.status() === 200 && response.headers()[correlationHeader] === correlationId,
    "files-bind-unconfirmed-response",
  );
  return response;
}

async function abortBindWrite(page, wire, { request }) {
  check(request.failure() === null, "files-bind-request-already-failed");
  const [failed] = await Promise.all([
    page.waitForEvent("requestfailed", { predicate: (failed) => failed === request }),
    Promise.resolve().then(() => wire.release("fail")),
  ]);
  check(failed.failure()?.errorText === "net::ERR_FAILED", "files-bind-unobserved-failure");
  return failed;
}

async function persistedEdges(page) {
  const { storageKeys } = await workspaceStorageArgs(page, null);
  return page.evaluate(
    (key) => JSON.parse(globalThis.localStorage.getItem(key) ?? "[]"),
    storageKeys.connections,
  );
}

export function assertUnpublishedEdge(rows, badges) {
  check(rows.length === 0 && badges === 0, "files-initial-edge-published-early");
}

function decisionFollowup(stateDir, id, decision, matches = () => true) {
  return expect
    .poll(() =>
      logRows(stateDir).some(
        (row) =>
          row.op === "client.files-scope.decision" &&
          row.correlationId === id &&
          row.decision === decision &&
          row.loss === "none" &&
          row.completeness === "complete" &&
          matches(row),
      ),
    )
    .toBe(true);
}

async function submitAdmittedBind(page, control, turns) {
  const [response] = await Promise.all([
    waitForChatTurn(
      page,
      (request) =>
        turns.has(request) && new URL(request.url()).pathname === "/api/chats/messages/grounded",
    ),
    control.composer.press("Enter"),
  ]);
  check(
    response.ok() && response.request().postDataJSON().content === draft + control.suffix,
    "files-initial-grounded-send",
  );
  await expect(control.bound.locator('[data-role="assistant"] .chat-msg-content')).toHaveCount(1);
  check(turns.observations().length === 1, "files-initial-send-count");
}

async function verifyInitialBind({ page, stateDir, control }, { telemetry, wires, turns, badges }) {
  await startInitialBind(control, telemetry);
  const initial = await waitForWrite(wires.initial, wires.owner);
  const { correlationId } = initial;
  await assertHeld(control, pending);
  check(turns.observations().length === 0, "files-initial-send-admitted");
  await decisionFollowup(stateDir, correlationId, "intent-send-refused");
  check((await scopesFor(page, control)).length === 0, "files-initial-scope-written-early");
  assertUnpublishedEdge(await persistedEdges(page), await badges.count());
  await forwardBindWrite(page, wires.initial, initial);
  const scope = await canonical(page, control, []);
  const fingerprint = connectedScopeFingerprint(scope);
  check(fingerprint, "files-initial-bind-fingerprint");
  await decisionFollowup(
    stateDir,
    correlationId,
    "acknowledged",
    (row) => row.bindingFingerprint === fingerprint,
  );
  await decisionFollowup(stateDir, correlationId, "intent-applied");
  await assertReleased(control);
  await expect(badges).toHaveCount(1);
  await expect.poll(async () => (await persistedEdges(page)).length).toBe(1);
  await mustReject("files-initial-edge-published-early", async () =>
    assertUnpublishedEdge(await persistedEdges(page), await badges.count()),
  );
  await submitAdmittedBind(page, control, turns);
}

export async function initialBindAdmission(scenario) {
  const { page, control } = scenario;
  const telemetry = observeFilesDecisions(page);
  const wires = await bindWires(page, control, false);
  const turns = observeChatTurns(page, control.chat.id);
  const badges = page.locator(".conn-badge");
  await withCaseCleanup(
    verifyInitialBind(scenario, { telemetry, wires, turns, badges }),
    async () => {
      telemetry.stop();
      turns.stop();
      await wires.dispose();
    },
  );
}

async function closeSource(control) {
  await control.files.getByRole("button", { name: "Close Files window", exact: true }).click();
  await expect(control.files).toHaveCount(0);
}

async function assertRetiredBind(page, control) {
  check(
    !(await control.send.isDisabled()) && (await scopesFor(page, control)).length === 0,
    "files-retired-bind-held",
  );
}

export async function retireSettledBind({ page, stateDir, control }) {
  const telemetry = observeFilesDecisions(page);
  const wires = await bindWires(page, control, false);
  const turns = observeChatTurns(page, control.chat.id);
  await withCaseCleanup(
    (async () => {
      await startInitialBind(control, telemetry);
      const initial = await waitForWrite(wires.initial, wires.owner);
      const { correlationId } = initial;
      await abortBindWrite(page, wires.initial, initial);
      await decisionFollowup(stateDir, correlationId, "intent-failed");
      await assertHeld(control, failed);
      await mustReject("files-retired-bind-held", () => assertRetiredBind(page, control));
      await closeSource(control);
      await decisionFollowup(stateDir, correlationId, "released");
      await assertReleased(control);
      await assertRetiredBind(page, control);
      check(turns.observations().length === 0, "files-retired-send-admitted");
    })(),
    async () => {
      turns.stop();
      telemetry.stop();
      await wires.dispose();
    },
  );
}

function clientDiagnostic(request, correlationId) {
  if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/diagnostics/client")
    return undefined;
  const report = request.postDataJSON();
  return report?.correlationId === correlationId || report?.parentCorrelationId === correlationId
    ? report
    : undefined;
}

async function waitForBlockedTimeout(page, stateDir, telemetry, correlationId) {
  // The installed mutation owns its 15-second deadline. Observe the actual event within
  // the existing browser request budget so no test timer changes the product boundary.
  if (
    !telemetry.rows.some(
      (row) => row.correlationId === correlationId && row.decision === "timeout-blocked",
    )
  ) {
    await page.waitForRequest(
      (request) =>
        clientDiagnostic(request, correlationId)?.filesScopeDecision?.decision ===
        "timeout-blocked",
    );
  }
  await decisionFollowup(stateDir, correlationId, "timeout-blocked");
}

async function abortCompensation(page, wire, attempt) {
  const [, failed] = await Promise.all([
    page.waitForRequest(
      (request) =>
        clientDiagnostic(request, attempt.correlationId)?.message?.startsWith(
          "[keiko] Late chat grounding mutation failed:",
        ) === true,
    ),
    abortBindWrite(page, wire, attempt),
  ]);
  return failed;
}

export function assertBindCompensationOutcome(observed, restored) {
  check(
    observed.settlement === (restored ? 200 : "net::ERR_FAILED") &&
      observed.baseline === restored &&
      observed.retainedCommit === !restored &&
      observed.blocked === !restored &&
      observed.timeoutRecovered === restored &&
      observed.released === restored,
    "files-compensation-outcome",
  );
}

async function finishCompensation({ page, stateDir, control }, wire, attempt, proof, fails) {
  let settlement;
  if (fails) {
    settlement = (await abortCompensation(page, wire, attempt)).failure()?.errorText;
    await assertHeld(control, failed);
  } else {
    settlement = (await forwardBindWrite(page, wire, attempt)).status();
    await decisionFollowup(stateDir, attempt.correlationId, "timeout-recovered");
    await decisionFollowup(stateDir, attempt.correlationId, "released");
    await assertReleased(control);
  }
  const current = await chatFor(page, control);
  const rows = logRows(stateDir).filter(
    (row) =>
      row.op === "client.files-scope.decision" &&
      row.correlationId === attempt.correlationId &&
      row.loss === "none" &&
      row.completeness === "complete",
  );
  const has = (decision) => rows.some((row) => row.decision === decision);
  const observed = {
    settlement,
    baseline:
      current.groundingScopeIdentity === proof.baseline &&
      (current.connectedScopes ?? []).length === 0,
    retainedCommit:
      current.groundingScopeIdentity === proof.committed &&
      isInitialRoot(current.connectedScopes, control.root),
    blocked: await control.send.isDisabled(),
    timeoutRecovered: has("timeout-recovered"),
    released: has("released"),
  };
  assertBindCompensationOutcome(observed, !fails);
  await mustReject("files-compensation-outcome", () =>
    assertBindCompensationOutcome(observed, fails),
  );
}

async function holdCommittedBind({ page, stateDir, control }, wires, telemetry) {
  const before = await chatFor(page, control);
  check(
    isGroundingScopeIdentity(before.groundingScopeIdentity) &&
      (before.connectedScopes ?? []).length === 0,
    "files-compensation-baseline",
  );
  await startInitialBind(control, telemetry);
  const initial = await waitForWrite(wires.initial, wires.owner);
  const committed = await chatFor(page, control);
  assertScope(committed.connectedScopes, control.root, "workspace-root", []);
  check(
    isGroundingScopeIdentity(initial.identity) &&
      initial.identity === committed.groundingScopeIdentity &&
      initial.identity !== before.groundingScopeIdentity,
    "files-timeout-write-uncommitted",
  );
  await waitForBlockedTimeout(page, stateDir, telemetry, initial.correlationId);
  await assertHeld(control, failed);
  await closeSource(control);
  await assertHeld(control, failed);
  await forwardBindWrite(page, wires.initial, initial);
  const compensation = await waitForWrite(wires.compensation, wires.owner);
  check(
    compensation.correlationId === initial.correlationId &&
      compensation.request.postDataJSON()?.expectedGroundingScopeIdentity === initial.identity,
    "files-unjoined-compensation",
  );
  return { compensation, baseline: before.groundingScopeIdentity, committed: initial.identity };
}

async function verifyTimeoutCompensation(scenario, { telemetry, wires, turns }, fails) {
  const { control } = scenario;
  const proof = await holdCommittedBind(scenario, wires, telemetry);
  await assertHeld(control, failed);
  check(turns.observations().length === 0, "files-blocked-send-admitted");
  await finishCompensation(scenario, wires.compensation, proof.compensation, proof, fails);
  check(turns.observations().length === 0, "files-blocked-send-admitted");
}

export async function retainedTimeoutUntilCompensation(scenario, fails) {
  const { page, control } = scenario;
  const telemetry = observeFilesDecisions(page);
  const wires = await bindWires(page, control, true);
  const turns = observeChatTurns(page, control.chat.id);
  await withCaseCleanup(
    verifyTimeoutCompensation(scenario, { telemetry, wires, turns }, fails),
    async () => {
      telemetry.stop();
      turns.stop();
      await wires.dispose();
    },
  );
}

async function replaceCanonicalForRecovery(page, control) {
  const updated = await page.request.patch("/api/chats", {
    headers: { "X-Keiko-CSRF": "1" },
    params: { id: control.chat.id },
    data: {
      connectedScopes: [
        { root: control.root, kind: "directory", relativePaths: ["docs"], connectedAtMs: 1 },
      ],
    },
  });
  check(updated.ok(), "files-root-external-scope-write");
  const outside = await chatFor(page, control);
  assertScope(outside.connectedScopes, control.root, "directory", ["docs"]);
  check(isGroundingScopeIdentity(outside.groundingScopeIdentity), "files-root-fresh-identity");
  return outside;
}

async function holdFreshRootLookup(page, control) {
  const gate = heldWrite();
  const origin = new URL(page.url()).origin;
  const owner = await trackFilesReadRoutes(
    page,
    (url) =>
      url.origin === origin &&
      url.pathname === "/api/chats" &&
      url.searchParams.get("id") === control.chat.id &&
      url.searchParams.get("projectPath") === control.root,
    async (route, settle, wait) => {
      const request = route.request();
      if (request.method() !== "GET") return settle((held) => held.fallback());
      gate.claim();
      const correlationId = request.headers()[correlationHeader];
      gate.seen({ request, correlationId });
      if (await wait(gate.hold)) await settle((held) => held.continue());
    },
  );
  return { gate, owner };
}

function assertReconciledRoot(scopes, root, outside) {
  check(scopes.length === 2, "files-root-stale-acknowledgement");
  const retained = scopes.filter(({ kind }) => kind === "directory");
  check(isDeepStrictEqual(retained, [outside]), "files-root-lost-canonical-scope");
  assertScope(
    scopes.filter(({ kind }) => kind === "workspace-root"),
    root,
    "workspace-root",
    [],
  );
}

async function observeReconciledRoot(page, control, fresh, pendingRead, outside) {
  const id = pendingRead.correlationId;
  const [written, lookup] = await Promise.all([
    page.waitForResponse(
      (response) =>
        isChatScopeWrite(response.request(), control) &&
        response.request().headers()[correlationHeader] === id,
      { timeout: 5000 },
    ),
    forwardBindWrite(page, fresh.gate, pendingRead),
  ]);
  const loaded = (await lookup.json()).chats.find(({ id: chatId }) => chatId === control.chat.id);
  check(
    loaded?.groundingScopeIdentity === outside.groundingScopeIdentity &&
      isDeepStrictEqual(loaded?.connectedScopes, outside.connectedScopes),
    "files-root-stale-lookup",
  );
  check(
    written.status() === 200 &&
      written.headers()[correlationHeader] === id &&
      written.request().postDataJSON().expectedGroundingScopeIdentity ===
        loaded.groundingScopeIdentity,
    "files-root-unconfirmed-write",
  );
  const [retained] = outside.connectedScopes;
  assertReconciledRoot(written.request().postDataJSON().connectedScopes, control.root, retained);
  const scopes = await scopesFor(page, control);
  assertReconciledRoot(scopes, control.root, retained);
  await mustReject("files-root-lost-canonical-scope", () =>
    assertReconciledRoot(
      scopes.map((scope) =>
        scope.kind === "directory" ? { ...scope, relativePaths: [recoveryDirectory] } : scope,
      ),
      control.root,
      retained,
    ),
  );
  const fingerprint = connectedScopeFingerprint(
    scopes.find(({ kind }) => kind === "workspace-root"),
  );
  check(fingerprint, "files-root-fingerprint");
  return fingerprint;
}

export async function reconcileEqualRoot({ page, stateDir, control }) {
  const updates = await observeUpdates(page, [control]);
  const initial = updates.holds.get(control.chat.id);
  let fresh;
  await withCaseCleanup(
    (async () => {
      await begin(control, updates.holds);
      initial.release(false);
      await assertHeld(control, failed);
      await expect
        .poll(() =>
          logRows(stateDir).some(
            (row) =>
              row.op === "client.files-scope.decision" &&
              row.decision === "intent-failed" &&
              initial.attempts.includes(row.correlationId) &&
              row.loss === "none" &&
              row.completeness === "complete",
          ),
        )
        .toBe(true);
      const outside = await replaceCanonicalForRecovery(page, control);
      fresh = await holdFreshRootLookup(page, control);
      await control.files.getByRole("button", { name: "Back to previous folder" }).click();
      const pendingRead = await waitForWrite(fresh.gate, fresh.owner);
      check(
        !initial.attempts.includes(pendingRead.correlationId),
        "files-root-reused-failed-owner",
      );
      await assertHeld(control, pending);
      await decisionFollowup(stateDir, pendingRead.correlationId, "intent-send-refused");
      check(updates.calls.length === 0, "files-root-sent-before-reconciliation");
      const held = await scopesFor(page, control);
      await mustReject("files-root-stale-acknowledgement", () =>
        assertReconciledRoot(held, control.root, outside.connectedScopes[0]),
      );
      const fingerprint = await observeReconciledRoot(page, control, fresh, pendingRead, outside);
      await decisionFollowup(
        stateDir,
        pendingRead.correlationId,
        "acknowledged",
        (row) => row.bindingFingerprint === fingerprint,
      );
      await decisionFollowup(stateDir, pendingRead.correlationId, "intent-applied");
      await assertReleased(control);
    })(),
    () => withCaseCleanup((async () => fresh?.owner.dispose())(), updates.dispose),
  );
}

function runBindScenario(scenario, label) {
  switch (label) {
    case "initial":
      return initialBindAdmission(scenario);
    case "equal-root":
      return reconcileEqualRoot(scenario);
    case "settled-retired":
      return retireSettledBind(scenario);
    case "late-compensation":
      return retainedTimeoutUntilCompensation(scenario, false);
    case "failed-compensation":
      return retainedTimeoutUntilCompensation(scenario, true);
    default:
      throw new Error("files-bind-scenario");
  }
}

async function exerciseInstalledBindScenario({ page, root, stateDir, theme }, label) {
  const fixture = { page, root, theme };
  if (label !== "equal-root") await activateChatModel(page.request);
  const control =
    label === "equal-root"
      ? (await independentSources(fixture))[0]
      : await unboundSource(fixture, true);
  await runBindScenario({ page, stateDir, control }, label);
  assertBodyFree(
    logRows(stateDir).filter((row) => row.op === "client.files-scope.decision"),
    [control.root, draft, recoveryDirectory, `export const ${basename(control.root)} = true;`],
    "files-bind-evidence-content",
  );
}

async function installedBindScenario(options, label) {
  const root = join(options.root, label);
  const stateDir = join(root, "state");
  mkdirSync(root);
  const desktop = await startInstalledDesktop({ ...options, stateDir });
  const fixture = { page: desktop.page, root, stateDir, theme: options.theme };
  await withCaseCleanup(exerciseInstalledBindScenario(fixture, label), desktop.stop);
}

export const bindArms = [
  "initial",
  "equal-root",
  "settled-retired",
  "late-compensation",
  "failed-compensation",
];

export async function bindAdmission(options) {
  for (const arm of bindArms) await installedBindScenario(options, arm);
  return { status: "passed", negativeControl: "passed" };
}

// The receipt rows stay body-free. Private diagnostics read the original errors from here.
const bindArmReasons = new WeakMap();

function runBindArm(options, arm, exercise) {
  if (exercise !== undefined) return exercise(arm);
  return installedBindScenario(options, arm);
}

export async function collectBindAdmissionOutcomes(options, exercise) {
  const results = [];
  for (const arm of bindArms) {
    const [settlement] = await Promise.allSettled([runBindArm(options, arm, exercise)]);
    if (settlement.status === "fulfilled") {
      results.push({ arm, status: "passed", negativeControl: "passed" });
    } else {
      const result = {
        arm,
        status: "failed",
        negativeControl: "unproven",
        failureCode: failureCode(settlement.reason),
      };
      bindArmReasons.set(result, settlement.reason);
      results.push(result);
    }
  }
  return results;
}

function bindArmFailures(results) {
  return new AggregateError(
    results.flatMap((result) => bindArmReasons.get(result) ?? []),
    "Files bind arms failed",
  );
}

export async function installedFilesBindAdmission(options) {
  const results = await collectBindAdmissionOutcomes(options);
  const failure = results.find(({ status }) => status === "failed");
  if (failure) {
    try {
      check(false, failure.failureCode, { cause: bindArmFailures(results) });
    } catch (error) {
      Reflect.deleteProperty(error, "stack");
      Object.defineProperty(error, "bindAdmission", { value: results });
      throw error;
    }
  }
  return { status: "passed", negativeControl: "passed", bindAdmission: results };
}
