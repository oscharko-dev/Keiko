import { act, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStateName,
} from "@oscharko-dev/keiko-contracts";
import {
  codingWorkbenchRuntimeReducer,
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import {
  CodingWorkbenchRunAnnouncement,
  CodingWorkbenchRunStatus,
} from "./CodingWorkbenchRunStatus";
import { runStateFact } from "./codingWorkbenchLabels";

const STARTED = "2026-10-06T10:00:00.000Z";
const NOW = "2026-10-06T10:02:14.000Z";
const AXE_OPTIONS = { rules: { region: { enabled: false } } } as const;

function snapshot(
  state: CodingWorkbenchRuntimeStateName,
  overrides: Partial<CodingWorkbenchRuntimeSnapshot> = {},
): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    state,
    revision: 4,
    updatedAt: NOW,
    runId: "run-1",
    ...overrides,
  } as CodingWorkbenchRuntimeSnapshot;
}

function status(
  sequence: number,
  state: CodingWorkbenchRuntimeStateName,
  occurredAt: string,
): CodingWorkbenchRuntimeSseEvent {
  return {
    schemaVersion: "1",
    cursor: `run-1:${String(sequence)}`,
    sequence,
    occurredAt,
    kind: "status",
    runId: "run-1",
    state,
    revision: sequence + 1,
  };
}

function runState(
  run: CodingWorkbenchRuntimeSnapshot,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
): CodingWorkbenchRuntimeState {
  return {
    ...createInitialCodingWorkbenchRuntimeState(),
    source: {
      status: "ready",
      value: {
        runtimePreference: "managed-gateway",
        modelSource: "keiko-model-gateway",
        runtimeSource: "keiko-sidecar",
        available: true,
        verification: "verified",
      },
      error: null,
    },
    workspace: {
      status: "ready",
      value: {
        workspaceId: "workspace-1",
        taskId: "task-1",
        taskBranch: "issue/3873",
        health: "healthy",
        switching: false,
      },
      error: null,
    },
    runtime: {
      status: "ready",
      value: {
        schemaVersion: "1",
        requestedMode: "supervised-coding",
        deploymentCeiling: "autonomous-delivery",
        effectiveMode: "supervised-coding",
        runtimeAvailable: true,
        runtimeEvidenceClass: "functional-not-platform-qualified",
      },
      error: null,
    } as CodingWorkbenchRuntimeState["runtime"],
    run: { status: "ready", value: run, error: null },
    events,
  };
}

const RUNNING = runState(snapshot("running"), [
  status(0, "starting", STARTED),
  status(1, "running", STARTED),
]);

