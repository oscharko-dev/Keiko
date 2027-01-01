import { describe, expect, it } from "vitest";
import type {
  CodingWorkbenchCodexSubscriptionProfile,
  CodingWorkbenchModelRefusalReason,
  CodingWorkbenchRuntimeResearchGrant,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeUnavailableReason,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_RUNTIME_STATE_NAMES,
  isLegalCodingWorkbenchRuntimeTransition,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { CODING_WORKBENCH_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { CODING_WORKBENCH_RUNTIME_UNAVAILABLE_REASONS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  codingWorkbenchStartBlocker,
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchResourceState,
  type CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import type { SetupCondition } from "@/lib/setup-condition";
import { translateCodingWorkbench, type CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import {
  activeRunState,
  alertRefreshTarget,
  changesetDeliveryAlert,
  eventDetail,
  eventOffersErrorReport,
  eventTitle,
  generatingRunState,
  modelSourceLabel,
  readinessAttentionFacts,
  readinessFacts,
  runFailureFact,
  runPhaseIsAnnounced,
  runStateFact,
  runStatusAnnouncement,
  startBlockedReason,
  visibleAlert,
  visibleWorkbenchNotice,
  runtimeUnavailableMessageKey,
} from "./codingWorkbenchLabels";
import type { CodingWorkbenchRunPhase } from "./codingWorkbenchRunFacts";

// Echo translator: announcements are asserted on their catalog keys so the tests pin the
// branching logic without re-stating locale catalog text.
const t: CodingWorkbenchTranslate = (key) => key;

function ready<T>(value: T): CodingWorkbenchResourceState<T> {
  return { status: "ready", value, error: null };
}

function subscriptionProfile(
  status: CodingWorkbenchCodexSubscriptionProfile["status"],
): CodingWorkbenchCodexSubscriptionProfile {
  return {
    schemaVersion: CODING_WORKBENCH_SCHEMA_VERSION,
    profileId: "profile-1",
    modelSource: "chatgpt-codex-subscription-profile",
    runtimeSource: "codex-cli-adapter",
    status,
    credentialStore: "file",
    stateScope: "keiko-owned-state",
    stateRoot: "keiko-codex-runtime-state",
    usesGlobalCodexHome: false,
    runtimeBinarySources: ["managed-sidecar-runtime"],
    supportsBrowserLogin: false,
    supportsDeviceCode: false,
    supportsAccessToken: false,
    deploymentPolicyDisabled: false,
    headless: false,
  };
}

function codexState(profile: CodingWorkbenchRuntimeState["profile"]): CodingWorkbenchRuntimeState {
  return {
    ...createInitialCodingWorkbenchRuntimeState("governed-assist", "codex-subscription"),
    profile,
  };
}

describe("modelSourceLabel", () => {
  it("maps each server model source to its catalog key", () => {
    expect(modelSourceLabel("keiko-model-gateway", t)).toBe("codingWorkbench.modelSource.gateway");
    expect(modelSourceLabel("openai-api-key-through-gateway", t)).toBe(
      "codingWorkbench.modelSource.openaiGateway",
    );
    expect(modelSourceLabel("chatgpt-codex-subscription-profile", t)).toBe(
      "codingWorkbench.modelSource.codexSubscription",
    );
  });
});

describe("readinessFacts source reason", () => {
  // "Model source unavailable." alone left the operator with no way to learn that a readiness
  // check would have fixed it (workbench end-to-end run, 2026-09-03).
  it("names the sidecar's unavailable reason next to the source announcement", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      source: {
        status: "ready",
        error: null,
        value: {
          runtimePreference: "managed-gateway",
          modelSource: "keiko-model-gateway",
          runtimeSource: "keiko-sidecar",
          available: false,
          unavailableReason: "no-tool-calling",
          verification: "unverified",
        },
      },
    };
    const announcement = readinessFacts(state, t);
    expect(announcement).toContain("codingWorkbench.announcement.modelSource.unavailable");
    expect(announcement).toContain("codingWorkbench.source.unavailableReason.no-tool-calling");
  });

  // #3390 closeout: a source can report "available" per config/probe yet still be unusable
  // because its derived context window cannot survive one real request (epic #3384).
  it("names the insufficient-context-window reason next to the source announcement", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      source: {
        status: "ready",
        error: null,
        value: {
          runtimePreference: "managed-gateway",
          modelSource: "keiko-model-gateway",
          runtimeSource: "keiko-sidecar",
          available: false,
          unavailableReason: "model-context-window-insufficient",
          verification: "unverified",
        },
      },
    };
    const announcement = readinessFacts(state, t);
    expect(announcement).toContain("codingWorkbench.announcement.modelSource.unavailable");
    expect(announcement).toContain(
      "codingWorkbench.source.unavailableReason.model-context-window-insufficient",
    );
  });

  it("announces a coding model whose tool-calling proof aged out by that reason", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      source: {
        status: "ready",
        error: null,
        value: {
          runtimePreference: "managed-gateway",
          modelSource: "keiko-model-gateway",
          runtimeSource: "keiko-sidecar",
          available: false,
          unavailableReason: "tool-calling-unverified",
          verification: "unverified",
        },
      },
    };
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.source.unavailableReason.tool-calling-unverified",
    );
  });

  it("announces an actual failed chat check without requiring Settings to wake it", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      source: {
        status: "ready",
        error: null,
        value: {
          runtimePreference: "managed-gateway",
          modelSource: "keiko-model-gateway",
          runtimeSource: "keiko-sidecar",
          available: false,
          unavailableReason: "conversation-not-ready",
          verification: "unverified",
        },
      },
    };
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.source.unavailableReason.conversation-not-ready",
    );
  });

  it("stays silent about a reason the catalog does not know", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      source: {
        status: "ready",
        error: null,
        value: {
          runtimePreference: "managed-gateway",
          modelSource: "keiko-model-gateway",
          runtimeSource: "keiko-sidecar",
          available: false,
          unavailableReason: "something-new",
          verification: "unverified",
        },
      },
    };
    expect(readinessFacts(state, t)).not.toContain("unavailableReason");
  });
});

// The Check tool calling button stands only beside a selected model (release reading B, 1.9.1).
describe("the unconfirmed tool-calling sentence", () => {
  const source = {
    status: "ready" as const,
    error: null,
    value: {
      runtimePreference: "managed-gateway" as const,
      modelSource: "keiko-model-gateway" as const,
      runtimeSource: "keiko-sidecar" as const,
      available: false,
      unavailableReason: "tool-calling-unverified" as const,
      verification: "unverified" as const,
    },
  };
  const key = "codingWorkbench.source.unavailableReason.tool-calling-unverified";

  it.each([
    [null, `${key}-unselected`],
    ["model-1", key],
  ])("names only what a person can do with %s selected", (selectedModelId, expected) => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      pairing: "paired",
      selectedModelId,
      source,
    };
    const sentences = [readinessFacts(state, t), startBlockedReason(state, t, false)];
    // With a model selected the button stands beside its own sentence, and no alert repeats it.
    if (selectedModelId === null) sentences.push(visibleAlert(state, t, false, null));
    for (const sentence of sentences) {
      // Not followed by "-", so one key is never taken for the longer one.
      expect(sentence).toMatch(new RegExp(`${expected.replaceAll(".", "\\.")}(?!-)`, "u"));
    }
  });
});

describe("readinessFacts authentication truth", () => {
  it("announces authentication as not selected outside the codex preference", () => {
    const state = createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway");
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.announcement.authenticationNotSelected",
    );
  });

  it("announces checking while the profile resource loads", () => {
    const state = codexState({ status: "loading", value: null, error: null });
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.announcement.authenticationChecking",
    );
  });

  it.each(["error", "unavailable"] as const)(
    "announces unavailability when the profile resource is %s",
    (status) => {
      const state = codexState({ status, value: null, error: null });
      expect(readinessFacts(state, t)).toContain(
        "codingWorkbench.announcement.authenticationUnavailable",
      );
    },
  );

  it("announces readiness for a connected profile", () => {
    const state = codexState(ready(subscriptionProfile("connected")));
    expect(readinessFacts(state, t)).toContain("codingWorkbench.announcement.authenticationReady");
  });

  it("announces a required sign-in for a missing profile", () => {
    const state = codexState(ready(subscriptionProfile("missing")));
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.announcement.authenticationRequired",
    );
  });

  it("treats any other server profile status as unavailable", () => {
    const state = codexState(ready(subscriptionProfile("revoked")));
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.announcement.authenticationUnavailable",
    );
  });

  it("announces the unchecked state before any profile truth exists", () => {
    const state = codexState({ status: "idle", value: null, error: null });
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.announcement.authenticationNotChecked",
    );
  });
});

const AT = "2026-07-13T12:00:00.000Z";

function runtimeEvent(extra: Record<string, unknown>): CodingWorkbenchRuntimeSseEvent {
  return {
    schemaVersion: "1",
    cursor: "cursor-1",
    sequence: 3,
    occurredAt: AT,
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 3,
    eventKind: "child-run-completed",
    ...extra,
  } as CodingWorkbenchRuntimeSseEvent;
}

