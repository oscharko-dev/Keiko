import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { onChatTurnAnswer } from "../chat/turn-answer.mjs";
import { check, failureCode } from "../desktop/proof.mjs";

const chatTurnPaths = new Set([
  "/api/desktop/chat",
  "/api/desktop/chat/stream",
  "/api/desktop/chat/regenerate",
  "/api/chats/messages/grounded",
]);

export function isChatTurnPath(pathname) {
  return chatTurnPaths.has(pathname);
}

export function isChatTurnRequest(request, chatId) {
  const subject = readChatTurnRequest(request, new URL(request.url()).pathname)?.chatId;
  return typeof subject === "string" && subject === chatId;
}

function readChatTurnRequest(request, path) {
  if (request.method() !== "POST" || !isChatTurnPath(path)) return undefined;
  try {
    const chatId = request.postDataJSON()?.chatId;
    if (typeof chatId === "string" && chatId.length > 0) return { chatId, malformed: false };
  } catch {
    return { malformed: true };
  }
  return { malformed: true };
}

export function observeChatTurns(page, chatId, origin = new URL(page.url()).origin) {
  check(typeof chatId === "string" && chatId.length > 0, "files-observer-chat-identity");
  const turns = new Map();
  const record = (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin) return;
    const turn = readChatTurnRequest(request, url.pathname);
    if (turn?.malformed) turns.set(request, { path: url.pathname, status: "malformed" });
    else if (turn?.chatId === chatId) turns.set(request, { path: url.pathname, status: "pending" });
  };
  const answered = (answer) => {
    const turn = turns.get(answer.request());
    if (turn && turn.status !== "malformed") turn.status = answer.status();
  };
  const failed = (request) => {
    const turn = turns.get(request);
    if (turn && turn.status !== "malformed") turn.status = "failed";
  };
  page.on("request", record);
  const stopAnswers = onChatTurnAnswer(page, {
    answered,
    refused: (request) => turns.delete(request),
  });
  page.on("requestfailed", failed);
  return {
    has: (request) => turns.has(request) && turns.get(request).status !== "malformed",
    observations: () => [...turns.values()].map((turn) => ({ ...turn })),
    stop: () => {
      page.off("request", record);
      stopAnswers();
      page.off("requestfailed", failed);
    },
  };
}

export function observeFilesDecisions(page) {
  const rows = [];
  const record = (request) => {
    if (
      request.method() !== "POST" ||
      new URL(request.url()).pathname !== "/api/diagnostics/client"
    )
      return;
    const body = request.postDataJSON();
    const decision = body?.filesScopeDecision?.decision;
    if (decision === undefined) return;
    rows.push({
      decision,
      correlationId: body.correlationId,
      parentCorrelationId: body.parentCorrelationId,
    });
  };
  page.on("request", record);
  return { rows, stop: () => page.off("request", record) };
}

export function filesNavigationStartId(request) {
  if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/diagnostics/client")
    return undefined;
  const report = request.postDataJSON();
  if (
    report?.kind === "stage" &&
    report.stage === "files directory navigation" &&
    report.phase === "started" &&
    typeof report.correlationId === "string" &&
    /^[\w:.-]{8,128}$/u.test(report.correlationId)
  )
    return report.correlationId;
  return undefined;
}

export function ownFilesReadRoute(route) {
  let pending = true;
  const cancelled = () => route.request().failure()?.errorText === "net::ERR_ABORTED";
  return {
    pending: () => pending,
    async settle(action) {
      check(pending, "files-read-route-double-settlement");
      pending = false;
      if (cancelled()) return;
      try {
        await action(route);
      } catch (error) {
        // A superseded browser read can be cancelled while a terminal command is in flight.
        if (
          !cancelled() ||
          !(error instanceof Error) ||
          !/^route\.(?:abort|continue|fulfill): Route is already handled!$/u.test(error.message)
        )
          throw error;
      }
    },
  };
}

function filesRouteFailure(error, code) {
  return failureCode(error) === "case-exception" ? new Error(code, { cause: error }) : error;
}