describe("settled verification in the live announcement", () => {
  const denied = {
    verifierId: "test",
    status: "failed",
    passedCount: 0,
    failedCount: 1,
    deniedCount: 1,
    notRunCount: 1,
    skippedCount: 0,
    durationMs: 120,
  } as const;
  const result = {
    schemaVersion: "1",
    cursor: "run-1:2",
    sequence: 2,
    occurredAt: NOW,
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 3,
    eventKind: "verification-summarized",
    verificationSummary: denied,
  } as const satisfies CodingWorkbenchRuntimeSseEvent;

  it.each(["eviction", "interrupted", "reset"])(
    "uses a current status after %s instead of stale events",
    (gap) => {
      const previous = {
        ...result,
        verificationSummary: {
          verifierId: "test",
          status: "passed",
          passedCount: 1,
          failedCount: 0,
          skippedCount: 0,
          durationMs: 12,
        },
      } as const;
      let state = runState(snapshot("running"), [previous]);
      if (gap === "eviction") {
        state = codingWorkbenchRuntimeReducer(state, {
          kind: "events-received",
          events: Array.from({ length: 501 }, (_, i) => status(i + 3, "running", NOW)),
        });
        expect(state.events).toHaveLength(500);
      } else {
        state = codingWorkbenchRuntimeReducer(state, {
          kind: gap === "reset" ? "events-reset" : "stream-reconnecting",
        });
      }
      const settled = snapshot("succeeded", { revision: 600, latestChecks: [denied] });
      const current = codingWorkbenchRuntimeReducer(state, { kind: "run-set", snapshot: settled });
      render(<CodingWorkbenchRunStatus state={current} phase={null} researchGrant={null} />);
      const line = screen.getByTestId("coding-runtime-announcement");
      expect(line).toHaveTextContent("Run finished. Tests: Not run");
      expect(line).not.toHaveTextContent(/Succeeded|Passed/u);
    },
  );

  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  it.each([
    ["en", "Run finished. Tests: Not run"],
    ["de", "Lauf beendet. Tests: Nicht gelaufen"],
  ] as const)("names a blocked check beside the finished run in %s", async (locale, expected) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const state = runState(snapshot("succeeded", { latestChecks: [denied] }), [
      result,
      status(3, "succeeded", NOW),
    ]);
    const { container } = render(
      <I18nProvider>
        <CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />
      </I18nProvider>,
    );
    const line = screen.getByTestId("coding-runtime-announcement");
    expect(line).toHaveTextContent(expected);
    expect(line).not.toHaveTextContent(/Succeeded|Erfolgreich/u);
    expect(line).toHaveAttribute("aria-live", "polite");
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });

  it("says that a script of the check changed during the run", () => {
    const changed = {
      verifierId: "test",
      status: "passed",
      passedCount: 1,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 40,
      scriptChanged: true,
    } as const;
    const state = runState(snapshot("succeeded", { latestChecks: [changed] }), []);
    render(<CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />);
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
      "Run finished. Tests: Passed (script definition differed from run start)",
    );
  });

  it("keeps the latest result per check in this run and clears it on a new start", () => {
    const events: CodingWorkbenchRuntimeSseEvent[] = [
      result,
      {
        ...result,
        sequence: 3,
        cursor: "run-1:3",
        verificationSummary: { ...denied, verifierId: "lint" },
      },
      {
        ...result,
        sequence: 4,
        cursor: "run-1:4",
        verificationSummary: {
          verifierId: "test",
          status: "passed",
          failedCount: 0,
          passedCount: 1,
          skippedCount: 0,
          durationMs: 40,
        },
      },
      { ...result, sequence: 5, runId: "other", cursor: "other:5" },
    ];
    const state = runState(
      snapshot("succeeded", {
        latestChecks: [
          {
            verifierId: "test",
            status: "passed",
            failedCount: 0,
            passedCount: 1,
            skippedCount: 0,
            durationMs: 40,
          },
          { ...denied, verifierId: "lint" },
        ],
      }),
      events,
    );
    const view = render(
      <CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />,
    );
    const line = screen.getByTestId("coding-runtime-announcement");
    expect(line).toHaveTextContent("Tests: Passed");
    expect(line).toHaveTextContent("Lint: Not run");
    expect(line).not.toHaveTextContent("Tests: Not run");
    const mutation = { status: "pending", kind: "start", requestId: "next", error: null } as const;
    view.rerender(
      <CodingWorkbenchRunStatus
        state={{ ...state, mutation }}
        researchGrant={null}
        phase={null}
        starting
      />,
    );
    expect(line).not.toHaveTextContent(/Tests|Lint/u);
    expect(runStateFact({ ...state, mutation }, (key) => key)).toBe(
      "codingWorkbench.runState.starting",
    );
  });

  it("reports neutral completion if the server no longer has the check history", () => {
    const state = runState(snapshot("succeeded"), [result]);
    render(<CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />);
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(/^Run finished$/u);
  });

  it("never announces passed checks when zero steps passed", () => {
    const summary = {
      verifierId: "test",
      status: "passed",
      passedCount: 0,
      failedCount: 0,
      skippedCount: 1,
      durationMs: 0,
    } as const;
    const state = runState(snapshot("succeeded", { latestChecks: [summary] }), [
      { ...result, verificationSummary: summary },
    ]);
    render(<CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />);
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent("Tests: Not run");
  });

  it.each([
    [0, 0, "Failed"],
    [0, 1, "Incomplete"],
    [1, 1, "Not run"],
  ])(
    "separates denials (%i) from other unfinished checks (%i)",
    (deniedCount, notRunCount, label) => {
      const verificationSummary = { ...denied, deniedCount, notRunCount };
      const state = runState(snapshot("succeeded", { latestChecks: [verificationSummary] }), [
        { ...result, verificationSummary },
      ]);
      render(<CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />);
      expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
        `Tests: ${label}`,
      );
    },
  );
});