describe("eventDetail auxiliary outcome", () => {
  it("names the whole failed run separately from successful tool calls", () => {
    expect(eventTitle(runtimeEvent({ kind: "status", state: "failed" }), t)).toBe(
      "codingWorkbench.event.runFailed",
    );
  });

  it.each([
    "provider-failed",
    "stream-incomplete",
    "turn-rejected",
    "output-exhausted",
    "empty-answer",
    "invalid-tool-call",
    "context-overflow",
  ] as const)("shows the actionable %s cause for a redacted gateway failure", (failureCode) => {
    expect(eventDetail(runtimeEvent({ eventKind: "failure-redacted", failureCode }), t)).toBe(
      `codingWorkbench.event.turnFailure.${failureCode}`,
    );
  });

  it("does not invent a gateway cause for a generic runtime failure", () => {
    expect(
      eventDetail(
        runtimeEvent({ eventKind: "failure-redacted", failureCode: "recovery-required" }),
        t,
      ),
    ).toBe("codingWorkbench.recovery.summary");
    expect(eventDetail(runtimeEvent({ eventKind: "child-run-completed" }), t)).toBe("");
    expect(eventDetail(runtimeEvent({ failureCode: "runtime-failed" }), t)).toBe(
      "codingWorkbench.event.failure.runtime",
    );
  });

  // F9 (#3873): a failed run names the closed cause its settlement carries. The internal-error
  // sentence belongs to `runtime-failed` alone; every bound and model-call cause has its own copy.
  it.each([
    ["envelope-duration-exhausted", "codingWorkbench.event.failure.envelope-duration-exhausted"],
    ["output-exhausted-repeated", "codingWorkbench.event.failure.output-exhausted-repeated"],
    ["provider-unavailable", "codingWorkbench.event.failure.provider-unavailable"],
    ["model-turn-failed", "codingWorkbench.event.failure.model-turn-failed"],
    ["runtime-failed", "codingWorkbench.event.failure.runtime"],
    // ADR-0137 D10: a start the server refused before its first turn, because a file the first
    // prompt referenced or the slash command it opened with was not accepted.
    ["invalid-intent", "codingWorkbench.event.failure.invalid-intent"],
    // #4335: a run refused because its folder contains Keiko's own installation names the folder
    // as the thing to change, never the internal-error sentence.
    ["workspace-unqualified", "codingWorkbench.event.failure.workspace-unqualified"],
    // #4068: a launch the Windows runtime supervisor refused names its cause, never the
    // internal-error sentence.
    [
      "runtime-supervisor-grants-acl",
      "codingWorkbench.event.failure.runtime-supervisor-grants-acl",
    ],
    [
      "runtime-supervisor-grants-directory",
      "codingWorkbench.event.failure.runtime-supervisor-grants-directory",
    ],
    [
      "runtime-supervisor-grants-capability",
      "codingWorkbench.event.failure.runtime-supervisor-grants-capability",
    ],
    [
      "runtime-supervisor-gateway-connect",
      "codingWorkbench.event.failure.runtime-supervisor-gateway-connect",
    ],
    [
      "runtime-supervisor-gateway-admit",
      "codingWorkbench.event.failure.runtime-supervisor-gateway-admit",
    ],
    [
      "runtime-supervisor-no-desktop",
      "codingWorkbench.event.failure.runtime-supervisor-no-desktop",
    ],
    [
      "runtime-supervisor-image-path",
      "codingWorkbench.event.failure.runtime-supervisor-image-path",
    ],
    ["runtime-supervisor-refused", "codingWorkbench.event.failure.runtime-supervisor-refused"],
    ["runtime-path-lookup-denied", "codingWorkbench.event.failure.runtime-path-lookup-denied"],
  ] as const)("renders a run that failed with %s as %s", (failureCode, key) => {
    const settled = runtimeEvent({ kind: "status", state: "failed", failureCode });
    expect(eventTitle(settled, t)).toBe("codingWorkbench.event.runFailed");
    expect(eventDetail(settled, t)).toBe(key);
  });

  // #4495 AC1, Workbench half: the closed code a start without an interactive desktop settles with
  // (codingRuntimeManager.test.ts drives the real native tree to it) is shown, in the person's
  // language, as the sentence that says what to do, never as the internal-error sentence.
  it.each([
    ["en", "signed-in desktop session"],
    ["de", "angemeldeten Desktop-Sitzung"],
  ] as const)("tells a %s reader a run without a desktop session needs one", (language, words) => {
    const translate: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench(language, key, values);
    const noDesktop = runtimeEvent({
      kind: "status",
      state: "failed",
      failureCode: "runtime-supervisor-no-desktop",
    });
    const internal = runtimeEvent({
      kind: "status",
      state: "failed",
      failureCode: "runtime-failed",
    });
    expect(eventDetail(noDesktop, translate)).toContain(words);
    expect(eventDetail(noDesktop, translate)).not.toBe(eventDetail(internal, translate));
  });

  it.each([
    ["native-memory-bound", "memory limit", "Speicherlimit"],
    [
      "native-process-bound",
      "maximum number of running processes",
      "Höchstzahl gleichzeitig laufender Prozesse",
    ],
    ["native-resource-monitor-unavailable", "resource monitoring", "Ressourcenüberwachung"],
  ] as const)("names the %s run outcome in both languages", (failureCode, english, german) => {
    const settled = runtimeEvent({ kind: "status", state: "failed", failureCode });
    for (const [locale, words] of [
      ["en", english],
      ["de", german],
    ] as const) {
      const translate: CodingWorkbenchTranslate = (key, values) =>
        translateCodingWorkbench(locale, key, values);
      expect(eventDetail(settled, translate)).toContain(words);
    }
  });

  // Keiko does not limit tokens (#4346): a run settled by an older Keiko with the retired
  // `prompt-allowance-exhausted` code still decodes and renders the generic sentence, never an
  // internal error and never the retired allowance copy.
  it("renders a run settled with the retired prompt-allowance code as a generic failure", () => {
    const settled = runtimeEvent({
      kind: "status",
      state: "failed",
      failureCode: "prompt-allowance-exhausted",
    });
    expect(eventDetail(settled, t)).toBe("codingWorkbench.event.failure.generic");
  });

  it("keeps the internal-error sentence off every run cause but runtime-failed", () => {
    for (const failureCode of [
      "envelope-duration-exhausted",
      "output-exhausted-repeated",
      "provider-unavailable",
      "model-turn-failed",
      "delivery-not-evidenced",
      "authority-budget-exceeded",
    ] as const) {
      expect(
        eventDetail(runtimeEvent({ kind: "status", state: "failed", failureCode }), t),
      ).not.toBe("codingWorkbench.event.failure.runtime");
    }
  });

  // F9 (#3873): a run that settles `cancelled` was stopped; its terminal entry says so and that
  // nothing failed, and no other state borrows that sentence. #3873 review: the operator's Stop and
  // `CodingRuntimeOrchestrator.shutdown()` settle identically, so the entry is one neutral sentence
  // that never says who stopped the run — a restart must not read "You stopped this run".
  it("says a stopped run was stopped, not that it failed, and never who stopped it", () => {
    const stopped = runtimeEvent({ kind: "status", state: "cancelled" });
    expect(eventTitle(stopped, t)).toBe("codingWorkbench.runState.cancelled");
    expect(eventDetail(stopped, t)).toBe("codingWorkbench.event.stopped");
    for (const state of ["taken-over", "succeeded", "running"] as const) {
      expect(eventDetail(runtimeEvent({ kind: "status", state }), t)).not.toContain(
        "codingWorkbench.event.stopped",
      );
    }
  });

  it("appends the normalized outcome as a content-free sentence", () => {
    expect(eventDetail(runtimeEvent({ auxiliaryOutcome: "denied" }), t)).toBe(
      "codingWorkbench.event.detailOutcome",
    );
  });

  it("omits the outcome line when no auxiliary outcome is present", () => {
    expect(eventDetail(runtimeEvent({}), t)).toBe("");
  });

  it("keeps a redacted failure distinct from the outcome vocabulary", () => {
    expect(
      eventDetail(runtimeEvent({ failureCode: "runtime-crashed", auxiliaryOutcome: "stopped" }), t),
    ).toBe("codingWorkbench.event.failure.generic codingWorkbench.event.detailOutcome");
  });

  // F5 (#3873, live Gemma qualification): a run whose edits were refused again and again now
  // settles with the refusal class; the Workbench names that class and its next step instead of
  // the generic "could not be completed" sentence.
  it.each([
    ["edits-blocked", "codingWorkbench.event.failure.edits-blocked"],
    ["edit-retries-exhausted", "codingWorkbench.event.failure.edit-retries-exhausted"],
    ["authority-budget-exceeded", "codingWorkbench.event.failure.authority-budget-exceeded"],
  ] as const)("renders a run that failed with %s as %s", (failureCode, key) => {
    const settled = runtimeEvent({ kind: "status", state: "failed", failureCode });
    expect(eventTitle(settled, t)).toBe("codingWorkbench.event.runFailed");
    expect(eventDetail(settled, t)).toBe(key);
  });
  // Follows the 2026-11-28 owner decision: no special "Changes not checked" title exists any more.
  // A run that settled failed on a verification gap (a failed check, a check that could not start, a
  // spent budget, or an old stored row) is the ordinary failed run, with its detail sentence.
  it("titles a verification gap as the ordinary failed run", () => {
    const settled = runtimeEvent({
      kind: "status",
      state: "failed",
      failureCode: "verification-not-evidenced",
    });
    expect(eventTitle(settled, t)).toBe("codingWorkbench.event.runFailed");
    expect(eventDetail(settled, t)).toBe(
      "codingWorkbench.event.failure.verification-not-evidenced",
    );
    expect(translateCodingWorkbench("en", "codingWorkbench.event.runFailed")).toBe(
      "Coding run failed",
    );
    expect(translateCodingWorkbench("de", "codingWorkbench.event.runFailed")).toBe(
      "Coding-Lauf fehlgeschlagen",
    );
  });
});

// #2637: the operator approved a destination, never what the page would say. An accepted research
// read has to be visible in the timeline AS untrusted content, not just as a successful fetch.
describe("eventDetail untrusted research content", () => {
  it("names the quarantined content on an accepted research read", () => {
    expect(
      eventDetail(
        runtimeEvent({
          eventKind: "research-performed",
          auxiliaryOutcome: "accepted",
          contentTrust: "untrusted",
        }),
        t,
      ),
    ).toBe("codingWorkbench.event.detailOutcome " + "codingWorkbench.event.detailUntrustedContent");
  });

  it("says nothing about content for a research denial, which took nothing in", () => {
    expect(
      eventDetail(runtimeEvent({ eventKind: "research-performed", auxiliaryOutcome: "denied" }), t),
    ).toBe("codingWorkbench.event.detailOutcome");
  });
});

it.each([
  ["en", "Interrupted"],
  ["de", "Unterbrochen"],
] as const)(
  "gives the status and the run fact one label for an interrupted run in %s",
  (locale, label) => {
    const translate: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench(locale, key, values);
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState(),
      run: ready({
        schemaVersion: "1",
        state: "recovery-required",
        runId: "run-1",
        revision: 2,
        updatedAt: AT,
      }),
    };
    expect(runStatusAnnouncement(state, translate)).toBe(label);
    expect(runStateFact(state, translate)).toBe(label);
  },
);

describe("runStatusAnnouncement research grant", () => {
  const state: CodingWorkbenchRuntimeState = {
    ...createInitialCodingWorkbenchRuntimeState(),
    run: ready({
      schemaVersion: "1",
      state: "running",
      revision: 2,
      updatedAt: AT,
      runId: "run-1",
    }),
  };

  it("announces an active grant while one is present", () => {
    const grant: CodingWorkbenchRuntimeResearchGrant = {
      grantId: "grant-1",
      domains: ["nodejs.org"],
      expiresAt: "2026-07-13T12:30:00.000Z",
    };
    expect(runStatusAnnouncement(state, t, grant)).toContain(
      "codingWorkbench.announcement.researchActive",
    );
  });

  it("stays silent about research when no grant is present", () => {
    expect(runStatusAnnouncement(state, t, null)).not.toContain(
      "codingWorkbench.announcement.researchActive",
    );
  });

  // #3873 live review: the status region led with "Model source ready. …" before the run's own
  // state. The run's status and the readiness facts are two separate texts now.
  it("keeps every readiness fact out of the run's status and the run state out of readiness", () => {
    const status = runStatusAnnouncement(state, t);
    expect(status).toBe("codingWorkbench.runState.running");
    const readiness = readinessFacts(state, t);
    expect(readiness).toContain("codingWorkbench.announcement.modelSource.notChecked");
    expect(readiness).toContain("codingWorkbench.announcement.workspace.notChecked");
    expect(readiness).toContain("codingWorkbench.announcement.runtime.notChecked");
    expect(readiness).toContain("codingWorkbench.announcement.authenticationNotSelected");
    expect(readiness).not.toContain("codingWorkbench.runState.");
  });

  it("states a ready Workbench without a run by its state alone, never by a revision", () => {
    const idle: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState(),
      canStart: true,
      run: ready({ schemaVersion: "1", state: "idle", revision: 0, updatedAt: AT }),
    };
    expect(runStatusAnnouncement(idle, t)).toBe("codingWorkbench.runState.idle");
  });
});

