// Upgrade lab (#4956): the new version reads every item and uses it. A check is `kept` when the new
// version shows the same record the old one showed and the item still works, `lost` with the part
// that failed (`missing`, `changed` or `unusable`) otherwise, and `not-applicable` when the start
// version did not have the function. A read that threw is `unreadable`: the bench could not look,
// which proves no loss and makes the run not count. Only digests of the records leave this file.
import { recordJson, sha256 } from "./session/result-file.mjs";
import { CHECK_IDS, SEED, readItem } from "./seed.mjs";

export const STATUSES = Object.freeze(["kept", "lost", "not-applicable"]);
export const FAILING_STATUSES = Object.freeze(["lost"]);

export function recordDigest(record) {
  return record === undefined ? null : sha256(recordJson(record));
}

function sameRecord(left, right) {
  return left !== undefined && recordJson(left) === recordJson(right);
}

/**
 * The status and part of one check from what was expected, what was seen, whether the read finished
 * and whether the item worked.
 */
export function judge({ expected, observed, usable, readable = true }) {
  if (!readable) return { status: "lost", part: "unreadable" };
  if (observed === undefined) return { status: "lost", part: "missing" };
  if (!sameRecord(observed, expected)) return { status: "lost", part: "changed" };
  if (!usable) return { status: "lost", part: "unusable" };
  return { status: "kept", part: null };
}

async function attempt(action, onError) {
  try {
    return { value: await action() };
  } catch (error) {
    await onError(error);
    return { error };
  }
}

const USES = Object.freeze({
  "model-connection": (ui, page) =>
    ui.useModelConnection(page, { title: SEED.probeChatTitle, text: SEED.probeText }),
  "settings-server": (ui, page) => ui.useServerSettings(page, { tabSize: SEED.tabSize }),
  "settings-browser": (ui, page, expected) =>
    ui.useBrowserSettings(page, { theme: expected.theme }),
  // A continued chat returns the conversation it now shows, which a later start must show again,
  // unless it changed an earlier turn: then the old record stays expected.
  // The reopened chat shows no attachment, so the continuation must carry it to the model.
  chat: async (ui, page, expected, context) => {
    const before = context.markedRequests();
    const record = await ui.useChat(page, { title: SEED.chatTitle, text: SEED.continueText });
    if (record === undefined) return false;
    // The sent turn and its answer come on top; everything before them must be what was expected.
    if (!sameRecord({ ...record, turns: record.turns.slice(0, -2) }, expected)) {
      await context.report("chat", "use", "the continuation changed an earlier turn");
      return false;
    }
    const carried = context.markedRequests() > before;
    if (!carried)
      await context.report("chat", "use", "the continuation did not carry the attachment");
    return { ok: carried, next: record };
  },
  repository: (ui, page) =>
    ui.useRepository(page, {
      name: SEED.repositoryName,
      file: SEED.repositoryFile,
      marker: SEED.repositoryMarker,
    }),
  "knowledge-pod": async (ui, page) => {
    const answer = await ui.usePod(page, { name: SEED.podName, question: SEED.podQuestion });
    return answer.answered && answer.references === SEED.podDocuments.length;
  },
});

/**
 * True when `error` came from a page that is gone (closed or crashed): such a use proves nothing
 * about the item, so the check ends unreadable, never as a loss.
 */
export function pageGone(page, error) {
  if (page?.isClosed?.() === true) return true;
  if (error?.name === "TargetClosedError") return true;
  return /Target crashed|has been closed/u.test(String(error?.message ?? ""));
}

/**
 * A use answers `true`, `false` or `{ ok, next }` when it changed what a later start must show. A
 * continued chat that answered gives its new record even when it did not carry the attachment; one
 * that never answered keeps the old record, so a later start reads its unanswered turn as changed,
 * a consequence of the same loss.
 */
function useOutcome(use, expected) {
  if (use.error !== undefined) return { usable: false, next: expected };
  if (typeof use.value === "object" && use.value !== null) {
    return { usable: use.value.ok === true, next: use.value.next ?? expected };
  }
  return { usable: use.value === true, next: expected };
}

/** The model requests until the lab's first repair: only those can be the start's own. */
function noteBeforeRecovery(context) {
  context.readiness.beforeRecovery ??= {
    readiness: context.readinessRequests(),
    chat: context.chatRequests(),
  };
}

/**
 * A model that is no longer active is activated again, as a person would, so the later checks
 * still have one; the readiness checks counted until then are the start's own. A model that cannot
 * be activated again stays lost and is named so; the checks after it then run without a model, as
 * a person would be left.
 */
async function modelConnectionFollowUp(observed, context) {
  if (observed === undefined || observed.active) return {};
  noteBeforeRecovery(context);
  await context.report("model-connection", "before-recovery", "the model is not active");
  const activated = await attempt(
    () => context.adapter.ui.activateModel(context.page),
    (error) => context.report("model-connection", "recovery", error),
  );
  return { recovery: activated.error === undefined ? "activated-again" : "failed" };
}

/**
 * A new version that lost its gateway shows the setup dialog instead of the workspace's rail, so the
 * model connection's read fails. The model connection is then lost, and the gateway is set up again
 * with the seeded values, as a person would, so the later checks can still read their items. Returns
 * the recovery, or undefined when the setup is not shown.
 */
