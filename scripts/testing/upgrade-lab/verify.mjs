// Upgrade lab (#4956): the new version reads every item and uses it. A check is `kept` when the new
// version shows the same record the old one showed and the item still works, `lost` with the part
// that failed (`missing`, `changed` or `unusable`) otherwise, and `not-applicable` when the start
// version did not have the function. Only digests of the records leave this file.
import { canonicalJson, sha256 } from "./session/result-file.mjs";
import { CHECK_IDS, SEED, readItem } from "./seed.mjs";

export const STATUSES = Object.freeze(["kept", "lost", "not-applicable"]);
export const FAILING_STATUSES = Object.freeze(["lost"]);

export function recordDigest(record) {
  return record === undefined ? null : sha256(canonicalJson(record));
}

/** The status and part of one check from what was expected, what was seen and whether it worked. */
export function judge({ expected, observed, usable }) {
  if (observed === undefined) return { status: "lost", part: "missing" };
  if (canonicalJson(observed) !== canonicalJson(expected))
    return { status: "lost", part: "changed" };
  if (!usable) return { status: "lost", part: "unusable" };
  return { status: "kept", part: null };
}

async function attempt(action, onError) {
  try {
    return { value: await action() };
  } catch (error) {
    onError(error);
    return { error };
  }
}

const USES = Object.freeze({
  "model-connection": (ui, page) =>
    ui.useModelConnection(page, { title: SEED.probeChatTitle, text: SEED.probeText }),
  "settings-server": (ui, page) => ui.useServerSettings(page, { tabSize: SEED.tabSize }),
  "settings-browser": (ui, page, expected) =>
    ui.useBrowserSettings(page, { theme: expected.theme }),
  // A continued chat returns the conversation it now shows, which a later start must show again.
  chat: async (ui, page) => {
    const record = await ui.useChat(page, { title: SEED.chatTitle, text: SEED.continueText });
    return record === undefined ? false : { ok: true, next: record };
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

/** A use answers `true`, `false` or `{ ok, next }` when it changed what a later start must show. */
function useOutcome(use, expected) {
  if (use.error !== undefined) return { usable: false, next: expected };
  if (typeof use.value === "object" && use.value !== null) {
    return {
      usable: use.value.ok === true,
      next: use.value.ok === true ? use.value.next : expected,
    };
  }
  return { usable: use.value === true, next: expected };
}

/**
 * Owner decision ADR-0171 D2: a restored model is active without any model request. A model that
 * is no longer active is activated again, as a person would, so the later checks still have one.
 */
async function modelConnectionFollowUp(
  observed,
  { adapter, page, chatRequests, chatRequestsAtStart },
) {
  const extra = { askedAgain: chatRequests() > chatRequestsAtStart };
  if (observed !== undefined && !observed.active) {
    await adapter.ui.activateModel(page);
    extra.recovery = "activated-again";
  }
  return extra;
}

async function verifyOne(check, context) {
  const { adapter, page, expected, now } = context;
  const started = now();
  const read = await attempt(
    () => readItem(check, adapter, page),
    (error) => context.report(check, "read", error),
  );
  const observed = read.error === undefined ? read.value : undefined;
  const extra =
    check === "model-connection" ? await modelConnectionFollowUp(observed, context) : {};
  const sameRecord =
    observed !== undefined && canonicalJson(observed) === canonicalJson(expected[check]);
  const use = sameRecord
    ? await attempt(
        () => USES[check](adapter.ui, page, expected[check]),
        (error) => context.report(check, "use", error),
      )
    : { value: false };
  const { usable, next } = useOutcome(use, expected[check]);
  let verdict = judge({ expected: expected[check], observed, usable });
  if (extra.askedAgain && verdict.status === "kept") verdict = { status: "lost", part: "changed" };
  if (verdict.status === "lost") await context.report(check, "lost", verdict.part);
  return {
    check: {
      id: check,
      ...verdict,
      expectedDigest: recordDigest(expected[check]),
      observedDigest: recordDigest(observed),
      ...(extra.askedAgain ? { reason: "model-asked-again" } : {}),
      ...(extra.recovery === undefined ? {} : { recovery: extra.recovery }),
      durationMs: now() - started,
    },
    next,
  };
}

/**
 * Verifies every check in order and returns `{ checks, nextExpected }`; `nextExpected` is what a
 * later start must show (the uses added turns to the chat). `missing` names the checks the start
 * version did not have, with the reason. `report(check, phase, detail)` hears every read or use that
 * threw and every lost check (phase `lost`, detail the part), for a person's log; the result keeps
 * only the status.
 */
export async function verifyThroughUi(context) {
  const { missing = {}, now = () => Date.now(), report = () => undefined } = context;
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
    const outcome = await verifyOne(check, { ...context, now, report }); // NOSONAR typescript:S9382 -- one page, checks run in order
    checks.push(outcome.check);
    nextExpected[check] = outcome.next;
  }
  return { checks, nextExpected };
}