// Review thread 6pydza: the phase the status line names was a span OUTSIDE the polite, atomic
// status sentence, so a screen reader heard "Running" for the whole of a model gateway outage while
// the visible line named it. The gateway phase — and only it — is part of the sentence now. The
// other phases change with every tool call and would make the region chatter, so they stay visible
// only; and a phase the sentence states is never shown a second time beside it.
describe("runStatusAnnouncement run phase", () => {
  const RUN_SENTENCE = "codingWorkbench.runState.running";
  const GATEWAY_PHASE = "codingWorkbench.runStatus.phase.gateway";
  // Keyed by the phase type, so a new phase cannot be added without deciding here whether it is
  // announced.
  const PHASES = {
    decision: true,
    gateway: true,
    mcp: true,
    verifier: true,
    tool: true,
    subagents: true,
    model: true,
  } as const satisfies Record<CodingWorkbenchRunPhase, true>;
  const running: CodingWorkbenchRuntimeState = {
    ...createInitialCodingWorkbenchRuntimeState(),
    run: ready({
      schemaVersion: "1",
      state: "running",
      revision: 4,
      updatedAt: AT,
      runId: "run-1",
    }),
  };

  it("states a model gateway that is unavailable and being retried, right after the run itself", () => {
    expect(runStatusAnnouncement(running, t, null, "gateway")).toBe(
      `${RUN_SENTENCE}. ${GATEWAY_PHASE}.`,
    );
  });

  // Audit of #4586: the bar that said "Your answer is needed" in its own live region is gone; a run
  // that waits for an answer still reads `running` on the server, so the sentence has to say it.
  it("names a question that waits for the person's answer, and a review before it", () => {
    const en: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench("en", key, values);
    expect(
      runStatusAnnouncement(running, en, null, "decision", { review: false, answer: true }),
    ).toBe("Your answer is needed");
    expect(
      runStatusAnnouncement(running, en, null, "decision", { review: true, answer: true }),
    ).toBe("Approval required");
    const idle: CodingWorkbenchRuntimeState = {
      ...running,
      run: ready({
        schemaVersion: "1",
        state: "succeeded",
        revision: 5,
        updatedAt: AT,
        runId: "run-1",
      }),
    };
    expect(runStatusAnnouncement(idle, en, null, null, { review: false, answer: true })).toBe(
      runStatusAnnouncement(idle, en),
    );
  });

  it("reads as one sentence in the operator's language", () => {
    const en: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench("en", key, values);
    const de: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench("de", key, values);
    expect(runStatusAnnouncement(running, en, null, "gateway")).toBe(
      "Running. Model gateway unavailable, retrying.",
    );
    expect(runStatusAnnouncement(running, de, null, "gateway")).toBe(
      "Wird ausgeführt. Modell-Gateway nicht erreichbar, neuer Versuch.",
    );
  });

  it.each(["decision", "verifier", "tool", "model"] as const)(
    "leaves the %s phase out of the sentence: it changes with every step and would chatter",
    (phase) => {
      expect(runStatusAnnouncement(running, t, null, phase)).toBe(
        runStatusAnnouncement(running, t),
      );
    },
  );

  it("leaves a run without a known phase as it was", () => {
    expect(runStatusAnnouncement(running, t, null, null)).toBe(RUN_SENTENCE);
    expect(runStatusAnnouncement(running, t)).toBe(RUN_SENTENCE);
  });

  it("puts the phase before the research grant and the readiness attention facts", () => {
    const grant: CodingWorkbenchRuntimeResearchGrant = {
      grantId: "grant-1",
      domains: ["nodejs.org"],
      expiresAt: "2026-07-13T12:30:00.000Z",
    };
    const status = runStatusAnnouncement({ ...running, pairing: "unpaired" }, t, grant, "gateway");
    const positions = [
      RUN_SENTENCE,
      GATEWAY_PHASE,
      "codingWorkbench.announcement.researchActive",
      "codingWorkbench.pairing.unpaired",
    ].map((part) => status.indexOf(part));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });

  it.each(Object.keys(PHASES) as CodingWorkbenchRunPhase[])(
    "states the %s phase in the sentence exactly when the status line leaves it out",
    (phase) => {
      const stated = runStatusAnnouncement(running, t, null, phase).includes(
        `codingWorkbench.runStatus.phase.${phase}`,
      );
      expect(runPhaseIsAnnounced(phase)).toBe(stated);
    },
  );

  it("announces nothing for an absent phase", () => {
    expect(runPhaseIsAnnounced(null)).toBe(false);
  });
});

// #3873 review: b8ed267dc moved every readiness fact out of the polite, atomic run status into
// collapsed details, which left an unavailable runtime and an unpaired window announced to no one.
// The facts that say a part of the Workbench is missing or failing are the readiness attention
// facts: they join the run status sentence after the run itself; every other fact stays in the
// details. The two lists are derived from the same keys, so the status can only ever repeat a fact
// the details hold.
describe("readiness attention facts", () => {
  const RUN_SENTENCE = "codingWorkbench.runState.running";

  function runningState(
    overrides: Partial<CodingWorkbenchRuntimeState>,
  ): CodingWorkbenchRuntimeState {
    return {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      run: ready({
        schemaVersion: "1",
        state: "running",
        revision: 2,
        updatedAt: AT,
        runId: "run-1",
      }),
      ...overrides,
    };
  }

  const healthy = (): Partial<CodingWorkbenchRuntimeState> => ({
    source: ready({
      runtimePreference: "managed-gateway" as const,
      modelSource: "keiko-model-gateway" as const,
      runtimeSource: "keiko-sidecar" as const,
      available: true,
      verification: "verified" as const,
    }),
    workspace: ready({ health: "healthy" as const, switching: false } as never),
    runtime: ready({
      schemaVersion: "1" as const,
      requestedMode: "governed-assist" as const,
      deploymentCeiling: "governed-assist" as const,
      effectiveMode: "governed-assist" as const,
      runtimeAvailable: true,
      runtimeEvidenceClass: "platform-qualified" as const,
    } as never),
  });

  const failedResource = {
    status: "error" as const,
    value: null,
    error: { code: "REFRESH_FAILED", message: "redacted", retryable: true },
  };

  it("is empty for a healthy Workbench, whose run status is the run itself", () => {
    const state = runningState(healthy());
    expect(readinessAttentionFacts(state, t)).toBe("");
    expect(runStatusAnnouncement(state, t)).toBe(RUN_SENTENCE);
  });

  it.each([
    ["an unpaired window", { pairing: "unpaired" as const }, "codingWorkbench.pairing.unpaired"],
    [
      "an unavailable model source",
      {
        source: ready({
          runtimePreference: "managed-gateway" as const,
          modelSource: "keiko-model-gateway" as const,
          runtimeSource: "keiko-sidecar" as const,
          available: false,
          verification: "verified" as const,
        }),
      },
      "codingWorkbench.announcement.modelSource.unavailable",
    ],
    [
      "a model source whose refresh failed",
      { source: failedResource },
      "codingWorkbench.announcement.modelSource.refreshFailed",
    ],
    [
      "an unhealthy workspace",
      { workspace: ready({ health: "degraded" as const, switching: false } as never) },
      "codingWorkbench.announcement.workspace.unavailable",
    ],
    [
      "a workspace whose refresh failed",
      { workspace: failedResource },
      "codingWorkbench.announcement.workspace.refreshFailed",
    ],
    [
      "an unavailable runtime",
      {
        runtime: ready({
          schemaVersion: "1" as const,
          requestedMode: "governed-assist" as const,
          deploymentCeiling: "governed-assist" as const,
          effectiveMode: "governed-assist" as const,
          runtimeAvailable: false,
        } as never),
      },
      "codingWorkbench.announcement.runtime.unavailable",
    ],
    [
      "a runtime whose refresh failed",
      { runtime: failedResource },
      "codingWorkbench.announcement.runtime.refreshFailed",
    ],
    [
      "an unavailable authentication setup plan",
      { codexSetup: { status: "unavailable" as const, value: null, error: failedResource.error } },
      "codingWorkbench.announcement.setupUnavailable",
    ],
  ] as const)("announces %s in the run status after the run itself", (_label, overrides, key) => {
    const state = runningState({
      ...healthy(),
      ...overrides,
    } as Partial<CodingWorkbenchRuntimeState>);
    expect(readinessAttentionFacts(state, t)).toContain(key);
    expect(readinessFacts(state, t)).toContain(key);
    const status = runStatusAnnouncement(state, t);
    expect(status.startsWith(RUN_SENTENCE)).toBe(true);
    expect(status).toContain(key);
  });

  it.each([
    [
      "a subscription that is missing",
      "missing",
      "codingWorkbench.announcement.authenticationRequired",
    ],
    [
      "a subscription that is expired",
      "expired",
      "codingWorkbench.announcement.authenticationUnavailable",
    ],
  ] as const)("announces %s when the subscription is the runtime", (_label, status, key) => {
    const state = codexState(ready(subscriptionProfile(status)));
    expect(readinessAttentionFacts(state, t)).toContain(key);
  });

  it("announces a subscription profile that could not be read", () => {
    const state = codexState({
      status: "error",
      value: null,
      error: { code: "PROFILE_REFRESH_FAILED", message: "redacted", retryable: true },
    });
    expect(readinessAttentionFacts(state, t)).toContain(
      "codingWorkbench.announcement.authenticationUnavailable",
    );
  });

  it("keeps the healthy facts out of the status while an unavailable one is announced", () => {
    const state = runningState({ ...healthy(), pairing: "unpaired" });
    const status = runStatusAnnouncement(state, t);
    expect(status).toContain("codingWorkbench.pairing.unpaired");
    expect(status).not.toContain("codingWorkbench.announcement.modelSource.ready");
    expect(status).not.toContain("codingWorkbench.announcement.workspace.ready");
    expect(status).not.toContain("codingWorkbench.announcement.runtime.ready");
    expect(status).not.toContain("codingWorkbench.announcement.authenticationNotSelected");
    // The details keep the complete list.
    expect(readinessFacts(state, t)).toContain("codingWorkbench.announcement.modelSource.ready");
  });

  it("never announces what is merely not selected, not checked or being checked", () => {
    const initial = createInitialCodingWorkbenchRuntimeState();
    expect(readinessAttentionFacts(initial, t)).toBe("");
    const checking = runningState({
      source: { status: "loading", value: null, error: null },
      workspace: { status: "loading", value: null, error: null },
      runtime: { status: "loading", value: null, error: null },
    });
    expect(readinessFacts(checking, t)).toContain("codingWorkbench.announcement.runtime.checking");
    expect(readinessAttentionFacts(checking, t)).toBe("");
  });

  // A reason is operator text that the composer and the details already carry; the status names the
  // state and stays short.
  it("announces the source as unavailable without its long reason", () => {
    const state = runningState({
      ...healthy(),
      source: ready({
        runtimePreference: "managed-gateway" as const,
        modelSource: "keiko-model-gateway" as const,
        runtimeSource: "keiko-sidecar" as const,
        available: false,
        unavailableReason: "no-tool-calling" as const,
        verification: "verified" as const,
      }),
    });
    expect(runStatusAnnouncement(state, t)).not.toContain(
      "codingWorkbench.source.unavailableReason.no-tool-calling",
    );
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.source.unavailableReason.no-tool-calling",
    );
  });

  // #3907 AC3: after every long run the status read "Stopped. Model source unavailable." under a
  // red alert while the server was only checking the model again. A running check is no failure.
  it("narrates a pending model check as checking, with no alert and no status fact", () => {
    const state = runningState({
      ...healthy(),
      source: ready({
        runtimePreference: "managed-gateway" as const,
        modelSource: "keiko-model-gateway" as const,
        runtimeSource: "keiko-sidecar" as const,
        available: false,
        unavailableReason: "model-verification-pending" as const,
        verification: "verified" as const,
      }),
    });
    expect(runStatusAnnouncement(state, t)).toBe(RUN_SENTENCE);
    expect(readinessAttentionFacts(state, t)).toBe("");
    expect(visibleAlert(state, t, false)).toBeNull();
    expect(readinessFacts(state, t)).toContain("codingWorkbench.announcement.modelSource.checking");
    expect(readinessFacts(state, t)).toContain(
      "codingWorkbench.source.unavailableReason.model-verification-pending",
    );
  });

  // F-01: an evaluation runtime is a standing fact the details state plainly; it is no attention
  // fact, and no "Runtime ready." replaces it in the status.
  it("keeps the unverified evaluation runtime in the details and out of the status", () => {
    const state = runningState({
      ...healthy(),
      runtime: ready({
        schemaVersion: "1" as const,
        requestedMode: "governed-assist" as const,
        deploymentCeiling: "governed-assist" as const,
        effectiveMode: "governed-assist" as const,
        runtimeAvailable: true,
        runtimeEvidenceClass: "functional-not-platform-qualified" as const,
      } as never),
    });
    expect(runStatusAnnouncement(state, t)).toBe(RUN_SENTENCE);
    expect(readinessFacts(state, t)).toContain("codingWorkbench.announcement.runtime.evaluation");
    expect(readinessFacts(state, t)).not.toContain("codingWorkbench.announcement.runtime.ready");
  });

  it("is always a part of the readiness facts, in their order", () => {
    const state = runningState({ ...healthy(), pairing: "unpaired", source: failedResource });
    const attention = readinessAttentionFacts(state, t);
    const all = readinessFacts(state, t);
    expect(all).toContain(attention.split(". ")[0] ?? "");
    expect(all.indexOf("codingWorkbench.pairing.unpaired")).toBeLessThan(
      all.indexOf("codingWorkbench.announcement.modelSource.refreshFailed"),
    );
    expect(attention.indexOf("codingWorkbench.pairing.unpaired")).toBeLessThan(
      attention.indexOf("codingWorkbench.announcement.modelSource.refreshFailed"),
    );
  });

  // The workspace binding cannot be read without the connection: not a second thing to report.
  it("does not report the workspace read while the browser is not connected", () => {
    const state = runningState({ ...healthy(), pairing: "unpaired", workspace: failedResource });
    expect(readinessAttentionFacts(state, t)).not.toContain("workspace.refreshFailed");
    expect(visibleAlert(state, (key) => key, false)).toBeNull();
    expect(alertRefreshTarget(state)).toBeUndefined();
    expect(visibleAlert({ ...state, pairing: "paired" }, (key) => key, false)).toContain(
      "workspaceRefreshFailed",
    );
  });

  // The header's "Not ready to start" has no closing full stop; the facts that follow it must not
  // run into it when they are spoken or read.
  it("separates the facts from a run sentence that lacks its full stop", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      canStart: false,
      pairing: "unpaired",
      run: ready({ schemaVersion: "1", state: "idle", revision: 0, updatedAt: AT }),
    };
    const real: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench("en", key, values);
    expect(runStatusAnnouncement(state, real)).toBe(
      "Not ready to start. This browser is not connected. Choose Connect browser to continue.",
    );
    expect(runStatusAnnouncement(state, real)).not.toMatch(/start Workbench/u);
  });
});

