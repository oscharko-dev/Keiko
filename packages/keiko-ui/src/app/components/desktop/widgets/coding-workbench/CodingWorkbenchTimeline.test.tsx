import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
  CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts";

import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages, type Locale } from "@/lib/i18n";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";
import { setClientDiagnosticWriter, resetClientDiagnosticWriter } from "@/lib/client-diagnostics";
import {
  fanOutClientDiagnostic,
  resetClientDiagnosticPostStateForTests,
} from "@/lib/install-client-diagnostics";
import * as reportApi from "@/lib/support-report-api";
import { resetSupportReportOutcomesForTests } from "../../SupportReportButton";
import { Timeline, toolLabelKey } from "./CodingWorkbenchTimeline";
import { eventsWithRestoredSettlement } from "./codingWorkbenchRestoredRun";
import styles from "./CodingWorkbenchWindow.module.css";

const AT = "2026-07-19T12:00:00.000Z";

function event(
  sequence: number,
): Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }> {
  return {
    schemaVersion: "1",
    cursor: `cursor-${String(sequence)}`,
    sequence,
    occurredAt: AT,
    kind: "runtime-event",
    runId: "run-1",
    state: "running",
    revision: sequence,
    eventKind: "observation-streamed",
  };
}

function bareFeed(): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [],
    truncated: false,
    droppedEventCount: 0,
  };
}

function feedWithPlan(steps: number): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [
      {
        turnId: "turn-1",
        messages: [
          {
            messageId: "message-1",
            role: "assistant",
            occurredAt: AT,
            segments: [{ kind: "text", text: "Kicking off the run", truncated: false }],
            truncated: false,
          },
        ],
        tools: [],
        truncated: false,
      },
    ],
    plan: {
      revision: 1,
      anchorMessageId: "message-1",
      updatedAt: AT,
      steps: Array.from({ length: steps }, (_, index) => ({
        text: `Step ${String(index + 1)}`,
        state: "pending" as const,
        truncated: false,
      })),
      truncated: false,
    },
    truncated: false,
    droppedEventCount: 0,
  };
}

function feedWithBlankAgentMessage(): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [
      {
        turnId: "turn-1",
        messages: [
          {
            messageId: "message-blank",
            role: "assistant",
            occurredAt: AT,
            segments: [{ kind: "text", text: "   ", truncated: false }],
            truncated: false,
          },
          {
            messageId: "message-visible",
            role: "assistant",
            occurredAt: AT,
            segments: [{ kind: "text", text: "Visible answer", truncated: false }],
            truncated: false,
          },
        ],
        tools: [],
        truncated: false,
      },
    ],
    truncated: false,
    droppedEventCount: 0,
  };
}

function feedWithMarkdownAnswer(
  role: "assistant" | "user",
  text = "Uses **TypeScript `~6.0.3`**.\n\n- Read `package.json`",
): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [
      {
        turnId: "turn-markdown",
        messages: [
          {
            messageId: `message-${role}`,
            role,
            occurredAt: AT,
            segments: [
              {
                kind: "text",
                text,
                truncated: false,
              },
            ],
            truncated: false,
          },
        ],
        tools: [],
        truncated: false,
      },
    ],
    truncated: false,
    droppedEventCount: 0,
  };
}

function feedWithRepeatedTools(): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [
      {
        turnId: "turn-tools",
        messages: [],
        tools: [
          {
            callId: "call-1",
            tool: "keiko_workspace_discover",
            state: "succeeded",
            occurredAt: AT,
          },
          {
            callId: "call-2",
            tool: "keiko_workspace_discover",
            state: "succeeded",
            occurredAt: AT,
          },
          {
            callId: "call-3",
            tool: "keiko_workspace_discover",
            state: "failed",
            occurredAt: AT,
          },
        ],
        truncated: false,
      },
    ],
    truncated: false,
    droppedEventCount: 0,
  };
}

function feedWithPresentedTools(): AvailableCodingSafeActivityFeed {
  const feed = feedWithRepeatedTools();
  const tools = [
    {
      callId: "read-1",
      tool: "keiko_workspace_read",
      state: "succeeded" as const,
      occurredAt: AT,
      presentation: {
        relativePath: "packages/ui/deep/First.tsx",
        readByteCount: 120,
        totalFileLines: 800,
        bridgeDurationMs: 15,
      },
    },
    {
      callId: "read-2",
      tool: "keiko_workspace_read",
      state: "succeeded" as const,
      occurredAt: AT,
      presentation: {
        relativePath: "packages/ui/deep/Second.tsx",
        readByteCount: 30,
        totalFileLines: 200,
        bridgeDurationMs: 3,
      },
    },
    {
      callId: "discover-1",
      tool: "keiko_workspace_discover",
      state: "succeeded" as const,
      occurredAt: AT,
      presentation: { returnedPathCount: 2, bridgeDurationMs: 70 },
    },
    {
      callId: "edit-1",
      tool: "keiko_changeset_edit",
      state: "failed" as const,
      occurredAt: AT,
      presentation: {
        refusalReason: "CONTENT_HASH_MISMATCH" as const,
        affectedRelativePath: "packages/ui/deep/Conflict.tsx",
        bridgeDurationMs: 6,
      },
    },
  ];
  return { ...feed, turns: [{ turnId: "turn-tools", messages: [], tools, truncated: false }] };
}

describe("Timeline file type icons", () => {
  it.each([
    ["src/settings.json", "json"],
    ["packages/ui", undefined],
  ])("draws the type of %s only where it has a known one", (relativePath, type) => {
    const tool = {
      callId: "read-1",
      tool: "keiko_workspace_read",
      state: "succeeded" as const,
      occurredAt: AT,
      presentation: { relativePath },
    };
    const turns = [{ turnId: "turn-1", messages: [], tools: [tool], truncated: false }];
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike({ ...bareFeed(), turns })}
        questions={IDLE_QUESTIONS}
      />,
    );
    const icon = container.querySelector('[data-timeline-kind="tool"] [data-file-type]');
    expect(icon?.getAttribute("data-file-type")).toBe(type);
  });
});

// The two failed calls of a real run (#3897): a command that exited non-zero and a Code Mode
// program that reported an error to the model. Neither carries any other presentation fact.
function feedWithFailedNativeCalls(): AvailableCodingSafeActivityFeed {
  const feed = feedWithRepeatedTools();
  const tools = [
    {
      callId: "execute-1",
      tool: "execute",
      state: "failed" as const,
      occurredAt: AT,
    },
    {
      callId: "shell-1",
      tool: "shell",
      state: "failed" as const,
      occurredAt: AT,
      presentation: { exitCode: 1 },
    },
    {
      callId: "edit-legacy",
      tool: "edit",
      state: "failed" as const,
      occurredAt: AT,
      presentation: { refusalReason: "FILE_NOT_UTF8" as const },
    },
  ];
  return { ...feed, turns: [{ turnId: "turn-failed", messages: [], tools, truncated: false }] };
}

// One governed verification of every closed outcome (#3579). The two "did not run" refusals and the
// skipped run are failed tool states; only the server knows they never checked anything.
function feedWithVerificationOutcomes(): AvailableCodingSafeActivityFeed {
  const feed = feedWithRepeatedTools();
  const call = (
    callId: string,
    state: "failed" | "succeeded",
    verificationOutcome:
      | "passed"
      | "failed-check"
      | "waiting-for-trust"
      | "no-runnable-steps"
      | "not-run"
      | "isolation-unavailable"
      | "runner-refused"
      | "runner-unavailable"
      | "scripts-refused"
      | "dependencies-unavailable",
  ): AvailableCodingSafeActivityFeed["turns"][number]["tools"][number] => ({
    callId,
    tool: "keiko_verification",
    state,
    occurredAt: AT,
    presentation: { verificationOutcome, bridgeDurationMs: 9 },
  });
  const tools = [
    call("verify-trust", "failed", "waiting-for-trust"),
    call("verify-empty", "failed", "no-runnable-steps"),
    call("verify-skipped", "failed", "not-run"),
    call("verify-no-isolation", "failed", "isolation-unavailable"),
    call("verify-unavailable", "failed", "runner-unavailable"),
    call("verify-refused", "failed", "runner-refused"),
    call("verify-no-scripts", "failed", "scripts-refused"),
    call("verify-no-dependencies", "failed", "dependencies-unavailable"),
    call("verify-red", "failed", "failed-check"),
    call("verify-green", "succeeded", "passed"),
  ];
  return { ...feed, turns: [{ turnId: "turn-verify", messages: [], tools, truncated: false }] };
}

// One governed Git step of every closed outcome (lab T37, #4271). The facade answers a refused step as
// a completed call, so every card here is a succeeded tool state; only the server knows what happened.
function feedWithGitOutcomes(): AvailableCodingSafeActivityFeed {
  const feed = feedWithRepeatedTools();
  const call = (
    callId: string,
    gitOutcome: NonNullable<
      NonNullable<
        AvailableCodingSafeActivityFeed["turns"][number]["tools"][number]["presentation"]
      >["gitOutcome"]
    >,
  ): AvailableCodingSafeActivityFeed["turns"][number]["tools"][number] => ({
    callId,
    tool: "keiko_git",
    state: "succeeded",
    occurredAt: AT,
    presentation: { gitOutcome, bridgeDurationMs: 9 },
  });
  const tools = [
    call("git-done", "completed"),
    call("git-verification-failed", "verification-failed"),
    call("git-verification-missing", "verification-missing"),
    call("git-not-staged", "not-staged"),
    call("git-unsaved-changes", "unsaved-changes"),
    call("git-blocked", "blocked"),
    call("git-changed", "changed"),
    call("git-not-done", "not-done"),
    call("git-waiting", "waiting-for-approval"),
  ];
  return { ...feed, turns: [{ turnId: "turn-git", messages: [], tools, truncated: false }] };
}

const IDLE_QUESTIONS: UseCodingWorkbenchQuestionsResult = {
  status: "empty",
  questions: [],
  errorCode: null,
  mutationFailure: null,
  answer: vi.fn(() => Promise.resolve(true)),
  reject: vi.fn(() => Promise.resolve(true)),
  retry: vi.fn(),
};

function activityLike(feed: AvailableCodingSafeActivityFeed): UseCodingWorkbenchSafeActivityResult {
  return { status: "live", feed, errorCode: null, retry: vi.fn() };
}

function spacers(container: HTMLElement): readonly number[] {
  return [...container.querySelectorAll<HTMLElement>(`.${styles.timelineSpacer}`)].map(
    (element) => {
      const raw = element.style.blockSize;
      return raw.endsWith("px") ? Number.parseFloat(raw) : 0;
    },
  );
}

// Overriding offsetHeight per row lets the jsdom test drive the measured-height cache the
// virtualizer actually depends on. The pre-fix uniform-64 px math would ignore this override
// and produce spacers that scale with the row COUNT alone; a variable-height virtualizer must
// scale spacers with real per-item heights.
function overrideOffsetHeight(node: HTMLElement, height: number): void {
  Object.defineProperty(node, "offsetHeight", {
    configurable: true,
    get: () => height,
  });
}

function paintRowHeights(container: HTMLElement, heightFor: (li: HTMLLIElement) => number): number {
  const rows = container.querySelectorAll<HTMLLIElement>(
    `.${styles.timeline} > li:not([aria-hidden])`,
  );
  for (const row of rows) overrideOffsetHeight(row, heightFor(row));
  return rows.length;
}

