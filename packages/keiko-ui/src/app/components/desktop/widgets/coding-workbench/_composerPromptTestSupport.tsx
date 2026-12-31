import { screen } from "@testing-library/react";
import { useState, type ReactNode, type RefObject } from "react";
import { vi, type Mock } from "vitest";
import type {
  CodingWorkbenchRuntimeStateName,
  ModelCapability,
} from "@oscharko-dev/keiko-contracts";
import type { FilesSearchResponse } from "@/lib/types";

import {
  TaskStartSection,
  type ComposerHandle,
  type DraftSettlement,
  type TaskComposerActions,
} from "./CodingWorkbenchSections";
import { useClearedDraft } from "./CodingWorkbenchDraftLine";

// Shared fixtures of the composer's prompt-input suites (ADR-0137 D10): the `@` file picker, the
// `/` command menu and Send now / Queue all render the same composer with the same props.

const MODEL: ModelCapability = {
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
  reasoningEfforts: [],
};

export const AXE_OPTIONS = { rules: { region: { enabled: false } } } as const;
export const ROOT = "/work/space";
export const ENABLED = { delivery: true, references: true } as const;
export const WITH_COMMANDS = { delivery: true, references: true, commands: true } as const;

export type ComposerProps = Parameters<typeof TaskStartSection>[0];

type Fn<K extends keyof TaskComposerActions> = NonNullable<TaskComposerActions[K]>;

export interface ActionMocks extends TaskComposerActions {
  readonly onStart: Mock<Fn<"onStart">>;
  readonly onPause: Mock<Fn<"onPause">>;
  readonly onResume: Mock<Fn<"onResume">>;
  readonly onSend: Mock<Fn<"onSend">>;
  readonly onDeliver: Mock<Fn<"onDeliver">>;
  readonly onStop: Mock<Fn<"onStop">>;
  readonly onCancelStart: Mock<Fn<"onCancelStart">>;
}

export function actions(): ActionMocks {
  return {
    onStart: vi.fn<Fn<"onStart">>(),
    onPause: vi.fn<Fn<"onPause">>(),
    onResume: vi.fn<Fn<"onResume">>(),
    onSend: vi.fn<Fn<"onSend">>(),
    onDeliver: vi.fn<Fn<"onDeliver">>(),
    onStop: vi.fn<Fn<"onStop">>(),
    onCancelStart: vi.fn<Fn<"onCancelStart">>(),
  };
}

export function props(
  runState: CodingWorkbenchRuntimeStateName,
  taskActions: TaskComposerActions,
  overrides: Partial<ComposerProps> = {},
): ComposerProps {
  return {
    taskIntent: "",
    onTaskIntentChange: vi.fn(),
    actions: taskActions,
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
    models: [MODEL],
    selectedModelId: MODEL.id,
    reasoningEffort: null,
    onSelectedModelChange: vi.fn(),
    onReasoningEffortChange: vi.fn(),
    offeredAgents: ["build"],
    agent: "build",
    agentLocked: false,
    onAgentChange: vi.fn(),
    ...overrides,
  };
}

/** What the window does around the composer: clear the draft, settle a send, leave the task. */
function DraftControls(controls: {
  readonly clear: () => void;
  readonly settle: (accepted: boolean) => void;
  readonly leave: () => void;
}): ReactNode {
  return (
    <>
      <button type="button" onClick={controls.clear}>
        Clear draft from outside {/* i18n-exempt: test-only control */}
      </button>
      <button type="button" onClick={(): void => controls.settle(true)}>
        Accept the send {/* i18n-exempt: test-only control */}
      </button>
      <button type="button" onClick={(): void => controls.settle(false)}>
        Refuse the send {/* i18n-exempt: test-only control */}
      </button>
      <button type="button" onClick={controls.leave}>
        Leave the task {/* i18n-exempt: test-only control */}
      </button>
    </>
  );
}

/** The composer with a real draft, as the window keeps it, so mentions and chips follow the text. */
export function Harness(inputProps: {
  readonly runState: CodingWorkbenchRuntimeStateName;
  readonly taskActions: TaskComposerActions;
  readonly initialDraft?: string;
  readonly overrides?: Partial<ComposerProps>;
  /** Renders a button that empties the draft from outside, as a started task does. */
  readonly clearButton?: boolean;
  /** Filled by the composer, as the window's retry controls use it. */
  readonly handle?: RefObject<ComposerHandle | null>;
}): ReactNode {
  const [draft, setDraft] = useState(inputProps.initialDraft ?? "");
  const [owner, setOwner] = useState(0);
  // The draft line as the window wires it, over this harness's own draft.
  const cleared = useClearedDraft(draft, String(owner));
  const [settlement, setSettlement] = useState<DraftSettlement>({ seq: 0, accepted: false });
  const settle = (accepted: boolean): void => {
    setSettlement((last) => ({ seq: last.seq + 1, accepted }));
  };
  return (
    <>
      <TaskStartSection
        {...props(inputProps.runState, inputProps.taskActions, {
          promptInputs: ENABLED,
          referenceRoot: ROOT,
          ...inputProps.overrides,
        })}
        draftLine={{ ...cleared, clearable: true }}
        taskIntent={draft}
        onTaskIntentChange={setDraft}
        draftOwner={owner}
        draftSettlement={settlement}
        composerHandle={inputProps.handle}
      />
      {inputProps.clearButton === true ? (
        <DraftControls
          clear={(): void => setDraft("")}
          settle={settle}
          leave={(): void => {
            setDraft("");
            setOwner((last) => last + 1);
          }}
        />
      ) : null}
    </>
  );
}

export function searchResult(path: string, root = ROOT): FilesSearchResponse["results"][number] {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const slash = path.lastIndexOf("/");
  return {
    root,
    path,
    name,
    directory: slash < 0 ? "" : path.slice(0, slash),
    extension: name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : null,
    sizeBytes: 10,
    modifiedAt: 1,
  };
}

// The composer's one textbox, whatever the locale names it.
export const textbox = (): HTMLTextAreaElement =>
  screen.getByRole("textbox") as HTMLTextAreaElement;