// #4698 review: a Retry states no selection, so a widening refusal is about its access mode.
describe("visibleAlert for a Retry that widens its access mode", () => {
  it("says so in the person's language", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState(),
      mutation: {
        status: "error",
        kind: "retry",
        requestId: "request-1",
        error: {
          code: "CODING_RUNTIME_RETRY_SELECTION_WIDENED",
          message: "Runtime request was rejected.",
          retryable: false,
          widenedSelectionField: "requestedMode",
        },
      },
    };
    const en: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench("en", key, values);
    const de: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench("de", key, values);
    expect(visibleAlert(state, en, false)).toContain(
      "This Retry asks for a broader access mode than the interrupted run was last allowed.",
    );
    expect(visibleAlert(state, de, false)).toContain(
      "einen weiteren Zugriffsmodus, als dem unterbrochenen Lauf zuletzt erlaubt war.",
    );
  });
});

// #4698 review: a Retry states no selection, so a refusal about the Pods or servers its run started
// with is chosen by (operation, code): never the Pods menu, which no longer affects a Retry.
describe("visibleAlert for a Retry refused for its run's Pods or servers", () => {
  const en: CodingWorkbenchTranslate = (key, values) => translateCodingWorkbench("en", key, values);
  const de: CodingWorkbenchTranslate = (key, values) => translateCodingWorkbench("de", key, values);
  function refused(kind: "start" | "retry", code: string): CodingWorkbenchRuntimeState {
    return {
      ...createInitialCodingWorkbenchRuntimeState(),
      mutation: {
        status: "error",
        kind,
        requestId: "request-1",
        error: {
          code: `CODING_RUNTIME_${code}`,
          message: "Runtime request was rejected.",
          retryable: false,
        },
      },
    };
  }
  const RESTORABLE = [
    "KNOWLEDGE_POD_UNAVAILABLE",
    "JIRA_POD_UNAVAILABLE",
    "GITHUB_POD_UNAVAILABLE",
    "MCP_SERVER_UNAVAILABLE",
  ];
  const NEW_TASK_ONLY = [
    "RETRY_BINDING_CHANGED",
    "POD_RUNTIME_UNSUPPORTED",
    "MCP_RUNTIME_UNSUPPORTED",
    "MCP_SERVER_NAME_RESERVED",
  ];

  it.each(RESTORABLE)("asks to restore or start a new task for a Retry refused as %s", (code) => {
    const english = visibleAlert(refused("retry", code), en, false) ?? "";
    expect(english).toContain("Restore it (Pods in Knowledge Pods, MCP servers in Settings)");
    expect(english).toContain("start a new task to choose others.");
    expect(english).not.toMatch(/Pods menu|Connectors/u);
    const german = visibleAlert(refused("retry", code), de, false) ?? "";
    expect(german).toContain("Stelle ihn wieder her");
    expect(german).not.toMatch(/Pods-Menü|Connectors/u);
  });

  it.each(NEW_TASK_ONLY)("asks only for a new task for a Retry refused as %s", (code) => {
    const english = visibleAlert(refused("retry", code), en, false) ?? "";
    expect(english).toContain("so this run cannot be retried. Start a new task to choose again.");
    expect(english).not.toMatch(/Restore|Pods menu|Rename/u);
    const german = visibleAlert(refused("retry", code), de, false) ?? "";
    expect(german).toContain("Starte eine neue Aufgabe, um neu zu wählen.");
    expect(german).not.toMatch(/Stelle ihn wieder her|Pods-Menü/u);
  });

  it("explains the runtime capability refusal to Start in both languages", () => {
    const state = refused("start", "MCP_RUNTIME_UNSUPPORTED");
    expect(visibleAlert(state, en, false)).toContain(
      "This coding runtime cannot use configured MCP servers. Start again without an MCP server selection.",
    );
    expect(visibleAlert(state, de, false)).toContain(
      "Diese Coding-Laufzeit kann keine konfigurierten MCP-Server verwenden. Starte erneut ohne ausgewählte MCP-Server.",
    );
  });

  it.each(RESTORABLE)("keeps the Pods menu sentence for a Start refused as %s", (code) => {
    const english = visibleAlert(refused("start", code), en, false) ?? "";
    expect(english).not.toContain("this run started with");
    expect(english).toMatch(/Pods menu|Connectors/u);
  });
});

// #4698 review: a Retry with nothing to inherit points at a new task, in both languages.
describe("visibleAlert for an unreadable Retry predecessor", () => {
  it("points at a new task", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...createInitialCodingWorkbenchRuntimeState(),
      mutation: {
        status: "error",
        kind: "retry",
        requestId: "request-1",
        error: {
          code: "CODING_RUNTIME_RETRY_PREDECESSOR_UNREADABLE",
          message: "Runtime request was rejected.",
          retryable: false,
        },
      },
    };
    const en: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench("en", key, values);
    const de: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench("de", key, values);
    expect(visibleAlert(state, en, false)).toContain("Start a new task instead.");
    expect(visibleAlert(state, de, false)).toContain("Starte stattdessen eine neue Aufgabe.");
  });
});