describe("CodingWorkbenchRunStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("announces why Start is waiting and removes the reason when startup resumes", () => {
    const queued = runState(snapshot("starting", { startupMemoryWait: "memory-pressure" }), []);
    const mutation = {
      status: "pending",
      kind: "start",
      requestId: "start-1",
      error: null,
    } as const;
    const view = render(
      <CodingWorkbenchRunStatus
        state={{ ...queued, mutation }}
        researchGrant={null}
        phase={null}
        starting
      />,
    );
    const announcement = screen.getByTestId("coding-runtime-announcement");
    expect(announcement).toHaveTextContent(
      "Little memory is free. The run starts as soon as there is enough, after one minute at the latest.",
    );

    const pressure = runState(
      snapshot("starting", { startupMemoryWait: "os-memory-pressure" }),
      [],
    );
    view.rerender(
      <CodingWorkbenchRunStatus
        state={{ ...pressure, mutation }}
        researchGrant={null}
        phase={null}
        starting
      />,
    );
    expect(announcement).toHaveTextContent("The operating system reports memory pressure");
    expect(announcement).not.toHaveTextContent("Little memory is free");
    view.rerender(<CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase={null} />);
    expect(announcement).not.toHaveTextContent("memory pressure");
  });

  it("records human readiness disclosure activation without publishing its facts", () => {
    const writer = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(writer);
    try {
      render(<CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase="model" />);
      const summary = screen.getByText("Readiness details");
      const disclosure = summary.closest("details");
      expect(disclosure).not.toBeNull();

      fireEvent.click(summary);
      expect(disclosure).toHaveAttribute("open");
      fireEvent.click(summary);
      expect(disclosure).not.toHaveAttribute("open");
      if (disclosure !== null) {
        disclosure.open = true;
        fireEvent(disclosure, new Event("toggle"));
      }

      const interactions = writer.mock.calls
        .map(([, meta]) => meta?.codingWorkbenchInteraction)
        .filter((value) => value?.interaction === "details-toggled");
      expect(interactions).toEqual([
        { interaction: "details-toggled", section: "readiness", expanded: true },
        { interaction: "details-toggled", section: "readiness", expanded: false },
      ]);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  // #3873 live review: the run status region read "Running. Revision 4. Model source ready.
  // Subscription authentication not selected. Workspace ready. Runtime available as an unverified
  // evaluation runtime. …". The run's own state, its elapsed time and revision lead; the readiness
  // facts sit in a collapsed disclosure that assistive technology can still open.
  // #4586: the Workbench shows a working run once, here, above the composer: the indicator turns
  // while the run works and rests for a paused, waiting or settled run.
  it.each([
    ["starting", true],
    ["running", true],
    ["stopping", true],
    ["paused", false],
    ["awaiting-approval", false],
    ["succeeded", false],
  ] as const)("marks a %s run as working: %s", (name, working) => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot(name), RUNNING.events)}
        researchGrant={null}
        phase={null}
      />,
    );
    const line = screen.getByTestId("coding-runtime-status");
    expect(line).toHaveAttribute("data-working", String(working));
    const indicator = line.querySelector('[aria-hidden="true"]');
    expect(indicator).not.toBeNull();
    expect(indicator?.textContent).toBe("");
  });

  // #4586: between the click on Start and the first run snapshot the previous run is still the
  // snapshot; the line turns from the click and never shows that run's duration beside "Starting".
  it("turns while the start request is pending and hides the previous run's duration", () => {
    const settledAt = "2026-10-06T10:12:05.000Z";
    const settled = runState(snapshot("succeeded", { revision: 9, updatedAt: settledAt }), [
      status(0, "starting", STARTED),
      status(8, "succeeded", settledAt),
    ]);
    const { rerender } = render(
      <CodingWorkbenchRunStatus state={settled} researchGrant={null} phase={null} />,
    );
    expect(screen.getByRole("timer")).toHaveTextContent("Took 12 min 5 s");
    rerender(
      <CodingWorkbenchRunStatus state={settled} researchGrant={null} phase={null} starting />,
    );
    expect(screen.getByTestId("coding-runtime-status")).toHaveAttribute("data-working", "true");
    expect(screen.queryByRole("timer")).toBeNull();
  });

  it("marks a decision and carries the way to it beside the sentence", () => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("awaiting-approval"), RUNNING.events)}
        researchGrant={null}
        phase="decision"
        action={<button type="button">Review now</button>}
      />,
    );
    const line = screen.getByTestId("coding-runtime-status");
    expect(line).toHaveAttribute("data-attention", "true");
    expect(screen.getByRole("button", { name: "Review now" })).toBeInTheDocument();
  });

  it("rests while a running model is waiting for the person to answer", () => {
    render(
      <CodingWorkbenchRunStatus
        state={RUNNING}
        researchGrant={null}
        phase="decision"
        questionPending
      />,
    );
    expect(screen.getByTestId("coding-runtime-status")).toHaveAttribute("data-working", "false");
  });

  it("keeps a failed run's severity while a previous decision is clearing", () => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("failed"), [])}
        researchGrant={null}
        phase="decision"
        awaitingApproval
        questionPending
      />,
    );
    const line = screen.getByTestId("coding-runtime-status");
    expect(line).toHaveAttribute("data-run-state", "failed");
    expect(line).toHaveAttribute("data-attention", "false");
    expect(line).toHaveAttribute("data-working", "false");
    expect(screen.queryByTestId("coding-runtime-phase")).toBeNull();
  });

  it.each([
    [1, "Done, one step is still open"],
    [2, "Done, 2 steps are still open"],
  ])("never calls a run done that left %i asked-for steps undone", (missedStepCount, text) => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("succeeded"), [])}
        researchGrant={null}
        phase={null}
        missedStepCount={missedStepCount}
      />,
    );
    const line = screen.getByTestId("coding-runtime-status");
    expect(line).toHaveAttribute("data-unverified", "true");
    expect(line).toHaveTextContent(text);
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(text);
    expect(line).not.toHaveTextContent("Run finished");
  });

  // A refused commit settles the run as failed; a run that broke off for another reason stays failed.
  it.each([
    [{ failureCode: "delivery-not-evidenced" }, "Done, one step is still open"],
    [
      { failureCode: "verification-not-evidenced", verificationGap: "no-check-run" },
      "Done, one step is still open",
    ],
    [{ failureCode: "runtime-failed" }, "Failed"],
  ] as const)("says for a run that ended %j with a missed step: %s", (ended, text) => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("failed", ended), [])}
        researchGrant={null}
        phase={null}
        missedStepCount={1}
      />,
    );
    const line = screen.getByTestId("coding-runtime-status");
    expect(line).toHaveTextContent(text);
  });

  it("says nothing of a missed step for a run the person stopped", () => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("cancelled"), [])}
        researchGrant={null}
        phase={null}
        missedStepCount={1}
      />,
    );
    expect(screen.getByTestId("coding-runtime-status")).not.toHaveTextContent("still open");
  });

  it("uses the new start's state while the previous run's unverified verdict is still present", () => {
    const failed = snapshot("failed", {
      failureCode: "verification-not-evidenced",
      verificationGap: "check-not-started",
    });
    const state = runState(failed, []);
    const { rerender } = render(
      <CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />,
    );
    const line = screen.getByTestId("coding-runtime-status");
    expect(line).toHaveAttribute("data-unverified", "true");
    rerender(<CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} starting />);
    expect(line).toHaveAttribute("data-unverified", "false");
    expect(line).toHaveAttribute("data-run-state", "starting");
  });

  it("leads with the run state, elapsed time, revision and phase before readiness", async () => {
    const { container } = render(
      <CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase="model" />,
    );

    const announcement = screen.getByTestId("coding-runtime-announcement");
    expect(announcement).toHaveTextContent(/^Running$/u);
    expect(announcement).toHaveAttribute("role", "status");
    expect(announcement).toHaveAttribute("aria-live", "polite");
    expect(screen.getByRole("timer")).toHaveTextContent("Elapsed 2 min 14 s");
    expect(screen.getByTestId("coding-runtime-phase")).toHaveTextContent("Waiting for the model");

    const readiness = screen.getByTestId("coding-runtime-readiness");
    expect(readiness).toHaveTextContent("Model source ready.");
    expect(readiness).toHaveTextContent("Subscription authentication not selected.");
    expect(readiness).toHaveTextContent("Runtime available as an unverified evaluation runtime");
    const disclosure = readiness.closest("details");
    expect(disclosure).not.toBeNull();
    expect(disclosure).not.toHaveAttribute("open");
    expect(screen.getByText("Readiness details").tagName).toBe("SUMMARY");
    expect(
      announcement.compareDocumentPosition(readiness) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    vi.useRealTimers();
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });

  // #3873 review: an outage rides on for minutes, and "Waiting for the model" read the same as a
  // slow generation. The phase names a model gateway that is unavailable and being retried.
  //
  // Review thread 6pydza: that phase sat in a span outside the live region, so the live sentence
  // read "Running. Revision 4." for the whole outage and a screen reader user heard nothing of it.
  // The gateway phase is part of the polite, atomic status sentence — which is also the visible
  // text, so the phase is shown once, not twice — and no separate phase span repeats it.
  // A failed command is a fact beside the run sentence, outside the live region, so a growing count
  // never interrupts the reader; no failure, no fact.
  it("counts the run's failed commands beside the run sentence, never inside its live region", () => {
    const { rerender } = render(
      <CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase="model" />,
    );
    expect(screen.queryByTestId("coding-runtime-failed-commands")).toBeNull();
    rerender(
      <CodingWorkbenchRunStatus
        state={RUNNING}
        researchGrant={null}
        phase="model"
        failedCommandCount={1}
      />,
    );
    expect(screen.getByTestId("coding-runtime-failed-commands")).toHaveTextContent(
      /^1 command failed$/u,
    );
    rerender(
      <CodingWorkbenchRunStatus
        state={RUNNING}
        researchGrant={null}
        phase="model"
        failedCommandCount={3}
      />,
    );
    expect(screen.getByTestId("coding-runtime-failed-commands")).toHaveTextContent(
      /^3 commands failed$/u,
    );
    expect(screen.getByTestId("coding-runtime-announcement")).not.toHaveTextContent("failed");
  });

  it("announces a model gateway that is unavailable and being retried in the live status sentence", async () => {
    const { container } = render(
      <CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase="gateway" />,
    );

    const announcement = screen.getByTestId("coding-runtime-announcement");
    expect(announcement).toHaveAttribute("role", "status");
    expect(announcement).toHaveAttribute("aria-live", "polite");
    expect(announcement).toHaveAttribute("aria-atomic", "true");
    expect(announcement).toBeVisible();
    expect(announcement).toHaveTextContent(/^Running\. Model gateway unavailable, retrying\.$/u);
    expect(announcement).not.toHaveTextContent("Waiting for the model");

    expect(screen.queryByTestId("coding-runtime-phase")).toBeNull();
    const line = screen.getByTestId("coding-runtime-status").textContent ?? "";
    expect(line.match(/Model gateway unavailable, retrying/gu) ?? []).toHaveLength(1);

    vi.useRealTimers();
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });

  // A live region announces a CHANGE of its content, so the sentence must change inside the one
  // region that is already in the document; text that is mounted together with its region is
  // announced unreliably. Entering and leaving the outage is that change.
  it("changes the text of one standing live region as the gateway outage begins and ends", () => {
    const { rerender } = render(
      <CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase="model" />,
    );
    const region = screen.getByTestId("coding-runtime-announcement");
    expect(region).toHaveTextContent(/^Running$/u);

    rerender(<CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase="gateway" />);
    expect(screen.getByTestId("coding-runtime-announcement")).toBe(region);
    expect(region).toHaveTextContent(/^Running\. Model gateway unavailable, retrying\.$/u);

    rerender(<CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase="model" />);
    expect(screen.getByTestId("coding-runtime-announcement")).toBe(region);
    expect(region).toHaveTextContent(/^Running$/u);
    expect(screen.getByTestId("coding-runtime-phase")).toHaveTextContent("Waiting for the model");
  });

  // The phases that change with every tool call would make the polite region chatter, so only the
  // outage is announced; the others stay visible in their own span, beside the sentence.
  it.each([
    ["model", "Waiting for the model"],
    ["tool", "Running a tool"],
    ["verifier", "Running a verifier"],
  ] as const)(
    "keeps the %s phase out of the live sentence and shows it beside it",
    (phase, text) => {
      render(<CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase={phase} />);

      const announcement = screen.getByTestId("coding-runtime-announcement");
      expect(announcement).toHaveTextContent(/^Running$/u);
      expect(announcement).not.toContainElement(screen.getByTestId("coding-runtime-phase"));
      expect(screen.getByTestId("coding-runtime-phase")).toHaveTextContent(text);
    },
  );

  it("leaves pending decision wording to the decision card", () => {
    render(
      <CodingWorkbenchRunStatus
        state={RUNNING}
        researchGrant={null}
        phase="decision"
        questionPending
      />,
    );

    expect(screen.getByTestId("coding-runtime-status")).toHaveAttribute("data-attention", "true");
    expect(screen.queryByTestId("coding-runtime-phase")).not.toBeInTheDocument();
  });

  it("ticks once a second while the run lives and stops at settlement", () => {
    const { rerender } = render(
      <CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase="model" />,
    );
    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(screen.getByRole("timer")).toHaveTextContent("Elapsed 2 min 14 s");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("timer")).toHaveTextContent("Elapsed 2 min 15 s");

    const settledAt = "2026-10-06T10:12:05.000Z";
    rerender(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("failed", { revision: 9, updatedAt: settledAt }), [
          status(0, "starting", STARTED),
          status(8, "failed", settledAt),
        ])}
        researchGrant={null}
        phase={null}
      />,
    );
    expect(screen.getByRole("timer")).toHaveTextContent("Took 12 min 5 s");
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByRole("timer")).toHaveTextContent("Took 12 min 5 s");
    expect(screen.queryByTestId("coding-runtime-phase")).toBeNull();
  });

  it("keeps a seen start after the bounded event window drops it", () => {
    const { rerender } = render(
      <CodingWorkbenchRunStatus state={RUNNING} researchGrant={null} phase={null} />,
    );
    rerender(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("running"), [status(612, "running", NOW)])}
        researchGrant={null}
        phase={null}
      />,
    );
    expect(screen.getByRole("timer")).toHaveTextContent("Elapsed 2 min 14 s");
  });

  it("announces the same run status without a laid-out line where setup is centred", () => {
    render(<CodingWorkbenchRunAnnouncement state={RUNNING} researchGrant={null} />);

    const announcement = screen.getByRole("status");
    expect(announcement).toHaveAttribute("data-testid", "coding-runtime-announcement");
    expect(announcement).toHaveClass("sr-only");
    expect(announcement).toHaveTextContent(/^Running$/u);
    expect(screen.queryByTestId("coding-runtime-readiness")).toBeNull();
    expect(screen.queryByRole("timer")).toBeNull();
  });

  // #3873 review: the readiness facts moved into the collapsed details, which left an unavailable
  // runtime announced to no one. The fact that says the Workbench cannot start is appended to the
  // polite, atomic status sentence — visible text of a live region — while the details keep the
  // complete list and the healthy facts stay out of the sentence.
  it("appends an unavailable runtime to the run status and keeps the details complete", async () => {
    const unavailable: CodingWorkbenchRuntimeState = {
      ...RUNNING,
      runtime: {
        status: "ready",
        value: {
          schemaVersion: "1",
          requestedMode: "supervised-coding",
          deploymentCeiling: "autonomous-delivery",
          effectiveMode: "supervised-coding",
          runtimeAvailable: false,
          runtimeUnavailableReason: "runtime-unqualified",
        },
        error: null,
      } as CodingWorkbenchRuntimeState["runtime"],
    };
    const { container } = render(
      <CodingWorkbenchRunStatus state={unavailable} researchGrant={null} phase="model" />,
    );

    const announcement = screen.getByTestId("coding-runtime-announcement");
    expect(announcement).toHaveAttribute("role", "status");
    expect(announcement).toHaveAttribute("aria-live", "polite");
    expect(announcement).toHaveAttribute("aria-atomic", "true");
    expect(announcement).toBeVisible();
    expect(announcement).toHaveTextContent(/^Running\. Runtime unavailable\.$/u);
    expect(announcement).not.toHaveTextContent(/Model source ready|Workspace ready/u);

    const readiness = screen.getByTestId("coding-runtime-readiness");
    expect(readiness).toHaveTextContent("Runtime unavailable.");
    expect(readiness).toHaveTextContent("Model source ready.");
    expect(readiness.closest("details")).not.toHaveAttribute("open");

    vi.useRealTimers();
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });

  it("announces an unavailable runtime where setup is centred, in the same polite, atomic status", () => {
    const unavailable: CodingWorkbenchRuntimeState = {
      ...RUNNING,
      pairing: "unpaired",
      run: { status: "ready", value: snapshot("idle", { runId: undefined }), error: null },
    };
    render(<CodingWorkbenchRunAnnouncement state={unavailable} researchGrant={null} />);

    const announcement = screen.getByRole("status");
    expect(announcement).toHaveClass("sr-only");
    expect(announcement).toHaveAttribute("aria-live", "polite");
    expect(announcement).toHaveAttribute("aria-atomic", "true");
    expect(announcement).toHaveTextContent(
      "This browser is not connected. Choose Connect browser to continue.",
    );
    expect(screen.queryByTestId("coding-runtime-readiness")).toBeNull();
  });

  it("shows no elapsed time when the run's start is not known", () => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("failed"), [])}
        researchGrant={null}
        phase={null}
      />,
    );
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(/^Failed$/u);
    expect(screen.queryByRole("timer")).toBeNull();
  });

  it("names the plan agent in the status line only while the plan agent is active (#3897)", () => {
    const planning: CodingWorkbenchRuntimeState = {
      ...RUNNING,
      selectableAgents: ["build", "plan"],
      agent: "plan",
    };
    const { rerender } = render(
      <CodingWorkbenchRunStatus state={planning} researchGrant={null} phase="model" />,
    );
    expect(screen.getByTestId("coding-runtime-agent")).toHaveTextContent("Plan agent");

    rerender(
      <CodingWorkbenchRunStatus
        state={{ ...planning, agent: "build" }}
        researchGrant={null}
        phase="model"
      />,
    );
    expect(screen.queryByTestId("coding-runtime-agent")).toBeNull();

    // A deployment that does not offer the plan agent never labels a run with it.
    rerender(
      <CodingWorkbenchRunStatus
        state={{ ...planning, selectableAgents: ["build"] }}
        researchGrant={null}
        phase="model"
      />,
    );
    expect(screen.queryByTestId("coding-runtime-agent")).toBeNull();
  });

  it("names the plan agent in German without an accessibility violation (#3897)", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const { container } = render(
      <I18nProvider>
        <CodingWorkbenchRunStatus
          state={{ ...RUNNING, selectableAgents: ["build", "plan"], agent: "plan" }}
          researchGrant={null}
          phase="model"
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId("coding-runtime-agent")).toHaveTextContent("Plan-Agent");
    vi.useRealTimers();
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });
});