export async function trackFilesReadRoutes(page, match, read) {
  const stopping = Promise.withResolvers();
  const active = new Set();
  const failures = [];
  let closing = false;
  let disposal;
  const wait = (gate = stopping.promise) =>
    Promise.race([gate, stopping.promise]).then(() => !closing);
  const record = (error, code) => failures.push(filesRouteFailure(error, code));
  const run = async (route) => {
    const owner = ownFilesReadRoute(route);
    try {
      if (!closing) await read(route, owner.settle, wait);
      check(closing || !owner.pending(), "files-read-route-unsettled");
    } catch (error) {
      record(error, "files-read-route-handler");
    }
    if (owner.pending()) {
      await owner
        .settle((request) => request.abort("aborted"))
        .catch((error) => record(error, "files-read-route-abort"));
    }
  };
  const handler = (route) => {
    const task = run(route);
    active.add(task);
    return task.finally(() => active.delete(task));
  };
  const assertHealthy = () => {
    if (failures.length > 0) throw failures[0];
  };
  const dispose = async () => {
    closing = true;
    stopping.resolve();
    while (active.size > 0) await Promise.all(active);
    // Removing a live Playwright handler can make Playwright settle its request itself.
    await page
      .unroute(match, handler)
      .catch((error) => record(error, "files-read-route-unregister"));
    while (active.size > 0) await Promise.all(active);
    assertHealthy();
  };
  await page.route(match, handler);
  return {
    failed: () => failures.length > 0,
    assertHealthy,
    dispose: () => (disposal ??= dispose()),
  };
}

export function assertBodyFree(rows, sensitive, reason) {
  const text = JSON.stringify(rows);
  const spellings = sensitive.flatMap((value) => [
    value,
    value.replaceAll("\\", "/"),
    value.replaceAll("/", "\\"),
  ]);
  check(
    spellings.length > 0 &&
      spellings.every(
        (value) => value.length > 0 && !text.includes(JSON.stringify(value).slice(1, -1)),
      ),
    reason,
  );
}

export function assertScope(scopes, root, kind, paths) {
  check(scopes.length === 1, "files-scope-count");
  const [scope] = scopes;
  check(
    scope.root === root && scope.kind === kind && isDeepStrictEqual(scope.relativePaths, paths),
    "files-wrong-scope",
  );
}

function directoryEvents(rows, decision) {
  const decisionRows = rows.filter(
    (row) => row.op === "client.files-scope.decision" && row.decision === decision,
  );
  check(decisionRows.length > 0, "files-no-decision");
  for (const event of decisionRows) {
    check(
      event.correlationId && event.completeness === "complete" && event.loss === "none",
      "files-loss",
    );
    const events = rows.filter(
      (row) => row.correlationId === event.correlationId && row.stage === "files-directory-load",
    );
    for (const op of ["client.stage.started", "client.stage.settled"]) {
      check(
        events.some(
          (row) => row.op === op && row.loss === "none" && row.completeness === "complete",
        ),
        "files-unjoined",
      );
    }
  }
  return decisionRows;
}

export function assertDirectoryEvidence(rows, sensitive) {
  const selected = rows.filter(
    (row) => row.op === "client.files-scope.decision" || row.stage === "files-directory-load",
  );
  assertBodyFree(selected, sensitive, "files-content");
  directoryEvents(selected, "root-normalized");
  const replaced = directoryEvents(selected, "root-replaced");
  const retired = directoryEvents(selected, "request-superseded");
  check(
    retired.some(
      (row) =>
        row.mutationSurface === "files" &&
        !replaced.some((root) => root.correlationId === row.correlationId),
    ),
    "files-no-retired-read",
  );
}

// The attempt that stays failed until the person forgets a refused edge, once every attempt ended.
// The page may try the edge again by itself. It must suppress that attempt as the same ambiguity,
// and an attempt that a repeat overtakes ends without a failure of its own.
export function refusedAttempt(rows) {
  const decided = (kind) =>
    rows.filter(({ decision }) => decision === kind).map((row) => row.correlationId);
  const warned = decided("blocked-ambiguous");
  const refused = [...warned, ...decided("automatic-suppressed")];
  const attempts = decided("intent-pending");
  const latest = attempts.at(-1);
  const settled =
    warned.length === 1 &&
    decided("intent-applied").length === 0 &&
    attempts.every((id) => refused.includes(id)) &&
    decided("intent-failed").includes(latest);
  return settled ? latest : undefined;
}