describe("visibleAlert mutation failures (F-09a)", () => {
  // Values-aware echo translator: pins that the alert carries the machine facts (code,
  // correlation id) through the catalog placeholders without re-stating locale text.
  const tv: CodingWorkbenchTranslate = (key, values) =>
    values === undefined ? key : `${key} ${JSON.stringify(values)}`;

  function failedMutationState(
    correlationId?: string,
    code = "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
    modelRefusalReason?: CodingWorkbenchModelRefusalReason,
  ): CodingWorkbenchRuntimeState {
    return {
      ...createInitialCodingWorkbenchRuntimeState(),
      mutation: {
        status: "error",
        kind: "start",
        requestId: "request-1",
        error: {
          code,
          message: "Runtime request was rejected.",
          retryable: false,
          ...(correlationId === undefined ? {} : { correlationId }),
          ...(modelRefusalReason === undefined ? {} : { modelRefusalReason }),
        },
      },
    };
  }

  it.each([
    ["files-changed", "can't be sure", "nicht sicher weiß"],
    ["index-changed", "Git index", "Git-Index"],
    ["checkout-busy", "for example your commit or push", "zum Beispiel dein Commit oder Push"],
    ["nothing-left", "no longer applies", "passt nicht mehr"],
    ["not-possible", "can't undo", "nicht zurücknehmen"],
    [undefined, "changed in the meantime", "inzwischen geändert"],
  ] as const)("says why an undo was refused, calmly (%s)", (reason, en, de) => {
    const base = failedMutationState("undo-support-id", "CODING_RUNTIME_INVALID_INTENT");
    const state: CodingWorkbenchRuntimeState = {
      ...base,
      mutation: {
        ...base.mutation,
        kind: "revert",
        error: {
          code: "CODING_RUNTIME_INVALID_INTENT",
          message: "Runtime request was rejected.",
          retryable: false,
          ...(reason === undefined ? {} : { revertRefusalReason: reason }),
        },
      },
    } as CodingWorkbenchRuntimeState;
    const speak =
      (language: "en" | "de"): CodingWorkbenchTranslate =>
      (key, values) =>
        translateCodingWorkbench(language, key, values);
    const notice = visibleWorkbenchNotice(state, speak("en"), false);
    expect(notice?.message).toContain(en);
    // Never the sentence of a start that was refused before it ran.
    expect(notice?.message).not.toContain("before it ran");
    expect(notice?.tone).toBe("hint");
    expect(visibleWorkbenchNotice(state, speak("de"), false)?.message).toContain(de);
  });

  it("keeps the refused-start sentence for a start with the same code", () => {
    const state = failedMutationState("start-support-id", "CODING_RUNTIME_INVALID_INTENT");
    const notice = visibleWorkbenchNotice(
      state,
      (key, values) => translateCodingWorkbench("en", key, values),
      false,
    );
    expect(notice?.message).toContain("before it ran");
    expect(notice?.tone).toBe("warning");
  });

  it.each([
    ["session-read-unavailable", "SESSION_READ_UNAVAILABLE", "unavailable", "nicht verfügbar"],
    ["session-read-timeout", "SESSION_READ_TIMEOUT", "too long", "zu lange"],
    ["session-read-incomplete", "SESSION_READ_INCOMPLETE", "incomplete", "unvollständig"],
    ["session-read-invalid", "SESSION_READ_INVALID", "invalid", "ungültig"],
    ["session-read-oversized", "SESSION_READ_OVERSIZED", "too large", "zu groß"],
  ] as const)(
    "explains %s consistently in the timeline, run information and action alert",
    (failureCode, wireCode, english, german) => {
      const event = runtimeEvent({ kind: "status", state: "failed", failureCode });
      const state = failedMutationState(undefined, `CODING_RUNTIME_${wireCode}`);
      const oversized = failureCode === "session-read-oversized";
      for (const [locale, reason, session, next] of [
        ["en", english, "saved session", oversized ? "Start a new task" : "Try the task again"],
        [
          "de",
          german,
          "Sitzung",
          oversized ? "Starte eine neue Aufgabe" : "Starte die Aufgabe erneut",
        ],
      ] as const) {
        const translate: CodingWorkbenchTranslate = (key, values) =>
          translateCodingWorkbench(locale, key, values);
        const message = eventDetail(event, translate);
        expect(message).toContain(reason);
        expect(message).toContain(session);
        expect(message).not.toMatch(/workspace|Arbeitsbereich/u);
        expect(message).toContain(next);
        expect(message).not.toMatch(/session-read-|CODING_RUNTIME_|MCP|HTTP|OpenCode/u);
        expect(runFailureFact(failureCode, translate)).toBe(message);
        for (const kind of ["start", "retry"] as const) {
          const mutation = { ...state.mutation, kind };
          expect(visibleAlert({ ...state, mutation }, translate, false)).toBe(message);
        }
      }
    },
  );

  // U-39 (#4491): a branch changed outside Keiko in the same repository must not read as another
  // repository. Only the selection refusal changes, and only once a changed branch is known.
  it("names a branch changed outside Keiko for the selection refusal, and only for it", () => {
    const mismatch = failedMutationState(undefined, "CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH");
    expect(visibleAlert(mismatch, tv, false, null, null, "perf/green")).toBe(
      'codingWorkbench.alert.startRefusedBranchChanged {"branch":"perf/green","code":"CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH"}',
    );
    expect(visibleAlert(mismatch, tv, false, null, null, null)).toContain(
      "codingWorkbench.alert.startRefusedSelectionMismatch",
    );
    expect(visibleAlert(failedMutationState(), tv, false, null, null, "perf/green")).not.toContain(
      "BranchChanged",
    );
  });

  it("offers a model reread only for the paired gateway alert the operator sees", () => {
    const failure = failedMutationState();
    const source = { status: "error" as const, error: failure.mutation.error, value: null };
    const state = {
      ...createInitialCodingWorkbenchRuntimeState(),
      pairing: "paired" as const,
      source,
    };
    expect(alertRefreshTarget(state)).toBe("source");
    expect(alertRefreshTarget({ ...state, pairing: "unpaired" })).toBeUndefined();
    expect(alertRefreshTarget({ ...state, pairing: "failed" })).toBeUndefined();
    expect(
      alertRefreshTarget({ ...state, runtimePreference: "codex-subscription" }),
    ).toBeUndefined();
    expect(alertRefreshTarget({ ...state, mutation: failure.mutation })).toBeUndefined();
    expect(alertRefreshTarget({ ...state, profile: source })).toBeUndefined();
    const run = {
      ...createInitialCodingWorkbenchRuntimeState(),
      pairing: "paired" as const,
      run: source,
    };
    expect(alertRefreshTarget(run)).toBe("run");
    expect(alertRefreshTarget({ ...run, source })).toBe("source");
    expect(alertRefreshTarget({ ...run, pairing: "unpaired" })).toBeUndefined();
    expect(alertRefreshTarget({ ...run, mutation: failure.mutation })).toBeUndefined();
  });

  it("selects the visible mutation before a concurrent resource failure for reporting", () => {
    const state = failedMutationState("mutation-support-id");
    const resourceError = {
      code: "UNAVAILABLE",
      message: "redacted",
      retryable: true,
      correlationId: "resource-support-id",
    };
    const concurrent = {
      ...state,
      runtime: { ...state.runtime, status: "error" as const, error: resourceError },
    };
    expect(visibleWorkbenchNotice(concurrent, tv, false)?.failure).toBe(state.mutation.error);
    expect(
      visibleWorkbenchNotice(
        { ...concurrent, mutation: { ...state.mutation, error: null } },
        tv,
        false,
      )?.failure,
    ).toBe(resourceError);
    expect(
      visibleWorkbenchNotice(createInitialCodingWorkbenchRuntimeState(), tv, false),
    ).toBeNull();
  });

  it("names the machine error code for any failed mutation", () => {
    const alert = visibleAlert(failedMutationState(), tv, false);
    expect(alert).toContain("codingWorkbench.alert.actionFailedCode");
    expect(alert).toContain("CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED");
    expect(alert).not.toContain("codingWorkbench.alert.actionFailedSupportId");
  });

  // U-55: after a server restart the open tab's session repair is refused with the authority code
  // while the window is known to be unpaired. The pairing note already says so; a second red alert
  // naming a code the person cannot act on is noise. A paired window keeps the alert.
  it("shows no runtime-failure alert for the authority refusal of an unpaired window", () => {
    const unpaired = { ...failedMutationState("ui-correlation-9"), pairing: "unpaired" as const };
    expect(visibleAlert(unpaired, tv, false)).toBeNull();
    expect(visibleWorkbenchNotice(unpaired, tv, false)).toBeNull();
    const paired = { ...unpaired, pairing: "paired" as const };
    expect(visibleAlert(paired, tv, false)).toContain("CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED");
    expect(visibleWorkbenchNotice(paired, tv, false)?.failure).toBe(paired.mutation.error);
  });

  it("also keeps a refused read of an unpaired window out of the alerts", () => {
    const refused = {
      code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
      message: "Runtime request was rejected.",
      retryable: false,
    };
    const base = createInitialCodingWorkbenchRuntimeState();
    const state = { ...base, run: { status: "error" as const, value: null, error: refused } };
    expect(visibleAlert({ ...state, pairing: "paired" }, tv, false)).toContain("runRefreshFailed");
    expect(visibleAlert({ ...state, pairing: "unpaired" }, tv, false)).toBeNull();
  });

  it("keeps every other refusal visible while the window is unpaired", () => {
    const other = {
      ...failedMutationState(undefined, "CODING_RUNTIME_MODEL_UNAVAILABLE"),
      pairing: "unpaired" as const,
    };
    expect(visibleAlert(other, tv, false)).toContain("startRefusedModelUnavailable");
  });

  it("appends the correlation id as a copyable support id when the transport carried one", () => {
    const alert = visibleAlert(failedMutationState("ui-correlation-9"), tv, false);
    expect(alert).toContain("codingWorkbench.alert.actionFailedSupportId");
    expect(alert).toContain("ui-correlation-9");
  });

  // #3565 Observation 17: a refused start with a nameable cause gets the sentence that says what to
  // do; every other code keeps the generic alert.
  it.each([
    ["CODING_RUNTIME_MODEL_UNAVAILABLE", "codingWorkbench.alert.startRefusedModelUnavailable"],
    [
      "CODING_RUNTIME_WORKSPACE_UNQUALIFIED",
      "codingWorkbench.alert.startRefusedWorkspaceUnqualified",
    ],
    // #4068: a start the Windows broker cannot confine names the location or the drive to change.
    [
      "CODING_RUNTIME_WORKSPACE_LOCATION_UNSUPPORTED",
      "codingWorkbench.alert.startRefusedWorkspaceLocation",
    ],
    [
      "CODING_RUNTIME_WORKSPACE_VOLUME_UNSUPPORTED",
      "codingWorkbench.alert.startRefusedWorkspaceVolume",
    ],
    // A server that names no reason this page knows still says what to do.
    ["CODING_RUNTIME_UNPROTECTED_CHOICE_REQUIRED", "codingWorkbench.alert.startHeldUnprotected"],
    // #4491: the run failed before Keiko recorded its task, so the window has nothing to open.
    ["CODING_RUNTIME_TASK_HISTORY_FAILED", "codingWorkbench.alert.startFailedTaskHistory"],
    ["CODING_RUNTIME_RUNTIME_UNAVAILABLE", "codingWorkbench.alert.actionFailedCode"],
  ])("explains a refused start with code %s through %s", (code, key) => {
    const alert = visibleAlert(failedMutationState("ui-correlation-3", code), tv, false);
    expect(alert).toContain(key);
    expect(alert).toContain(code);
    expect(alert).toContain("ui-correlation-3");
  });

  it.each([
    ["runtime-slot-held", "cleanup", "Aufräumen"],
    ["action-finishing", "still finishing in this folder", "läuft in diesem Ordner noch aus"],
    ["run-executing", "still active", "noch aktiv"],
    ["run-starting", "starting", "startet"],
    ["undo-open", "Undo or Restore", "Vorgang"],
    ["task-held-elsewhere", "in use elsewhere", "anderweitig"],
    ["checkout-switching", "checkout switch", "Checkout-Wechsel"],
  ] as const)("names %s on Start and Retry in both languages", (slotHold, english, german) => {
    const code = "CODING_RUNTIME_ACTIVE_RUN_CONFLICT";
    const state = failedMutationState("support-1", code);
    const error = { code, slotHold, correlationId: "support-1", message: "raw", retryable: false };
    for (const kind of ["start", "retry"] as const) {
      const current = { ...state, mutation: { ...state.mutation, kind, error } };
      for (const [locale, text] of [
        ["en", english],
        ["de", german],
      ] as const) {
        const alert = visibleAlert(
          current,
          (key, values) => translateCodingWorkbench(locale, key, values),
          false,
        );
        expect(alert).toContain(text);
        expect(alert).toContain(code);
        expect(alert).toContain("support-1");
        expect(alert).not.toContain("raw");
      }
    }
  });

  // #4491: every other closed start-refusal code the server answers names its own cause and the
  // next step instead of "review the live state and retry".
  it.each([
    ["CODING_RUNTIME_ACTIVE_RUN_CONFLICT", "codingWorkbench.alert.startRefusedActiveRun"],
    ["CODING_RUNTIME_ISSUE_CONTEXT_UNAVAILABLE", "codingWorkbench.alert.startRefusedIssueContext"],
    ["CODING_RUNTIME_TASK_DRIFT", "codingWorkbench.alert.startRefusedDrift"],
    ["CODING_RUNTIME_WORKSPACE_DRIFT", "codingWorkbench.alert.startRefusedDrift"],
    ["CODING_RUNTIME_PROJECT_DRIFT", "codingWorkbench.alert.startRefusedDrift"],
    ["CODING_RUNTIME_BRANCH_DRIFT", "codingWorkbench.alert.startRefusedDrift"],
    ["CODING_RUNTIME_SCOPE_DRIFT", "codingWorkbench.alert.startRefusedDrift"],
    ["CODING_RUNTIME_BUDGET_DRIFT", "codingWorkbench.alert.startRefusedDrift"],
    ["CODING_RUNTIME_SOURCE_DRIFT", "codingWorkbench.alert.startRefusedDrift"],
    ["CODING_RUNTIME_AUTHORITY_EXPIRED", "codingWorkbench.alert.startRefusedAuthorityExpired"],
    ["CODING_RUNTIME_AUTHORITY_REPLAYED", "codingWorkbench.alert.startRefusedAuthorityReplayed"],
    [
      "CODING_RUNTIME_AUTHORITY_BUDGET_EXCEEDED",
      "codingWorkbench.alert.startRefusedAuthorityBudget",
    ],
    [
      "CODING_RUNTIME_APPROVAL_ACTIVATION_FAILED",
      "codingWorkbench.alert.startRefusedApprovalActivation",
    ],
    ["CODING_RUNTIME_REPLAY_CAP_EXHAUSTED", "codingWorkbench.alert.startRefusedReplayCap"],
    ["CODING_RUNTIME_EDITS_BLOCKED", "codingWorkbench.alert.startRefusedEditsBlocked"],
    [
      "CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH",
      "codingWorkbench.alert.startRefusedSelectionMismatch",
    ],
    [
      "CODING_RUNTIME_EXPECTED_WORKSPACE_MISSING",
      "codingWorkbench.alert.startRefusedExpectedWorkspaceMissing",
    ],
    [
      "CODING_RUNTIME_KNOWLEDGE_POD_UNAVAILABLE",
      "codingWorkbench.alert.startRefusedKnowledgePodUnavailable",
    ],
    ["CODING_RUNTIME_POD_RUNTIME_UNSUPPORTED", "codingWorkbench.alert.startRefusedPodRuntime"],
    ["CODING_RUNTIME_MCP_RUNTIME_UNSUPPORTED", "codingWorkbench.alert.startRefusedMcpRuntime"],
    ["CODING_RUNTIME_JIRA_POD_UNAVAILABLE", "codingWorkbench.alert.startRefusedJiraPodUnavailable"],
    [
      "CODING_RUNTIME_GITHUB_POD_UNAVAILABLE",
      "codingWorkbench.alert.startRefusedGitHubPodUnavailable",
    ],
    [
      "CODING_RUNTIME_MCP_SERVER_NAME_RESERVED",
      "codingWorkbench.alert.startRefusedMcpServerNameReserved",
    ],
    ["CODING_RUNTIME_INVALID_INTENT", "codingWorkbench.event.failure.invalid-intent"],
    [
      "CODING_RUNTIME_RUNTIME_SUPERVISOR_GRANTS_ACL",
      "codingWorkbench.event.failure.runtime-supervisor-grants-acl",
    ],
    [
      "CODING_RUNTIME_RUNTIME_SUPERVISOR_GRANTS_DIRECTORY",
      "codingWorkbench.event.failure.runtime-supervisor-grants-directory",
    ],
    [
      "CODING_RUNTIME_RUNTIME_SUPERVISOR_GRANTS_CAPABILITY",
      "codingWorkbench.event.failure.runtime-supervisor-grants-capability",
    ],
    [
      "CODING_RUNTIME_RUNTIME_SUPERVISOR_GATEWAY_CONNECT",
      "codingWorkbench.event.failure.runtime-supervisor-gateway-connect",
    ],
    [
      "CODING_RUNTIME_RUNTIME_SUPERVISOR_GATEWAY_ADMIT",
      "codingWorkbench.event.failure.runtime-supervisor-gateway-admit",
    ],
    [
      "CODING_RUNTIME_RUNTIME_SUPERVISOR_NO_DESKTOP",
      "codingWorkbench.event.failure.runtime-supervisor-no-desktop",
    ],
    [
      "CODING_RUNTIME_RUNTIME_SUPERVISOR_IMAGE_PATH",
      "codingWorkbench.event.failure.runtime-supervisor-image-path",
    ],
    [
      "CODING_RUNTIME_RUNTIME_SUPERVISOR_REFUSED",
      "codingWorkbench.event.failure.runtime-supervisor-refused",
    ],
    [
      "CODING_RUNTIME_RUNTIME_PATH_LOOKUP_DENIED",
      "codingWorkbench.event.failure.runtime-path-lookup-denied",
    ],
    ["CODING_RUNTIME_NATIVE_MEMORY_BOUND", "codingWorkbench.event.failure.native-memory-bound"],
    ["CODING_RUNTIME_NATIVE_PROCESS_BOUND", "codingWorkbench.event.failure.native-process-bound"],
    [
      "CODING_RUNTIME_NATIVE_RESOURCE_MONITOR_UNAVAILABLE",
      "codingWorkbench.event.failure.native-resource-monitor-unavailable",
    ],
  ])("explains a refused start with code %s through %s", (code, key) => {
    expect(visibleAlert(failedMutationState("ui-correlation-5", code), tv, false)).toContain(key);
  });

  // #4491: a mapped key is no dead end: in both languages it resolves to its own sentence, never the
  // generic fallback.
  it.each(["en", "de"] as const)(
    "resolves every refused-start code to its own %s text",
    (locale) => {
      const real: CodingWorkbenchTranslate = (key, values) =>
        translateCodingWorkbench(locale, key, values);
      const generic = real("codingWorkbench.alert.actionFailedCode", { code: "X" });
      const codes = [
        "ACTIVE_RUN_CONFLICT",
        "ISSUE_CONTEXT_UNAVAILABLE",
        "TASK_DRIFT",
        "AUTHORITY_EXPIRED",
        "AUTHORITY_REPLAYED",
        "AUTHORITY_BUDGET_EXCEEDED",
        "APPROVAL_ACTIVATION_FAILED",
        "REPLAY_CAP_EXHAUSTED",
        "EDITS_BLOCKED",
        "WORKSPACE_SELECTION_MISMATCH",
        "INVALID_INTENT",
        "RUNTIME_SUPERVISOR_GRANTS_ACL",
        "RUNTIME_SUPERVISOR_GRANTS_DIRECTORY",
        "RUNTIME_SUPERVISOR_GRANTS_CAPABILITY",
        "RUNTIME_SUPERVISOR_GATEWAY_CONNECT",
        "RUNTIME_SUPERVISOR_GATEWAY_ADMIT",
        "RUNTIME_SUPERVISOR_NO_DESKTOP",
        "RUNTIME_SUPERVISOR_IMAGE_PATH",
        "RUNTIME_SUPERVISOR_REFUSED",
        "RUNTIME_PATH_LOOKUP_DENIED",
      ].map((name) => `CODING_RUNTIME_${name}`);
      for (const code of codes) {
        const alert = visibleAlert(failedMutationState(undefined, code), real, false);
        expect(alert, code).not.toBe("");
        expect(alert, code).not.toBe(generic.replace("X", code));
        expect(alert, code).not.toContain("codingWorkbench.");
      }
    },
  );

  // #3603: a model refused because its window cannot hold a coding run's prompt, or because that
  // window is still being verified, says so instead of "the model is unavailable".
  it.each([
    ["model-context-window-insufficient", "codingWorkbench.alert.startRefusedModelWindow"],
    ["model-verification-pending", "codingWorkbench.alert.startRefusedModelVerificationPending"],
  ] as const)("explains a model refused with %s through %s", (reason, key) => {
    const alert = visibleAlert(
      failedMutationState("ui-correlation-4", "CODING_RUNTIME_MODEL_UNAVAILABLE", reason),
      tv,
      false,
    );
    expect(alert).toContain(key);
    expect(alert).not.toContain("codingWorkbench.alert.startRefusedModelUnavailable");
    expect(alert).toContain("CODING_RUNTIME_MODEL_UNAVAILABLE");
    expect(alert).toContain("ui-correlation-4");
  });
});