async function gatewayFollowUp(context) {
  const { adapter, page } = context;
  if (adapter.ui.gatewaySetupShown === undefined) return undefined;
  const shown = await attempt(
    () => adapter.ui.gatewaySetupShown(page),
    (error) => context.report("model-connection", "read", error),
  );
  if (shown.value !== true) return undefined;
  noteBeforeRecovery(context);
  await context.report("model-connection", "before-recovery", "the gateway setup is shown");
  const repaired = await attempt(
    async () => {
      await adapter.ui.setupGateway(page, { baseUrl: context.mockBaseUrl, token: SEED.token });
      await adapter.ui.waitForWorkspace(page);
      await adapter.ui.closeAllWindows(page);
      await adapter.ui.activateModel(page);
    },
    (error) => context.report("model-connection", "recovery", error),
  );
  return repaired.error === undefined ? "set-up-again" : "failed";
}

/** The model connection of a start that asked for the gateway setup: lost, nothing to read. */
async function gatewayLostCheck(context, recovery, started) {
  const expected = context.expected["model-connection"];
  const verdict = judge({ expected, observed: undefined, usable: false });
  await context.report("model-connection", "lost", verdict.part);
  return {
    check: {
      id: "model-connection",
      ...verdict,
      expectedDigest: recordDigest(expected),
      observedDigest: recordDigest(undefined),
      recovery,
      durationMs: context.now() - started,
    },
    next: expected,
  };
}

/** The lost model connection of a start that shows the gateway setup, or undefined. */
async function gatewayLoss(check, readable, context, started) {
  if (check !== "model-connection" || readable) return undefined;
  const recovery = await gatewayFollowUp(context);
  return recovery === undefined ? undefined : gatewayLostCheck(context, recovery, started);
}

/** Uses an item whose record is the expected one; any other record is not used at all. */
async function useCheck(check, observed, context) {
  const { adapter, page, expected } = context;
  if (!sameRecord(observed, expected[check])) return { value: false };
  // Every model request before the first use, and before any repair, is the start's own.
  context.readiness.chatBeforeUse ??= context.chatRequests();
  return attempt(
    () => USES[check](adapter.ui, page, expected[check], context),
    (error) => context.report(check, "use", error),
  );
}

async function verifyOne(check, context) {
  const { adapter, page, expected, now } = context;
  const started = now();
  const read = await attempt(
    () => readItem(check, adapter, page),
    (error) => context.report(check, "read", error),
  );
  const readable = read.error === undefined;
  const lostGateway = await gatewayLoss(check, readable, context, started);
  if (lostGateway !== undefined) return lostGateway;
  const observed = readable ? read.value : undefined;
  const extra =
    check === "model-connection" ? await modelConnectionFollowUp(observed, context) : {};
  const use = await useCheck(check, observed, context);
  const { usable, next } = useOutcome(use, expected[check]);
  const gone = use.error !== undefined && pageGone(page, use.error);
  const verdict = judge({
    expected: expected[check],
    observed,
    usable,
    readable: readable && !gone,
  });
  if (verdict.status === "lost") await context.report(check, "lost", verdict.part);
  return {
    check: {
      id: check,
      ...verdict,
      expectedDigest: recordDigest(expected[check]),
      observedDigest: recordDigest(observed),
      ...(extra.recovery === undefined ? {} : { recovery: extra.recovery }),
      durationMs: now() - started,
    },
    next,
  };
}

/**
 * Owner decision ADR-0171 D2: a restored model is active without any model request. A readiness
 * check anywhere in the start before the lab's first repair, or any other model request before the
 * first use and that repair, loses the model connection with the reason `model-asked-again`.
 */
function modelAskedAgain({
  readiness,
  readinessRequests,
  chatRequests,
  readinessAtStart,
  chatAtStart,
}) {
  const readinessUntil = readiness.beforeRecovery?.readiness ?? readinessRequests();
  const chatUntil = readiness.beforeRecovery?.chat ?? readiness.chatBeforeUse ?? chatRequests();
  return readinessUntil > readinessAtStart || chatUntil > chatAtStart;
}

async function askedAgain(checks, context) {
  if (!modelAskedAgain(context)) return;
  const index = checks.findIndex((check) => check.id === "model-connection");
  if (index < 0 || checks[index].status === "not-applicable") return;
  if (checks[index].status === "kept") {
    checks[index] = { ...checks[index], status: "lost", part: "changed" };
    await context.report("model-connection", "lost", "changed");
  }
  checks[index] = { ...checks[index], reason: "model-asked-again" };
}

/**
 * Verifies every check in order and returns `{ checks, nextExpected }`; `nextExpected` is what a
 * later start must show (the uses added turns to the chat). `missing` names the checks the start
 * version did not have, with the reason. `report(check, phase, detail)` hears every read or use that
 * threw and every lost check (phase `lost`, detail the part), for a person's log; the result keeps
 * only the status. `readinessRequests()` counts the model's readiness checks, `chatRequests()` all
 * its chat requests, `readinessAtStart` and `chatAtStart` their values when the start began, and
 * `markedRequests()` the chat requests that carried the attachment. Phase `before-recovery` comes right before the lab repairs a
 * lost model connection, so a person still sees the page that showed the loss. `mockBaseUrl` is
 * the gateway a lost setup is repaired with.
 */
export async function verifyThroughUi(context) {
  const { missing = {}, now = () => Date.now(), report = async () => undefined } = context;
  const run = { ...context, now, report, readiness: {} };
  const checks = [];
  const nextExpected = {};
  for (const check of CHECK_IDS) {
    if (missing[check] !== undefined) {
      checks.push({
        id: check,
        status: "not-applicable",
        part: null,
        reason: missing[check],
        durationMs: 0,
      });
      continue;
    }
    const outcome = await verifyOne(check, run); // NOSONAR typescript:S9382 -- one page, checks run in order
    checks.push(outcome.check);
    nextExpected[check] = outcome.next;
  }
  await askedAgain(checks, run);
  return { checks, nextExpected };
}