describe("CodingWorkbenchTimeline", () => {
  // FU-1220-11.8: a run that only waits, for an MCP server say, has no question. The transcript then
  // shows no questions panel, and a read that failed is said there without an alert.
  it.each([
    ["loading", false],
    ["empty", false],
    ["error", true],
    ["offline", true],
  ] as const)("raises no question alert while none is known: %s", (status, shown) => {
    render(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithMessages(1))}
        questions={{ ...IDLE_QUESTIONS, status }}
      />,
    );
    expect(screen.queryAllByTestId("coding-workbench-questions")).toHaveLength(shown ? 1 : 0);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why a failed call failed instead of opening to its tool name alone", () => {
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWithFailedNativeCalls())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const failed = [
      ...container.querySelectorAll<HTMLDetailsElement>('[data-tool-state="failed"]'),
    ];
    expect(failed).toHaveLength(2);
    const [execute, legacy] = failed;
    // #4546: an edit the runtime refused because the file is not UTF-8 says so in one sentence.
    expect(legacy).toHaveTextContent(
      "The file was left unchanged because it is not saved as UTF-8 text.",
    );
    expect(legacy).not.toHaveTextContent("reported an error");
    expect(legacy).not.toHaveTextContent("FILE_NOT_UTF8");
    // A call the tool itself could not complete says so, names its origin and what happens next;
    // it never blames the model with "reported an error to the model".
    expect(execute?.open).toBe(true);
    expect(execute?.dataset.failureOrigin).toBe("tool-error");
    expect(execute).toHaveTextContent("Tool error");
    expect(execute).toHaveTextContent("The tool could not complete this step.");
    expect(execute).toHaveTextContent("Keiko sees this result and can continue from it.");
    expect(execute).not.toHaveTextContent("reported an error");
    // A command that ran and returned non-zero is the command's failure, not a red "Failed": its row
    // names the origin and the exit code, and still opens to the reason (#4098 acceptance).
    const shell = container.querySelector<HTMLDetailsElement>('[data-tool-state="exited"]');
    expect(shell?.open).toBe(true);
    expect(shell?.dataset.failureOrigin).toBe("command-failed");
    expect(shell).toHaveTextContent("Command failed");
    expect(shell).toHaveTextContent("exit 1");
    expect(shell).not.toHaveTextContent("Failed");
    expect(shell).not.toHaveTextContent("reported an error");
  });

  // #3579: a verification waiting on the operator's package-script decision, a repository with
  // nothing for the verifier to run and a run whose steps never executed are not failed checks. The
  // row says so in its badge and stays one line, because the result card gives the reason; opened, it
  // holds that same reason. Only a check that ran and went red keeps "Failed" and opens by itself.
  it.each(["en", "de"] as const)("shows the local Mac dependency rule in %s", async (locale) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      const { container } = render(
        <I18nProvider>
          <Timeline
            active={false}
            events={[]}
            activity={activityLike(feedWithVerificationOutcomes())}
            questions={IDLE_QUESTIONS}
          />
        </I18nProvider>,
      );
      const result = container.querySelector('[data-tool-state="dependencies-unavailable"]');
      expect(result).toHaveTextContent("macOS");
      expect(result).toHaveTextContent("node_modules");
      expect(result).toHaveTextContent(
        locale === "de" ? "Installationsskripte" : "install scripts",
      );
      expect(result).toHaveTextContent(locale === "de" ? "Yarn oder pnpm" : "Yarn or pnpm");
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("shows why a verification did not run instead of a red failed badge", () => {
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWithVerificationOutcomes())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const card = (state: string): HTMLDetailsElement => {
      const found = container.querySelector<HTMLDetailsElement>(`[data-tool-state="${state}"]`);
      if (found === null) throw new Error(`Expected a ${state} tool card`);
      return found;
    };

    // The run is over: the row does not wait for a decision that nobody can give any more.
    const [trust, skipped] = container.querySelectorAll<HTMLDetailsElement>(
      '[data-tool-state="not-run"]',
    );
    if (trust === undefined || skipped === undefined) throw new Error("Expected two unrun checks");
    expect(trust.open).toBe(false);
    expect(trust.querySelector('[data-state="not-run"]')).toHaveTextContent("Not run");
    expect(trust).toHaveTextContent("You have not allowed this project's build files yet.");
    expect(trust).toHaveTextContent("Keiko asks once more when the check starts");

    const empty = card("no-runnable-steps");
    expect(empty.open).toBe(false);
    expect(empty.querySelector('[data-state="no-runnable-steps"]')).toHaveTextContent(
      "Nothing to run",
    );
    expect(empty).toHaveTextContent("Keiko found none for this change.");
    // Target-scoped, never repository-wide (lab T37): the repository may well define a test script.
    expect(empty).not.toHaveTextContent("this repository defines no script");

    expect(skipped.open).toBe(false);
    expect(skipped.querySelector('[data-state="not-run"]')).toHaveTextContent("Not run");
    expect(skipped).toHaveTextContent("A step was skipped, denied or stopped.");

    // Keiko 1.5.3 (Windows, no Docker or Podman): the cause and the way out in one plain sentence,
    // never "Failed", never "denied by policy".
    const noIsolation = card("isolation-unavailable");
    expect(noIsolation.open).toBe(false);
    expect(noIsolation.querySelector('[data-state="isolation-unavailable"]')).toHaveTextContent(
      "Cannot run here",
    );
    // #4878: a protected check can be refused at launch even with intact helper files.
    expect(noIsolation).toHaveTextContent("Keiko could not start the check on this computer.");
    expect(noIsolation).not.toHaveTextContent(/macOS|Windows|application control/iu);
    expect(noIsolation).toHaveTextContent("Ask your IT to allow Keiko's helper program.");
    expect(noIsolation).not.toHaveTextContent(/reinstall|the change is kept/iu);

    const unavailable = card("runner-unavailable");
    expect(unavailable).toHaveTextContent("Check runner unavailable");
    expect(unavailable).toHaveTextContent("Keiko could not start the check runner.");
    const refused = card("runner-refused");
    expect(refused).toHaveTextContent("Check refused");
    expect(refused).toHaveTextContent("Keiko refused the check before it ran.");

    // ADR-0043 D21: a rule of the organization kept Windows from running the check's script file.
    const noScripts = card("scripts-refused");
    expect(noScripts.open).toBe(false);
    expect(noScripts.querySelector('[data-state="scripts-refused"]')).toHaveTextContent(
      "Cannot run here",
    );
    expect(noScripts).toHaveTextContent("Windows did not run a script file this check needs.");
    expect(noScripts).toHaveTextContent("Run the check where script files are allowed");

    // #4522: a refused or failed dependency installation ran no check; never "Failed".
    const noDependencies = card("dependencies-unavailable");
    expect(noDependencies.open).toBe(false);
    expect(
      noDependencies.querySelector('[data-state="dependencies-unavailable"]'),
    ).toHaveTextContent("Dependencies missing");
    expect(noDependencies).toHaveTextContent("The project's dependencies could not be installed.");
    expect(noDependencies).toHaveTextContent("Check the package source in Settings.");
    expect(noDependencies).toHaveTextContent("macOS");
    expect(noDependencies).toHaveTextContent("install scripts");
    expect(noDependencies).toHaveTextContent("Yarn or pnpm");
    expect(noDependencies).toHaveTextContent("node_modules");
    expect(noDependencies).not.toHaveTextContent("Install the dependencies in the project folder");

    for (const unrun of [trust, empty, skipped, noIsolation, noScripts, noDependencies]) {
      expect(unrun).not.toHaveTextContent("Failed");
      expect(unrun).not.toHaveTextContent("reported an error");
      expect(unrun.querySelector('[data-state="failed"]')).toBeNull();
    }
  });

  it("keeps the failed badge for a check that ran and went red, with its own line", () => {
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWithVerificationOutcomes())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const failed = [
      ...container.querySelectorAll<HTMLDetailsElement>('[data-tool-state="failed"]'),
    ];
    expect(failed).toHaveLength(1);
    expect(failed[0]?.open).toBe(true);
    expect(failed[0]).toHaveTextContent("Failed");
    expect(failed[0]).toHaveTextContent("The check failed.");
    expect(failed[0]).not.toHaveTextContent("The model received the failing locations");
    expect(failed[0]).not.toHaveTextContent("reported an error");
  });

  it("says that a passing verification passed", () => {
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWithVerificationOutcomes())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const passed = container.querySelector<HTMLDetailsElement>('[data-tool-state="succeeded"]');
    expect(passed).toHaveTextContent("Succeeded");
    expect(passed).toHaveTextContent("The check passed.");
  });

  function failedDelivery(
    name: string,
    presentation: NonNullable<CodingSafeActivityTool["presentation"]>,
  ): HTMLElement {
    const feed = feedWithGitOutcomes();
    const tool = {
      callId: "delivery-1",
      tool: name,
      state: "failed",
      occurredAt: AT,
      presentation: { ...presentation, bridgeDurationMs: 9 },
    } as const;
    return render(
      <Timeline
        active
        events={[]}
        activity={activityLike({
          ...feed,
          turns: [{ turnId: "turn-branch", messages: [], tools: [tool], truncated: false }],
        })}
        questions={IDLE_QUESTIONS}
      />,
    ).container;
  }

  it.each([
    ["verified-commit-required", "verified commit for this run"],
    ["github-origin-required", "origin remote must point"],
    ["github-connection-required", "GitHub connection for this repository"],
  ] as const)("names the failed delivery prerequisite %s", (gitOutcome, sentence) => {
    const name =
      gitOutcome === "verified-commit-required" ? "keiko_git_push" : "keiko_pull_request";
    const container = failedDelivery(name, { gitOutcome });
    expect(container.querySelector("[data-tool-state]")).toHaveAttribute(
      "data-tool-state",
      "not-done",
    );
    expect(container).toHaveTextContent(sentence);
    expect(container).not.toHaveTextContent("The tool could not complete this step.");
  });

  it.each([
    [{ gitOutcome: "waiting-for-approval" }, "failed"],
    [{ gitOutcome: "prepared" }, "failed"],
    [{}, "failed"],
    [{ gitOutcome: "verified-commit-required", exitCode: 1 }, "exited"],
  ] as const)("shows a failed push with %j as %s", (presentation, state) => {
    const container = failedDelivery("keiko_git_push", presentation);
    expect(container.querySelector("[data-tool-state]")).toHaveAttribute("data-tool-state", state);
  });

  // Lab U-24: a task branch refused as not-on-base read the generic policy sentence. Each closed
  // branch word names its own cause; the policy and authority refusals keep the generic one.
  it.each([
    ["branch-invalid-name", "not a branch name Keiko will create"],
    ["branch-protected-name", "protected name such as main or dev"],
    ["branch-exists", "a branch with that name already exists"],
    ["branch-not-on-base", "already on a task branch"],
    ["branch-not-local-checkout", "only in a Local checkout"],
    ["branch-executable-filters", "executable Git filters"],
    ["branch-preflight", "repository condition that blocks the branch"],
    ["commit-protected-branch", "does not commit there. Use a task branch"],
    ["blocked", "policy or authority checks refused"],
  ] as const)("explains the refused task branch %s precisely", (gitOutcome, sentence) => {
    const feed = feedWithGitOutcomes();
    const tool = {
      callId: "branch-1",
      tool: "keiko_git",
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome, bridgeDurationMs: 9 },
    } as const;
    const { container } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike({
          ...feed,
          turns: [{ turnId: "turn-branch", messages: [], tools: [tool], truncated: false }],
        })}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent(sentence);
    if (gitOutcome !== "blocked") expect(container).not.toHaveTextContent("policy or authority");
  });

  // The result card says why a commit, push or pull request did not happen; no card speaks of a stage.
  it.each([
    ["keiko_git_commit", undefined, false],
    ["keiko_git_push", undefined, false],
    ["keiko_pull_request", undefined, false],
    ["keiko_git_execute", undefined, false],
    ["keiko_git_execute", "stage", true],
    ["keiko_git_stage", "unstage", true],
    ["keiko_git_branch", undefined, true],
  ] as const)("opens a refused %s (%s) to its reason: %s", (tool, gitAction, open) => {
    const refused = {
      callId: "refused",
      tool,
      state: "succeeded",
      occurredAt: AT,
      presentation: {
        gitOutcome: "blocked",
        ...(gitAction === undefined ? {} : { gitAction }),
      },
    } as const;
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike({
          ...feedWithGitOutcomes(),
          turns: [{ turnId: "turn", messages: [], tools: [refused], truncated: false }],
        })}
        questions={IDLE_QUESTIONS}
      />,
    );
    const card = container.querySelector<HTMLDetailsElement>('[data-tool-state="not-done"]');
    expect(card?.open).toBe(open);
  });

  // Lab T37 (2026-11-07, #4271): a commit Keiko refused showed "Git commit - Succeeded". A refused
  // Git step reads as not done, with its reason inside.
  it("shows a refused Git step as not done instead of succeeded", () => {
    const { container } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithGitOutcomes())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const notDone = [
      ...container.querySelectorAll<HTMLDetailsElement>('[data-tool-state="not-done"]'),
    ];
    expect(notDone).toHaveLength(7);
    for (const card of notDone) {
      expect(card.open).toBe(true);
      expect(card.querySelector('[data-state="not-done"]')).toHaveTextContent("Not done");
      expect(card).not.toHaveTextContent("Succeeded");
    }
    const text = notDone.map((card) => card.textContent ?? "").join("\n");
    expect(text).toContain("the verification of the staged change failed");
    expect(text).toContain("no passing verification covers the staged change");
    expect(text).toContain("part of the change is not staged yet");
    expect(text).toContain("files open in the editor hold unsaved changes");
    expect(text).toContain("policy or authority checks refused");
    expect(text).toContain("changed after this step was proposed");
    expect(text).toContain("failed or its result is uncertain");

    const waiting = container.querySelector<HTMLDetailsElement>(
      '[data-tool-state="waiting-for-approval"]',
    );
    expect(waiting?.open).toBe(true);
    expect(waiting).toHaveTextContent("Waiting for approval");
    expect(waiting).not.toHaveTextContent("Succeeded");

    const done = container.querySelectorAll<HTMLDetailsElement>('[data-tool-state="succeeded"]');
    expect(done).toHaveLength(1);
    expect(done[0]).toHaveTextContent("Succeeded");
    expect(done[0]?.open).toBe(false);
    // A carried-out step says no more than its badge.
    expect(done[0]).not.toHaveTextContent("Keiko carried out this step.");
  });

  // Seen in the 1.5.9 release walk (#4491): in Full access the governed commit first answers
  // "approval required" with a proposal and a later step carries it out under the task's authority.
  // The proposal's row read "Waiting for approval" for good, beside the commit that happened.
  it("shows a Git proposal a later step took up as prepared, not as waiting for approval", () => {
    const feed = feedWithRepeatedTools();
    const proposal = {
      callId: "git-commit-proposal",
      tool: "keiko_git_commit",
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome: "waiting-for-approval", bridgeDurationMs: 9 },
    } as const;
    const carriedOut = {
      callId: "git-commit-execute",
      tool: "keiko_git_execute",
      state: "succeeded",
      occurredAt: "2026-08-23T09:52:09.000Z",
      presentation: { gitOutcome: "completed", bridgeDurationMs: 9 },
    } as const;
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike({
          ...feed,
          turns: [
            {
              turnId: "turn-commit",
              messages: [],
              tools: [proposal, carriedOut],
              truncated: false,
            },
          ],
        })}
        questions={IDLE_QUESTIONS}
      />,
    );

    expect(container.querySelector('[data-tool-state="waiting-for-approval"]')).toBeNull();
    expect(container.querySelector('[data-tool-state="prepared"]')).toBeNull();
    const committed = container.querySelector<HTMLDetailsElement>('[data-tool-state="committed"]');
    expect(committed?.open).toBe(false);
    expect(committed).toHaveTextContent("Committed");
    expect(committed).not.toHaveTextContent("Prepared");
    expect(committed).not.toHaveTextContent("Succeeded");
  });

  // Live, Full access (#4491): the commit proposal is answered as prepared, policy executes it, and
  // the proposal row kept reading "Prepared" beside the "Git operation - Succeeded" row.
  it("shows an authorized commit proposal as committed once its execute step succeeded", () => {
    const feed = feedWithRepeatedTools();
    const tools = [
      {
        callId: "git-commit-proposal",
        tool: "keiko_git_commit",
        state: "succeeded",
        occurredAt: AT,
        presentation: { gitOutcome: "prepared", bridgeDurationMs: 9 },
      },
      {
        callId: "git-commit-execute",
        tool: "keiko_git_execute",
        state: "succeeded",
        occurredAt: AT,
        presentation: { gitOutcome: "completed", bridgeDurationMs: 9 },
      },
    ] as const;
    const { container } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike({
          ...feed,
          turns: [{ turnId: "turn-commit", messages: [], tools: [...tools], truncated: false }],
        })}
        questions={IDLE_QUESTIONS}
      />,
    );

    expect(container.querySelector('[data-tool-state="prepared"]')).toBeNull();
    expect(container.querySelector('[data-tool-state="committed"]')).toHaveTextContent("Committed");
  });

  // Lab 2026-11-27 (Full access): a proposal the policy authorized needs no decision, and a run that
  // is over cannot be waiting for one. Neither may read "Waiting for approval".
  it("shows a proposal that needs no decision as prepared, in a live and a finished run", () => {
    const proposal = {
      callId: "git-commit-proposal",
      tool: "keiko_git_commit",
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome: "prepared", bridgeDurationMs: 9 },
    } as const;
    for (const active of [true, false]) {
      const { container, unmount } = render(
        <Timeline
          active={active}
          events={[]}
          activity={activityLike({
            ...feedWithRepeatedTools(),
            turns: [{ turnId: "turn-commit", messages: [], tools: [proposal], truncated: false }],
          })}
          questions={IDLE_QUESTIONS}
        />,
      );
      expect(container.querySelector('[data-tool-state="waiting-for-approval"]')).toBeNull();
      expect(container.querySelector('[data-tool-state="prepared"]')).toHaveTextContent("Prepared");
      unmount();
    }
  });

  it("never leaves a Git proposal waiting for approval once the run is over", () => {
    const proposal = {
      callId: "git-commit-proposal",
      tool: "keiko_git_commit",
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome: "waiting-for-approval", bridgeDurationMs: 9 },
    } as const;
    const view = (active: boolean): ReactElement => (
      <Timeline
        active={active}
        events={[]}
        activity={activityLike({
          ...feedWithRepeatedTools(),
          turns: [{ turnId: "turn-commit", messages: [], tools: [proposal], truncated: false }],
        })}
        questions={IDLE_QUESTIONS}
      />
    );
    const { container, rerender } = render(view(true));
    expect(container.querySelector('[data-tool-state="waiting-for-approval"]')).not.toBeNull();
    rerender(view(false));
    expect(container.querySelector('[data-tool-state="waiting-for-approval"]')).toBeNull();
    const ended = container.querySelector('[data-tool-state="not-done"]');
    expect(ended).not.toBeNull();
    // The sentence follows the badge: a finished run's step is not done, never "waiting".
    expect(ended).toHaveTextContent("Not done: the step failed or its result is uncertain.");
    expect(container).not.toHaveTextContent("Waiting for a decision");
  });

  // The relocation of the waiting pins to a live run must not lose the finished-run coverage of every
  // other Git word: each reads as not done with its own reason, and the one that waited does too.
  it("shows every unfinished Git word as not done in a run that is over", () => {
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWithGitOutcomes())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const notDone = container.querySelectorAll<HTMLDetailsElement>('[data-tool-state="not-done"]');
    expect(notDone).toHaveLength(8);
    for (const card of notDone) expect(card).not.toHaveTextContent("Succeeded");
    expect(container).toHaveTextContent("policy or authority checks refused");
    expect(container).toHaveTextContent("changed after this step was proposed");
    expect(container.querySelector('[data-tool-state="waiting-for-approval"]')).toBeNull();
  });

  // Audit of 72be7da6f: only a completed execute takes a proposal up. A proposal still waiting while
  // the run reads on, or one whose execute was refused or failed, keeps saying so.
  it.each([
    ["the proposal is the last step", []],
    [
      "an unrelated step follows",
      [{ callId: "read-after", tool: "read", state: "succeeded", occurredAt: AT }],
    ],
    [
      "its execute was refused",
      [
        {
          callId: "git-execute-refused",
          tool: "keiko_git_execute",
          state: "succeeded",
          occurredAt: AT,
          presentation: { gitOutcome: "not-done", bridgeDurationMs: 9 },
        },
      ],
    ],
    [
      "its execute failed",
      [
        {
          callId: "git-execute-failed",
          tool: "keiko_git_execute",
          state: "failed",
          occurredAt: AT,
          failureOrigin: "tool-error",
        },
      ],
    ],
  ] as const)("keeps a Git proposal waiting for approval when %s", (_case, later) => {
    const feed = feedWithRepeatedTools();
    const proposal = {
      callId: "git-commit-proposal",
      tool: "keiko_git_commit",
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome: "waiting-for-approval", bridgeDurationMs: 9 },
    } as const;
    const { container } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike({
          ...feed,
          turns: [
            { turnId: "turn-commit", messages: [], tools: [proposal, ...later], truncated: false },
          ],
        })}
        questions={IDLE_QUESTIONS}
      />,
    );

    expect(container.querySelector('[data-tool-state="prepared"]')).toBeNull();
    expect(container.querySelector('[data-tool-state="waiting-for-approval"]')).not.toBeNull();
  });

  // CodeRabbit on #4568: several proposals can stay open and the facade lets any be redeemed. The
  // row carries no proposal id, so one completed execute must not mark a guessed proposal prepared.
  it("keeps several open Git proposals waiting until as many executes completed", () => {
    const feed = feedWithRepeatedTools();
    const waiting = (callId: string, tool: string): CodingSafeActivityTool => ({
      callId,
      tool,
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome: "waiting-for-approval", bridgeDurationMs: 9 },
    });
    const execute = (callId: string): CodingSafeActivityTool => ({
      callId,
      tool: "keiko_git_execute",
      state: "succeeded",
      occurredAt: AT,
      presentation: { gitOutcome: "completed", bridgeDurationMs: 9 },
    });
    const renderTools = (tools: readonly CodingSafeActivityTool[]): HTMLElement =>
      render(
        <Timeline
          active
          events={[]}
          activity={activityLike({
            ...feed,
            turns: [
              {
                turnId: "turn-open",
                messages: [],
                tools: [...tools],
                truncated: false,
              },
            ],
          })}
          questions={IDLE_QUESTIONS}
        />,
      ).container;
    const proposals = [
      waiting("commit-proposal", "keiko_git_commit"),
      waiting("stage-proposal", "keiko_git_stage"),
    ];

    const oneRedeemed = renderTools([...proposals, execute("exec-1")]);
    expect(oneRedeemed.querySelectorAll('[data-tool-state="waiting-for-approval"]')).toHaveLength(
      2,
    );
    expect(oneRedeemed.querySelector('[data-tool-state="prepared"]')).toBeNull();
    oneRedeemed.remove();

    const bothRedeemed = renderTools([...proposals, execute("exec-1"), execute("exec-2")]);
    expect(bothRedeemed.querySelectorAll('[data-tool-state="committed"]')).toHaveLength(1);
    expect(bothRedeemed.querySelectorAll('[data-tool-state="carried-out"]')).toHaveLength(1);
    expect(bothRedeemed.querySelector('[data-tool-state="prepared"]')).toBeNull();
    expect(bothRedeemed.querySelector('[data-tool-state="waiting-for-approval"]')).toBeNull();
  });

  // Audit of the U-40/U-49 merge: a ready stage proposal (Full access, no outcome) is still open,
  // so one completed execute redeems one of two open proposals and the commit stays waiting.
  it("counts a ready stage proposal as open, so one execute leaves a later commit waiting", () => {
    const tools: CodingSafeActivityTool[] = [
      {
        callId: "stage-ready",
        tool: "keiko_git_stage",
        state: "succeeded",
        occurredAt: AT,
        presentation: { bridgeDurationMs: 9 },
      },
      {
        callId: "commit-proposal",
        tool: "keiko_git_commit",
        state: "succeeded",
        occurredAt: AT,
        presentation: { gitOutcome: "waiting-for-approval", bridgeDurationMs: 9 },
      },
      {
        callId: "exec-1",
        tool: "keiko_git_execute",
        state: "succeeded",
        occurredAt: AT,
        presentation: { gitOutcome: "completed", bridgeDurationMs: 9 },
      },
    ];
    const { container } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike({
          ...feedWithRepeatedTools(),
          turns: [{ turnId: "turn-ready", messages: [], tools, truncated: false }],
        })}
        questions={IDLE_QUESTIONS}
      />,
    );

    expect(container.querySelectorAll('[data-tool-state="waiting-for-approval"]')).toHaveLength(1);
    expect(container.querySelector('[data-tool-state="committed"]')).toBeNull();
    expect(container.querySelector('[data-tool-state="prepared"]')).toBeNull();
  });

  // U-49 (real macOS Full-access run, 2026-11-28): an unstage proposal read "Git stage" and every
  // execute read "Git operation", so the run's Git rows could not be told apart.
  describe("names the Git action a row stands for (U-49)", () => {
    const titles = (tools: readonly CodingSafeActivityTool[]): string[] => {
      const { container, unmount } = render(
        <Timeline
          active
          events={[]}
          activity={activityLike({
            ...feedWithRepeatedTools(),
            turns: [{ turnId: "turn-git", messages: [], tools: [...tools], truncated: false }],
          })}
          questions={IDLE_QUESTIONS}
        />,
      );
      // Completed steps fold into a closed "N steps" group that mounts its rows when opened.
      for (const summary of container.querySelectorAll("[data-timeline-kind='group'] summary")) {
        fireEvent.click(summary);
      }
      const found = [...container.querySelectorAll("p[title^='keiko_git']")].map(
        (node) => node.textContent ?? "",
      );
      unmount();
      return found;
    };
    const proposal = (
      callId: string,
      tool: string,
      presentation: NonNullable<CodingSafeActivityTool["presentation"]>,
    ): CodingSafeActivityTool => ({
      callId,
      tool,
      state: "succeeded",
      occurredAt: AT,
      presentation,
    });
    const execute = (
      callId: string,
      gitOutcome: "completed" | "not-done",
    ): CodingSafeActivityTool =>
      proposal(callId, "keiko_git_execute", { gitOutcome, bridgeDurationMs: 9 });

    it("reads an unstage proposal as an unstage and a stage proposal as a stage", () => {
      expect(
        titles([
          proposal("unstage", "keiko_git_stage", { gitAction: "unstage" }),
          proposal("stage", "keiko_git_stage", { gitAction: "stage" }),
          proposal("legacy", "keiko_git_stage", { bridgeDurationMs: 9 }),
        ]),
      ).toEqual(["Git unstage", "Git stage", "Git stage"]);
    });

    it.each([
      ["a commit", "keiko_git_commit", { gitOutcome: "prepared" }, "Git commit"],
      ["a stage", "keiko_git_stage", { gitAction: "stage" }, "Git stage"],
      ["an unstage", "keiko_git_stage", { gitAction: "unstage" }, "Git unstage"],
    ] as const)(
      "names the execute after the one open proposal, %s",
      (_case, tool, shown, label) => {
        expect(titles([proposal("only", tool, shown), execute("exec", "completed")])).toEqual([
          label,
          label,
        ]);
      },
    );

    it("names a refused execute after its one open proposal too", () => {
      expect(
        titles([
          proposal("commit", "keiko_git_commit", { gitOutcome: "prepared" }),
          execute("refused", "not-done"),
        ]),
      ).toEqual(["Git commit", "Git commit"]);
    });

    // Audit of 488d2c939: a branch or sync proposal is open too, so one unredeemed stage proposal
    // followed by a branch proposal leaves two open and the execute must not guess "Git stage".
    it.each([
      ["keiko_git_branch", "Create task branch"],
      ["keiko_git_sync", "Git sync"],
    ] as const)("counts a %s proposal among the open ones", (tool, label) => {
      expect(
        titles([
          proposal("stage", "keiko_git_stage", { gitAction: "stage" }),
          proposal("other", tool, { gitOutcome: "waiting-for-approval" }),
          execute("which", "completed"),
        ]),
      ).toEqual(["Git stage", label, "Git operation"]);
    });

    it("keeps the generic label with no open proposal or with several", () => {
      expect(titles([execute("alone", "completed")])).toEqual(["Git operation"]);
      expect(
        titles([
          proposal("a", "keiko_git_commit", { gitOutcome: "prepared" }),
          proposal("b", "keiko_git_stage", { gitAction: "stage" }),
          execute("which", "completed"),
        ]),
      ).toEqual(["Git commit", "Git stage", "Git operation"]);
    });
  });

  // Lab T37 audit (#4271): a refused Git step between succeeded calls must not fold into the
  // collapsed "N steps" group, where its reason would hide behind a success summary.
  it("keeps a refused Git step out of the group of succeeded steps", () => {
    const feed = feedWithGitOutcomes();
    const plain = (
      callId: string,
    ): AvailableCodingSafeActivityFeed["turns"][number]["tools"][number] => ({
      callId,
      tool: callId.startsWith("read") ? "read" : "glob",
      state: "succeeded",
      occurredAt: AT,
    });
    const refused = feed.turns[0]?.tools.find((tool) => tool.callId === "git-verification-missing");
    if (refused === undefined) throw new Error("fixture lacks the refused commit");
    const tools = [plain("read-1"), plain("glob-1"), refused, plain("read-2"), plain("glob-2")];
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike({
          ...feed,
          turns: [{ turnId: "turn-git", messages: [], tools, truncated: false }],
        })}
        questions={IDLE_QUESTIONS}
      />,
    );
    const card = container.querySelector('[data-tool-state="not-done"]');
    expect(card).not.toBeNull();
    expect(card?.closest('[data-timeline-kind="group"]')).toBeNull();
    expect(container.querySelectorAll('[data-timeline-kind="group"]')).toHaveLength(2);
  });

  it("shows a refused Git step in German as not done", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const { container } = render(
        <I18nProvider>
          <Timeline
            active
            events={[]}
            activity={activityLike(feedWithGitOutcomes())}
            questions={IDLE_QUESTIONS}
          />
        </I18nProvider>,
      );
      const notDone = [...container.querySelectorAll('[data-tool-state="not-done"]')];
      expect(notDone).toHaveLength(7);
      for (const card of notDone) {
        expect(card.textContent).toContain("Nicht durchgeführt");
        expect(card.textContent).not.toContain("Erfolgreich");
      }
      expect(notDone[0]?.textContent).toContain("Nicht committet");
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("does not let a verification outcome change a call that did not fail", () => {
    const feed = feedWithVerificationOutcomes();
    const tool = feed.turns[0]?.tools[0];
    if (tool === undefined) throw new Error("expected tool fixture");
    const cancelled = { ...tool, callId: "verify-cancelled", state: "cancelled" as const };
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike({
          ...feed,
          turns: [{ turnId: "turn-cancelled", messages: [], tools: [cancelled], truncated: false }],
        })}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container.querySelector('[data-tool-state="cancelled"]')).not.toBeNull();
    expect(container.querySelector('[data-tool-state="waiting-for-trust"]')).toBeNull();
  });

  it("explains the verification outcomes in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const { container } = render(
        <I18nProvider>
          <Timeline
            active={false}
            events={[]}
            activity={activityLike(feedWithVerificationOutcomes())}
            questions={IDLE_QUESTIONS}
          />
        </I18nProvider>,
      );
      const text = (state: string): string =>
        container.querySelector(`[data-tool-state="${state}"]`)?.textContent ?? "";
      expect(container).toHaveTextContent("noch nicht erlaubt");
      expect(container).not.toHaveTextContent("Wartet auf Freigabe");
      expect(text("no-runnable-steps")).toContain("Nichts auszuführen");
      expect(text("no-runnable-steps")).toContain("für diese Änderung keine gefunden");
      expect(text("no-runnable-steps")).not.toContain("definiert kein Skript");
      expect(text("not-run")).toContain("Nicht ausgeführt");
      expect(container).toHaveTextContent("übersprungen, abgelehnt oder abgebrochen");
      expect(text("failed")).toContain("Fehlgeschlagen");
      expect(text("failed")).toContain("Die Prüfung ist fehlgeschlagen.");
      expect(text("failed")).not.toContain("Das Modell hat die fehlerhaften Stellen erhalten");
      expect(text("succeeded")).toContain("bestanden");
      expect(text("isolation-unavailable")).toContain("Hier nicht möglich");
      const isolated = text("isolation-unavailable");
      expect(isolated).toContain("Keiko konnte die Prüfung auf diesem Computer nicht starten.");
      expect(isolated).not.toMatch(/Windows|macOS/u);
      expect(isolated).toContain("Bitte deine IT, Keikos Hilfsprogramm freizugeben.");
      expect(isolated).not.toMatch(/neu installieren|Deine Änderung bleibt erhalten/iu);
      expect(text("scripts-refused")).toContain("Hier nicht möglich");
      expect(text("scripts-refused")).toContain(
        "Windows hat eine Skriptdatei nicht ausgeführt, die diese Prüfung braucht.",
      );
      expect(text("scripts-refused")).toContain("wo Skriptdateien erlaubt sind");
      expect(text("dependencies-unavailable")).toContain("Abhängigkeiten fehlen");
      expect(text("dependencies-unavailable")).toContain(
        "Die Abhängigkeiten des Projekts ließen sich nicht installieren.",
      );
      expect(text("dependencies-unavailable")).toContain(
        "Prüfe die Paketquelle in den Einstellungen.",
      );
      expect(text("dependencies-unavailable")).not.toContain(
        "Installiere die Abhängigkeiten selbst",
      );
      for (const state of [
        "no-runnable-steps",
        "not-run",
        "isolation-unavailable",
        "scripts-refused",
        "dependencies-unavailable",
      ]) {
        expect(text(state)).not.toContain("Fehlgeschlagen");
      }
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  // #4698 review: a managed recall row names how many memories came back, never their text.
  it.each([
    [3, "Memories returned: 3."],
    [0, "No memory was returned."],
  ])(
    "names a managed recall's memory count (%i) as history, with no promised list",
    (count, text) => {
      const feed = feedWithPresentedTools();
      const recall = {
        callId: "recall-1",
        tool: "keiko-memory_memory.recall",
        state: "succeeded" as const,
        occurredAt: AT,
        presentation: { memoryRecallCount: count },
      };
      const { container } = render(
        <Timeline
          active={false}
          events={[]}
          activity={activityLike({
            ...feed,
            turns: [{ turnId: "turn-recall", messages: [], tools: [recall], truncated: false }],
          })}
          questions={IDLE_QUESTIONS}
        />,
      );
      const group = container.querySelector<HTMLDetailsElement>(`.${styles.cmpToolGroup}`);
      if (group !== null) fireEvent.click(group.querySelector("summary")!);
      const row = container.querySelector("details:not([open])");
      if (row !== null) fireEvent.click(row.querySelector("summary")!);
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.queryByText(/Memories used/)).toBeNull();
    },
  );

  it("keeps each presented call visible with precise canonical facts", () => {
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWithPresentedTools())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const group = container.querySelector<HTMLDetailsElement>(`.${styles.cmpToolGroup}`);
    if (group === null) throw new Error("expected completed tool group");
    fireEvent.click(group.querySelector("summary")!);
    expect(screen.getByText("packages/ui/deep/First.tsx")).toBeInTheDocument();
    expect(screen.getByText("packages/ui/deep/Second.tsx")).toBeInTheDocument();
    expect(screen.getByText("Read: 120 bytes · Whole file: 800 lines")).toBeInTheDocument();
    expect(screen.getByText("Returned paths: 2")).toBeInTheDocument();
    // A call shorter than a second names no duration (owner order 2026-11-25: from 1 s on).
    expect(container).not.toHaveTextContent("15 ms");
    // The refusal reads as a sentence, never the raw code.
    expect(
      screen.getByText("The file changed since the last read. Ask Keiko to read it again."),
    ).toBeInTheDocument();
    expect(container).not.toHaveTextContent("CONTENT_HASH_MISMATCH");
    expect(screen.getByText("Affected file: packages/ui/deep/Conflict.tsx")).toBeInTheDocument();
    expect(container.querySelectorAll('[data-timeline-kind="tool"]')).toHaveLength(4);
  });

  it.each([false, true])(
    "retains terminal activity recovery with existing content: %s",
    (hasContent) => {
      const activity = {
        ...activityLike(hasContent ? feedWithBlankAgentMessage() : bareFeed()),
        status: "disconnected" as const,
      };
      render(
        <Timeline active={false} events={[]} activity={activity} questions={IDLE_QUESTIONS} />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Reconnect activity" }));
      expect(activity.retry).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [{ truncated: true }, "Activity truncated."],
    [{ droppedEventCount: 2 }, "2 update(s) omitted."],
  ])("retains terminal reconstruction warnings for an empty feed: %s", (loss, warning) => {
    render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike({ ...bareFeed(), ...loss })}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(screen.getByText(warning)).toBeVisible();
  });

  it("uses per-kind default heights for the pre-measurement virtualized window", () => {
    // 101 events forces the virtual mode; only 96 rows render and the tail sits behind a spacer.
    const events = Array.from({ length: 101 }, (_, index) => event(index + 1));
    const { container } = render(
      <Timeline events={events} activity={activityLike(bareFeed())} questions={IDLE_QUESTIONS} />,
    );
    fireEvent.click(screen.getByText("Run details"));

    const [tailSpacer] = spacers(container);
    // Pre-fix behaviour was `(items - end) * 64` = 5 * 64 = 320. The event default is 88, so the
    // tail spacer for 5 event rows must be 440 (5 * 88) — this assertion fails with the old
    // uniform-64 arithmetic and passes with the per-kind-defaults virtualizer.
    expect(tailSpacer).toBe(440);
  });

  it("uses measured row heights when translating scroll offsets to a start index", () => {
    // Two paint-and-rerender passes are required for the measurement cache to converge here:
    // the first pass measures the initially rendered rows (0..95); the second pass — after
    // scrolling shifts the visible window — measures the newly rendered rows. Rows that are
    // never in either window (skipped middle rows) stay at the per-kind default height, which
    // is correct behaviour and does not affect this assertion because the head spacer only
    // sums cumulative heights up to the start index, and after a deep scroll the start index
    // lands inside the measured tail window.
    // With 500 events measured at 240 px each, scrolling to y = 50000 must land the start
    // index deep in the measured range: 50000/240 = 208, minus overscan → ~200. The head
    // spacer is then cumulative[200] = 200 * 240 = 48 000. The pre-fix uniform 64 px caps
    // start at items.length - VISIBLE_ROWS = 404 and produces 404 * 64 = 25 856 — which is
    // strictly less than any assertion above 40 000.
    const events = Array.from({ length: 500 }, (_, index) => event(index + 1));
    const geometry = installStreamGeometry();
    onTestFinished(() => {
      geometry.restore();
    });
    const view = render(
      <InStream>
        <Timeline events={events} activity={activityLike(bareFeed())} questions={IDLE_QUESTIONS} />
      </InStream>,
    );
    fireEvent.click(screen.getByText("Run details"));
    // The first frame reads the stream at the list's top: the oldest rows render and measure.
    geometry.flush();
    paintRowHeights(view.container, () => 240);
    view.rerender(
      <InStream>
        <Timeline events={events} activity={activityLike(bareFeed())} questions={IDLE_QUESTIONS} />
      </InStream>,
    );
    // The stream that scrolls the list moved 50 000 px into it.
    geometry.scrollTo(50_000);
    paintRowHeights(view.container, () => 240);
    view.rerender(
      <InStream>
        <Timeline events={events} activity={activityLike(bareFeed())} questions={IDLE_QUESTIONS} />
      </InStream>,
    );

    const [headSpacer] = spacers(view.container);
    expect(headSpacer).toBeGreaterThan(40_000);
  });

  it("virtualizes at most 96 rows even when the pre-measurement estimate would round differently", () => {
    const events = Array.from({ length: 500 }, (_, index) => event(index + 1));
    const { container } = render(
      <Timeline events={events} activity={activityLike(bareFeed())} questions={IDLE_QUESTIONS} />,
    );
    fireEvent.click(screen.getByText("Run details"));

    const rows = container.querySelectorAll(`.${styles.timeline} > li:not([aria-hidden])`);
    expect(rows).toHaveLength(96);
  });

  it("renders a tall plan card in the non-virtualized window", () => {
    // A 64-step plan card is one row logically but visually 800+ px tall; it must render in a
    // short feed regardless of how far off the pre-fix fixed-row estimate would be.
    const events = Array.from({ length: 10 }, (_, index) => event(index + 1));
    const { container } = render(
      <Timeline
        events={events}
        activity={activityLike(feedWithPlan(64))}
        questions={IDLE_QUESTIONS}
      />,
    );
    const planRow = container.querySelector('[data-timeline-kind="plan"]');
    expect(planRow).not.toBeNull();
    expect(planRow?.querySelectorAll("[data-plan-state]")).toHaveLength(64);
  });

  it("does not render empty coding-agent message rows", () => {
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithBlankAgentMessage())}
        questions={IDLE_QUESTIONS}
      />,
    );

    expect(container.querySelectorAll('[data-timeline-kind="message"]')).toHaveLength(1);
    expect(container).toHaveTextContent("Visible answer");
  });

  it("keeps a model's sandbox report in the answer, even when it resembles a notice (N317)", () => {
    const report = "I could not find the sandbox. The command finished.";
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithMarkdownAnswer("assistant", report))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container.querySelector('[data-message-role="assistant"]')).toHaveTextContent(report);
    expect(container.querySelector('[data-message-origin="keiko"]')).toBeNull();
    expect(screen.queryByTestId("coding-runtime-process-guard")).toBeNull();
  });

  it("renders assistant activity messages with the safe markdown renderer", () => {
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithMarkdownAnswer("assistant"))}
        questions={IDLE_QUESTIONS}
      />,
    );

    const message = container.querySelector('[data-message-role="assistant"]');
    expect(message?.querySelector(".sm-root")).not.toBeNull();
    expect(message?.querySelector("strong")?.textContent).toBe("TypeScript ~6.0.3");
    expect(message?.querySelector(".sm-inline-code")?.textContent).toBe("~6.0.3");
    expect(message?.querySelector("li")?.textContent).toBe("Read package.json");
    expect(message?.textContent).not.toContain("**TypeScript");
  });

  it("keeps operator activity messages as plain text, not markdown", () => {
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithMarkdownAnswer("user"))}
        questions={IDLE_QUESTIONS}
      />,
    );

    const message = container.querySelector('[data-message-role="user"]');
    expect(message?.querySelector(".sm-root")).toBeNull();
    expect(message?.querySelector("strong")).toBeNull();
    expect(message?.textContent).toContain("**TypeScript `~6.0.3`**");
  });

  it("groups repeated successful tool activity without hiding failures", () => {
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithRepeatedTools())}
        questions={IDLE_QUESTIONS}
      />,
    );

    const rows = container.querySelectorAll('[data-timeline-kind="tool"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Workspace discovery");
    expect(rows[0]).toHaveTextContent("2 calls");
    // The failure stays a row of its own and names its origin.
    expect(rows[1]).toHaveTextContent("Tool error");
  });

  it("shows a failed run separately from earlier successful workspace calls", () => {
    const failure: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      kind: "status",
      state: "failed",
      occurredAt: "2026-07-19T12:00:01.000Z",
      failureCode: "runtime-failed",
    };
    const { container } = render(
      <Timeline
        events={[failure]}
        activity={activityLike(feedWithRepeatedTools())}
        questions={IDLE_QUESTIONS}
      />,
    );

    const rows = container.querySelectorAll("[data-timeline-kind]");
    expect(rows[0]).toHaveTextContent("Workspace discovery");
    expect(rows[0]).toHaveTextContent("2 calls");
    expect(rows[2]).toHaveTextContent("Coding run failed");
    expect(rows[2]).toHaveAttribute("data-event-tone", "attention");
    expect(rows[2]).toHaveAttribute("data-severity", "error");
    expect(rows[2]).not.toHaveTextContent("Seq.");
    expect(rows[2]).not.toHaveTextContent("runtime-failed");
  });

  // keiko-lab #54: a too long conversation is amber, not red; the runtime may recover from it.
  it("marks a too long conversation as a warning", () => {
    const overflow: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      kind: "runtime-event",
      eventKind: "failure-redacted",
      failureCode: "context-overflow",
    };
    const { container } = render(
      <Timeline
        events={[overflow]}
        activity={activityLike(feedWithRepeatedTools())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const row = container.querySelector("[data-timeline-kind][data-severity]");
    expect(row).toHaveAttribute("data-severity", "warning");
  });

  it.each(["model-turn-failed", "envelope-duration-exhausted"] as const)(
    "advises on a too long conversation only when the run ended on it (%s)",
    (code) => {
      const overflow: CodingWorkbenchRuntimeSseEvent = {
        ...event(5),
        kind: "runtime-event",
        eventKind: "failure-redacted",
        failureCode: "context-overflow",
      };
      const ended: CodingWorkbenchRuntimeSseEvent = {
        ...event(6),
        kind: "status",
        state: "failed",
        failureCode: code,
      };
      const { container } = render(
        <Timeline
          events={[overflow, ended]}
          activity={activityLike(feedWithRepeatedTools())}
          questions={IDLE_QUESTIONS}
        />,
      );
      expect(container.textContent.includes("Start a new coding task")).toBe(
        code === "model-turn-failed",
      );
    },
  );

  // F9 (#3873, live Gemma qualification): a run its time limit ended read "The model or a
  // Workbench guard rejected this turn" and then "The coding run ended with an internal error". The
  // settled failure now names the exhausted time limit with its next step, and nothing on the
  // timeline claims an internal error.
  it("names the exhausted time limit on the failed run instead of an internal error", async () => {
    const turnRejected: CodingWorkbenchRuntimeSseEvent = {
      schemaVersion: "1",
      cursor: "cursor-4",
      sequence: 4,
      occurredAt: AT,
      kind: "runtime-event",
      runId: "run-1",
      state: "running",
      revision: 4,
      eventKind: "failure-redacted",
      failureCode: "turn-rejected",
    };
    const failure: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      kind: "status",
      state: "failed",
      occurredAt: "2026-07-19T12:00:01.000Z",
      failureCode: "envelope-duration-exhausted",
    };
    const { container } = render(
      <Timeline
        events={[turnRejected, failure]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );

    const settled = [...container.querySelectorAll('[data-timeline-kind="event"]')].at(-1);
    expect(settled).toHaveTextContent("Coding run failed");
    expect(settled).toHaveAttribute("data-event-tone", "attention");
    expect(settled).toHaveTextContent(/used up its time limit/iu);
    expect(settled).toHaveTextContent(/start the task again as a new run/iu);
    expect(settled).toHaveTextContent("KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES");
    expect(settled).toHaveTextContent(/up to 480 minutes/iu);
    expect(settled).toHaveTextContent(/restart Keiko after changing it/iu);
    expect(settled).not.toHaveTextContent("envelope-duration-exhausted");
    expect(container).not.toHaveTextContent(/internal error/iu);

    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });

  it.each([
    ["provider-unavailable", /could not be reached, even after several tries/iu],
    ["model-turn-failed", /its last model step failed/iu],
    ["output-exhausted-repeated", /used its whole output budget again/iu],
  ] as const)("names a run that failed with %s by its cause", (failureCode, copy) => {
    const failure: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      kind: "status",
      state: "failed",
      failureCode,
    };
    const { container } = render(
      <Timeline
        events={[failure]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent(copy);
    expect(container).not.toHaveTextContent(/internal error/iu);
  });

  // F9 (#3873): run `run-272120967981827964065820685403290179367` reached its 30-minute envelope with
  // a model call in flight and read "The coding run ended with an internal error". The settled
  // failure now names the time limit and the setting that sets it.
  it("names the exhausted time limit on a run that reached its envelope's end", async () => {
    const failure: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      kind: "status",
      state: "failed",
      failureCode: "envelope-duration-exhausted",
    };
    const { container } = render(
      <Timeline
        events={[failure]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );

    const settled = [...container.querySelectorAll('[data-timeline-kind="event"]')].at(-1);
    expect(settled).toHaveTextContent("Coding run failed");
    expect(settled).toHaveTextContent(/used up its time limit/iu);
    expect(settled).toHaveTextContent("KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES");
    expect(settled).toHaveTextContent(/up to 480 minutes/iu);
    expect(settled).toHaveTextContent(/restart Keiko after changing it/iu);
    expect(settled).not.toHaveTextContent("envelope-duration-exhausted");
    expect(container).not.toHaveTextContent(/internal error/iu);
    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });

  // #3873 review: a `cancelled` run does not record who stopped it — the operator's Stop and
  // `CodingRuntimeOrchestrator.shutdown()` settle identically — so the terminal row says the run was
  // stopped and never that the operator stopped it.
  it("says a stopped run was stopped, not that it failed, and never who stopped it", async () => {
    const stopped: CodingWorkbenchRuntimeSseEvent = {
      schemaVersion: "1",
      cursor: "cursor-5",
      sequence: 5,
      occurredAt: AT,
      kind: "status",
      runId: "run-1",
      state: "cancelled",
      revision: 5,
    };
    const { container, getByText } = render(
      <Timeline
        events={[stopped]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    // A stop is not a failure: it needs no attention, so it is one of the run's details.
    expect(container.querySelector('[data-timeline-kind="event"]')).toBeNull();
    fireEvent.click(getByText("Run details"));

    const settled = [...container.querySelectorAll('[data-timeline-kind="event"]')].at(-1);
    expect(settled).toHaveTextContent("Stopped");
    expect(settled).toHaveTextContent(/this run was stopped/iu);
    expect(settled).toHaveTextContent(/nothing failed/iu);
    expect(settled).not.toHaveTextContent(/you stopped/iu);
    expect(settled).not.toHaveAttribute("data-event-tone", "attention");
    expect(container).not.toHaveTextContent(/internal error|run failed/iu);
    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });

  // The failure scenario of the review: Keiko is restarted (an update, a crash recovery or a machine
  // shutdown) while a run works. The orchestrator's shutdown ends it through the stop path, and after
  // the restart the Workbench restores the run's terminal row from its settled snapshot — which holds
  // nothing that says who stopped it, so the row must not blame the operator.
  it("does not blame the operator for the stop of a restored run settled by a shutdown", () => {
    const events = eventsWithRestoredSettlement([], {
      schemaVersion: "1",
      state: "cancelled",
      revision: 9,
      updatedAt: AT,
      runId: "run-1",
    });
    const { container } = render(
      <Timeline events={events} activity={activityLike(bareFeed())} questions={IDLE_QUESTIONS} />,
    );
    fireEvent.click(screen.getByText("Run details"));

    const settled = [...container.querySelectorAll('[data-timeline-kind="event"]')].at(-1);
    expect(settled).toHaveTextContent("Stopped");
    expect(settled).toHaveTextContent(/this run was stopped/iu);
    expect(container).not.toHaveTextContent(/you stopped|operator/iu);
  });

  it("groups completed work between answers and keeps failures outside the disclosure", () => {
    const repeated = feedWithRepeatedTools();
    const turn = repeated.turns[0];
    if (turn === undefined) throw new Error("expected a fixture turn");
    const feed = {
      ...repeated,
      turns: [
        {
          ...turn,
          tools: turn.tools.map((tool, index) =>
            index === 1 ? { ...tool, tool: "keiko_git_status" } : tool,
          ),
        },
      ],
    };
    const { container, getByText } = render(
      <Timeline events={[event(1)]} activity={activityLike(feed)} questions={IDLE_QUESTIONS} />,
    );
    const group = container.querySelector('[data-timeline-kind="group"] details');
    expect(group).not.toHaveAttribute("open");
    // The group says what the agent did, in verbs, instead of how many rows it folded.
    expect(group).toHaveTextContent("Ran 1 search · Ran 1 Git step");
    expect(group).not.toHaveTextContent("actions completed");
    expect(group).not.toHaveTextContent("Failed");
    expect(container.querySelector('[data-tool-state="failed"]')).toBeVisible();
    expect(container.querySelector('[data-event-tone="routine"]')).toBeNull();
    fireEvent.click(getByText("Run details"));
    expect(container.querySelector('[data-event-tone="routine"]')).toBeVisible();
  });

  it("marks routine, success, and attention events for quieter visual treatment", () => {
    const failed = { ...event(2), failureCode: "runtime-failed" as const };
    const succeeded = { ...event(3), state: "succeeded" as const };
    const { container } = render(
      <Timeline
        events={[event(1), failed, succeeded]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    fireEvent.click(screen.getByText("Run details"));

    expect(container.querySelector('[data-event-tone="routine"]')).not.toBeNull();
    expect(container.querySelector('[data-event-tone="attention"]')).not.toBeNull();
    expect(container.querySelector('[data-event-tone="success"]')).not.toBeNull();
  });

  // #3873 review: the facts about the model gateway are routine run details with their own titles —
  // an outage being ridden out is no attention-grade failure, and the timeline keeps them out of
  // the way until the run's details are asked for.
  it("shows the model gateway facts as routine run details with their own titles", () => {
    const retrying = { ...event(2), eventKind: "model-gateway-retrying" as const };
    const recovered = { ...event(3), eventKind: "model-gateway-recovered" as const };
    const stopped = { ...event(4), eventKind: "model-gateway-retry-stopped" as const };
    const { container } = render(
      <Timeline
        events={[retrying, recovered, stopped]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container.querySelector('[data-timeline-kind="event"]')).toBeNull();
    fireEvent.click(screen.getByText("Run details"));

    const rows = [...container.querySelectorAll('[data-timeline-kind="event"]')];
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("Model gateway unavailable, retrying");
    expect(rows[1]).toHaveTextContent("Model gateway answered again");
    expect(rows[2]).toHaveTextContent("Model gateway retry stopped");
    for (const row of rows) expect(row).toHaveAttribute("data-event-tone", "routine");
  });

  it("collapses successful tool details while leaving failed work expanded", () => {
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithRepeatedTools())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const rows = container.querySelectorAll('[data-timeline-kind="tool"] details');
    expect(rows).toHaveLength(2);
    expect(rows[0]).not.toHaveAttribute("open");
    expect(rows[1]).toHaveAttribute("open");
    const detail = rows[0] as HTMLDetailsElement;
    detail.open = true;
    fireEvent(detail, new Event("toggle"));
    // The raw tool id is the title's tooltip, never row text (owner order 2026-11-25).
    expect(detail).not.toHaveTextContent("keiko_workspace_discover");
    expect(detail.querySelector("summary [title]")).toHaveAttribute(
      "title",
      "keiko_workspace_discover",
    );
  });

  it("reports a tool disclosure only when the reader activates its summary", () => {
    // #3897 review: a failed card opens itself, and the browser announces that as a `toggle` too.
    const toggled = (expanded: boolean): readonly unknown[] => [
      "[keiko] coding workbench interaction: details-toggled",
      {
        codingWorkbenchInteraction: { interaction: "details-toggled", section: "tool", expanded },
        correlationId: undefined,
      },
    ];
    const summaryOf = (details: Element | undefined): HTMLElement => {
      const summary = details?.querySelector("summary");
      if (summary === null || summary === undefined) throw new Error("disclosure without summary");
      return summary;
    };
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    try {
      const { container } = render(
        <Timeline
          events={[]}
          activity={activityLike(feedWithRepeatedTools())}
          questions={IDLE_QUESTIONS}
        />,
      );
      const [routine, failed] = container.querySelectorAll('[data-timeline-kind="tool"] details');
      if (failed === undefined) throw new Error("failed tool card missing");
      fireEvent(failed, new Event("toggle"));
      expect(writer).not.toHaveBeenCalled();

      fireEvent.click(summaryOf(failed));
      fireEvent.click(summaryOf(routine));
      expect(writer.mock.calls).toEqual([toggled(false), toggled(true)]);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  // The tool-call card (`.toolCard`) and plan card rows are otherwise exercised only indirectly
  // through CodingWorkbenchWindow.test.tsx's full-window axe pass; this pins the Timeline's own
  // rendering of both directly, matching the per-component axe suites of its siblings.
  it("has no serious or critical axe violations with a tool card and a plan card rendered", async () => {
    const events = [event(1)];
    const feed: AvailableCodingSafeActivityFeed = {
      schemaVersion: "1",
      availability: "available",
      runId: "run-1",
      updatedAt: AT,
      turns: [
        {
          turnId: "turn-1",
          messages: [
            {
              messageId: "message-1",
              role: "assistant",
              occurredAt: AT,
              segments: [{ kind: "text", text: "Kicking off the run", truncated: false }],
              truncated: false,
            },
          ],
          tools: [{ callId: "call-1", tool: "run_tests", state: "succeeded", occurredAt: AT }],
          truncated: false,
        },
      ],
      plan: {
        revision: 1,
        anchorMessageId: "message-1",
        updatedAt: AT,
        steps: [{ text: "Step 1", state: "pending", truncated: false }],
        truncated: false,
      },
      truncated: false,
      droppedEventCount: 0,
    };
    const { container } = render(
      <Timeline events={events} activity={activityLike(feed)} questions={IDLE_QUESTIONS} />,
    );
    expect(container.querySelector('[data-timeline-kind="tool"]')).not.toBeNull();
    expect(container.querySelector('[data-timeline-kind="plan"]')).not.toBeNull();

    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });
});

it("joins short provider message IDs through the real diagnostic transport", () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  setClientDiagnosticWriter(fanOutClientDiagnostic);
  try {
    const feed = feedWithPlan(0);
    const turns = feed.turns.map((turn) => ({
      ...turn,
      messages: turn.messages.map((message) => ({
        ...message,
        messageId: "msg_1",
        segments: [{ kind: "text" as const, text: "5. Continued item", truncated: false }],
      })),
    }));
    render(
      <Timeline
        events={[]}
        activity={activityLike({ ...feed, runId: "coding-run-1", turns })}
        questions={IDLE_QUESTIONS}
      />,
    );
    const call = fetchMock.mock.calls.find(([url]) => url === "/api/diagnostics/client");
    const body: unknown = JSON.parse((call?.[1] as RequestInit).body as string);
    expect(body).toMatchObject({
      kind: "markdown-layout",
      correlationId: "coding-run-1",
      markdownLayout: { messageId: "msg_1", listStart: 5 },
    });
  } finally {
    resetClientDiagnosticWriter();
    resetClientDiagnosticPostStateForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

// #3878: the model's own reasoning (`reasoning_content`) shows as a collapsible block, labelled as
// unverified model reasoning. #3873 review: the session stream is a `role="log"`, whose additions a
// screen reader announces, so the block stays collapsed until the reader opens it — also while its
// turn streams — and its text never joins the log's announcements.
describe("CodingWorkbenchTimeline model reasoning", () => {
  function feedWithReasoning(
    reasoning: { readonly text: string; readonly truncated: boolean },
    answer = "Fixed the parser.",
  ): AvailableCodingSafeActivityFeed {
    return {
      ...bareFeed(),
      turns: [
        {
          turnId: "turn-reasoning",
          messages: [
            {
              messageId: "message-user",
              role: "user",
              occurredAt: AT,
              segments: [{ kind: "text", text: "Fix the parser", truncated: false }],
              truncated: false,
            },
            {
              messageId: "message-reasoned",
              role: "assistant",
              occurredAt: AT,
              segments:
                answer.length === 0 ? [] : [{ kind: "text", text: answer, truncated: false }],
              truncated: false,
              reasoning,
            },
          ],
          tools: [],
          truncated: false,
        },
      ],
    };
  }

  function reasoningBlock(container: HTMLElement): HTMLDetailsElement {
    const block = container.querySelector<HTMLDetailsElement>(`details.${styles.cmpReasoning}`);
    if (block === null) throw new TypeError("expected the model reasoning block");
    return block;
  }

  // What a screen reader does with an addition: the nearest explicit `aria-live`, else the live
  // politeness of the nearest live-region role, decides whether the text is announced.
  function announcement(element: Element): "off" | "polite" | "assertive" | undefined {
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      const explicit = node.getAttribute("aria-live");
      if (explicit === "off" || explicit === "polite" || explicit === "assertive") return explicit;
      const role = node.getAttribute("role");
      if (role === "log" || role === "status") return "polite";
      if (role === "alert") return "assertive";
    }
    return undefined;
  }

  // The Workbench renders the timeline inside its session stream, a `role="log"`.
  function renderInLog(ui: ReactElement): ReturnType<typeof render> {
    return render(
      <div role="log" aria-label="Session stream">
        {ui}
      </div>,
    );
  }

  const THOUGHT = { text: "The quoted field splits on its comma.", truncated: false };

  it("shows the model's reasoning under a plain Thought summary, apart from the answer", () => {
    const { container } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithReasoning(THOUGHT))}
        questions={IDLE_QUESTIONS}
      />,
    );
    const block = reasoningBlock(container);
    // The summary sits among tool rows whose badges are statuses; a warning-coloured "Unverified"
    // there read as a failed check on every step (#3897, owner). #3907 (owner: less is more): the
    // block holds the model's own text and nothing Keiko adds to it; the timeline's boundary
    // sentence states that reasoning is unverified.
    expect(block.querySelector("summary")?.textContent).toBe("Thought");
    expect(block.textContent).toBe(`Thought${THOUGHT.text}`);
    expect(container).toHaveTextContent(/reasoning, which is unverified/u);
    const answer = container.querySelector(
      `[data-message-role="assistant"] .${styles.messageText}`,
    );
    expect(answer).toHaveTextContent("Fixed the parser.");
    expect(answer).not.toHaveTextContent(THOUGHT.text);
  });

  it("says Thinking… while the model still thinks and Thought once it answers", () => {
    const { container, rerender } = render(
      <Timeline
        active
        generating
        events={[]}
        activity={activityLike(feedWithReasoning(THOUGHT, ""))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(reasoningBlock(container).querySelector("summary")).toHaveTextContent("Thinking…");
    rerender(
      <Timeline
        active
        generating
        events={[]}
        activity={activityLike(feedWithReasoning(THOUGHT, "Fixing"))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(reasoningBlock(container).querySelector("summary")?.textContent).toBe("Thought");
  });

  it("previews one line of the reasoning on its closed summary, newest while it thinks (#4586)", () => {
    const multi = { text: "First idea.\n\n  Second idea.  ", truncated: false };
    const { container, rerender } = render(
      <Timeline
        active
        generating
        events={[]}
        activity={activityLike(feedWithReasoning(multi, ""))}
        questions={IDLE_QUESTIONS}
      />,
    );
    const preview = (): Element | null =>
      reasoningBlock(container).querySelector(`.${styles.cmpReasoningPreview}`);
    expect(preview()).toHaveAttribute("data-preview", "Second idea.");
    expect(preview()).toHaveAttribute("aria-hidden", "true");
    // The preview is drawn from its attribute: the block's text holds the model's text once.
    expect(preview()?.textContent).toBe("");
    rerender(
      <Timeline
        active
        generating
        events={[]}
        activity={activityLike(feedWithReasoning(multi, "Fixing"))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(preview()).toHaveAttribute("data-preview", "First idea.");
    const long = { text: "x".repeat(400), truncated: false };
    rerender(
      <Timeline
        events={[]}
        activity={activityLike(feedWithReasoning(long, "Done"))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(preview()?.getAttribute("data-preview")).toHaveLength(160);
    rerender(
      <Timeline
        events={[]}
        activity={activityLike(feedWithReasoning({ text: " \n ", truncated: false }, "Done"))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(preview()).toBeNull();
  });

  it("is collapsed by default, also while its turn streams, and never opens by itself", () => {
    const { container, rerender } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithReasoning(THOUGHT, ""))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(reasoningBlock(container)).not.toHaveAttribute("open");

    const grown = { text: `${THOUGHT.text} It also drops the escaped quote.`, truncated: false };
    rerender(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithReasoning(grown, "Fixing"))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(reasoningBlock(container)).toHaveTextContent("drops the escaped quote");
    expect(reasoningBlock(container)).not.toHaveAttribute("open");

    rerender(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWithReasoning(grown))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(reasoningBlock(container)).not.toHaveAttribute("open");
  });

  // #3873 review: a block the reader opened is the reader's: neither the arrival of newer messages
  // nor the end of the turn closes it.
  it("keeps a block the reader opened open while the turn streams and after it completes", () => {
    const feed = feedWithReasoning(THOUGHT);
    const [turn] = feed.turns;
    if (turn === undefined) throw new TypeError("expected a turn");
    const newer: AvailableCodingSafeActivityFeed = {
      ...feed,
      turns: [
        {
          ...turn,
          messages: [
            ...turn.messages,
            {
              messageId: "message-next",
              role: "assistant",
              occurredAt: "2026-07-19T12:00:01.000Z",
              segments: [{ kind: "text", text: "Next step.", truncated: false }],
              truncated: false,
            },
          ],
        },
      ],
    };
    const { container, rerender } = render(
      <Timeline active events={[]} activity={activityLike(feed)} questions={IDLE_QUESTIONS} />,
    );
    const block = reasoningBlock(container);
    block.open = true;
    rerender(
      <Timeline active events={[]} activity={activityLike(newer)} questions={IDLE_QUESTIONS} />,
    );
    expect(reasoningBlock(container)).toBe(block);
    expect(block).toHaveAttribute("open");
    rerender(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(newer)}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(block).toHaveAttribute("open");
  });

  // #3873 review: the failure scenario was a screen-reader user starting a task with a reasoning
  // model and hearing several thousand characters of unverified reasoning before every answer. The
  // log announces the answer; the reasoning is collapsed, and an opened block stays out of the
  // announcement as well.
  it("keeps the reasoning out of the log's live announcements while the answer stays in them", async () => {
    const { container } = renderInLog(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithReasoning(THOUGHT))}
        questions={IDLE_QUESTIONS}
      />,
    );
    const log = screen.getByRole("log", { name: "Session stream" });
    const block = reasoningBlock(container);
    const reasoningText = within(block).getByText(THOUGHT.text);
    const answer = within(log).getByText("Fixed the parser.");

    expect(announcement(answer)).toBe("polite");
    expect(announcement(reasoningText)).toBe("off");
    expect(announcement(block.querySelector("summary") as Element)).toBe("off");
    expect(block).not.toHaveAttribute("open");
    expect(reasoningText).not.toBeVisible();

    block.open = true;
    expect(reasoningText).toBeVisible();
    expect(announcement(reasoningText)).toBe("off");

    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });

  it("shows a reasoning-only message while the answer has not started", () => {
    const { container } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithReasoning(THOUGHT, ""))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(reasoningBlock(container)).toHaveTextContent(THOUGHT.text);
  });

  it("marks shortened reasoning", () => {
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithReasoning({ text: "Partial thought", truncated: true }))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(reasoningBlock(container)).toHaveTextContent("Text shortened");
  });

  it("reports each summary activation, which is always the reader's, and nothing else", () => {
    // #3897: a toggle is routine evidence on its own closed report, never a free-text note.
    const toggled = (expanded: boolean): readonly unknown[] => [
      "[keiko] coding workbench interaction: details-toggled",
      {
        codingWorkbenchInteraction: {
          interaction: "details-toggled",
          section: "model-reasoning",
          expanded,
        },
        correlationId: undefined,
      },
    ];
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    try {
      const { container, rerender } = render(
        <Timeline
          active
          events={[]}
          activity={activityLike(feedWithReasoning(THOUGHT))}
          questions={IDLE_QUESTIONS}
        />,
      );
      expect(writer).not.toHaveBeenCalled();
      const block = reasoningBlock(container);
      block.open = true;
      fireEvent(block, new Event("toggle"));
      expect(writer).not.toHaveBeenCalled();
      block.open = false;
      const summary = block.querySelector("summary");
      if (summary === null) throw new Error("reasoning block without summary");
      fireEvent.click(summary);
      expect(writer).toHaveBeenCalledExactlyOnceWith(...toggled(true));
      writer.mockClear();
      rerender(
        <Timeline
          active={false}
          events={[]}
          activity={activityLike(feedWithReasoning(THOUGHT))}
          questions={IDLE_QUESTIONS}
        />,
      );
      expect(writer).not.toHaveBeenCalled();
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("has no serious or critical axe violations with a reasoning block rendered", async () => {
    const { container } = render(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithReasoning(THOUGHT))}
        questions={IDLE_QUESTIONS}
      />,
    );
    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });
});

// #3873 review: `streaming` removes code highlighting and the Copy button, so only text that is
// still being produced may carry it. A finished answer keeps both while the run waits for the
// operator's approval or is stopping. A paused run is not on that list (review thread 6pyds7
// inverted the earlier pin): pausing aborts no call the run had already admitted, so the Workbench
// keeps handing it `generating`, and this component renders what it is told. The Workbench-level
// pins for the paused run are in CodingWorkbenchWindow.test.tsx ("a paused run").
describe("CodingWorkbenchTimeline finished answers", () => {
  const LATER = "2026-07-19T12:00:05.000Z";
  const CODE_ANSWER = "Run the tests:\n\n```sh\nnpm test\n```";

  function feedWithCodeAnswer(
    tool?: { readonly state: "pending" | "running" | "succeeded"; readonly at: string },
    newerAnswer?: string,
  ): AvailableCodingSafeActivityFeed {
    return {
      ...bareFeed(),
      turns: [
        {
          turnId: "turn-code",
          messages: [
            {
              messageId: "message-code",
              role: "assistant",
              occurredAt: AT,
              segments: [{ kind: "text", text: CODE_ANSWER, truncated: false }],
              truncated: false,
            },
            ...(newerAnswer === undefined
              ? []
              : [
                  {
                    messageId: "message-newer",
                    role: "assistant" as const,
                    occurredAt: "2026-07-19T12:00:09.000Z",
                    segments: [{ kind: "text" as const, text: newerAnswer, truncated: false }],
                    truncated: false,
                  },
                ]),
          ],
          tools:
            tool === undefined
              ? []
              : [
                  {
                    callId: "call-command",
                    tool: "keiko_run_command",
                    state: tool.state,
                    occurredAt: tool.at,
                  },
                ],
          truncated: false,
        },
      ],
    };
  }

  function renderTimeline(
    feed: AvailableCodingSafeActivityFeed,
    flags: { readonly active: boolean; readonly generating?: boolean },
  ): HTMLElement {
    return render(
      <Timeline
        active={flags.active}
        {...(flags.generating === undefined ? {} : { generating: flags.generating })}
        events={[]}
        activity={activityLike(feed)}
        questions={IDLE_QUESTIONS}
      />,
    ).container;
  }

  function copyButton(container: HTMLElement): HTMLElement | null {
    return within(container).queryByRole("button", { name: "Copy code" });
  }

  it("withholds highlighting and Copy from the answer a generating run is still streaming", () => {
    const container = renderTimeline(feedWithCodeAnswer(), { active: true, generating: true });
    expect(copyButton(container)).toBeNull();
    expect(container.querySelector(".sm-code-block-header")).toBeNull();
  });

  it("treats an active run as generating unless the caller says otherwise", () => {
    expect(copyButton(renderTimeline(feedWithCodeAnswer(), { active: true }))).toBeNull();
  });

  // The failure scenario: in Ask for approval the model answers with a code block and then asks for
  // a command approval; the answer is finished, so it keeps its Copy button while the run waits.
  it("gives a finished answer its highlighting and Copy button while the run is not generating", () => {
    const container = renderTimeline(feedWithCodeAnswer(), { active: true, generating: false });
    expect(copyButton(container)).not.toBeNull();
    expect(container.querySelector(".sm-code-block-header")).not.toBeNull();
  });

  it("gives text its Copy button once the model moved on to a tool call, even while generating", () => {
    const container = renderTimeline(feedWithCodeAnswer({ state: "pending", at: LATER }), {
      active: true,
      generating: true,
    });
    expect(copyButton(container)).not.toBeNull();
  });

  it("treats a tool of the same instant as after the text it followed", () => {
    const container = renderTimeline(feedWithCodeAnswer({ state: "running", at: AT }), {
      active: true,
      generating: true,
    });
    expect(copyButton(container)).not.toBeNull();
  });

  it("keeps the newest answer of a generating run live after an earlier tool call", () => {
    const feed = feedWithCodeAnswer(
      { state: "succeeded", at: "2026-07-19T12:00:02.000Z" },
      "Next:\n\n```sh\nnpm run lint\n```",
    );
    const container = renderTimeline(feed, { active: true, generating: true });
    const messages = [
      ...container.querySelectorAll<HTMLElement>('[data-message-role="assistant"]'),
    ];
    expect(messages).toHaveLength(2);
    expect(copyButton(messages[0] as HTMLElement)).not.toBeNull();
    expect(copyButton(messages[1] as HTMLElement)).toBeNull();
  });

  it("settles every answer once the run is no longer active", () => {
    const container = renderTimeline(feedWithCodeAnswer(), { active: false });
    expect(copyButton(container)).not.toBeNull();
  });
});

describe("verification detail and active turn failures", () => {
  const summary = {
    verifierId: "targeted-test" as const,
    status: "failed" as const,
    passedCount: 0,
    failedCount: 1,
    skippedCount: 0,
    durationMs: 1240,
  };

  it("shows actual verifier check counts and measured duration without claiming test counts", () => {
    const verified = {
      ...event(1),
      eventKind: "verification-summarized" as const,
      verificationSummary: summary,
    };
    const { container } = render(
      <Timeline
        events={[verified]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run details" }));
    expect(container).toHaveTextContent("Targeted tests: Failed");
    expect(container).toHaveTextContent("Checks: 0 passed, 1 unsuccessful, 0 skipped");
    expect(container).toHaveTextContent("Duration: 1.2 s");
    expect(container).not.toHaveTextContent("1 test failed");
  });

  it.each([
    [0, 1, "Not run", "0 unsuccessful"],
    [1, 1, "Partial", "0 unsuccessful"],
    [0, 2, "Failed", "1 unsuccessful"],
  ])(
    "separates denied checks from executed failures (%s passed, %s non-passing)",
    (passedCount, failedCount, label, failures) => {
      const verified = {
        ...event(1),
        eventKind: "verification-summarized" as const,
        verificationSummary: { ...summary, passedCount, failedCount, deniedCount: 1 },
      };
      const { container } = render(
        <Timeline
          events={[verified]}
          activity={activityLike(bareFeed())}
          questions={IDLE_QUESTIONS}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Run details" }));
      expect(container).toHaveTextContent(`Targeted tests: ${label}`);
      expect(container).toHaveTextContent(failures);
      expect(container).toHaveTextContent("1 blocked");
      if (label === "Not run") {
        expect(container).not.toHaveTextContent("Targeted tests: Failed");
        expect(container.querySelector('[data-event-tone="attention"]')).toBeNull();
      }
    },
  );

  it("keeps a failed verification visible while routine details are collapsed", () => {
    const verified = {
      ...event(1),
      eventKind: "verification-summarized" as const,
      verificationSummary: summary,
    };
    render(
      <Timeline
        events={[verified]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(screen.getByText("Targeted tests: Failed")).toBeVisible();
  });

  // Lab 2026-11-23: a run that failed its test, repaired the code and passed the same test showed
  // only the stale "Failed" row, because a failed check asks for attention and a passing one is
  // routine. The later check of the same verifier replaces the earlier verdict.
  describe("a check replaced by a later check of the same verifier", () => {
    const check = (
      sequence: number,
      status: "passed" | "failed",
      verifierId: "test" | "lint" = "test",
    ): Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }> => ({
      ...event(sequence),
      eventKind: "verification-summarized",
      verificationSummary: {
        ...summary,
        verifierId,
        status,
        passedCount: status === "passed" ? 1 : 0,
        failedCount: status === "passed" ? 0 : 1,
      },
    });

    it("moves a repaired failure into the run details", () => {
      const { container } = render(
        <Timeline
          events={[check(1, "failed"), check(2, "passed")]}
          activity={activityLike(bareFeed())}
          questions={IDLE_QUESTIONS}
        />,
      );
      expect(container).not.toHaveTextContent("Tests: Failed");
      expect(container.querySelector('[data-event-tone="attention"]')).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Run details" }));
      expect(container).toHaveTextContent("Tests: Failed");
      expect(container).toHaveTextContent("Tests: Passed");
    });

    it("keeps only the latest of two failures in view", () => {
      const { container } = render(
        <Timeline
          events={[check(1, "failed"), check(2, "failed")]}
          activity={activityLike(bareFeed())}
          questions={IDLE_QUESTIONS}
        />,
      );
      expect(container.querySelectorAll('[data-event-tone="attention"]')).toHaveLength(1);
    });

    it("keeps a failure of another verifier in view", () => {
      const { container } = render(
        <Timeline
          events={[check(1, "failed", "lint"), check(2, "passed")]}
          activity={activityLike(bareFeed())}
          questions={IDLE_QUESTIONS}
        />,
      );
      expect(container.querySelectorAll('[data-event-tone="attention"]')).toHaveLength(1);
      expect(container).toHaveTextContent("Lint: Failed");
    });
  });

  it("does not advise restarting or changing output settings while a turn is still active", () => {
    const failed = {
      ...event(1),
      eventKind: "failure-redacted" as const,
      failureCode: "output-exhausted" as const,
    };
    const { container } = render(
      <Timeline
        active
        events={[failed]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent(
      "The model used its output budget before completing this step.",
    );
    expect(container).toHaveTextContent("The run is still active.");
    expect(container).not.toHaveTextContent("max_output_tokens");
    expect(container).not.toHaveTextContent(/then retry|choose a model/iu);
    expect(container).not.toHaveTextContent("retrying automatically");
  });

  it("names an observed automatic gateway retry without retaining terminal advice", () => {
    const failed = {
      ...event(1),
      eventKind: "failure-redacted" as const,
      failureCode: "provider-failed" as const,
    };
    const retrying = { ...event(2), eventKind: "model-gateway-retrying" as const };
    const { container } = render(
      <Timeline
        active
        events={[failed, retrying]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent("Keiko is retrying the model gateway automatically.");
    expect(container).not.toHaveTextContent("then retry");
  });

  it("retains terminal repair advice after the run stops", () => {
    const failed = {
      ...event(1),
      eventKind: "failure-redacted" as const,
      failureCode: "output-exhausted" as const,
    };
    const settled: CodingWorkbenchRuntimeSseEvent = {
      ...event(2),
      kind: "status",
      state: "failed",
      failureCode: "output-exhausted-repeated",
    };
    const { container } = render(
      <Timeline
        events={[failed, settled]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent("max_output_tokens");
  });
});

describe("timeline facts remain scoped to their run", () => {
  const failed = {
    ...event(1),
    eventKind: "failure-redacted" as const,
    failureCode: "output-exhausted" as const,
  };

  it("does not claim automatic retry after the gateway has recovered", () => {
    const recovered = { ...event(2), eventKind: "model-gateway-recovered" as const };
    const { container } = render(
      <Timeline
        active
        events={[failed, recovered]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent("The run is still active.");
    expect(container).not.toHaveTextContent("Keiko is retrying the model gateway automatically.");
    expect(container).not.toHaveTextContent("max_output_tokens");
  });

  it("does not carry terminal repair advice into a run that later succeeded", () => {
    const succeeded: CodingWorkbenchRuntimeSseEvent = {
      schemaVersion: "1",
      cursor: "cursor-2",
      sequence: 2,
      occurredAt: AT,
      kind: "status",
      runId: "run-1",
      state: "succeeded",
      revision: 2,
    };
    const { container } = render(
      <Timeline
        events={[failed, succeeded]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent(
      "The model used its output budget before completing this step.",
    );
    expect(container).not.toHaveTextContent(/max_output_tokens|The run is still active/iu);
  });

  it("does not attach a different run's retry to a historical failure", () => {
    const retrying = { ...event(2), runId: "run-2", eventKind: "model-gateway-retrying" as const };
    const feed = { ...bareFeed(), runId: "run-2" };
    const { container } = render(
      <Timeline
        active
        events={[failed, retrying]}
        activity={activityLike(feed)}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).not.toHaveTextContent(
      /Keiko is retrying the model gateway automatically|The run is still active| max_output_tokens/iu,
    );
  });

  it("uses settled run facts even if the active prop has not refreshed yet", () => {
    const settled: CodingWorkbenchRuntimeSseEvent = {
      ...event(2),
      kind: "status",
      state: "failed",
      failureCode: "output-exhausted-repeated",
    };
    const { container } = render(
      <Timeline
        active
        events={[failed, settled]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent("max_output_tokens");
    expect(container).not.toHaveTextContent("The run is still active.");
  });

  it("keeps old verifier events generic when measured metadata is unavailable", () => {
    const verified = { ...event(1), eventKind: "verification-summarized" as const };
    const { container } = render(
      <Timeline
        events={[verified]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Run details" }));
    expect(container).toHaveTextContent("Verification summarized");
    expect(container).not.toHaveTextContent(/Checks:|Duration:|0 passed|0 failed/iu);
  });

  it("keeps passed verification behind routine run details with its actual checks", () => {
    const verified = {
      ...event(1),
      eventKind: "verification-summarized" as const,
      verificationSummary: {
        verifierId: "typecheck" as const,
        status: "passed" as const,
        passedCount: 1,
        failedCount: 0,
        skippedCount: 0,
        durationMs: 2.5,
      },
    };
    const { container } = render(
      <Timeline
        events={[verified]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).not.toHaveTextContent("Type check: Passed");
    fireEvent.click(screen.getByRole("button", { name: "Run details" }));
    expect(container).toHaveTextContent("Type check: Passed");
    expect(container).toHaveTextContent("Checks: 1 passed, 0 unsuccessful, 0 skipped");
    expect(container.querySelector('[data-event-tone="success"]')).not.toBeNull();
  });

  // #3897 UI review: a verifier that never ran a check (no passed, no unsuccessful count) used to
  // read "Failed" with an attention card although nothing had failed. It now reads "Not run" and
  // stays with the routine run details; a real failure keeps its attention tone.
  it.each([
    ["failed" as const, "Targeted tests: Not run"],
    ["partial" as const, "Targeted tests: Not run"],
  ])("reports a %s verifier without any check as not run, never as failed", (status, label) => {
    const verified = {
      ...event(1),
      eventKind: "verification-summarized" as const,
      verificationSummary: {
        verifierId: "targeted-test" as const,
        status,
        passedCount: 0,
        failedCount: 0,
        skippedCount: 0,
        durationMs: 3,
      },
    };
    const { container } = render(
      <Timeline
        events={[verified]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).not.toHaveTextContent("Targeted tests");
    expect(container.querySelector('[data-event-tone="attention"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run details" }));
    expect(container).toHaveTextContent(label);
    expect(container).not.toHaveTextContent("Targeted tests: Failed");
    expect(container).toHaveTextContent("Duration: 3 ms");
  });
});

// #3897 review: the native OpenCode tools (read, glob, edit, shell, webfetch, ...) used to show the
// capitalised raw id ("Webfetch", "Glob") in English even in a German session. Each now resolves
// through the localized catalog. An unknown or MCP tool reads "Tool" (owner order 2026-11-25: the raw
// id stays behind the row's tooltip), so no runtime id is ever dressed up as a product label.
describe("CodingWorkbenchTimeline native tool labels", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  function feedWithTools(tools: readonly string[]): AvailableCodingSafeActivityFeed {
    return {
      ...bareFeed(),
      turns: [
        {
          turnId: "turn-native",
          messages: [],
          // `running` rows are never grouped or merged, so every tool keeps its own title.
          tools: tools.map((tool, index) => ({
            callId: `call-${String(index)}`,
            tool,
            state: "running" as const,
            occurredAt: AT,
          })),
          truncated: false,
        },
      ],
    };
  }

  async function renderIn(locale: Locale, tools: readonly string[]): Promise<HTMLElement> {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    return render(
      <I18nProvider>
        <Timeline
          active
          events={[]}
          activity={activityLike(feedWithTools(tools))}
          questions={IDLE_QUESTIONS}
        />
      </I18nProvider>,
    ).container;
  }

  function titles(container: HTMLElement): readonly string[] {
    return [
      ...container.querySelectorAll(
        '[data-timeline-kind="tool"] summary p, [data-timeline-kind="tool"] summary [data-tool-title]',
      ),
    ].map((node) => node.textContent ?? "");
  }

  const NATIVE_TOOLS = [
    "read",
    "glob",
    "grep",
    "list",
    "edit",
    "write",
    "patch",
    "shell",
    "webfetch",
    "websearch",
    "skill",
    "subagent",
    "todo",
    "question",
  ] as const;

  it("names every native tool in English", async () => {
    const container = await renderIn("en", NATIVE_TOOLS);

    expect(titles(container)).toEqual([
      "Read file",
      "Find files",
      "Search in files",
      "List folder",
      "Edit file",
      "Write file",
      "Apply patch",
      "Shell command",
      "Web fetch",
      "Web search",
      "Skill",
      "Subagent",
      "Task list",
      "Question",
    ]);
  });

  it("names every native tool in German instead of capitalising its raw id", async () => {
    const container = await renderIn("de", NATIVE_TOOLS);

    expect(titles(container)).toEqual([
      "Datei lesen",
      "Dateien suchen",
      "In Dateien suchen",
      "Ordner auflisten",
      "Datei bearbeiten",
      "Datei schreiben",
      "Patch anwenden",
      "Shell-Befehl",
      "Webabruf",
      "Websuche",
      "Skill",
      "Subagent",
      "Aufgabenliste",
      "Rückfrage",
    ]);
    // "Skill" and "Subagent" are the same word in both languages; every other raw id is gone.
    for (const tool of NATIVE_TOOLS.filter((id) => id !== "skill" && id !== "subagent")) {
      expect(titles(container)).not.toContain(`${tool.slice(0, 1).toUpperCase()}${tool.slice(1)}`);
    }
  });

  // The ids are read from the server's registration list as text (the UI never imports the
  // server), so a tool added there without a catalog entry fails this test instead of rendering
  // title-cased English in the German UI.
  function shippedKeikoToolIds(): readonly string[] {
    const source = readFileSync(
      join(
        import.meta.dirname,
        "../../../../../../../keiko-server/src/coding-runtime/opencodeToolSchemas.ts",
      ),
      "utf8",
    );
    const block =
      /OPENCODE_MODEL_VISIBLE_TOOLS = \[([\s\S]*?)\] as const;/u.exec(source)?.[1] ?? "";
    return [...block.matchAll(/name: "(keiko_[a-z_]+)"/gu)].map((match) => match[1] ?? "");
  }

  it("localizes every shipped keiko_* tool id in German instead of title-casing the raw id", async () => {
    const ids = shippedKeikoToolIds();
    expect(ids.length).toBeGreaterThanOrEqual(18);
    const container = await renderIn("de", ids);
    const shown = titles(container);

    expect(shown).toHaveLength(ids.length);
    ids.forEach((id, index) => {
      const fallback = id
        .replace(/^keiko_/u, "")
        .split("_")
        .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
        .join(" ");
      // "Skill" and "Pull Request" are the same words in both languages.
      if (id !== "keiko_skill" && id !== "keiko_pull_request") {
        expect(shown[index]).not.toBe(fallback);
      }
    });
    expect(shown).toContain("Datei bearbeiten");
    expect(shown).toContain("Prüfung ausführen");
    expect(shown).toContain("Git-Commit");
  });

  it("keeps the existing Keiko tool labels", async () => {
    const container = await renderIn("en", ["keiko_git_status", "keiko_workspace_read"]);

    expect(titles(container)).toEqual(["Git status", "Read file"]);
  });

  // #3907: the governed task-branch tool reads as what it does, in both languages.
  it("labels the governed task-branch tool in English and German", async () => {
    expect(titles(await renderIn("en", ["keiko_git_branch"]))).toEqual(["Create task branch"]);
    expect(titles(await renderIn("de", ["keiko_git_branch"]))).toEqual(["Aufgaben-Branch anlegen"]);
  });

  it("names an unknown or MCP tool a Tool and keeps its id in the tooltip only", async () => {
    const container = await renderIn("de", ["linear.create_issue", "keiko_run_command"]);

    expect(titles(container)).toEqual(["Werkzeug", "Werkzeug"]);
    const tooltips = [...container.querySelectorAll("[data-timeline-kind='tool'] summary [title]")];
    expect(tooltips.map((node) => node.getAttribute("title"))).toEqual([
      "linear.create_issue",
      "keiko_run_command",
    ]);
  });

  // Every tool the server registers for the model has a name in words, in both catalogs: read from
  // the server's own registries, so a new tool without a label turns this red.
  it("names every registered Keiko and native tool", () => {
    const server = join(
      import.meta.dirname,
      "../../../../../../../keiko-server/src/coding-runtime",
    );
    const schemas = readFileSync(join(server, "opencodeToolSchemas.ts"), "utf8");
    const keikoTools = [...schemas.matchAll(/\{ name: "(keiko_[a-z_]+)", parameters:/gu)].map(
      (match) => match[1] ?? "",
    );
    const native = readFileSync(join(server, "opencodeNativeTools.ts"), "utf8");
    const nativeTools = [...native.matchAll(/\["([a-z_]+)", "[a-z_]+", false\]/gu)].map(
      (match) => match[1] ?? "",
    );
    expect(keikoTools.length).toBeGreaterThan(15);
    expect(nativeTools.length).toBeGreaterThan(10);
    for (const tool of [...keikoTools, ...nativeTools, "execute"]) {
      expect(toolLabelKey(tool), tool).toBeDefined();
    }
  });

  // The lookup used a plain object: a tool called `constructor` resolved to Object's constructor
  // function and `t(function)` rendered nonsense instead of falling back to the humanized id.
  it.each(["constructor", "toString", "hasOwnProperty"])(
    "never resolves the inherited name %s to a prototype member",
    async (tool) => {
      const container = await renderIn("en", [tool]);

      expect(titles(container)).toEqual(["Tool"]);
    },
  );
});

// #3897 review: the plan card was a <details> keyed by the plan REVISION, so every todo update
// remounted it (losing the reader's place and its open state) and its closed summary said nothing
// about progress.
describe("CodingWorkbenchTimeline plan card", () => {
  function planFeed(
    revision: number,
    states: readonly ("pending" | "active" | "completed" | "cancelled")[],
    anchorMessageId = "message-1",
  ): AvailableCodingSafeActivityFeed {
    const feed = feedWithPlan(0);
    return {
      ...feed,
      turns: feed.turns.map((turn) => ({
        ...turn,
        messages: turn.messages.map((message) => ({ ...message, messageId: anchorMessageId })),
      })),
      plan: {
        revision,
        anchorMessageId,
        updatedAt: AT,
        steps: states.map((state, index) => ({
          text: `Step ${String(index + 1)}`,
          state,
          truncated: false,
        })),
        truncated: false,
      },
    };
  }

  function renderPlan(
    feed: AvailableCodingSafeActivityFeed,
    active: boolean,
  ): ReturnType<typeof render> {
    return render(
      <Timeline
        active={active}
        events={[]}
        activity={activityLike(feed)}
        questions={IDLE_QUESTIONS}
      />,
    );
  }

  function planDetails(container: HTMLElement): HTMLDetailsElement {
    const details = container.querySelector<HTMLDetailsElement>(
      '[data-timeline-kind="plan"] details',
    );
    if (details === null) throw new Error("expected the plan card");
    return details;
  }

  it("keeps the same card element across plan revisions of one anchor message", () => {
    const view = renderPlan(planFeed(1, ["active", "pending", "pending"]), false);
    const before = planDetails(view.container);
    before.open = true;

    view.rerender(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(planFeed(2, ["completed", "active", "pending"]))}
        questions={IDLE_QUESTIONS}
      />,
    );

    const after = planDetails(view.container);
    expect(after).toBe(before);
    expect(after.open).toBe(true);
    expect(within(after).getByText("Completed", { selector: "span" })).toBeInTheDocument();
  });

  it("shows how many steps are completed in the closed summary", () => {
    const { container } = renderPlan(
      planFeed(3, ["completed", "completed", "active", "pending", "cancelled"]),
      false,
    );

    const summary = planDetails(container).querySelector("summary");
    expect(summary).toHaveTextContent("Current plan");
    expect(summary).toHaveTextContent("2/5 completed");
  });

  it("localizes the progress in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const { container } = render(
        <I18nProvider>
          <Timeline
            events={[]}
            activity={activityLike(planFeed(1, ["completed", "pending"]))}
            questions={IDLE_QUESTIONS}
          />
        </I18nProvider>,
      );

      expect(planDetails(container).querySelector("summary")).toHaveTextContent(
        "1/2 abgeschlossen",
      );
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("omits the progress for a plan without steps", () => {
    const { container } = renderPlan(planFeed(1, []), false);

    expect(planDetails(container).querySelector("summary")).not.toHaveTextContent("completed");
  });

  it("keeps the plan open while the run is active and closed once it is settled", () => {
    const feed = planFeed(1, ["active", "pending"]);
    const active = renderPlan(feed, true);
    expect(planDetails(active.container).open).toBe(true);
    active.unmount();

    const settled = renderPlan(feed, false);
    expect(planDetails(settled.container).open).toBe(false);
  });

  it("starts a new card when the plan moves to another anchor message", () => {
    const view = renderPlan(planFeed(1, ["active"], "message-1"), false);
    const before = planDetails(view.container);

    view.rerender(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(planFeed(2, ["active"], "message-2"))}
        questions={IDLE_QUESTIONS}
      />,
    );

    expect(planDetails(view.container)).not.toBe(before);
  });

  it("has no axe violations with the progress summary", async () => {
    const { container } = renderPlan(planFeed(1, ["completed", "pending"]), true);

    expect(await axe(container)).toHaveNoViolations();
  });
});

// Stability audit items 2, 8, 11 and 13.
function feedWithMessages(count: number): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [
      {
        turnId: "turn-1",
        messages: Array.from({ length: count }, (_, index) => ({
          messageId: `message-${String(index + 1)}`,
          role: "assistant" as const,
          occurredAt: new Date(Date.UTC(2026, 6, 19, 12, 0, 0, index)).toISOString(),
          segments: [
            { kind: "text" as const, text: `Answer ${String(index + 1)}`, truncated: false },
          ],
          truncated: false,
        })),
        tools: [],
        truncated: false,
      },
    ],
    truncated: false,
    droppedEventCount: 0,
  };
}

// jsdom has no layout. The list sits in the session stream (`role="log"`), which alone scrolls; the
// list's top edge lies `offset` pixels above the stream's visible top once the stream scrolled.
// Animation frames are queued and flushed in the act() of each stream scroll.
function installStreamGeometry(): {
  readonly scrollTo: (offset: number) => void;
  readonly flush: () => void;
  readonly restore: () => void;
} {
  let offset = 0;
  const frames: FrameRequestCallback[] = [];
  const flush = (): void => {
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
  };
  const rect = (top: number): DOMRect => new DOMRect(0, top, 800, 0);
  const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ): DOMRect {
    return this.matches("[data-timeline-rows]") ? rect(-offset) : rect(0);
  });
  const frameSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation((callback) => frames.push(callback));
  return {
    flush,
    scrollTo: (next): void => {
      offset = next;
      const stream = document.querySelector('[role="log"]');
      if (stream === null) throw new TypeError("expected the session stream");
      fireEvent.scroll(stream);
      flush();
    },
    restore: (): void => {
      rectSpy.mockRestore();
      frameSpy.mockRestore();
    },
  };
}

function InStream({ children }: { readonly children: ReactElement }): ReactElement {
  return <div role="log">{children}</div>;
}

// A windowed list of 300 messages scrolled to 5,000 px, with the list's row gap and each row's laid
// out height, if any: where its window starts and ends and how tall its two spacers are.
function windowedAt(layout: {
  readonly gap?: string | undefined;
  readonly rowHeight?: number | undefined;
}): {
  readonly start: number;
  readonly end: number;
  readonly head: number;
  readonly tail: number;
} {
  const geometry = installStreamGeometry();
  onTestFinished(() => {
    geometry.restore();
  });
  const timeline = (): ReactElement => (
    <InStream>
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithMessages(300))}
        questions={IDLE_QUESTIONS}
      />
    </InStream>
  );
  const view = render(timeline());
  const list = view.container.querySelector<HTMLOListElement>("ol[data-virtual='true']");
  if (list === null) throw new TypeError("expected the windowed list");
  if (layout.gap !== undefined) list.style.rowGap = layout.gap;
  geometry.flush();
  const { rowHeight } = layout;
  // Laid out heights reach every row: each window the scroll passes paints the rows it shows.
  if (rowHeight !== undefined) {
    for (const offset of [0, 9_000, 18_000, 1_000_000]) {
      geometry.scrollTo(offset);
      paintRowHeights(view.container, () => rowHeight);
      view.rerender(timeline());
    }
  }
  geometry.scrollTo(5_000);
  const rows = [...list.querySelectorAll("li:not([aria-hidden])")];
  const position = (row: Element | undefined): number => Number(row?.getAttribute("aria-posinset"));
  const [head = 0, tail = 0] = spacers(view.container);
  return { start: position(rows[0]) - 1, end: position(rows.at(-1)), head, tail };
}

describe("CodingWorkbenchTimeline long runs", () => {
  afterEach(() => cleanup());

  it("opens a long list at its newest rows, where a following stream opens", () => {
    render(
      <Timeline
        active
        events={[]}
        activity={activityLike(feedWithMessages(150))}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(screen.getByText("Answer 150")).toBeInTheDocument();
    expect(screen.queryByText("Answer 1")).not.toBeInTheDocument();
  });

  // #4586: a nested scroller had its own thumb, its own follow and its own way back. The list now
  // windows its rows against the one stream that scrolls.
  it("has no scroller of its own and windows its rows against the stream's scroll", () => {
    const geometry = installStreamGeometry();
    try {
      const { container } = render(
        <InStream>
          <Timeline
            active
            events={[]}
            activity={activityLike(feedWithMessages(150))}
            questions={IDLE_QUESTIONS}
          />
        </InStream>,
      );
      const list = container.querySelector<HTMLOListElement>("ol[data-virtual='true']");
      if (list === null) throw new TypeError("expected the windowed list");
      expect(list).not.toHaveAttribute("tabindex");
      expect(list).not.toHaveAttribute("aria-describedby");
      // Until the first frame reads the stream, the list shows its newest rows.
      expect(screen.getByText("Answer 150")).toBeInTheDocument();
      // Mounted while the stream's top still sits at the list's top: the oldest rows.
      geometry.flush();
      expect(screen.getByText("Answer 1")).toBeInTheDocument();

      geometry.scrollTo(1_000_000);
      expect(screen.getByText("Answer 150")).toBeInTheDocument();
      expect(screen.queryByText("Answer 1")).not.toBeInTheDocument();

      geometry.scrollTo(0);
      expect(screen.getByText("Answer 1")).toBeInTheDocument();
      expect(screen.queryByText("Answer 150")).not.toBeInTheDocument();
    } finally {
      geometry.restore();
    }
  });

  // A finished run kept twitching at a customer: the list measured its rows without the gap between
  // them, so every window shift moved the rows on screen by the gaps it hid or showed. The browser's
  // scroll anchoring answered with a scroll, the scroll shifted the window back, and so on each frame.
  it("lays every windowed row out where it sits in the whole list, the gap included", () => {
    const { start, end, head, tail } = windowedAt({ gap: "2px", rowHeight: 100 });
    expect(start).toBeGreaterThan(0);
    expect(end).toBeLessThan(300);
    // Each spacer and the gap after it stand for exactly the rows they hide, gaps included.
    expect(head + 2).toBe(start * 102);
    expect(tail + 2).toBe((300 - end) * 102);
  });

  it("lays the rows of a list without a gap out on their measured heights alone", () => {
    const { start, end, head, tail } = windowedAt({ gap: undefined, rowHeight: 100 });
    expect(start).toBeGreaterThan(0);
    expect(head).toBe(start * 100);
    expect(tail).toBe((300 - end) * 100);
  });

  // Rows not laid out yet stand in with the estimate for their kind; each gets the gap after it too,
  // or the first scroll over them would shift the rows on screen by every gap they hide.
  it("counts the gap after every row it has not measured yet", () => {
    const plain = windowedAt({ gap: undefined, rowHeight: undefined });
    cleanup();
    const spaced = windowedAt({ gap: "2px", rowHeight: undefined });
    expect(plain.start).toBeGreaterThan(0);
    expect(spaced.start).toBeGreaterThan(0);
    const estimate = plain.head / plain.start;
    expect(spaced.head + 2).toBe(spaced.start * (estimate + 2));
  });

  // A window opening at a slight scale shows its rows scaled: a rect read then is smaller than the
  // row's layout. The observer reports the layout box, and that height is the one the list keeps.
  it("keeps the layout height the row observer reports, not a scaled rect", () => {
    const observers: { readonly callback: ResizeObserverCallback; readonly node: Element }[] = [];
    class LayoutBoxObserver {
      public constructor(private readonly callback: ResizeObserverCallback) {}
      public observe(node: Element): void {
        observers.push({ callback: this.callback, node });
      }
      public disconnect(): void {
        return undefined;
      }
    }
    vi.stubGlobal("ResizeObserver", LayoutBoxObserver);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const geometry = installStreamGeometry();
    onTestFinished(() => {
      geometry.restore();
    });
    const view = render(
      <InStream>
        <Timeline
          active
          events={[]}
          activity={activityLike(feedWithMessages(300))}
          questions={IDLE_QUESTIONS}
        />
      </InStream>,
    );
    geometry.flush();
    const entry = {
      borderBoxSize: [{ blockSize: 100, inlineSize: 800 }],
    } as unknown as ResizeObserverEntry;
    act(() => {
      for (const { callback, node } of observers) {
        if (node.isConnected) callback([entry], {} as ResizeObserver);
      }
    });
    geometry.scrollTo(5_000);
    const first = view.container.querySelector("ol[data-virtual='true'] > li:not([aria-hidden])");
    const start = Number(first?.getAttribute("aria-posinset")) - 1;
    const [head] = spacers(view.container);
    expect(start).toBeGreaterThan(0);
    expect(head).toBe(start * 100);
  });

  it("stops reading the stream once the list is short again or gone", () => {
    const geometry = installStreamGeometry();
    try {
      const view = render(
        <InStream>
          <Timeline
            active
            events={[]}
            activity={activityLike(feedWithMessages(150))}
            questions={IDLE_QUESTIONS}
          />
        </InStream>,
      );
      const stream = view.container.querySelector('[role="log"]');
      if (stream === null) throw new TypeError("expected the session stream");
      const removed = vi.spyOn(stream, "removeEventListener");
      view.rerender(
        <InStream>
          <Timeline
            active
            events={[]}
            activity={activityLike(feedWithMessages(3))}
            questions={IDLE_QUESTIONS}
          />
        </InStream>,
      );
      expect(removed).toHaveBeenCalledWith("scroll", expect.any(Function));
      expect(view.container.querySelector("ol[data-virtual='true']")).toBeNull();
      expect(screen.getByText("Answer 3")).toBeInTheDocument();
    } finally {
      geometry.restore();
    }
  });

  // Audit item 5: the feed kept across a reconnect is captioned, not presented as live.
  it("captions a feed that is kept on screen while its connection is re-read", () => {
    const loading = { ...activityLike(feedWithMessages(2)), status: "loading" as const };
    const view = render(
      <Timeline active events={[]} activity={loading} questions={IDLE_QUESTIONS} />,
    );
    expect(screen.getByText("Connecting activity…")).toBeInTheDocument();
    expect(screen.getByText("Answer 2")).toBeInTheDocument();
    view.unmount();

    render(
      <Timeline
        active
        events={[]}
        activity={{ ...loading, feed: null }}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(screen.queryByText("Connecting activity…")).not.toBeInTheDocument();
  });

  // The activity status sits inside the session stream's role="log", which already announces what
  // is added; a second live region around it announced the same sentence twice (audit item 11).
  it("does not nest a live region for the activity status inside the log", () => {
    const activity = { ...activityLike(bareFeed()), status: "disconnected" as const };
    const { container } = render(
      <div role="log" aria-label="Session stream">
        <Timeline active={false} events={[]} activity={activity} questions={IDLE_QUESTIONS} />
      </div>,
    );

    const status = container.querySelector("[data-activity-state]");
    expect(status).not.toBeNull();
    expect(status?.querySelector("[role='status'], [aria-live]")).toBeNull();
    expect(status).toHaveTextContent("Disconnected.");
  });

  // Audit item 13: the row id is the React key and the `<details>` is uncontrolled, so an id that
  // changed when the next same-kind call settled collapsed a row the reader had just opened.
  it("keeps an expanded merged tool row mounted as further calls of its kind settle", () => {
    const readCall = (
      id: string,
      at: number,
    ): AvailableCodingSafeActivityFeed["turns"][number]["tools"][number] => ({
      callId: id,
      tool: "grep",
      state: "succeeded" as const,
      occurredAt: new Date(Date.UTC(2026, 6, 19, 12, 0, at)).toISOString(),
    });
    const feedWith = (calls: number): AvailableCodingSafeActivityFeed => ({
      ...bareFeed(),
      turns: [
        {
          turnId: "turn-1",
          messages: [],
          tools: [
            { callId: "edit-1", tool: "edit", state: "failed", occurredAt: AT },
            ...Array.from({ length: calls }, (_, index) =>
              readCall(`g${String(index)}`, index + 1),
            ),
          ],
          truncated: false,
        },
      ],
    });
    const view = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWith(1))}
        questions={IDLE_QUESTIONS}
      />,
    );
    const row = view.container.querySelector<HTMLElement>('[data-timeline-kind="tool"]:last-child');
    if (row === null) throw new TypeError("expected the search row");
    const details = row.querySelector("details");
    if (details === null) throw new TypeError("expected the row details");
    details.open = true;

    view.rerender(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWith(2))}
        questions={IDLE_QUESTIONS}
      />,
    );

    const after = view.container.querySelector<HTMLElement>(
      '[data-timeline-kind="tool"]:last-child',
    );
    expect(after).toBe(row);
    expect(after?.querySelector("details")?.open).toBe(true);
    expect(after).toHaveTextContent("2 calls");
  });
});

// Audit item 8: a height measurement re-renders the list; it must not re-render every row, must not
// run at all for a list that is not virtualized, and the sort must not collate per comparison.
describe("CodingWorkbenchTimeline render cost", () => {
  class RecordingResizeObserver {
    public static readonly instances: RecordingResizeObserver[] = [];
    public readonly observed: Element[] = [];
    public constructor(public readonly callback: () => void) {
      RecordingResizeObserver.instances.push(this);
    }
    public observe(element: Element): void {
      this.observed.push(element);
    }
    public disconnect(): void {
      this.observed.length = 0;
    }
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    RecordingResizeObserver.instances.length = 0;
    cleanup();
  });

  function failedTools(count: number, onRead: () => void): readonly CodingSafeActivityTool[] {
    return Array.from({ length: count }, (_, index) => ({
      callId: `call-${String(index)}`,
      tool: "edit",
      state: "failed",
      occurredAt: new Date(Date.UTC(2026, 6, 19, 12, 0, 0, index)).toISOString(),
      presentation: {
        get relativePath(): string {
          onRead();
          return `src/file-${String(index)}.ts`;
        },
      },
    }));
  }

  function feedOf(tools: readonly CodingSafeActivityTool[]): AvailableCodingSafeActivityFeed {
    return {
      ...bareFeed(),
      turns: [
        {
          turnId: "turn-1",
          messages: [],
          tools: tools as unknown as AvailableCodingSafeActivityFeed["turns"][number]["tools"],
          truncated: false,
        },
      ],
    };
  }

  it("does not observe row heights for a list that is not virtualized", () => {
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedOf(failedTools(20, () => undefined)))}
        questions={IDLE_QUESTIONS}
      />,
    );

    expect(RecordingResizeObserver.instances.flatMap((observer) => observer.observed)).toEqual([]);
  });

  it("re-renders no unchanged row when a height is measured", () => {
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    let reads = 0;
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(
          feedOf(
            failedTools(110, () => {
              reads += 1;
            }),
          ),
        )}
        questions={IDLE_QUESTIONS}
      />,
    );
    const observer = RecordingResizeObserver.instances[0];
    const row = observer?.observed[0];
    if (observer === undefined || !(row instanceof HTMLElement)) {
      throw new TypeError("expected a virtualized row to be observed");
    }
    const before = reads;
    expect(before).toBeGreaterThan(0);

    overrideOffsetHeight(row, 321);
    act(() => {
      observer.callback();
    });

    expect(container.querySelectorAll("[data-timeline-kind='tool']").length).toBeGreaterThan(0);
    expect(reads).toBe(before);
  });

  it("orders ISO timestamps without a locale-aware collation per comparison", () => {
    const collate = vi.spyOn(String.prototype, "localeCompare");
    render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedOf(failedTools(30, () => undefined)))}
        questions={IDLE_QUESTIONS}
      />,
    );

    expect(collate).not.toHaveBeenCalled();
  });
});

// #4068 W12: a feed message's segments are the transport bound of 4,096 characters, not
// paragraphs. A long operator prompt pasted from a Windows console (CRLF line endings) used to
// render as one paragraph per segment, so a gap opened at an arbitrary character — here between
// the CR and the LF of one line ending.
describe("CodingWorkbenchTimeline long operator messages", () => {
  function feedWithLongPrompt(truncated: boolean): AvailableCodingSafeActivityFeed {
    return {
      ...bareFeed(),
      turns: [
        {
          turnId: "turn-long",
          messages: [
            {
              messageId: "message-long",
              role: "user",
              occurredAt: AT,
              segments: [
                { kind: "text", text: `${"a".repeat(4_095)}\r`, truncated: false },
                { kind: "text", text: "\nnpm ERR! code 1\r\n", truncated },
              ],
              truncated,
            },
          ],
          tools: [],
          truncated,
        },
      ],
    };
  }

  it("renders every segment of one message as one text block", () => {
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithLongPrompt(false))}
        questions={IDLE_QUESTIONS}
      />,
    );

    const message = container.querySelector(`[data-message-role="user"] .${styles.messageText}`);
    const paragraphs = message?.querySelectorAll("p") ?? [];
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.textContent).toBe(`${"a".repeat(4_095)}\r\nnpm ERR! code 1\r\n`);
    expect(message?.querySelector(`.${styles.truncationMark}`)).toBeNull();
  });

  it("discloses a cut message once, at the end of its text", () => {
    const { container } = render(
      <Timeline
        events={[]}
        activity={activityLike(feedWithLongPrompt(true))}
        questions={IDLE_QUESTIONS}
      />,
    );

    const message = container.querySelector(`[data-message-role="user"] .${styles.messageText}`);
    const marks = message?.querySelectorAll(`.${styles.truncationMark}`) ?? [];
    expect(marks).toHaveLength(1);
    expect(message?.querySelector("p")?.lastElementChild).toBe(marks[0]);
    expect(container).toHaveTextContent("Activity truncated.");
  });
});

describe("Timeline — error report on a failed run", () => {
  const RUN_ID = "run-272120967981827964065820685403290179367";

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetSupportReportOutcomesForTests();
  });

  function settled(
    state: "failed" | "succeeded" | "cancelled",
    runId: string = RUN_ID,
  ): CodingWorkbenchRuntimeSseEvent {
    const base = {
      schemaVersion: "1",
      cursor: "cursor-5",
      sequence: 5,
      occurredAt: AT,
      kind: "status",
      runId,
      revision: 5,
    } as const;
    if (state === "failed") return { ...base, state, failureCode: "runtime-failed" };
    return { ...base, state };
  }

  function renderSettled(
    state: "failed" | "succeeded" | "cancelled",
    runId?: string,
  ): ReturnType<typeof render> {
    return render(
      <Timeline
        events={[settled(state, runId)]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
  }

  it("offers the error report on a failed run and selects that run by its id", async () => {
    const report = { fileName: "report.json.gz", reportJson: "{}" };
    const create = vi.spyOn(reportApi, "createSupportReport").mockResolvedValue(report);
    vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
      href: "blob:run-report",
      dispose: vi.fn(),
    });
    const { container } = renderSettled("failed");

    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    await screen.findByRole("link", { name: "Download report" });
    expect(create).toHaveBeenCalledWith(RUN_ID, expect.any(AbortSignal));
    expect(container).not.toHaveTextContent(/Activity Log/u);

    const violations = (await axe(container)).violations.filter((violation) =>
      ["serious", "critical"].includes(violation.impact ?? ""),
    );
    expect(violations).toEqual([]);
  });

  it("falls back to the most recent failure when the run id is not a correlation id", async () => {
    const create = vi
      .spyOn(reportApi, "createSupportReport")
      .mockResolvedValue({ fileName: "report.json.gz", reportJson: "{}" });
    vi.spyOn(reportApi, "createSupportReportDownload").mockReturnValue({
      href: "blob:run-report",
      dispose: vi.fn(),
    });
    renderSettled("failed", "run 1");
    fireEvent.click(screen.getByRole("button", { name: "Create error report" }));
    await screen.findByRole("link", { name: "Download report" });
    expect(create).toHaveBeenCalledWith(undefined, expect.any(AbortSignal));
  });

  it("offers the report on a non-status event whose detail is the internal-error sentence", () => {
    const redacted: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      runId: RUN_ID,
      eventKind: "failure-redacted",
      failureCode: "runtime-failed",
    };
    render(
      <Timeline
        events={[redacted]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(screen.getByRole("button", { name: "Create error report" })).toBeInTheDocument();
  });

  it("names the output allowance on a run the gateway cut, and still offers the report", () => {
    const cut: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      kind: "status",
      runId: RUN_ID,
      state: "failed",
      failureCode: "output-limit-reached",
    };
    const { container } = render(
      <Timeline events={[cut]} activity={activityLike(bareFeed())} questions={IDLE_QUESTIONS} />,
    );
    expect(container).toHaveTextContent(/used up the output allowance of one step/iu);
    expect(container).not.toHaveTextContent(/internal error|again, after/iu);
    expect(screen.getByRole("button", { name: "Create error report" })).toBeInTheDocument();
  });

  it("shows a native resource failure through the accessible settled-run timeline", async () => {
    const settled: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      kind: "status",
      runId: RUN_ID,
      state: "failed",
      failureCode: "native-memory-bound",
    };
    const { container } = render(
      <Timeline
        events={[settled]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(container).toHaveTextContent(/reached the memory limit/iu);
    expect(container).not.toHaveTextContent("native-memory-bound");
    const violations = (await axe(container)).violations;
    expect(
      violations.filter(({ impact }) => impact === "serious" || impact === "critical"),
    ).toEqual([]);
  });

  it("shows no report on a turn failure that names its own mapped cause", () => {
    const turn: CodingWorkbenchRuntimeSseEvent = {
      ...event(5),
      runId: RUN_ID,
      eventKind: "failure-redacted",
      failureCode: "provider-failed",
    };
    const { container } = render(
      <Timeline events={[turn]} activity={activityLike(bareFeed())} questions={IDLE_QUESTIONS} />,
    );
    expect(container.querySelector('[data-timeline-kind="event"]')).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Create error report" })).toBeNull();
  });

  it.each(["succeeded", "cancelled"] as const)("shows no error report on a %s run", (state) => {
    renderSettled(state);
    expect(screen.queryByRole("button", { name: "Create error report" })).toBeNull();
  });
});

// #4491, amended by the 2026-11-28 owner decision: a run that failed on a verification gap (a failed
// check, a check that could not start, a spent budget, or an old stored row) names the concrete gap
// in one plain sentence under the ordinary failed-run title. It offers neither the error report nor
// any "Run the check now" button: nothing broke inside Keiko, and the button no longer exists.
describe("Timeline — verification gap on a failed run", () => {
  const RUN_ID = "run-272120967981827964065820685403290179367";
  const GAP_SENTENCES = {
    "no-check-run": /no check ran after the last change/iu,
    "check-failed": /A check failed after the last change/iu,
    "check-not-started": /The check could not be carried out/iu,
    "budget-exhausted": /used up its budget before the check/iu,
  } as const;

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetSupportReportOutcomesForTests();
  });

  function gapEvent(
    gap?: keyof typeof GAP_SENTENCES,
  ): Extract<CodingWorkbenchRuntimeSseEvent, { kind: "status" }> {
    return {
      schemaVersion: "1",
      cursor: "cursor-5",
      sequence: 5,
      occurredAt: AT,
      kind: "status",
      runId: RUN_ID,
      revision: 5,
      state: "failed",
      failureCode: "verification-not-evidenced",
      ...(gap === undefined ? {} : { verificationGap: gap }),
    };
  }

  function renderGap(gap: keyof typeof GAP_SENTENCES | undefined): ReturnType<typeof render> {
    return render(
      <Timeline
        events={[gapEvent(gap)]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
  }

  it.each(Object.entries(GAP_SENTENCES))(
    "names the gap %s under its settlement title",
    (gap, sentence) => {
      const { container } = renderGap(gap as keyof typeof GAP_SENTENCES);
      expect(container).toHaveTextContent(sentence);
      expect(container).toHaveTextContent(
        gap === "check-failed" ? /Coding run failed/u : /Done, not fully checked/u,
      );
      expect(container).not.toHaveTextContent(/Changes not checked/u);
      expect(container).not.toHaveTextContent(/internal error/iu);
      expect(screen.queryByRole("button", { name: "Run the check now" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Create error report" })).toBeNull();
    },
  );

  it("keeps the generic sentence for a run settled before the gap was recorded", () => {
    const { container } = renderGap(undefined);
    expect(container).toHaveTextContent(/The change is not fully checked/u);
    expect(container).not.toHaveTextContent(/Changes not checked/u);
    expect(screen.queryByRole("button", { name: "Run the check now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create error report" })).toBeNull();
  });

  it("restores the gap with the settled snapshot after a reload", () => {
    const restored = eventsWithRestoredSettlement([], {
      schemaVersion: "1",
      state: "failed",
      revision: 5,
      updatedAt: AT,
      runId: RUN_ID,
      failureCode: "verification-not-evidenced",
      verificationGap: "budget-exhausted",
    });
    expect(restored).toMatchObject([{ kind: "status", verificationGap: "budget-exhausted" }]);
  });

  describe("while the result card states how the run ended", () => {
    const ending = (event: CodingWorkbenchRuntimeSseEvent, cardOf: string): ReactNode => (
      <Timeline
        events={[event]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
        inCard={{ runId: cardOf }}
      />
    );
    const failed = { ...gapEvent(), failureCode: "runtime-failed" } as const;

    it.each([gapEvent("check-not-started"), failed])("says it no second time", (event) => {
      const { container } = render(ending(event, RUN_ID));
      expect(container.querySelector('[data-timeline-kind="event"]')).toBeNull();
    });

    it("still lists it among the run details", () => {
      const { container } = render(ending(failed, RUN_ID));
      fireEvent.click(screen.getByRole("button", { name: "Run details" }));
      expect(container.querySelector('[data-timeline-kind="event"]')).toHaveTextContent(
        "Coding run failed",
      );
    });

    it("keeps the end of another run, which the card does not state", () => {
      const { container } = render(ending(failed, "run-other"));
      expect(container.querySelector('[data-timeline-kind="event"]')).toHaveTextContent(
        "Coding run failed",
      );
    });

    it("keeps the check reports of an earlier request, which the card does not state", () => {
      const report = {
        ...gapEvent(),
        kind: "runtime-event",
        eventKind: "verification-summarized",
        state: "running",
        verificationSummary: {
          verifierId: "test",
          status: "failed",
          passedCount: 3,
          failedCount: 1,
          skippedCount: 0,
          durationMs: 900,
        },
      } as const;
      const { container, rerender } = render(
        <Timeline
          events={[report]}
          activity={activityLike(bareFeed())}
          questions={IDLE_QUESTIONS}
          inCard={{ runId: RUN_ID, checksSince: Date.parse(AT) + 1 }}
        />,
      );
      expect(container.querySelector('[data-timeline-kind="event"]')).not.toBeNull();
      rerender(
        <Timeline
          events={[report]}
          activity={activityLike(bareFeed())}
          questions={IDLE_QUESTIONS}
          inCard={{ runId: RUN_ID, checksSince: Date.parse(AT) }}
        />,
      );
      expect(container.querySelector('[data-timeline-kind="event"]')).toBeNull();
    });

    it("does not repeat a red check whose call stays in view", () => {
      const check: CodingWorkbenchRuntimeSseEvent = {
        schemaVersion: "1",
        cursor: "cursor-4",
        sequence: 4,
        occurredAt: AT,
        kind: "runtime-event",
        eventKind: "verification-summarized",
        runId: RUN_ID,
        revision: 4,
        state: "running",
        verificationSummary: {
          verifierId: "test",
          status: "failed",
          passedCount: 3,
          failedCount: 1,
          skippedCount: 0,
          durationMs: 900,
        },
      };
      const { container } = render(ending(check, RUN_ID));
      expect(container.querySelector('[data-timeline-kind="event"]')).toBeNull();
    });
  });

  it("keeps the error report on every other failed run", () => {
    render(
      <Timeline
        events={[{ ...gapEvent(), failureCode: "runtime-failed" }]}
        activity={activityLike(bareFeed())}
        questions={IDLE_QUESTIONS}
      />,
    );
    expect(screen.getByRole("button", { name: "Create error report" })).toBeInTheDocument();
  });

  it("speaks German on the card, does not call the run failed, and offers no button", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const { container } = render(
        <I18nProvider>
          <Timeline
            events={[gapEvent("no-check-run")]}
            activity={activityLike(bareFeed())}
            questions={IDLE_QUESTIONS}
          />
        </I18nProvider>,
      );
      expect(container).toHaveTextContent(/lief keine Prüfung/u);
      expect(container).toHaveTextContent(/Fertig, nicht vollständig geprüft/u);
      expect(container).not.toHaveTextContent(/Änderungen nicht geprüft/u);
      expect(screen.queryByRole("button", { name: "Prüfung nachholen" })).toBeNull();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});

// #4491: a turn Keiko dispatched itself is never the person's own message. It reads as a compact
// note labelled as Keiko's, collapsed until opened, told apart by the message's own origin.
describe("Timeline — turns Keiko dispatched itself", () => {
  afterEach(cleanup);

  function feedWithContinuation(): AvailableCodingSafeActivityFeed {
    const message = (
      messageId: string,
      role: "user" | "assistant",
      text: string,
      origin?: "keiko",
    ): AvailableCodingSafeActivityFeed["turns"][number]["messages"][number] => ({
      messageId,
      role,
      ...(origin === undefined ? {} : { origin }),
      occurredAt: AT,
      segments: [{ kind: "text", text, truncated: false }],
      truncated: false,
    });
    return {
      ...bareFeed(),
      turns: [
        {
          turnId: "turn-1",
          messages: [
            message("msg_person", "user", "Fix the parser."),
            message("msg_answer", "assistant", "Done."),
          ],
          tools: [],
          truncated: false,
        },
        {
          turnId: "turn-2",
          messages: [message("msg_keiko", "user", "Rerun the failed check.", "keiko")],
          tools: [],
          truncated: false,
        },
      ],
    };
  }

  it("shows the person's own message as theirs and Keiko's as a collapsed Keiko note", () => {
    const { container } = render(
      <Timeline
        active={false}
        events={[]}
        activity={activityLike(feedWithContinuation())}
        questions={IDLE_QUESTIONS}
      />,
    );
    const articles = [...container.querySelectorAll<HTMLElement>("[data-message-role='user']")];
    expect(articles).toHaveLength(2);
    expect(articles[0]).toHaveTextContent("You");
    expect(articles[0]).toHaveTextContent("Fix the parser.");
    expect(articles[0]).not.toHaveAttribute("data-message-origin");

    const note = articles[1];
    expect(note).toHaveAttribute("data-message-origin", "keiko");
    expect(note).not.toHaveTextContent(/^You/u);
    const details = note?.querySelector("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    expect(details?.querySelector("summary")).toHaveTextContent("Keiko");
    expect(note).toHaveTextContent("Rerun the failed check.");
  });

  it("labels the note as Keiko's in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const { container } = render(
        <I18nProvider>
          <Timeline
            active={false}
            events={[]}
            activity={activityLike(feedWithContinuation())}
            questions={IDLE_QUESTIONS}
          />
        </I18nProvider>,
      );
      const note = container.querySelector("[data-message-origin='keiko']");
      expect(note?.querySelector("summary")).toHaveTextContent("Hinweis von Keiko");
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
});