describe("app-session pairing truth (release-audit F-08/RG-12)", () => {
  function unpairedState(): CodingWorkbenchRuntimeState {
    return { ...createInitialCodingWorkbenchRuntimeState(), pairing: "unpaired" };
  }

  // ADR-0141: an unpaired window's run start is guaranteed to fail authority resolution, so the
  // narration must name pairing as the missing input instead of narrating full readiness.
  it("names the unpaired window in the readiness facts", () => {
    expect(readinessFacts(unpairedState(), t)).toContain("codingWorkbench.pairing.unpaired");
  });

  it("does not claim pairing truth while it is still unconfirmed", () => {
    expect(readinessFacts(createInitialCodingWorkbenchRuntimeState(), t)).not.toContain(
      "codingWorkbench.pairing.unpaired",
    );
  });

  it("keeps the unpaired window out of standing visible alerts", () => {
    expect(visibleAlert(unpairedState(), t, false)).toBeNull();
    expect(visibleAlert(createInitialCodingWorkbenchRuntimeState(), t, false)).toBeNull();
  });

  it("uses the composer blocker for a direct start attempt from an unpaired window", () => {
    expect(startBlockedReason(unpairedState(), t, false)).toBe(
      "codingWorkbench.composer.blocked.unpaired",
    );
  });

  // Review of #4923: a runtime the operator switched off read as "Keiko is still checking".
  it("names a runtime the operator switched off as the composer blocker", () => {
    const initial = createInitialCodingWorkbenchRuntimeState();
    const state = {
      ...initial,
      pairing: "paired",
      source: {
        status: "ready",
        error: null,
        value: {
          runtimePreference: initial.runtimePreference,
          available: true,
          verification: "verified",
        },
      },
      workspace: { status: "ready", error: null, value: { health: "healthy" } },
      runtime: {
        status: "ready",
        error: null,
        value: {
          requestedMode: initial.requestedMode,
          runtimeAvailable: false,
          runtimeUnavailableReason: "runtime-disabled",
        },
      },
    } as unknown as CodingWorkbenchRuntimeState;
    expect(startBlockedReason(state, t, true)).toBe("codingWorkbench.runtime.disabled");
  });

  it("names a model that is too small instead of a missing one", () => {
    const initial = createInitialCodingWorkbenchRuntimeState();
    const state = {
      ...initial,
      source: {
        status: "ready",
        error: null,
        value: { available: false, unavailableReason: "model-context-window-insufficient" },
      },
    } as unknown as CodingWorkbenchRuntimeState;
    const setup = { kind: "setup-needed", steps: ["choose-model"] } as Parameters<
      typeof startBlockedReason
    >[5];
    expect(startBlockedReason(state, t, true, null, null, setup)).toBe(
      "codingWorkbench.source.unavailableReason.model-context-window-insufficient",
    );
  });

  it("does not render a composer blocker once start is actually available", () => {
    expect(startBlockedReason({ ...unpairedState(), canStart: true }, t, false)).toBeNull();
  });

  it("keeps an actionable refresh failure ahead of the standing pairing condition", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...unpairedState(),
      runtime: {
        status: "error",
        value: null,
        error: { code: "RUNTIME_UNAVAILABLE", message: "redacted", retryable: true },
      },
    };
    expect(visibleAlert(state, t, false)).toBe("codingWorkbench.alert.runtimeRefreshFailed");
  });
});

// F-09a: the editor-changeset approve/deny used to discard its error in a bare `catch { return
// false }`, so the review could only say "could not confirm this decision" — no code to act on and
// no support id to report, on the one decision that blocks the run's file write.
describe("changesetDeliveryAlert (F-09a)", () => {
  const tv: CodingWorkbenchTranslate = (key, values) =>
    values === undefined ? key : `${key} ${JSON.stringify(values)}`;

  it("names the machine error code of an undelivered decision", () => {
    const alert = changesetDeliveryAlert({ code: "BRIDGE_LEASE_INACTIVE" }, tv);
    expect(alert).toContain("codingWorkbench.changesetReview.deliveryFailedCode");
    expect(alert).toContain("BRIDGE_LEASE_INACTIVE");
    expect(alert).not.toContain("codingWorkbench.alert.actionFailedSupportId");
  });

  it("appends the correlation id as a copyable support id when the transport carried one", () => {
    const alert = changesetDeliveryAlert(
      { code: "BRIDGE_LEASE_INACTIVE", correlationId: "ui-correlation-4" },
      tv,
    );
    expect(alert).toContain("codingWorkbench.alert.actionFailedSupportId");
    expect(alert).toContain("ui-correlation-4");
  });

  it("falls back to the code-free sentence rather than an empty alert", () => {
    expect(changesetDeliveryAlert(null, tv)).toBe("codingWorkbench.changesetReview.deliveryFailed");
  });
});

// 0.3.0 release audit: `activeRunState` gates the Stop and Takeover controls, the live-run dot,
// the mode auto-sync suppression, and — decisively — the headless editor-bridge lease. It excluded
// `paused`, so pausing a run hid both end controls the server still accepts and tore down the
// bridge session, leaving an already-pending changeset review undeliverable. The expectation is
// derived from the SERVER's own transition table, never restated here: a run is active exactly
// while the state machine still admits an operator-driven end.
describe("activeRunState", () => {
  it.each(CODING_WORKBENCH_RUNTIME_STATE_NAMES)(
    "treats %s as active exactly when the run can still be ended by the operator",
    (state) => {
      const endable =
        isLegalCodingWorkbenchRuntimeTransition(state, "taken-over") ||
        isLegalCodingWorkbenchRuntimeTransition(state, "cancelled");
      expect(activeRunState(state)).toBe(endable);
    },
  );

  it("treats an absent run state as inactive", () => {
    expect(activeRunState(undefined)).toBe(false);
  });
});

// #3873 review: `streaming` removes code highlighting and the Copy button from an answer, and the
// timeline derived it from `activeRunState`, so a finished answer lost both for as long as the run
// waited for the operator. `generatingRunState` is the narrower fact: the model may still produce
// text before its first turn, while it runs and while it is paused.
//
// Review thread 6pyds7 INVERTS this block's earlier pins on `paused` (they held that a paused run
// takes no further turn, so an answer shown then is finished). Pausing refuses NEW work only — an
// approval, a child tool mutation, a new model-call admission — and aborts nothing: the call the
// run had already admitted keeps streaming into its message, and the safe-activity feed keeps
// delivering it while the run reads `paused`. The inversion is deliberate; a future edit must not
// restore the old expectation without a server change that aborts the admitted call on pause.
describe("generatingRunState", () => {
  it.each(CODING_WORKBENCH_RUNTIME_STATE_NAMES)(
    "treats %s as generating only while the model may still produce text",
    (state) => {
      expect(generatingRunState(state)).toBe(
        state === "starting" || state === "ready" || state === "running" || state === "paused",
      );
    },
  );

  it("never counts a run as generating that is not active", () => {
    for (const state of CODING_WORKBENCH_RUNTIME_STATE_NAMES) {
      if (generatingRunState(state)) expect(activeRunState(state)).toBe(true);
    }
  });

  it("counts a paused run as generating: the call it had admitted keeps streaming", () => {
    expect(activeRunState("paused")).toBe(true);
    expect(generatingRunState("paused")).toBe(true);
  });

  it("does not count a run that waits for the operator or is stopping", () => {
    for (const state of ["awaiting-approval", "stopping"] as const) {
      expect(activeRunState(state)).toBe(true);
      expect(generatingRunState(state)).toBe(false);
    }
  });

  it("treats an absent run state as not generating", () => {
    expect(generatingRunState(undefined)).toBe(false);
  });
});

