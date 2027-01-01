import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CodingWorkbenchRuntimeStateName,
  ModelCapability,
} from "@oscharko-dev/keiko-contracts";
import {
  I18nProvider,
  I18N_STORAGE_KEY,
  loadLocaleMessages,
  resetLoadedMessageCatalogs,
} from "@/lib/i18n";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { sha256Hex } from "../../hooks/canonical-voice-hasher-runtime";
import {
  GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT,
  gatewayModelCatalogCheckRequested,
} from "../shared/gatewaySetupBus";

import { ConnectorWindowsProvider } from "../../connector-windows-context";
import { TaskStartSection, type TaskComposerActions } from "./CodingWorkbenchSections";
import type { CodingWorkbenchConnectors } from "./useCodingWorkbenchConnectors";
import { operatorResumeAvailable } from "./CodingWorkbenchWindow";

function composerActions(): TaskComposerActions {
  return {
    onStart: vi.fn(),
    onPause: vi.fn(),
    onResume: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onCancelStart: vi.fn(),
  };
}

const CODING_MODEL: ModelCapability = {
  id: "gpt-5.4",
  kind: "chat",
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  toolCalling: true,
  structuredOutput: true,
  streaming: true,
  supportsImageInput: false,
  supportsDocumentInput: false,
  workflowEligible: true,
  costClass: "medium",
  latencyClass: "standard",
  throughputHint: "standard",
  preferredUseCases: ["Coding"],
  knownLimitations: [],
  reasoningEfforts: ["low", "medium", "high"],
};

const ALTERNATE_MODEL: ModelCapability = {
  ...CODING_MODEL,
  id: "gpt-5.5",
  reasoningEfforts: ["medium"],
};

// The visible label and one-line description of each run authority option, in menu order.
const RUN_AUTHORITY_OPTIONS_EN = [
  ["Ask for approval", "Reads and searches. Edits and project checks need approval."],
  ["Supervised workspace", "Routine edits and vetted project checks can run."],
  ["Full access", "Works without asking within the task’s authority."],
] as const;

const GEMMA_MODEL: ModelCapability = {
  ...CODING_MODEL,
  id: "gemma-4-31b-it",
  reasoningEfforts: [],
};

// The composer is mounted on its own, outside any page landmark, and its listboxes portal to the
// document body; the page-composition "region" rule says nothing about the controls themselves.
const AXE_OPTIONS = { rules: { region: { enabled: false } } } as const;

type ComposerProps = Parameters<typeof TaskStartSection>[0];

function composerProps(
  runState: CodingWorkbenchRuntimeStateName,
  actions: TaskComposerActions,
  taskIntent = "Investigate the failing test",
  onReasoningEffortChange = vi.fn(),
): ComposerProps {
  return {
    taskIntent,
    onTaskIntentChange: vi.fn(),
    actions,
    canStart: true,
    canResume: true,
    runState,
    mutationPending: false,
    stopPending: false,
    startBusy: false,
    startCancellable: false,
    startBlockedReason: null,
    autonomyMode: "supervised-coding",
    autonomyLabel: "Supervised workspace",
    activeRunMode: null,
    requestedMode: "supervised-coding",
    runtimePreference: "managed-gateway",
    configurationLocked: runState !== "idle",
    onRequestedModeChange: vi.fn(),
    onRuntimePreferenceChange: vi.fn(),
    models: [CODING_MODEL],
    selectedModelId: CODING_MODEL.id,
    reasoningEffort: null,
    onSelectedModelChange: vi.fn(),
    onReasoningEffortChange,
    offeredAgents: ["build"],
    agent: "build",
    agentLocked: false,
    onAgentChange: vi.fn(),
  };
}

function renderComposer(
  runState: CodingWorkbenchRuntimeStateName,
  actions: TaskComposerActions,
  taskIntent = "Investigate the failing test",
  onReasoningEffortChange = vi.fn(),
): void {
  render(
    <TaskStartSection {...composerProps(runState, actions, taskIntent, onReasoningEffortChange)} />,
  );
}

function renderComposerWithOverrides(overrides: Partial<ComposerProps>): ComposerProps {
  const props = { ...composerProps("idle", composerActions()), ...overrides };
  render(<TaskStartSection {...props} />);
  return props;
}