it.each(["en", "de"] as const)(
  "displays the native schedule in %s local time, then clears on native clear and settlement",
  async (locale) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const retry: CodingWorkbenchRuntimeSseEvent = {
      schemaVersion: "1",
      cursor: "run-1:2",
      sequence: 2,
      occurredAt: NOW,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 4,
      eventKind: "native-retry-changed",
      nativeRetry: { attempt: 2, scheduledAt: "2026-10-07T12:00:02.000Z" },
    };
    const state = runState(snapshot("running"), [...RUNNING.events, retry]);
    const { rerender } = render(
      <I18nProvider>
        <CodingWorkbenchRunStatus state={state} researchGrant={null} phase="model" />
      </I18nProvider>,
    );
    const localTime = new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(new Date("2026-10-07T12:00:02.000Z"));
    expect(screen.getByTestId("coding-runtime-native-retry")).toHaveTextContent(localTime);
    expect(screen.getByTestId("coding-runtime-native-retry")).not.toHaveTextContent(
      "2026-10-07T12:00:02.000Z",
    );
    const cleared = {
      ...state,
      events: [...state.events, { ...retry, nativeRetry: null, sequence: 3, cursor: "run-1:3" }],
    };
    rerender(<CodingWorkbenchRunStatus state={cleared} researchGrant={null} phase="model" />);
    expect(screen.queryByTestId("coding-runtime-native-retry")).not.toBeInTheDocument();
    rerender(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("succeeded"), state.events)}
        researchGrant={null}
        phase={null}
      />,
    );
    expect(screen.queryByTestId("coding-runtime-native-retry")).not.toBeInTheDocument();
  },
);