// The composer's `startBlockedReason` narrates why Start is not yet available. When no refresh
// failure and no standing condition apply, it falls through to `readinessStartBlocker`, which
// walks the four readiness resources in order (source → workspace → runtime → run) and returns
// the first blocked key it finds. Each branch of this chain is a live composer sentence, so keep
// coverage on the exact key the operator would read at that step.
describe("startBlockedReason readiness chain", () => {
  function pairedState(): CodingWorkbenchRuntimeState {
    return { ...createInitialCodingWorkbenchRuntimeState(), pairing: "paired" };
  }
  const readySource = ready({
    runtimePreference: "managed-gateway" as const,
    modelSource: "keiko-model-gateway" as const,
    runtimeSource: "keiko-sidecar" as const,
    available: true,
    verification: "verified" as const,
  });
  const readyWorkspace = ready({ health: "healthy" as const, switching: false } as never);
  const readyRuntime = ready({
    schemaVersion: "1" as const,
    requestedMode: "supervised-coding" as const,
    deploymentCeiling: "supervised-coding" as const,
    effectiveMode: "supervised-coding" as const,
    runtimeAvailable: true,
    runtimeEvidenceClass: "platform-qualified" as const,
  } as never);
  const readyRun = ready({
    schemaVersion: "1",
    state: "idle",
    revision: 1,
    updatedAt: AT,
    runId: "run-1",
  } as CodingWorkbenchRuntimeSnapshot);

  it("names the model source as the blocker while its resource has not settled", () => {
    expect(startBlockedReason(pairedState(), t, false)).toBe(
      "codingWorkbench.composer.blocked.modelSource",
    );
  });

  it("names the workspace as the blocker once the source resolved ready", () => {
    const state: CodingWorkbenchRuntimeState = { ...pairedState(), source: readySource };
    expect(startBlockedReason(state, t, false)).toBe("codingWorkbench.composer.blocked.workspace");
  });

  it("names the runtime as the blocker once source and workspace are ready", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...pairedState(),
      source: readySource,
      workspace: readyWorkspace,
    };
    expect(startBlockedReason(state, t, false)).toBe("codingWorkbench.composer.blocked.runtime");
  });

  it("names the run resource as the blocker once source, workspace and runtime are ready", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...pairedState(),
      requestedMode: "supervised-coding",
      source: readySource,
      workspace: readyWorkspace,
      runtime: readyRuntime,
    };
    expect(startBlockedReason(state, t, false)).toBe("codingWorkbench.composer.blocked.run");
  });

  // The final fallthrough is only reachable when every resource read as ready but the composer
  // still refuses to start — a state the reducer would not normally leave standing, but the
  // sentence is the operator's escape hatch and must remain a real, translated string.
  it("falls through to the generic not-ready sentence once every resource read as ready", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...pairedState(),
      requestedMode: "supervised-coding",
      selectedModelId: "model-1",
      source: readySource,
      workspace: readyWorkspace,
      runtime: readyRuntime,
      run: readyRun,
    };
    expect(startBlockedReason(state, t, false)).toBe("codingWorkbench.composer.blocked.notReady");
  });

  // #4630: after a long idle period a model's tool-calling proof lapses and nothing is selected.
  // Every resource then reads ready, yet Start stays withheld; the composer must say why.
  it("names the missing model selection once every resource read as ready", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...pairedState(),
      requestedMode: "supervised-coding",
      selectedModelId: null,
      source: readySource,
      workspace: readyWorkspace,
      runtime: readyRuntime,
      run: readyRun,
    };
    expect(startBlockedReason(state, t, false)).toBe(
      "codingWorkbench.composer.blocked.modelSelection",
    );
  });

  function readyState(
    overrides: Partial<CodingWorkbenchRuntimeState> = {},
  ): CodingWorkbenchRuntimeState {
    return {
      ...pairedState(),
      requestedMode: "supervised-coding",
      selectedModelId: "model-1",
      source: readySource,
      workspace: readyWorkspace,
      runtime: readyRuntime,
      run: readyRun,
      ...overrides,
    };
  }

  // #4630: each settled condition that withholds Start names itself. "Still checking" is said only
  // while something is checked, and the generic sentence points at information that is not there.
  it.each([
    ["starting", "codingWorkbench.composer.blocked.runActive"],
    ["ready", "codingWorkbench.composer.blocked.runActive"],
    ["running", "codingWorkbench.composer.blocked.runActive"],
    ["paused", "codingWorkbench.composer.blocked.runActive"],
    ["awaiting-approval", "codingWorkbench.composer.blocked.runDecision"],
  ] as const)("names a run that is %s as the blocker", (runState, key) => {
    const run = ready({ ...readyRun.value, state: runState } as CodingWorkbenchRuntimeSnapshot);
    expect(startBlockedReason(readyState({ run }), t, false)).toBe(key);
  });

  it("names a gateway whose last check failed instead of a check that is not running", () => {
    const source = ready({ ...readySource.value, verification: "failed" as const } as never);
    expect(startBlockedReason(readyState({ source }), t, false)).toBe(
      "codingWorkbench.composer.blocked.modelSourceUnreachable",
    );
  });

  it.each(["degraded", "drifted", "locked-out", "missing", "unknown"] as const)(
    "names a workspace that is %s instead of a check that is not running",
    (health) => {
      const workspace = ready({ health, switching: false } as never);
      expect(startBlockedReason(readyState({ workspace }), t, false)).toBe(
        "codingWorkbench.composer.blocked.workspaceUnhealthy",
      );
    },
  );

  // A read that ended in a failure checks nothing any more, whichever failure status it carries.
  it.each([
    ["source", "modelSourceRefreshFailed", "source-read-failed"],
    ["workspace", "workspaceRefreshFailed", "workspace-read-failed"],
    ["runtime", "runtimeRefreshFailed", "runtime-read-failed"],
    ["run", "runRefreshFailed", "run-read-failed"],
  ] as const)(
    "says that the %s read failed instead of still checking",
    (resource, key, blocker) => {
      for (const status of ["error", "unavailable"] as const) {
        const state = readyState({ [resource]: { status, value: null, error: null } });
        expect(startBlockedReason(state, t, false)).toBe(`codingWorkbench.alert.${key}`);
        expect(codingWorkbenchStartBlocker(state)).toBe(blocker);
      }
    },
  );

  // The window hides a run that belongs to no task on screen. Start is decided against that run,
  // so the reason is read from it too and not from the empty place it leaves.
  it.each([
    ["idle", null, "composer.blocked.modelSelection"],
    ["succeeded", null, "composer.blocked.modelSelection"],
    ["running", "model-1", "composer.blocked.runActive"],
  ] as const)("reads the reason from a hidden run that is %s", (runState, selectedModelId, key) => {
    const hiddenRun = { ...readyRun.value, state: runState } as CodingWorkbenchRuntimeSnapshot;
    const state = readyState({
      selectedModelId,
      run: { status: "ready", value: null, error: null },
      hiddenRun,
    });
    expect(startBlockedReason(state, t, false)).toBe(`codingWorkbench.${key}`);
  });

  it("names the missing folder once the workspaces were read and none is bound", () => {
    const workspace = { status: "empty", value: null, error: null } as const;
    expect(startBlockedReason(readyState({ workspace }), t, false)).toBe(
      "codingWorkbench.composer.blocked.workspaceUnbound",
    );
  });

  // #4630: Start and its reason come from one rule. Every combination that withholds Start names a
  // condition; the generic sentence ("check the Workbench information above") is never the answer.
  it("never withholds Start behind the generic sentence, over every readiness combination", () => {
    const pick = <K extends keyof CodingWorkbenchRuntimeState>(
      key: K,
      values: readonly CodingWorkbenchRuntimeState[K][],
    ): readonly Partial<CodingWorkbenchRuntimeState>[] =>
      values.map((value) => ({ [key]: value }) as Partial<CodingWorkbenchRuntimeState>);
    const idle = { status: "idle", value: null, error: null } as const;
    const empty = { status: "empty", value: null, error: null } as const;
    const runs = [
      "idle",
      "running",
      "awaiting-approval",
      "stopping",
      "recovery-required",
      "failed",
    ];
    const axes: readonly (readonly Partial<CodingWorkbenchRuntimeState>[])[] = [
      pick("pairing", ["paired", "unpaired", "unknown"]),
      pick("selectedModelId", ["model-1", null]),
      pick("source", [
        readySource,
        idle,
        ready({ ...readySource.value, verification: "failed" } as never),
        ready({ ...readySource.value, available: false } as never),
        ready({
          ...readySource.value,
          available: false,
          unavailableReason: "tool-calling-unverified",
        } as never),
      ]),
      pick("workspace", [
        readyWorkspace,
        idle,
        empty,
        ready({ health: "drifted", switching: false } as never),
        ready({ health: "healthy", switching: false, runHold: "retained-undo" } as never),
      ]),
      pick("runtime", [
        readyRuntime,
        idle,
        ready({ ...(readyRuntime.value as unknown as object), runtimeAvailable: false } as never),
        ready({
          ...(readyRuntime.value as unknown as object),
          requestedMode: "governed-assist",
        } as never),
      ]),
      pick(
        "run",
        runs.map((state) => ready({ ...readyRun.value, state } as CodingWorkbenchRuntimeSnapshot)),
      ),
    ];
    const states = axes.reduce<readonly CodingWorkbenchRuntimeState[]>(
      (all, axis) => all.flatMap((state) => axis.map((part) => ({ ...state, ...part }))),
      [readyState()],
    );
    const startable = states.filter((state) => codingWorkbenchStartBlocker(state) === null);
    expect(states).toHaveLength(3 * 2 * 5 * 5 * 4 * 6);
    // Only the idle and the ended runs of the one combination that is ready throughout.
    expect(startable.map((state) => state.run.value?.state)).toEqual([
      "idle",
      "recovery-required",
      "failed",
    ]);
    const generic = states.filter(
      (state) =>
        codingWorkbenchStartBlocker(state) !== null &&
        [true, false].some(
          (setupVisible) =>
            startBlockedReason(state, t, setupVisible) ===
            "codingWorkbench.composer.blocked.notReady",
        ),
    );
    expect(generic).toEqual([]);
  });

  // `pairing: "unknown"` is the boot-time default; it must return the "pairing" sentence, not the
  // "unpaired" one — the two differ semantically and are wired to different remedies (retry the
  // workspaces read vs. re-pair the window).
  it("reports the pairing sentence while the workspaces read has not confirmed", () => {
    expect(startBlockedReason(createInitialCodingWorkbenchRuntimeState(), t, false)).toBe(
      "codingWorkbench.composer.blocked.pairing",
    );
  });
});

/**
 * F-01 PIN, EXTENDED TO THE EVALUATION LANE (ADR-0163 D9). "Runtime ready." spoken over an
 * unverified evaluation runtime is the same false green in the assistive-technology channel that
 * the header pill's plain "Ready to start" is on screen. The evaluation sentence SUBSTITUTES the
 * generic one; it never rides alongside it.
 */
describe("readinessFacts runtime assurance", () => {
  function runtimeState(
    runtimeAvailable: boolean,
    runtimeEvidenceClass?: "platform-qualified" | "functional-not-platform-qualified",
  ): CodingWorkbenchRuntimeState {
    return {
      ...createInitialCodingWorkbenchRuntimeState(),
      runtime: ready({
        schemaVersion: "1",
        requestedMode: "governed-assist",
        deploymentCeiling: "governed-assist",
        effectiveMode: "governed-assist",
        runtimeAvailable,
        ...(runtimeEvidenceClass === undefined ? {} : { runtimeEvidenceClass }),
        ...(runtimeAvailable ? {} : { runtimeUnavailableReason: "runtime-unqualified" }),
      } as never),
    };
  }

  it("announces the evaluation runtime instead of a plain ready runtime", () => {
    const announcement = readinessFacts(runtimeState(true, "functional-not-platform-qualified"), t);
    expect(announcement).toContain("codingWorkbench.announcement.runtime.evaluation");
    expect(announcement).not.toContain("codingWorkbench.announcement.runtime.ready");
  });

  it("keeps announcing a platform-qualified runtime as ready", () => {
    const announcement = readinessFacts(runtimeState(true, "platform-qualified"), t);
    expect(announcement).toContain("codingWorkbench.announcement.runtime.ready");
    expect(announcement).not.toContain("codingWorkbench.announcement.runtime.evaluation");
  });

  it("never claims the evaluation posture over an unavailable runtime", () => {
    const announcement = readinessFacts(
      runtimeState(false, "functional-not-platform-qualified"),
      t,
    );
    expect(announcement).toContain("codingWorkbench.announcement.runtime.unavailable");
    expect(announcement).not.toContain("codingWorkbench.announcement.runtime.evaluation");
  });

  // An evaluation runtime is a standing fact, not a blocking or recoverable condition, so it must
  // not take the single role="alert" slot away from a real refresh failure.
  it("raises no alert for an evaluation runtime", () => {
    expect(
      visibleAlert(runtimeState(true, "functional-not-platform-qualified"), t, false),
    ).toBeNull();
  });
});