describe("Coding Workbench composer", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.removeItem(I18N_STORAGE_KEY);
    resetLoadedMessageCatalogs();
    resetClientDiagnosticWriter();
  });

  it.each([
    ["governed-assist", "M16.4 6.5"],
    ["supervised-coding", "M2.5 12S6 5.5"],
    ["autonomous-delivery", "M8 10V7a4 4 0 0 1 8 0"],
  ] as const)("gives %s its authority glyph", (requestedMode, path) => {
    renderComposerWithOverrides({ requestedMode });
    const authority = screen.getByRole("combobox", { name: "Run authority" });
    expect(
      authority.querySelector(`svg[aria-hidden="true"] path[d^="${path}"]`),
    ).toBeInTheDocument();
  });

  // Repository and branch selection belong to the window above the composer. This pin keeps the
  // composer itself free of duplicate context controls. Memory has no per-run control: the global
  // Memory switch is the one control (owner decision, 2026-12-14).
  it("does not render the repository, branch or MemoriaViva chips in the composer", () => {
    renderComposer("idle", composerActions());
    expect(screen.queryByLabelText("Coding context")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Choose repository" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Manage branch/u })).toBeNull();
    expect(screen.queryByText("MemoriaViva")).toBeNull();
    expect(screen.queryByRole("button", { name: /memory/iu })).toBeNull();
  });

  it("shows Start while idle and calls the start handler", async () => {
    const user = userEvent.setup();
    const actions = composerActions();
    renderComposer("idle", actions);
    expect(screen.queryByRole("button", { name: "Pause run" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(actions.onStart).toHaveBeenCalledOnce();
  });

  it("offers Stop instead of a blocked Start while a start has no run yet (#4271)", async () => {
    const user = userEvent.setup();
    const actions = composerActions();
    renderComposerWithOverrides({
      actions,
      mutationPending: true,
      startBusy: true,
      startCancellable: true,
    });
    expect(screen.queryByRole("button", { name: "Starting coding run" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Stop run" }));
    expect(actions.onCancelStart).toHaveBeenCalledOnce();
    expect(actions.onStop).not.toHaveBeenCalled();
  });

  it.each(["idle", "paused"] as const)(
    "submits the captured native input instead of stale React draft state while %s (#3877)",
    async (state) => {
      const user = userEvent.setup();
      const actions = composerActions();
      renderComposer(state, actions, "Old unsent task");
      const textarea = screen.getByRole("textbox", { name: "Task instructions" });
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter === undefined) throw new Error("Missing native textarea setter");
      setter.call(textarea, "Visible replacement task");
      await user.click(
        screen.getByRole("button", {
          name: state === "idle" ? "Start coding run" : "Send follow-up",
        }),
      );
      expect(state === "idle" ? actions.onStart : actions.onSend).toHaveBeenCalledExactlyOnceWith(
        "Visible replacement task",
      );
    },
  );

  it("does not submit a native input cleared before React state catches up (#3877)", async () => {
    const user = userEvent.setup();
    const actions = composerActions();
    renderComposer("idle", actions, "Old unsent task");
    const textarea = screen.getByRole("textbox", { name: "Task instructions" });
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (setter === undefined) throw new Error("Missing native textarea setter");
    setter.call(textarea, "");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(actions.onStart).not.toHaveBeenCalled();
  });

  it("records captured input and normalized payload digests without claiming acceptance (#3877)", async () => {
    const evidence: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_message, meta): void => {
      if (meta?.composerSubmission !== undefined) evidence.push(meta);
    });
    const user = userEvent.setup();
    const actions = composerActions();
    renderComposer("idle", actions, "  PRIVATE_TASK_CANARY\n ");
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(actions.onStart).toHaveBeenCalledExactlyOnceWith("  PRIVATE_TASK_CANARY\n ");
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.composerSubmission).toEqual({
      kind: "start",
      outcome: "attempted",
      normalization: "trim",
      displayedDigest: sha256Hex("  PRIVATE_TASK_CANARY\n "),
      submittedDigest: sha256Hex("PRIVATE_TASK_CANARY"),
      draftMatchesInput: true,
      inputCharacterCount: 23,
      submittedCharacterCount: 19,
    });
    expect(JSON.stringify(evidence)).not.toContain("PRIVATE_TASK_CANARY");
  });

  it("offers pause and stop in the composer while the run is active", async () => {
    const user = userEvent.setup();
    const actions = composerActions();
    renderComposer("running", actions);
    expect(screen.queryByRole("button", { name: "Send follow-up" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Pause run" }));
    expect(actions.onPause).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Stop run" }));
    expect(actions.onStop).toHaveBeenCalledOnce();
  });

  // #4109: Stop is the one control a pending mutation must not lock; it preempts that mutation.
  it.each(["starting", "ready", "awaiting-approval", "running"] as const)(
    "keeps Stop enabled and clickable while another action is pending in a %s run",
    async (runState) => {
      const user = userEvent.setup();
      const actions = composerActions();
      render(
        <TaskStartSection
          {...composerProps(runState, actions)}
          mutationPending
          stopPending={false}
        />,
      );
      const stop = screen.getByRole("button", { name: "Stop run" });
      expect(stop).toBeEnabled();
      await user.click(stop);
      expect(actions.onStop).toHaveBeenCalledOnce();
    },
  );

  it.each(["starting", "ready", "awaiting-approval", "running"] as const)(
    "disables Stop only while a Stop is itself pending in a %s run",
    (runState) => {
      render(
        <TaskStartSection
          {...composerProps(runState, composerActions())}
          mutationPending
          stopPending
        />,
      );
      expect(screen.getByRole("button", { name: "Stop run" })).toBeDisabled();
    },
  );

  it("disables Stop once the run is stopping", () => {
    renderComposer("stopping", composerActions());
    expect(screen.getByRole("button", { name: "Stop run" })).toBeDisabled();
  });

  it("admits a follow-up only while paused and offers a resume control", async () => {
    const user = userEvent.setup();
    const actions = composerActions();
    renderComposer("paused", actions);
    await user.click(screen.getByRole("button", { name: "Send follow-up" }));
    await user.click(screen.getByRole("button", { name: "Resume run" }));
    expect(actions.onSend).toHaveBeenCalledOnce();
    expect(actions.onResume).toHaveBeenCalledOnce();
  });

  // A run paused because a governed tool is waiting on the operator's decision resumes itself when
  // that decision lands, and the server refuses an operator resume while the reason stands. The
  // control must not offer a second exit that does not exist.
  it.each([
    ["an operator's own pause", undefined, true],
    ["a run waiting on a package-script trust decision", "workspace-script-trust" as const, false],
  ] as const)("withholds the resume control for %s", (_label, pauseReason, expected) => {
    expect(operatorResumeAvailable("supervised-coding", pauseReason)).toBe(expected);
  });

  it("has no resume control to offer without a resolved mode", () => {
    expect(operatorResumeAvailable(null, undefined)).toBe(false);
  });

  it("disables the resume control when the run may not be resumed by the operator", () => {
    renderComposerWithOverrides({ runState: "paused", canResume: false });
    expect(screen.getByRole("button", { name: "Resume run" })).toBeDisabled();
  });

  // #3452: the follow-up resumes the run before replacing its task, through the same one exit a
  // decision-paused run keeps for the operator's decision. When the operator may not resume it
  // themselves, sending a follow-up must not submit either -- it stays a plain, non-submitting
  // button, exactly like the resume control above.
  it("keeps the follow-up Send button a non-submitting button when the run may not be resumed", () => {
    renderComposerWithOverrides({ runState: "paused", canResume: false });
    const send = screen.getByRole("button", { name: "Send follow-up" });
    expect(send).toHaveAttribute("aria-disabled", "true");
    expect(send).toHaveAttribute("type", "button");
  });

  it("submits the follow-up Send button once the run may be resumed and nothing else blocks it", () => {
    renderComposerWithOverrides({ runState: "paused", canResume: true });
    const send = screen.getByRole("button", { name: "Send follow-up" });
    expect(send).toHaveAttribute("aria-disabled", "false");
    expect(send).toHaveAttribute("type", "submit");
  });

  it("disables the follow-up Send button when the draft is empty", () => {
    renderComposer("paused", composerActions(), "   ");
    expect(screen.getByRole("button", { name: "Send follow-up" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("offers only the reasoning levels declared by the selected model", async () => {
    const user = userEvent.setup();
    const selectReasoningEffort = vi.fn();
    renderComposer("idle", composerActions(), "Investigate", selectReasoningEffort);

    await user.click(screen.getByRole("combobox", { name: /^Coding model/u }));
    const levels = within(screen.getByRole("group", { name: "Reasoning effort" }));
    await user.click(levels.getByRole("option", { name: "High" }));

    expect(selectReasoningEffort).toHaveBeenCalledWith("high");
    expect(screen.queryByRole("option", { name: "Extra high" })).toBeNull();
  });

  // #3563 owner directive: only Keiko Gateway ships today; the Model source dropdown is hidden
  // (SourceControl component kept for a one-line re-enable once a second source is decided).
  it("changes the coding model and run authority without exposing a Model source dropdown", async () => {
    const user = userEvent.setup();
    const onSelectedModelChange = vi.fn();
    const onRequestedModeChange = vi.fn();
    renderComposerWithOverrides({
      models: [CODING_MODEL, ALTERNATE_MODEL],
      onSelectedModelChange,
      onRequestedModeChange,
    });

    expect(screen.queryByRole("combobox", { name: "Model source" })).toBeNull();

    await user.click(screen.getByRole("combobox", { name: "Coding model: gpt-5.4" }));
    await user.click(screen.getByRole("option", { name: "gpt-5.5" }));
    await user.click(screen.getByRole("combobox", { name: "Run authority" }));
    await user.click(screen.getByRole("option", { name: /^Full access/u }));

    expect(onSelectedModelChange).toHaveBeenCalledWith("gpt-5.5");
    expect(onRequestedModeChange).toHaveBeenCalledWith("autonomous-delivery");
  });

  // Customer 1.3.4: opening the picker is a person asking again, so a model that failed at startup
  // is checked once more without a page reload.
  it("asks for a model check when the coding model picker opens", async () => {
    const user = userEvent.setup();
    const listener = vi.fn();
    window.addEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, listener);
    try {
      renderComposerWithOverrides({ models: [CODING_MODEL, ALTERNATE_MODEL] });
      await user.click(screen.getByRole("combobox", { name: "Coding model: gpt-5.4" }));

      expect(listener).toHaveBeenCalledOnce();
      expect(gatewayModelCatalogCheckRequested(listener.mock.calls[0]?.[0] as Event)).toBe(true);
    } finally {
      window.removeEventListener(GATEWAY_MODEL_CATALOG_REFRESH_REQUESTED_EVENT, listener);
    }
  });

  // Owner decision 2026-11-02: the run's connectors are chosen in the same menu as an ordinary
  // Chat. Every MCP server is offered until narrowed; a Jira Pod is none by default and its pick is
  // the run's Jira read grant, shown in the composer and sent with the start.
  describe("the connector menu for the next run", () => {
    const POD = { id: "d5f5681e-ce98-4c3c-b27e-51d707c9d018", name: "Acme Jira", ready: true };
    const SERVERS: CodingWorkbenchConnectors["servers"] = [
      { name: "wiki", state: "connected" },
      { name: "build", state: "idle" },
    ];
    function connectors(
      overrides: Partial<CodingWorkbenchConnectors> = {},
    ): CodingWorkbenchConnectors {
      return {
        servers: SERVERS,
        selectedServers: undefined,
        pods: [POD],
        boundPodId: undefined,
        loading: false,
        failed: false,
        podsLoading: false,
        podsFailed: false,
        onServersChange: vi.fn(),
        onPodChange: vi.fn(),
        onOpen: vi.fn(),
        ...overrides,
      };
    }
    async function openMenu(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
      await user.click(screen.getByRole("button", { name: /^Connectors/u }));
      return screen.getByRole("region", { name: "Connectors" });
    }

    it("shows no connector menu when the window offers none", () => {
      renderComposerWithOverrides({ connectors: undefined });

      expect(screen.queryByRole("button", { name: /^Connectors/u })).toBeNull();
    });

    it("counts every offered server and asks for a fresh read when it opens", async () => {
      const user = userEvent.setup();
      const menu = connectors();
      renderComposerWithOverrides({ connectors: menu });

      expect(screen.getByRole("button", { name: "Connectors: 2 selected" })).toBeVisible();
      const panel = await openMenu(user);
      expect(menu.onOpen).toHaveBeenCalledOnce();
      expect(within(panel).getByRole("switch", { name: /wiki/u })).toBeChecked();
      expect(within(panel).getByRole("switch", { name: /build/u })).toBeChecked();
    });

    it("offers a Pod unbound by default and binds it by its name", async () => {
      const user = userEvent.setup();
      const menu = connectors();
      renderComposerWithOverrides({ connectors: menu });

      const panel = await openMenu(user);
      const pod = within(panel).getByRole("switch", { name: /Acme Jira/u });
      expect(pod).not.toBeChecked();
      await user.click(pod);

      expect(menu.onPodChange).toHaveBeenCalledExactlyOnceWith(POD.id);
    });

    it("shows the chosen Pod and goes back to none", async () => {
      const user = userEvent.setup();
      const menu = connectors({ boundPodId: POD.id });
      renderComposerWithOverrides({ connectors: menu });

      expect(screen.getByRole("button", { name: "Connectors: 3 selected" })).toBeVisible();
      const panel = await openMenu(user);
      const pod = within(panel).getByRole("switch", { name: /Acme Jira/u });
      expect(pod).toBeChecked();
      await user.click(pod);

      expect(menu.onPodChange).toHaveBeenCalledExactlyOnceWith(null);
    });

    it("narrows the MCP servers to the remaining selection", async () => {
      const user = userEvent.setup();
      const menu = connectors();
      renderComposerWithOverrides({ connectors: menu });

      const panel = await openMenu(user);
      await user.click(within(panel).getByRole("switch", { name: /build/u }));

      expect(menu.onServersChange).toHaveBeenCalledExactlyOnceWith(["wiki"]);
    });

    it("offers no access mode of its own; the run authority control owns it", async () => {
      const user = userEvent.setup();
      renderComposerWithOverrides({ connectors: connectors() });

      const panel = await openMenu(user);

      expect(within(panel).queryByRole("radiogroup")).toBeNull();
    });

    it("cannot be changed while a run is active", async () => {
      const user = userEvent.setup();
      const locked = connectors({ boundPodId: POD.id });
      render(
        <TaskStartSection {...composerProps("running", composerActions())} connectors={locked} />,
      );

      const panel = await openMenu(user);
      // The rows stay focusable, so the keyboard is not thrown out of the menu; a press does nothing.
      for (const row of within(panel).getAllByRole("switch")) {
        expect(row).toHaveAttribute("aria-disabled", "true");
        await user.click(row);
      }
      expect(locked.onServersChange).not.toHaveBeenCalled();
      expect(locked.onPodChange).not.toHaveBeenCalled();
    });

    it.each(["running", "paused", "awaiting-approval"] as const)(
      "locks the administration grant during %s rather than suggesting local revocation",
      async (runState) => {
        const user = userEvent.setup();
        const onJiraAdministrationChange = vi.fn();
        render(
          <TaskStartSection
            {...composerProps(runState, composerActions())}
            connectors={connectors({
              boundPodId: POD.id,
              jiraAdministrationEnabled: true,
              onJiraAdministrationChange,
            })}
          />,
        );
        const panel = await openMenu(user);
        const toggle = within(panel).getByRole("switch", { name: "Administer the Jira instance" });
        expect(toggle).toBeChecked();
        expect(toggle).toHaveAttribute("aria-disabled", "true");
        await user.click(toggle);
        expect(onJiraAdministrationChange).not.toHaveBeenCalled();
        expect(toggle).toBeChecked();
      },
    );

    it("links to the central management windows only when the window provides them", async () => {
      const user = userEvent.setup();
      const manage = { manageServers: vi.fn(), managePods: vi.fn() };
      const { unmount } = render(
        <TaskStartSection
          {...composerProps("idle", composerActions())}
          connectors={connectors()}
        />,
      );
      await openMenu(user);
      expect(screen.queryByRole("button", { name: /: Manage$/u })).toBeNull();
      unmount();

      render(
        <ConnectorWindowsProvider value={manage}>
          <TaskStartSection
            {...composerProps("idle", composerActions())}
            connectors={connectors()}
          />
        </ConnectorWindowsProvider>,
      );
      await openMenu(user);
      await user.click(screen.getByRole("button", { name: "MCP servers: Manage" }));
      await user.click(screen.getByRole("button", { name: "Jira Pods: Manage" }));
      expect(manage.manageServers).toHaveBeenCalledOnce();
      expect(manage.managePods).toHaveBeenCalledOnce();
    });

    it("has no axe violations with the menu open", async () => {
      const user = userEvent.setup();
      renderComposerWithOverrides({ connectors: connectors({ boundPodId: POD.id }) });

      await openMenu(user);

      expect(await axe(document.body)).toHaveNoViolations();
    });
  });

  // #3873 live review: both listboxes exposed every option as a nameless "option" in the
  // accessibility tree while showing "gpt-5.4" and "gemma-4-31b-it", so a screen reader announced
  // nothing. Each option carries its visible text as its own accessible name.
  it("names every coding model and run authority option by its visible text", async () => {
    const user = userEvent.setup();
    renderComposerWithOverrides({ models: [CODING_MODEL, GEMMA_MODEL] });

    await user.click(screen.getByRole("combobox", { name: /^Coding model/u }));
    for (const id of [CODING_MODEL.id, GEMMA_MODEL.id]) {
      expect(screen.getByRole("option", { name: id })).toHaveAttribute("aria-label", id);
    }
    expect(screen.getByRole("option", { name: "gemma-4-31b-it" })).toHaveTextContent(
      "gemma-4-31b-it",
    );
    expect(await axe(document.body, AXE_OPTIONS)).toHaveNoViolations();
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("combobox", { name: "Run authority" }));
    // Each mode option names itself with exactly its visible text: the label, then its description.
    for (const [label, description] of RUN_AUTHORITY_OPTIONS_EN) {
      const option = screen.getByRole("option", { name: `${label}, ${description}` });
      expect(option).toHaveAttribute("aria-label", `${label}, ${description}`);
      expect(option).toHaveTextContent(label);
      expect(option).toHaveTextContent(description);
    }
    expect(await axe(document.body, AXE_OPTIONS)).toHaveNoViolations();
  });

  // #3897 review: the mode.*.short texts existed but no option carried them, so the three modes were
  // three bare names. Each option now says, in one line, what the native profile does in that mode.
  it("describes what each run authority does, in English and in German", async () => {
    const user = userEvent.setup();
    renderComposerWithOverrides({});
    await user.click(screen.getByRole("combobox", { name: "Run authority" }));
    const [ask, supervised, full] = screen.getAllByRole("option");
    expect(ask).toHaveTextContent("Reads and searches. Edits and project checks need approval.");
    expect(supervised).toHaveTextContent("Routine edits and vetted project checks can run.");
    expect(full).toHaveTextContent("Works without asking within the task’s authority.");
    cleanup();

    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <TaskStartSection {...composerProps("idle", composerActions())} />
      </I18nProvider>,
    );
    await user.click(screen.getByRole("combobox", { name: "Rechte für diesen Lauf" }));
    const [askDe, supervisedDe, fullDe] = screen.getAllByRole("option");
    expect(askDe).toHaveTextContent(
      "Liest und sucht. Änderungen und Projektprüfungen brauchen Genehmigung.",
    );
    expect(supervisedDe).toHaveTextContent(
      "Routineänderungen und vorgesehene Projektprüfungen sind möglich",
    );
    expect(fullDe).toHaveTextContent("Arbeitet ohne Rückfrage im Rahmen der Aufgabenbefugnis");
  });

  // The descriptions live in the menu; the compact chip keeps its single line of label.
  it("keeps the run authority chip to the mode name while the menu carries the descriptions", () => {
    renderComposerWithOverrides({ requestedMode: "supervised-coding" });

    const chip = screen.getByRole("combobox", { name: "Run authority" });
    expect(chip).toHaveTextContent("Supervised");
    expect(chip).not.toHaveTextContent("vetted project checks");
  });

  it("explains the whole mode in the control's tooltip, including what no mode ever allows", () => {
    renderComposerWithOverrides({ requestedMode: "supervised-coding" });

    const title = screen.getByRole("combobox", { name: "Run authority" }).getAttribute("title");
    expect(title).toContain("vetted project checks");
    expect(title).toContain("Commit, push, and pull request each require separate approval");
    expect(title).toContain(".env and private keys stay protected from Keiko’s direct file access");
  });

  // #3873 live review: the chip showed "gemma-4-…", and neither a tooltip nor the accessible name
  // said which model was selected. Both now carry the full identifier, however long it is.
  it("exposes the full selected model identifier through the chip's title and name", () => {
    const longId = "qwen3-coder-480b-a35b-instruct-fp8-dynamic-preview-2026-10";
    renderComposerWithOverrides({
      models: [CODING_MODEL, { ...GEMMA_MODEL, id: longId }],
      selectedModelId: longId,
    });

    const chip = screen.getByRole("combobox", { name: `Coding model: ${longId}` });
    expect(chip).toHaveAttribute("title", `Coding model: ${longId}`);
    expect(chip).toHaveTextContent(longId);
  });

  it("keeps the plain chip name and no title while no coding model is selected", () => {
    renderComposerWithOverrides({ models: [], selectedModelId: null });

    const chip = screen.getByRole("combobox", { name: "Coding model" });
    expect(chip).not.toHaveAttribute("title");
    expect(chip).toHaveTextContent("No coding model available");
  });

  // Same hiding rule applies regardless of the runtimePreference the state carries; the operator
  // never sees the Codex option, so the choice cannot be made from this surface.
  it("still hides the Model source dropdown when the state carries a codex-subscription runtime", () => {
    renderComposerWithOverrides({
      runtimePreference: "codex-subscription",
      models: [ALTERNATE_MODEL],
      selectedModelId: ALTERNATE_MODEL.id,
    });

    expect(screen.queryByRole("combobox", { name: "Model source" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Reasoning effort" })).toBeNull();
  });

  it("keeps an unresolved empty composer blocked and accepts task text changes", async () => {
    const user = userEvent.setup();
    const actions = composerActions();
    const onTaskIntentChange = vi.fn();
    renderComposerWithOverrides({
      actions,
      taskIntent: "",
      canStart: false,
      autonomyMode: null,
      onTaskIntentChange,
    });
    const textbox = screen.getByRole("textbox", { name: "Task instructions" });
    const form = textbox.closest("form");
    if (form === null) throw new Error("Task composer form was not rendered");

    fireEvent.submit(form);
    await user.type(textbox, "Inspect the repository");

    expect(actions.onStart).not.toHaveBeenCalled();
    expect(onTaskIntentChange).toHaveBeenCalled();
    expect(screen.queryByLabelText("Coding context")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Run authority" })).not.toHaveAttribute(
      "aria-describedby",
    );
  });

  it("explains why a typed start request is blocked instead of swallowing the click", async () => {
    const user = userEvent.setup();
    const actions = composerActions();
    renderComposerWithOverrides({
      actions,
      canStart: false,
      startBlockedReason: "This browser session is not paired.",
      taskIntent: "Can you answer a normal question?",
    });

    const start = screen.getByRole("button", { name: "Start coding run" });
    await user.click(start);

    const notice = screen
      .getByText("This browser session is not paired.")
      .closest("output:not([role])");
    expect(notice).toHaveAttribute("data-tone", "hint");
    expect(notice).toHaveAttribute("data-actionable", "true");
    expect(start).toHaveAttribute("aria-describedby", notice?.id);
    expect(actions.onStart).not.toHaveBeenCalled();
  });

  it("explains a decision-paused run when Enter cannot send a follow-up", () => {
    const actions = composerActions();
    renderComposerWithOverrides({
      actions,
      runState: "paused",
      canResume: false,
      taskIntent: "Please continue differently.",
    });

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Task instructions" }), {
      key: "Enter",
    });

    expect(
      screen
        .getByText(
          "This paused run is waiting for a required decision. Use the decision action shown above.",
        )
        .closest("output:not([role])"),
    ).toHaveAttribute("data-tone", "hint");
    expect(actions.onSend).not.toHaveBeenCalled();
  });

  // #3897 review: a restored run's locked control showed the saved selection, so an Ask or Full
  // access run read "Supervised workspace" with Supervised's description.
  it.each([
    ["governed-assist", "Ask for approval", "asks before file edits and project checks"],
    ["autonomous-delivery", "Full access", "without asking"],
  ] as const)(
    "shows the active %s run's confirmed mode in the locked control, not the saved selection",
    (mode, label, description) => {
      renderComposerWithOverrides({
        runState: "running",
        configurationLocked: true,
        autonomyMode: mode,
        autonomyLabel: label,
        activeRunMode: mode,
        requestedMode: "supervised-coding",
      });

      const authority = screen.getByRole("combobox", { name: "Run authority" });
      expect(authority).toHaveTextContent(label);
      expect(authority).not.toHaveTextContent("Supervised");
      expect(authority.getAttribute("title")).toContain(description);
      expect(authority.getAttribute("title")).not.toContain("vetted project checks");
    },
  );

  it("shows the saved selection again once no run is active", () => {
    renderComposerWithOverrides({
      autonomyMode: "governed-assist",
      activeRunMode: null,
      requestedMode: "autonomous-delivery",
    });
    expect(screen.getByRole("combobox", { name: "Run authority" })).toHaveTextContent(
      "Full access",
    );
  });

  it("describes confirmed full access while keeping the authority chip neutral", () => {
    renderComposerWithOverrides({
      autonomyMode: "autonomous-delivery",
      autonomyLabel: "Full access",
      requestedMode: "autonomous-delivery",
    });

    const authority = screen.getByRole("combobox", { name: "Run authority" });
    expect(authority).toHaveAccessibleDescription("Full access");
    expect(authority.closest("[data-full-access]")).toBeNull();
  });

  it("names the chosen thinking effort behind the model, in the chip and in its name", () => {
    renderComposerWithOverrides({ reasoningEffort: "high" });
    const chip = screen.getByRole("combobox", { name: "Coding model: gpt-5.4, High" });
    expect(chip).toHaveTextContent("gpt-5.4 · High");
  });

  // Build, Plan, own agents and the rights share one chip (design-system/components.html#composer).
  describe("what Keiko does: Build, Plan or an own agent (#3897)", () => {
    const modeChip = (): HTMLElement => screen.getByRole("combobox", { name: "Run authority" });
    const agents = (): ReturnType<typeof within> =>
      within(screen.getByRole("group", { name: "What Keiko does" }));

    it("offers no choice while the server offers only the default agent", async () => {
      const user = userEvent.setup();
      renderComposerWithOverrides({ offeredAgents: ["build"] });
      expect(modeChip()).toHaveTextContent(/^Supervised workspace$/u);
      await user.click(modeChip());
      expect(screen.queryByRole("group", { name: "What Keiko does" })).toBeNull();
      expect(screen.getAllByRole("option")).toHaveLength(3);
    });

    it("names Build or Plan on the chip and changes it in the same menu", async () => {
      const user = userEvent.setup();
      const props = renderComposerWithOverrides({ offeredAgents: ["build", "plan"] });
      expect(modeChip()).toHaveTextContent("Build · Supervised workspace");
      await user.click(modeChip());
      expect(agents().getByRole("option", { name: /^Build/u })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(screen.getByRole("option", { name: /^Supervised workspace/u })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await user.click(agents().getByRole("option", { name: /^Plan/u }));
      expect(props.onAgentChange).toHaveBeenCalledExactlyOnceWith("plan");
      expect(props.onRequestedModeChange).not.toHaveBeenCalled();
    });

    it("shows on the chip that Keiko plans", () => {
      renderComposerWithOverrides({ offeredAgents: ["build", "plan"], agent: "plan" });
      expect(modeChip()).toHaveTextContent("Plan · Supervised workspace");
      expect(modeChip()).toHaveAttribute("title", expect.stringMatching(/^Plan · Supervised/u));
      expect(modeChip().closest("[data-agent]")).toHaveAttribute("data-agent", "plan");
    });

    it("does not report the agent that is already active", async () => {
      const user = userEvent.setup();
      const props = renderComposerWithOverrides({ offeredAgents: ["build", "plan"] });
      await user.click(modeChip());
      await user.click(agents().getByRole("option", { name: /^Build/u }));
      expect(props.onAgentChange).not.toHaveBeenCalled();
    });

    it("keeps the agent available between turns while the rights are fixed", async () => {
      const user = userEvent.setup();
      const props = renderComposerWithOverrides({
        offeredAgents: ["build", "plan"],
        runState: "paused",
        configurationLocked: true,
        agentLocked: false,
      });
      await user.click(modeChip());
      expect(screen.getByRole("option", { name: /^Full access/u })).toBeDisabled();
      await user.click(agents().getByRole("option", { name: /^Plan/u }));
      expect(props.onAgentChange).toHaveBeenCalledWith("plan");
    });

    it("is fixed as a whole while a turn is running, and still says what runs", () => {
      renderComposerWithOverrides({
        offeredAgents: ["build", "plan"],
        runState: "running",
        agentLocked: true,
        configurationLocked: true,
      });
      expect(modeChip()).toBeDisabled();
      expect(modeChip()).toHaveTextContent("Build · Supervised workspace");
    });

    it("does not change how a task is started or a follow-up is sent", async () => {
      const user = userEvent.setup();
      const actions = composerActions();
      render(
        <TaskStartSection
          {...composerProps("idle", actions)}
          offeredAgents={["build", "plan"]}
          agent="plan"
        />,
      );
      await user.click(screen.getByRole("button", { name: "Start coding run" }));
      expect(actions.onStart).toHaveBeenCalledExactlyOnceWith("Investigate the failing test");
    });

    it("is labelled in German and has no accessibility violations", async () => {
      await loadLocaleMessages("de");
      window.localStorage.setItem(I18N_STORAGE_KEY, "de");
      render(
        <I18nProvider>
          <TaskStartSection
            {...composerProps("idle", composerActions())}
            offeredAgents={["build", "plan"]}
          />
        </I18nProvider>,
      );
      const chip = screen.getByRole("combobox", { name: "Rechte für diesen Lauf" });
      expect(chip).toHaveTextContent("Bauen · Überwacht");
      fireEvent.click(chip);
      const choice = within(screen.getByRole("group", { name: "Was Keiko tut" }));
      expect(choice.getByRole("option", { name: /^Planen/u })).toBeEnabled();
      expect(await axe(document.body, AXE_OPTIONS)).toHaveNoViolations();
    });

    it("has no accessibility violations with the switch shown", async () => {
      renderComposerWithOverrides({ offeredAgents: ["build", "plan"], agent: "plan" });
      expect(await axe(document.body, AXE_OPTIONS)).toHaveNoViolations();
    });
  });
});