// A Build run that answered without any tool says so in one neutral line; nothing else changes.
describe("CodingWorkbenchRunStatus answered without tools", () => {
  const SENTENCE_EN =
    "The model answered without using any tools. No files were changed and no commands were run.";
  const SENTENCE_DE =
    "Das Modell hat geantwortet, ohne Werkzeuge zu nutzen. Es wurden keine Dateien geändert und keine Befehle ausgeführt.";
  const SETTLED = runState(snapshot("succeeded"), [status(0, "starting", STARTED)]);

  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  it("shows the line when the run answered without tools and passes the audit", async () => {
    const { container } = render(
      <CodingWorkbenchRunStatus
        state={SETTLED}
        researchGrant={null}
        phase={null}
        answeredWithoutTools
      />,
    );
    expect(screen.getByTestId("coding-runtime-answered-without-tools")).toHaveTextContent(
      SENTENCE_EN,
    );
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });

  it("shows no line otherwise", async () => {
    const { container } = render(
      <CodingWorkbenchRunStatus state={SETTLED} researchGrant={null} phase={null} />,
    );
    expect(screen.queryByTestId("coding-runtime-answered-without-tools")).not.toBeInTheDocument();
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });

  it("says it in German when the interface is German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const { container } = render(
      <I18nProvider>
        <CodingWorkbenchRunStatus
          state={SETTLED}
          researchGrant={null}
          phase={null}
          answeredWithoutTools
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId("coding-runtime-answered-without-tools")).toHaveTextContent(
      SENTENCE_DE,
    );
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });
});