describe("runtimeUnavailableMessageKey", () => {
  // FU-1224-06.5: a Linux npm installation reports this reason, and no runtime package exists for
  // it. The sentence names where the Workbench runs before it advises any installation.
  it.each([
    ["en", "The Coding Workbench runs on Windows (x64) and macOS"],
    ["de", "Die Coding Workbench läuft unter Windows (x64) und macOS"],
  ] as const)("says where the Workbench runs when no runtime fits (%s)", (locale, sentence) => {
    const message = translateCodingWorkbench(locale, "codingWorkbench.runtime.platformUnqualified");

    expect(message).toContain(sentence);
  });

  it("keeps broker and installation causes distinct from an unknown prerequisite", () => {
    expect(runtimeUnavailableMessageKey("gateway-service-unqualified")).toBe(
      "codingWorkbench.gatewayService.unqualified",
    );
    expect(runtimeUnavailableMessageKey("gateway-service-stopped")).toBeUndefined();
    expect(runtimeUnavailableMessageKey("constructor")).toBeUndefined();
    expect(runtimeUnavailableMessageKey("install-volume-not-local")).toBe(
      "codingWorkbench.installVolume.notLocal",
    );
    expect(runtimeUnavailableMessageKey("install-volume-unverified")).toBe(
      "codingWorkbench.installVolume.unverified",
    );
    expect(runtimeUnavailableMessageKey("runtime-outdated")).toBe(
      "codingWorkbench.runtime.outdated",
    );
    // #4404, #4410: an npm installation without this computer's runtime package is named as such,
    // never with the generic install-the-runtime advice that sent a Windows person in circles.
    expect(runtimeUnavailableMessageKey("npm-runtime-package-missing")).toBe(
      "codingWorkbench.runtime.npmRuntimePackageMissing",
    );
    expect(runtimeUnavailableMessageKey("npm-runtime-package-missing")).not.toBe(
      "codingWorkbench.runtime.platformUnqualified",
    );
    // Walk of 1.5.3: an npm folder package declares itself managed outside the app, exists for
    // workplaces where nothing may be installed, and has its own sentence (no installer).
    expect(runtimeUnavailableMessageKey("managed-runtime-package-missing")).toBe(
      "codingWorkbench.runtime.managedRuntimePackageMissing",
    );
    // The same for a managed installation whose bundled runtime did not verify: no in-app update
    // and no installer, so not the desktop installation's sentence.
    expect(runtimeUnavailableMessageKey("managed-runtime-unverified")).toBe(
      "codingWorkbench.runtime.managedRuntimeUnverified",
    );
    expect(runtimeUnavailableMessageKey("runtime-unqualified")).toBeUndefined();
    expect(runtimeUnavailableMessageKey("constructor")).toBeUndefined();
    expect(runtimeUnavailableMessageKey(undefined)).toBeUndefined();
  });

  it.each(
    CODING_WORKBENCH_RUNTIME_UNAVAILABLE_REASONS.filter(
      (reason) => reason !== "runtime-unqualified",
    ),
  )(
    "preserves the server's concrete prerequisite instead of guessing a package repair: %s",
    (reason) => expect(runtimeUnavailableMessageKey(reason)).toBeDefined(),
  );
});

// #4491, amended by the 2026-11-28 owner decision: the verification-not-evidenced card names the gap
// the settlement carries and never offers the error report or a check button; every other failed run
// keeps the report.
describe("verification gap on a failed run", () => {
  const failed = (extra: Record<string, unknown>): CodingWorkbenchRuntimeSseEvent =>
    runtimeEvent({ kind: "status", state: "failed", ...extra, eventKind: undefined });

  it.each([
    ["no-check-run", "codingWorkbench.event.failure.verificationGap.no-check-run"],
    ["check-failed", "codingWorkbench.event.failure.verificationGap.check-failed"],
    ["check-not-started", "codingWorkbench.event.failure.verificationGap.check-not-started"],
    ["budget-exhausted", "codingWorkbench.event.failure.verificationGap.budget-exhausted"],
  ])("names the gap %s with its own sentence", (verificationGap, key) => {
    expect(
      eventDetail(failed({ failureCode: "verification-not-evidenced", verificationGap }), t),
    ).toBe(key);
  });

  it("keeps the generic sentence for a settlement that recorded no gap", () => {
    expect(eventDetail(failed({ failureCode: "verification-not-evidenced" }), t)).toBe(
      "codingWorkbench.event.failure.verification-not-evidenced",
    );
  });

  it("offers no error report exactly on verification-not-evidenced", () => {
    const gap = failed({
      failureCode: "verification-not-evidenced",
      verificationGap: "check-failed",
    });
    expect(eventOffersErrorReport(gap)).toBe(false);
    const other = failed({ failureCode: "runtime-failed" });
    expect(eventOffersErrorReport(other)).toBe(true);
  });
});

describe("the items of a project a run takes nothing from", () => {
  it.each([
    [
      "en",
      "Not offered in this run. Agents: reviewer, helper. Commands: ship. Skills: demo.",
      "You can include the instructions you need in the task.",
    ],
    [
      "de",
      "In diesem Lauf nicht angeboten. Agenten: reviewer, helper. Befehle: ship. Skills: demo.",
      "Du kannst benötigte Anweisungen direkt in die Aufgabe schreiben.",
    ],
  ] as const)("names them all and gives the next step in %s", (language, ...expected) => {
    const detail = eventDetail(
      runtimeEvent({
        eventKind: "native-project-agents-refused",
        refusedProjectAgents: [
          { name: "reviewer", reason: "unsupported" },
          { name: "demo", reason: "unsupported", kind: "skill" },
          { name: "ship", reason: "unsupported", kind: "command" },
          { name: "helper", reason: "unsupported" },
        ],
      }),
      (key, values) => translateCodingWorkbench(language, key, values),
    );
    for (const part of expected) expect(detail).toContain(part);
  });
});

describe("a project agent the run does not offer", () => {
  const fact = runtimeEvent({
    eventKind: "native-project-agents-refused",
    refusedProjectAgents: [
      { name: "guarded", reason: "restriction" },
      { name: "build", reason: "reserved-name" },
      { name: "odd", reason: "unreadable" },
    ],
  });

  it.each([
    ["en", "Not offered in this run: guarded.", "remove those settings", "another name"],
    ["de", "In diesem Lauf nicht angeboten: guarded.", "Entferne diese", "anderen Namen"],
  ] as const)("names it, why and the next step in %s", (language, ...expected) => {
    const translate: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench(language, key, values);
    const detail = eventDetail(fact, translate);
    for (const part of expected) expect(detail).toContain(part);
    expect(detail).toContain("odd");
  });
});

// U-53: the person is told by name which agent runs on another model than it asks for, and with a
// count how many settings name an agent the run does not have.
describe("a refused repository agent model fact (U-53)", () => {
  const fact = (count: number): CodingWorkbenchRuntimeSseEvent =>
    runtimeEvent({
      eventKind: "native-agent-models-refused",
      refusedAgentModelCount: count,
      replacedAgentModels: [{ agent: "reviewer", wanted: "lab/gone", used: "gemma-large" }],
    });

  it.each([
    ["en", 0, "reviewer (asks for lab/gone, runs on gemma-large)"],
    ["en", 1, "1 agent model setting in the configuration was not used"],
    ["en", 2, "2 agent model settings in the configuration were not used"],
    ["de", 0, "reviewer (gewünscht: lab/gone, benutzt: gemma-large)"],
    ["de", 1, "1 Agenten-Modelleinstellung in der Konfiguration wurde nicht verwendet"],
    ["de", 2, "2 Agenten-Modelleinstellungen in der Konfiguration wurden nicht verwendet"],
  ] as const)("says in %s what was not used (%i)", (language, count, text) => {
    const translate: CodingWorkbenchTranslate = (key, values) =>
      translateCodingWorkbench(language, key, values);
    const detail = eventDetail(fact(count), translate);
    expect(detail).toContain(text);
    expect(detail).toContain("lab/gone");
    if (count === 0) expect(detail).not.toMatch(/setting|einstellung /u);
    expect(eventTitle(fact(count), translate)).not.toContain("codingWorkbench.");
  });

  // The count carries no name: an agent name that fails the name check and an agent the run does not
  // have are both possible, so the sentence must not claim one of them (#4573 thread).
  it.each([
    ["en", "name is invalid, or", "this run does not have the agent"],
    ["de", "Agentenname ungültig, oder", "gibt den Agenten in diesem Lauf nicht"],
  ] as const)(
    "names both causes of an unused setting in %s",
    (language, nameCause, absentCause) => {
      const translate: CodingWorkbenchTranslate = (key, values) =>
        translateCodingWorkbench(language, key, values);
      for (const count of [1, 3]) {
        expect(eventDetail(fact(count), translate)).toContain(nameCause);
        expect(eventDetail(fact(count), translate)).toContain(absentCause);
      }
    },
  );
});

// #4848: while the model still needs setting up, nothing is reported as broken. The alert, the start
// blocker and the status sentence leave the step to the setup hint; a runtime reason with its own
// remedy, and every real failure, still speak.
describe("a model that still needs setting up (#4848)", () => {
  const ACTIVATE: SetupCondition = { kind: "setup-needed", steps: ["activate-model"] };
  const REPOSITORY_ONLY: SetupCondition = { kind: "setup-needed", steps: ["choose-repository"] };
  function firstStart(
    runtimeReason: CodingWorkbenchRuntimeUnavailableReason,
  ): CodingWorkbenchRuntimeState {
    return {
      ...createInitialCodingWorkbenchRuntimeState("governed-assist", "managed-gateway"),
      canStart: false,
      source: {
        status: "ready",
        error: null,
        value: {
          runtimePreference: "managed-gateway",
          modelSource: "keiko-model-gateway",
          runtimeSource: "keiko-sidecar",
          available: false,
          unavailableReason: "no-tool-calling",
          verification: "unverified",
        },
      },
      runtime: {
        status: "ready",
        error: null,
        value: {
          schemaVersion: "1",
          requestedMode: "governed-assist",
          deploymentCeiling: "supervised-coding",
          effectiveMode: "governed-assist",
          runtimeAvailable: false,
          selectableAgents: ["build"],
          runtimeUnavailableReason: runtimeReason,
        },
      },
    } satisfies CodingWorkbenchRuntimeState;
  }

  it("names an unqualified runtime when the source already verifies the model", () => {
    const state: CodingWorkbenchRuntimeState = {
      ...firstStart("runtime-unqualified"),
      source: ready({
        runtimePreference: "managed-gateway" as const,
        modelSource: "keiko-model-gateway" as const,
        runtimeSource: "keiko-sidecar" as const,
        available: true,
        verification: "verified" as const,
      }),
    };
    expect(visibleAlert(state, t, false, null, null, null, ACTIVATE)).toBe(
      "codingWorkbench.alert.runtimeUnqualified",
    );
    expect(readinessAttentionFacts(state, t, "activate-model")).toContain(
      "codingWorkbench.announcement.runtime.unavailable",
    );
  });

  it("raises no alert and blocks Start with the setup step's own sentence", () => {
    const state = firstStart("runtime-unqualified");
    expect(visibleAlert(state, t, false, null, null, null, ACTIVATE)).toBeNull();
    expect(startBlockedReason(state, t, false, null, null, ACTIVATE)).toBe(
      "codingWorkbench.setupHint.activate-model.body",
    );
  });

  it("keeps the source's reason as the alert without a model setup step", () => {
    const state = firstStart("runtime-unqualified");
    expect(visibleAlert(state, t, false, null, null, null, null)).toBe(
      "codingWorkbench.source.unavailableReason.no-tool-calling",
    );
    expect(visibleAlert(state, t, false, null, null, null, REPOSITORY_ONLY)).toBe(
      "codingWorkbench.source.unavailableReason.no-tool-calling",
    );
  });

  it("drops the unavailable source and a reasonless runtime from the status sentence", () => {
    const state = firstStart("runtime-unqualified");
    expect(readinessAttentionFacts(state, t, "activate-model")).toBe("");
    expect(readinessAttentionFacts(state, t)).toContain(
      "codingWorkbench.announcement.modelSource.unavailable",
    );
    expect(readinessAttentionFacts(state, t)).toContain(
      "codingWorkbench.announcement.runtime.unavailable",
    );
    // The collapsed readiness details keep every technical fact.
    expect(readinessFacts(state, t)).toContain("codingWorkbench.announcement.runtime.unavailable");
  });

  it("still states a runtime reason that has its own remedy", () => {
    const state = firstStart("payload-missing");
    expect(readinessAttentionFacts(state, t, "activate-model")).toBe(
      "codingWorkbench.announcement.runtime.unavailable",
    );
    expect(visibleAlert(state, t, false, null, null, null, ACTIVATE)).toBe(
      "codingWorkbench.runtime.payloadMissing",
    );
  });
});