it.each([
  ["en", "Some files could not be restored. Review the workspace before continuing."],
  ["de", "Einige Dateien konnten nicht wiederhergestellt werden. Prüfe den Arbeitsbereich"],
] as const)("shows restoration guidance alongside another failure in %s", async (locale, text) => {
  await loadLocaleMessages(locale);
  window.localStorage.setItem(I18N_STORAGE_KEY, locale);
  const state = runState(
    snapshot("failed", { failureCode: "native-memory-bound", rollbackIncomplete: true }),
    [],
  );
  const { container } = render(
    <I18nProvider>
      <CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />
    </I18nProvider>,
  );
  window.localStorage.removeItem(I18N_STORAGE_KEY);
  const notice = screen.getByTestId("coding-runtime-rollback-incomplete");
  expect(notice).toHaveAttribute("role", "alert");
  expect(notice).toHaveTextContent(text);
  expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
});

// U-31: a run Keiko's shutdown cancelled says why it stopped; the person's own Stop says nothing more.
describe("CodingWorkbenchRunStatus stop cause", () => {
  const WAITING_EN =
    "Keiko was closed while this run was waiting for your approval. Check the workspace before you start the task again.";
  const WORKING_EN =
    "Keiko was closed while this run was working. Changes it had already started may be incomplete. Start the task again to continue.";
  const WAITING_DE =
    "Keiko wurde geschlossen, während dieser Lauf auf deine Freigabe wartete. Prüfe den Arbeitsbereich, bevor du die Aufgabe erneut startest.";
  const events = [status(0, "starting", STARTED)];

  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  it("says Keiko was closed while the run waited and asks for a workspace check", async () => {
    const { container } = render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("cancelled", { stopCause: "server-shutdown-waiting" }), events)}
        researchGrant={null}
        phase={null}
      />,
    );
    expect(screen.getByTestId("coding-runtime-stop-cause")).toHaveTextContent(WAITING_EN);
    expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
  });

  it("never claims nothing was changed", () => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("cancelled", { stopCause: "server-shutdown-working" }), events)}
        researchGrant={null}
        phase={null}
      />,
    );
    const note = screen.getByTestId("coding-runtime-stop-cause");
    expect(note).toHaveTextContent(WORKING_EN);
    expect(note).not.toHaveTextContent("Nothing was changed");
    expect(screen.queryByText(/Nothing was changed/u)).not.toBeInTheDocument();
  });

  it("shows no note for the person's own Stop", () => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(snapshot("cancelled"), events)}
        researchGrant={null}
        phase={null}
      />,
    );
    expect(screen.queryByTestId("coding-runtime-stop-cause")).not.toBeInTheDocument();
  });

  it("says it in German when the interface is German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <CodingWorkbenchRunStatus
          state={runState(snapshot("cancelled", { stopCause: "server-shutdown-waiting" }), events)}
          researchGrant={null}
          phase={null}
        />
      </I18nProvider>,
    );
    expect(screen.getByTestId("coding-runtime-stop-cause")).toHaveTextContent(WAITING_DE);
  });
});

// U-38: a run whose check stayed red after Keiko asked says exactly that, never a repair claim.
describe("CodingWorkbenchRunStatus unchanged failing check", () => {
  it("says the check is still failing and the run did not change it", () => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(
          snapshot("failed", {
            failureCode: "verification-not-evidenced",
            verificationGap: "check-failed",
            verificationGapDetail: "unchanged-after-continuation",
          }),
          [status(0, "starting", STARTED)],
        )}
        researchGrant={null}
        phase={null}
      />,
    );
    expect(screen.getByTestId("coding-runtime-verification-gap-detail")).toHaveTextContent(
      "The check is still failing, and this run did not change it after Keiko asked.",
    );
  });

  it("shows nothing for an ordinary failed check", () => {
    render(
      <CodingWorkbenchRunStatus
        state={runState(
          snapshot("failed", {
            failureCode: "verification-not-evidenced",
            verificationGap: "check-failed",
          }),
          [status(0, "starting", STARTED)],
        )}
        researchGrant={null}
        phase={null}
      />,
    );
    expect(screen.queryByTestId("coding-runtime-verification-gap-detail")).not.toBeInTheDocument();
  });
});

it.each([
  ["en", 1, "Waiting for 1 MCP server to start"],
  ["en", 2, "Waiting for 2 MCP servers to start"],
  ["de", 1, "Wartet auf den Start von 1 MCP-Server"],
  ["de", 2, "Wartet auf den Start von 2 MCP-Servern"],
] as const)("says it waits for MCP servers to start in %s (%i)", async (locale, count, text) => {
  await loadLocaleMessages(locale);
  window.localStorage.setItem(I18N_STORAGE_KEY, locale);
  const fact: CodingWorkbenchRuntimeSseEvent = {
    schemaVersion: "1",
    cursor: "run-1:2",
    sequence: 2,
    occurredAt: NOW,
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 4,
    eventKind: "native-mcp-starting-changed",
    startingMcpServerCount: count,
  };
  render(
    <I18nProvider>
      <CodingWorkbenchRunStatus
        state={runState(snapshot("running"), [...RUNNING.events, fact])}
        researchGrant={null}
        phase="mcp"
      />
    </I18nProvider>,
  );
  expect(screen.getByTestId("coding-runtime-phase")).toHaveTextContent(text);
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

it.each([
  ["en", 1, "Waiting for 1 subagent"],
  ["en", 3, "Waiting for 3 subagents"],
  ["de", 1, "Wartet auf 1 Unteragenten"],
  ["de", 3, "Wartet auf 3 Unteragenten"],
] as const)("says it waits for subagents in %s (%i, U-52)", async (locale, count, text) => {
  await loadLocaleMessages(locale);
  window.localStorage.setItem(I18N_STORAGE_KEY, locale);
  const fact: CodingWorkbenchRuntimeSseEvent = {
    schemaVersion: "1",
    cursor: "run-1:2",
    sequence: 2,
    occurredAt: NOW,
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: 4,
    eventKind: "native-subagents-changed",
    activeSubagentCount: count,
  };
  render(
    <I18nProvider>
      <CodingWorkbenchRunStatus
        state={runState(snapshot("running"), [...RUNNING.events, fact])}
        researchGrant={null}
        phase="subagents"
      />
    </I18nProvider>,
  );
  expect(screen.getByTestId("coding-runtime-phase")).toHaveTextContent(text);
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});
