import { autonomyOptions } from "../../autonomyOptions";
import { ModelSpeedGauge } from "../../model-speed/ModelSpeedGauge";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  CodingWorkbenchAgent,
  CodingWorkbenchBuiltInAgent,
  CodingWorkbenchMode,
  CodingWorkbenchPromptDelivery,
  CodingWorkbenchPromptReference,
  CodingWorkbenchRuntimePreference,
  CodingWorkbenchRuntimePromptInputs,
  CodingWorkbenchRuntimeStateName,
  ModelCapability,
  ModelReasoningEffort,
} from "@oscharko-dev/keiko-contracts";
import { isCodingWorkbenchMode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type {
  CodingWorkbenchCommandRequest,
  CodingWorkbenchMentionableAgent,
  CodingWorkbenchPromptMentions,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { CODING_WORKBENCH_PROMPT_REFERENCES_MAX } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { reportTaskSubmission } from "./codingWorkbenchTaskSubmission";
import { WorkbenchAttachButton, WorkbenchAttachmentNotice } from "./CodingWorkbenchAttachments";
import { AttachDropZone, AttachmentStrip } from "../../AttachmentStrip";
import {
  useCodingWorkbenchAttachments,
  type WorkbenchAttachments,
} from "./useCodingWorkbenchAttachments";
import { offeredAgents, shownAgent, type OfferedAgent } from "./codingWorkbenchOfferedAgents";
import {
  ComposerBar,
  chipWidth,
  STACKED_CHIP_WIDTH,
  useModelPlace,
  useComposerControl,
} from "../../composer/ComposerBar";
import { COMPOSER_ICON_WIDTH } from "../../composer/composerBarPlan";
import { FileReferenceChips, FileReferencePopover } from "./CodingWorkbenchFileReferences";
import {
  COMPOSER_ACTIONS_CLASS,
  COMPOSER_ICON_CLASS,
  COMPOSER_MODEL_GROUP_CLASS,
  COMPOSER_SELECT_CLASS,
} from "../../composer/composerClasses";
import composerParts from "../../composer/composerParts.module.css";
import { SkillMentionPopover, SlashCommandPopover } from "./CodingWorkbenchComposerMenu";
import { useComposerMentions, type ComposerMentions } from "./useComposerMentions";
import { useCodingWorkbenchCommands } from "@/lib/useCodingWorkbenchCommands";
import type { PromptDeliveryNotice } from "./usePromptDeliveryNotice";
import {
  useDeferredWorkbenchStart,
  type StartAdmission,
  type StartArrivals,
} from "./useDeferredWorkbenchStart";
import { ignoresHeldEnter } from "./codingWorkbenchEnterHold";
import { activeRunState } from "./codingWorkbenchLabels";
import type { SlashSubmission } from "./codingWorkbenchSlashCommands";
import {
  useFileReferencePicker,
  type FileReferencePicker,
} from "./useCodingWorkbenchFileReferences";
import {
  useSlashCommandMenu,
  type DraftCommand,
  type SlashMenu,
} from "./useCodingWorkbenchSlashMenu";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
export { PanelTitle } from "./CodingWorkbenchPanelTitle";
export { Timeline } from "./CodingWorkbenchTimeline";
import { Icons } from "../../Icons";
import {
  COMPOSER_BOX_CLASS,
  COMPOSER_CANCEL_CLASS,
  COMPOSER_SEND_CLASS,
  ComposerNotice,
  ComposerShell,
  composerEnterSubmits,
  useComposerAutoGrow,
} from "../../composer/ComposerShell";
import KeikoSelect, { type KeikoSelectSection } from "../../KeikoSelect";
import { VoiceDictationButton, VoiceDictationComposerStatus } from "../../VoiceDictation";
import { VoiceDictationWaveform } from "../../VoiceDictationWaveform";
import { KeikoAvatarScene } from "../../KeikoAvatarScene";
// KeikoSelect serves the composer controls; repository and branch selection live directly above
// the composer in the Coding Workbench window.
import {
  dictationInsertionPending,
  remainingDictationCharacters,
  useDictation,
} from "../../hooks/useDictation";
import { supportsDictation, useVoiceCapability } from "../../hooks/useVoiceCapability";
import { dictationCaptureSupported } from "../../hooks/dictation-recorder";
import { requestGatewayModelCatalogRefresh } from "../shared/gatewaySetupBus";
import styles from "./CodingWorkbenchWindow.module.css";
import type { CodingWorkbenchConnectors } from "./useCodingWorkbenchConnectors";
import type { DraftJoinHold } from "./useSentDraftHold";
import { ConnectorsMenu } from "../../ConnectorsMenu";
import { useConnectorWindows } from "../../connector-windows-context";
import { WorkbenchPickers, useWorkbenchModelSetupStep } from "./workbenchSetupStep";
import { useComposerMenuPress } from "./useComposerMenuPress";
import { ComposerDraftNote, type ComposerDraftLine } from "./CodingWorkbenchDraftLine";

const MODE_CHIP_SELECT_CLASS = `${COMPOSER_SELECT_CLASS} ${composerParts.cmpModeChipSelect ?? ""}`;
// The model picker trigger: the global look plus the chip's own unbounded width.
const MODEL_CHIP_SELECT_CLASS = `${COMPOSER_SELECT_CLASS} ${composerParts.cmpModelChipSelect ?? ""}`;

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const AUTHORITY_MARKS = {
  "governed-assist": Icons.codingWorkbench,
  "supervised-coding": Icons.eye,
  "autonomous-delivery": Icons.unlock,
} satisfies Readonly<Record<CodingWorkbenchMode, typeof Icons.codingWorkbench>>;
const PauseIcon = Icons.pause;
const FwdIcon = Icons.fwd;
const ArrowUpIcon = Icons.arrowUp;
const CubeIcon = Icons.cube;
const FolderIcon = Icons.folder;
const LayersIcon = Icons.layers;

// Only the workbench uses this glyph; retain it behind the workbench's lazy boundary.
function StopIcon({ size }: { readonly size: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function WorkbenchWelcome(): ReactNode {
  return (
    <div className={styles.welcome}>
      <KeikoAvatarScene scene="workbench" />
    </div>
  );
}

/** What the first prompt of a new task carries beside its text. */
export interface TaskStartInputs {
  /** The `@` files the text references, within the run's workspace. */
  readonly references: readonly CodingWorkbenchPromptReference[];
  /** The slash command the task starts with; the text is then its arguments. */
  readonly command?: CodingWorkbenchCommandRequest;
  /** The `@agent` and `$skill` mentions of the text the task starts with (#3906). */
  readonly mentions?: CodingWorkbenchPromptMentions;
}

export interface TaskComposerActions {
  /** Starts a task; `inputs` only when the draft references `@` files or opens with a command. */
  readonly onStart: (draft: string, inputs?: TaskStartInputs) => void;
  readonly onPause: () => void;
  readonly onResume: () => void;
  /**
   * A follow-up to a paused run; `references` only when the draft carries `@` files, `command`
   * only when it opens with an offered slash command (then `draft` is the command's arguments).
   */
  readonly onSend: (
    draft: string,
    references?: readonly CodingWorkbenchPromptReference[],
    command?: CodingWorkbenchCommandRequest,
    mentions?: CodingWorkbenchPromptMentions,
  ) => void;
  /**
   * A message for the turn that is running: sent into it (`steer`) or behind it (`queue`)
   * (ADR-0137 D10). Absent where the window offers no delivery.
   */
  readonly onDeliver?:
    | ((
        draft: string,
        delivery: CodingWorkbenchPromptDelivery,
        references: readonly CodingWorkbenchPromptReference[],
        mentions?: CodingWorkbenchPromptMentions,
      ) => void)
    | undefined;
  readonly onStop: () => void;
  readonly onCancelStart: () => void;
}

/** What a prompt carries beside its text and command: its `@` files and its mentions. */
interface PromptAttachments {
  readonly references: readonly CodingWorkbenchPromptReference[];
  readonly mentions: CodingWorkbenchPromptMentions | undefined;
}

function runtimePreferenceOptions(
  t: CodingWorkbenchTranslate,
): readonly { readonly value: CodingWorkbenchRuntimePreference; readonly label: string }[] {
  return [
    { value: "managed-gateway", label: t("codingWorkbench.source.gateway.label") },
    { value: "codex-subscription", label: t("codingWorkbench.source.codex.label") },
  ];
}

/** The answer to a prompt-consuming request; `seq` counts them, so each answer is read once. */
export interface DraftSettlement {
  readonly seq: number;
  readonly accepted: boolean;
}

/** What the window's retry controls send through the composer, so they carry what it shows. */
export interface ComposerHandle {
  /** Sends the draft as it is shown, as Send does: the retry after a failed issue preview. */
  readonly submit: () => void;
  /**
   * The references a Recovery Retry of the shown draft carries, recorded as sent; undefined when it
   * cannot go yet (files still being prepared, too many), which the composer then names.
   */
  readonly retryReferences: () => readonly CodingWorkbenchPromptReference[] | undefined;
  /** Moves the focus into the draft, the caret after its last character. */
  readonly focus: () => void;
  /** Keeps unfinished question text in the same run's draft. */
  readonly keepAnswer: (runId: string | undefined, text: string) => boolean;
  /** Whether an element belongs to the composer's form: the message field or one of its controls. */
  readonly contains: (element: Node) => boolean;
}

interface TaskStartSectionProps {
  readonly workspaceControls?: ReactNode;
  readonly temporaryDraft?: boolean | undefined;
  readonly onAttachmentsPresent?: ((present: boolean) => void) | undefined;
  readonly taskIntent: string;
  readonly onTaskIntentChange: (value: string) => void;
  readonly actions: TaskComposerActions;
  readonly canStart: boolean;
  readonly canResume: boolean;
  readonly runState: CodingWorkbenchRuntimeStateName | undefined;
  readonly mutationPending: boolean;
  /**
   * The text and files belong to another task than the one shown: they are neither edited nor sent
   * here, while the shown run's own controls (Pause, Resume, Stop) keep working.
   */
  readonly draftHeld?: boolean | undefined;
  /**
   * A new task's own worktree is not bound yet: nothing written here is sent into the shown run,
   * which works in the previous one. Pause, Resume and Stop keep working.
   */
  readonly newPlaceHeld?: boolean | undefined;
  /**
   * True only while a Stop is itself pending. Any other pending mutation leaves Stop enabled: Stop
   * ends that mutation's client wait instead of queueing behind it (#4109).
   */
  readonly stopPending: boolean;
  readonly startBusy: boolean;
  /** The pending start waits for the person's answer, so nothing is starting yet. */
  readonly startAwaitsAnswer?: boolean | undefined;
  /** A start is on its way and has no run yet, so it can still be given up. */
  readonly startCancellable: boolean;
  readonly startBlockedReason: string | null;
  readonly startSelection?: string | undefined;
  /** What Keiko supplies while it reads; a value that only arrives is no change. */
  readonly startArrivals?: StartArrivals | undefined;
  readonly startSelectionPending?: boolean | undefined;
  readonly draftJoinHold?: DraftJoinHold;
  /** The person sent a task and Start was withheld; the window reports the condition (#4630). */
  readonly onStartBlocked?: (() => void) | undefined;
  readonly autonomyMode: CodingWorkbenchMode | null;
  readonly autonomyLabel: string;
  /**
   * The server-confirmed mode of the run that is active, or null when none is. The locked authority
   * control shows it instead of the saved selection, which stays the next run's (#3897 review).
   */
  readonly activeRunMode: CodingWorkbenchMode | null;
  readonly requestedMode: CodingWorkbenchMode;
  readonly runtimePreference: CodingWorkbenchRuntimePreference;
  readonly configurationLocked: boolean;
  readonly onRequestedModeChange: (mode: CodingWorkbenchMode) => void;
  readonly onRuntimePreferenceChange: (preference: CodingWorkbenchRuntimePreference) => void;
  readonly models: readonly ModelCapability[];
  /** The selected model while it cannot be used, so it is not among `models`. */
  readonly heldModel?: ModelCapability | undefined;
  readonly selectedModelId: string | null;
  readonly reasoningEffort: ModelReasoningEffort | null;
  readonly onSelectedModelChange: (modelId: string | null) => void;
  readonly onReasoningEffortChange: (effort: ModelReasoningEffort | null) => void;
  /** The built-in agents the server offers; the agent switch shows only for more than one. */
  readonly offeredAgents: readonly CodingWorkbenchBuiltInAgent[];
  readonly agent: CodingWorkbenchAgent;
  /** True while a turn runs: the agent is fixed for the turn and changes only between turns. */
  readonly agentLocked: boolean;
  readonly onAgentChange: (agent: CodingWorkbenchAgent) => void;
  /**
   * What the server says the run's runtime can do with a prompt's inputs (ADR-0137 D10). Absent
   * offers neither Send now / Queue while a turn runs, nor the `@` file picker, nor the `/` menu.
   */
  readonly promptInputs?: CodingWorkbenchRuntimePromptInputs | undefined;
  /**
   * The workspace root the `@` picker searches: the run's own while it is live, the root a new task
   * will start from before there is a run. No root, no picker.
   */
  readonly referenceRoot?: string | null | undefined;
  /** The run a paused composer follows up; its runtime lists the slash commands it offers. */
  readonly runId?: string | undefined;
  /** The next message continues a task's conversation, such as a completed task on display. */
  readonly continuesConversation?: boolean | undefined;
  /** What the last message sent to the running turn came to; announced beside the composer. */
  readonly deliveryNotice?: PromptDeliveryNotice | undefined;
  /**
   * Who the draft belongs to; a change (New task, another task) discards the files added to it and
   * every one still being prepared, as the draft's text is reset.
   */
  readonly draftOwner?: number | undefined;
  /** Says the text is a draft and offers "Clear" and "Undo"; absent where nothing is kept. */
  readonly draftLine?: ComposerDraftLine | undefined;
  /** The answer to the last prompt-consuming request; an accepted one takes its files along. */
  readonly draftSettlement?: DraftSettlement | undefined;
  /** Filled by the composer: what the Issue Retry and the Recovery Retry send with the draft. */
  readonly composerHandle?: RefObject<ComposerHandle | null> | undefined;
  /** The MCP servers and Jira Pods the person selects for the next run; absent shows none. */
  readonly connectors?: CodingWorkbenchConnectors | undefined;
}

interface TaskComposerController {
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly micButtonRef: RefObject<HTMLButtonElement | null>;
  readonly dictation: ReturnType<typeof useDictation>;
  readonly dictationVisible: boolean;
  readonly submitBlocked: boolean;
  readonly submitFeedback: string | null;
  readonly submitFeedbackId: string;
  readonly deferredStart: boolean;
  readonly cancelDeferredStart: () => void;
  readonly composeOverDeferredStart: () => void;
  /** `mode` is set by Send now and Queue; a plain submit lets the run state decide. */
  readonly submit: (mode?: CodingWorkbenchPromptDelivery) => void;
  /** The `@` file picker; inert unless the runtime offers references and there is a root. */
  readonly picker: FileReferencePicker;
  /** The `/` command menu; inert unless the runtime offers commands and no turn is running. */
  readonly menu: SlashMenu;
  /** The `$` skill menu; inert unless the run's runtime takes mentions (#3906). */
  readonly skillMenu: ComposerMentions["skillMenu"];
  /** Whether Send now and Queue are offered: a turn is running and the runtime takes messages. */
  readonly deliveryEnabled: boolean;
  /** True while a message cannot be sent now: an action is pending or the draft is empty. */
  readonly deliveryBlocked: boolean;
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onTextChange: (value: string, cursor: number | null) => void;
  /** The images and PDFs added by the button, a drop or a paste; sent with the next prompt. */
  readonly attachments: WorkbenchAttachments;
  /** The selected model, whose media decide what the composer takes. */
  readonly model: ModelCapability | undefined;
}

const ORDINARY_DRAFT: DraftCommand = { submission: null, pending: false };

function submitBlockedReason(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
  mode?: CodingWorkbenchPromptDelivery,
  draftCommand: DraftCommand = ORDINARY_DRAFT,
): string | null {
  if (input.mutationPending) return t("codingWorkbench.composer.blocked.busy");
  if (input.draftHeld === true) return t("codingWorkbench.history.draftHeld");
  if (sendsIntoPreviousPlace(input)) return t("codingWorkbench.repository.newPlaceTitle");
  if (input.runState === "running") {
    // Send now and Queue need a message; a plain submit while running still means "pause".
    return mode !== undefined && input.taskIntent.trim().length === 0
      ? t("codingWorkbench.composer.blocked.emptyMessage")
      : null;
  }
  return (
    emptySubmitReason(input, t) ??
    unavailableSubmitReason(input, t) ??
    commandsPendingReason(draftCommand, t)
  );
}

// A draft that opens like a command waits while the run's listing says whether it is one: sending it
// now would send "/review" to the model as text. (A bare command is not an empty draft: the draft
// holds the `/name`, and only the text sent after it may be empty.)
function commandsPendingReason(
  draftCommand: DraftCommand,
  t: CodingWorkbenchTranslate,
): string | null {
  return draftCommand.pending ? t("codingWorkbench.composer.blocked.commandsLoading") : null;
}

function emptySubmitReason(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
): string | null {
  if (input.taskIntent.trim().length > 0) return null;
  return input.runState === "paused"
    ? t("codingWorkbench.composer.blocked.emptyFollowUp")
    : t("codingWorkbench.composer.blocked.emptyStart");
}

function unavailableSubmitReason(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
): string | null {
  if (input.runState === "paused") {
    return input.canResume ? null : t("codingWorkbench.composer.blocked.pauseDecision");
  }
  if (!startWithheld(input)) return null;
  return input.startBlockedReason ?? t("codingWorkbench.composer.blocked.notReady");
}

function startWithheld(input: TaskStartSectionProps): boolean {
  return input.startBusy || !input.canStart;
}

// A task was sent and only Start's own condition held it back: not an empty draft, a live turn, a
// paused run's decision or an action already under way.
function reportWithheldStart(input: TaskStartSectionProps, draft: string): void {
  const liveTurn = input.runState === "running" || input.runState === "paused";
  if (liveTurn || input.mutationPending || draft.trim().length === 0) return;
  if (startWithheld(input)) input.onStartBlocked?.();
}

function canDeliver(input: TaskStartSectionProps): boolean {
  return (
    input.runState === "running" &&
    input.promptInputs?.delivery === true &&
    input.actions.onDeliver !== undefined
  );
}

function sendFollowUp(
  input: TaskStartSectionProps,
  draft: string,
  attachments: PromptAttachments,
  command: CodingWorkbenchCommandRequest | undefined,
): void {
  const { references, mentions } = attachments;
  // The historical call stays exactly as it was when the draft references no file and names no command.
  if (mentions !== undefined) input.actions.onSend(draft, references, command, mentions);
  else if (command !== undefined) input.actions.onSend(draft, references, command);
  else if (references.length === 0) input.actions.onSend(draft);
  else input.actions.onSend(draft, references);
}

function sendStart(
  input: TaskStartSectionProps,
  draft: string,
  attachments: PromptAttachments,
  command: CodingWorkbenchCommandRequest | undefined,
): void {
  const { references, mentions } = attachments;
  if (command === undefined && references.length === 0 && mentions === undefined) {
    input.actions.onStart(draft);
    return;
  }
  input.actions.onStart(draft, {
    references,
    ...(command === undefined ? {} : { command }),
    ...(mentions === undefined ? {} : { mentions }),
  });
}

// A running turn takes a message when the runtime offers it and there is one; Enter on an empty
// draft keeps its older meaning, pausing the run.
function submitRunning(
  input: TaskStartSectionProps,
  draft: string,
  mode: CodingWorkbenchPromptDelivery | undefined,
  attachments: PromptAttachments,
): void {
  if (!canDeliver(input) || draft.trim().length === 0) {
    input.actions.onPause();
    return;
  }
  // A delivered message is a follow-up to the person typing it; the diagnostic kind is the same.
  reportTaskSubmission(draft, input.taskIntent, "follow-up");
  const { references, mentions } = attachments;
  if (mentions === undefined) input.actions.onDeliver?.(draft, mode ?? "steer", references);
  else input.actions.onDeliver?.(draft, mode ?? "steer", references, mentions);
}

function submitTask(
  input: TaskStartSectionProps,
  displayedDraft: string,
  mode: CodingWorkbenchPromptDelivery | undefined,
  attachments: PromptAttachments,
  slash: SlashSubmission | null,
): void {
  if (input.runState === "running") {
    submitRunning(input, displayedDraft, mode, attachments);
    return;
  }
  const kind = input.runState === "paused" ? "follow-up" : "start";
  reportTaskSubmission(displayedDraft, input.taskIntent, kind);
  // A recognized command sends its name and the text after it instead of the raw draft.
  const text = slash?.text ?? displayedDraft;
  if (kind === "follow-up") sendFollowUp(input, text, attachments, slash?.command);
  else sendStart(input, text, attachments, slash?.command);
}

/** The pop-up lists the textarea drives: `@` files and subagents, `/` commands, `$` skills. */
interface ComposerLists {
  readonly picker: FileReferencePicker;
  readonly menu: SlashMenu;
  readonly mentions: ComposerMentions;
  readonly attachments: WorkbenchAttachments;
}

// Only a submit that sends something is held: a plain submit that pauses the run stays.
function sendsIntoPreviousPlace(input: TaskStartSectionProps): boolean {
  const liveTurn = input.runState === "running" || input.runState === "paused";
  return liveTurn && input.newPlaceHeld === true && submitSendsPrompt(input, input.taskIntent);
}

// A plain submit while a turn runs pauses the run when it cannot send the draft; only a submit that
// sends a prompt takes the added files along.
function submitSendsPrompt(input: TaskStartSectionProps, draft: string): boolean {
  return input.runState !== "running" || (canDeliver(input) && draft.trim().length > 0);
}

interface ComposerSubmit {
  readonly submit: (mode?: CodingWorkbenchPromptDelivery) => void;
  readonly submitBlocked: boolean;
  readonly submitFeedback: string | null;
  readonly deferredStart: boolean;
  readonly cancelDeferredStart: () => void;
  readonly composeOverDeferredStart: () => void;
}

// The files go with the prompt they were sent with: the answer to that request decides, never the
// draft's text. Accepted takes exactly those files along; refused or failed keeps them for another
// try; a file added while the prompt was on its way stays for the next one.
function useFilesFollowSettlement(
  settled: (accepted: boolean) => void,
  settlement: DraftSettlement | undefined,
): void {
  const seen = useRef(settlement?.seq);
  useEffect(() => {
    if (settlement === undefined || settlement.seq === seen.current) return;
    seen.current = settlement.seq;
    settled(settlement.accepted);
  }, [settled, settlement]);
}

// The prompt's files as it will be sent, or why it cannot be sent yet: added files still being
// prepared wait, a file the model chosen since no longer takes holds the prompt with the draft and
// its files kept, and the workspace references and attached files share one bound.
function filesForPrompt(
  lists: ComposerLists,
  draft: string,
  sendsPrompt: boolean,
):
  | {
      readonly ids: readonly string[];
      readonly references: readonly CodingWorkbenchPromptReference[];
    }
  | "preparing"
  | "model-changed"
  | "too-many" {
  const workspace = lists.picker.referencesFor(draft);
  if (!sendsPrompt) return { ids: [], references: workspace };
  if (lists.attachments.preparing) return "preparing";
  const files = lists.attachments.sendable();
  if (!files.acceptedByModel) return "model-changed";
  if (workspace.length + files.references.length > CODING_WORKBENCH_PROMPT_REFERENCES_MAX)
    return "too-many";
  return { ids: files.ids, references: [...workspace, ...files.references] };
}

// The references a prompt sends, its added files recorded as sent; undefined when it cannot go yet,
// with `held` told whether files are still being prepared (a refusal names itself).
function sentReferences(
  lists: ComposerLists,
  draft: string,
  sendsPrompt: boolean,
  held: (preparing: boolean) => void,
): readonly CodingWorkbenchPromptReference[] | undefined {
  const files = filesForPrompt(lists, draft, sendsPrompt);
  if (files === "too-many" || files === "model-changed") lists.attachments.refuse(files);
  if (typeof files === "string") {
    held(files === "preparing");
    return undefined;
  }
  lists.attachments.sent(files.ids);
  return files.references;
}

// Why a submit attempt was not sent. Send now and Queue are blocked by an empty draft, which a plain
// submit while running is not; files still being prepared hold every send.
function submitFeedbackReason(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
  blockedReason: string | null,
  preparing: boolean,
): string | null {
  if (blockedReason !== null) return blockedReason;
  if (preparing) return t("codingWorkbench.attach.preparing");
  return canDeliver(input) ? submitBlockedReason(input, t, "steer") : null;
}

interface ComposerDraftContext {
  readonly input: TaskStartSectionProps;
  readonly t: CodingWorkbenchTranslate;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly lists: ComposerLists;
  readonly setBlockedSubmitAttempted: (attempted: boolean) => void;
}

function submitComposerDraft(
  context: ComposerDraftContext,
  mode?: CodingWorkbenchPromptDelivery,
): void {
  const { input, t, textareaRef, lists, setBlockedSubmitAttempted } = context;
  const { onTaskIntentChange, taskIntent } = input;
  const displayedDraft = textareaRef.current?.value ?? taskIntent;
  if (displayedDraft !== taskIntent) onTaskIntentChange(displayedDraft);
  const draftCommand = lists.menu.inspect(displayedDraft);
  if (
    submitBlockedReason({ ...input, taskIntent: displayedDraft }, t, mode, draftCommand) !== null
  ) {
    setBlockedSubmitAttempted(true);
    reportWithheldStart(input, displayedDraft);
    return;
  }
  setBlockedSubmitAttempted(false);
  // The mentions name the tokens of exactly the text that is sent: the command's arguments for a
  // command, the draft otherwise, trimmed as the request trims it.
  const sent = (draftCommand.submission?.text ?? displayedDraft).trim();
  const references = sentReferences(
    lists,
    displayedDraft,
    submitSendsPrompt(input, displayedDraft),
    setBlockedSubmitAttempted,
  );
  if (references === undefined) return;
  const attachments: PromptAttachments = {
    references,
    mentions: lists.mentions.mentionsFor(
      displayedDraft,
      sent,
      lists.picker.agentsFor(displayedDraft),
    ),
  };
  submitTask(input, displayedDraft, mode, attachments, draftCommand.submission);
}

function deferredStartKey(input: TaskStartSectionProps, files: WorkbenchAttachments): string {
  const ids = [...files.attachments, ...files.reading]
    .map((item) => item.id)
    .sort((left, right) => left.localeCompare(right));
  return JSON.stringify([input.startSelection, ids]);
}

function acceptsStartIntent(input: TaskStartSectionProps): boolean {
  return (
    input.startSelection !== undefined &&
    !input.startBusy &&
    !draftLocked(input) &&
    input.taskIntent.trim() !== "" &&
    input.runState !== "paused" &&
    !activeRunState(input.runState)
  );
}

function startAdmissionOf(
  input: TaskStartSectionProps,
  blockedReason: string | null,
  preparing: boolean,
): StartAdmission {
  if (!acceptsStartIntent(input)) return "blocked";
  if (input.startSelectionPending === true || (preparing && input.canStart)) return "waiting";
  return blockedReason === null && !preparing ? "ready" : "blocked";
}

function useStartSubmission(
  context: ComposerDraftContext,
  blockedReason: string | null,
  preparing: boolean,
): {
  readonly start: ReturnType<typeof useDeferredWorkbenchStart>;
  readonly waiting: boolean;
  readonly submit: ComposerSubmit["submit"];
} {
  const { input, lists, setBlockedSubmitAttempted, textareaRef } = context;
  const admission = startAdmissionOf(input, blockedReason, preparing);
  const choice = { selection: deferredStartKey(input, lists.attachments), text: input.taskIntent };
  const matchesDraft = (): boolean => textareaRef.current?.value === input.taskIntent;
  const start = useDeferredWorkbenchStart(
    choice,
    input.startArrivals ?? [],
    admission,
    matchesDraft,
    () => submitComposerDraft(context),
    () => setBlockedSubmitAttempted(true),
  );
  const waiting = admission === "waiting";
  const submit = (mode?: CodingWorkbenchPromptDelivery): void => {
    if (start.pending) return;
    if (mode === undefined && waiting && matchesDraft()) {
      start.defer(choice, input.draftJoinHold);
      return;
    }
    start.resetNotice();
    submitComposerDraft(context, mode);
  };
  return { start, waiting, submit };
}

function useComposerSubmit(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  lists: ComposerLists,
): ComposerSubmit {
  const [blockedSubmitAttempted, setBlockedSubmitAttempted] = useState(false);
  useFilesFollowSettlement(lists.attachments.settled, input.draftSettlement);
  const command = lists.menu.inspect(input.taskIntent);
  const blockedReason = submitBlockedReason(input, t, undefined, command);
  const feedbackReason = submitFeedbackReason(input, t, blockedReason, lists.attachments.preparing);
  const context = { input, t, textareaRef, lists, setBlockedSubmitAttempted };
  const { start, waiting, submit } = useStartSubmission(
    context,
    blockedReason,
    command.pending || lists.attachments.preparing,
  );
  const retryReferences: ComposerHandle["retryReferences"] = () =>
    input.draftHeld === true
      ? undefined
      : sentReferences(
          lists,
          textareaRef.current?.value ?? input.taskIntent,
          true,
          setBlockedSubmitAttempted,
        );
  useComposerHandle(input, submit, retryReferences, textareaRef);
  const feedbackShown = feedbackReason !== null;
  useEffect(() => {
    if (!feedbackShown) setBlockedSubmitAttempted(false);
  }, [feedbackShown]);
  return {
    submit,
    submitBlocked: !waiting && (blockedReason !== null || lists.attachments.preparing),
    submitFeedback:
      (blockedSubmitAttempted ? feedbackReason : null) ??
      deferredStartNotice(start, feedbackReason, t),
    deferredStart: start.pending,
    cancelDeferredStart: start.cancel,
    composeOverDeferredStart: start.compose,
  };
}

function deferredStartNotice(
  start: ReturnType<typeof useDeferredWorkbenchStart>,
  reason: string | null,
  t: CodingWorkbenchTranslate,
): string | null {
  if (start.pending) {
    const waiting = t("codingWorkbench.task.deferred");
    return reason === null ? waiting : `${waiting}. ${reason}`;
  }
  return start.cancelled === undefined
    ? null
    : t(`codingWorkbench.task.startCancelled.${start.cancelled}`);
}

function isQueueChord(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
  return (
    event.key === "Enter" &&
    (event.metaKey || event.ctrlKey) &&
    !event.shiftKey &&
    !event.nativeEvent.isComposing
  );
}

// The `@` picker is offered where a prompt can carry files: to a turn that takes a message, to a
// paused run's follow-up, and to a task that has no run yet (its first prompt).
function referencesOffered(runState: CodingWorkbenchRuntimeStateName | undefined): boolean {
  return runState === "running" || runState === "paused" || !activeRunState(runState);
}

function useComposerPicker(
  input: TaskStartSectionProps,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  mentions: ComposerMentions,
): FileReferencePicker {
  // Files need the run's root; the subagents a prompt may mention need none (#3906).
  const files = input.promptInputs?.references === true && typeof input.referenceRoot === "string";
  return useFileReferencePicker({
    enabled: referencesOffered(input.runState) && (files || mentions.agents.length > 0),
    agents: mentions.agents,
    root: files ? (input.referenceRoot ?? null) : null,
    draft: input.taskIntent,
    // A cleared draft is only set aside: "Undo" brings its picked files back with the text.
    draftSetAside: input.temporaryDraft === true || input.draftLine?.cleared !== undefined,
    onDraftChange: input.onTaskIntentChange,
    textareaRef,
  });
}

// `@agent` and `$skill` are offered where a prompt can carry them (#3906): to a turn that takes a
// message and to a paused run's follow-up, both from the run's own listing, and to a new task,
// offered the built-in subagents before any run exists to list more.
function useMentions(
  input: TaskStartSectionProps,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): ComposerMentions {
  const live = input.runState === "running" || input.runState === "paused";
  return useComposerMentions({
    enabled: input.promptInputs?.mentions === true && referencesOffered(input.runState),
    runId: live ? input.runId : undefined,
    draft: input.taskIntent,
    onDraftChange: input.onTaskIntentChange,
    textareaRef,
  });
}

// The `/` menu is offered where a prompt starts a turn: a new task, offered the built-in commands,
// and a paused run's follow-up, offered what its runtime lists. Never while a turn runs: a running
// composer sends Send now and Queue messages, which are never commands.
function useComposerMenu(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): SlashMenu {
  const paused = input.runState === "paused";
  const startable = !activeRunState(input.runState);
  return useSlashCommandMenu({
    enabled:
      input.promptInputs?.commands === true && (paused ? input.runId !== undefined : startable),
    runId: paused ? input.runId : undefined,
    draft: input.taskIntent,
    onDraftChange: input.onTaskIntentChange,
    textareaRef,
    t,
  });
}

// An Enter held after a question left does nothing, not even in a list. Then an open list gets a key
// first (it owns the arrows, Enter, Tab and Escape; the `@` picker and the `/` menu are never open
// together); then Ctrl/Cmd+Enter queues while a turn runs; then Enter submits as it always has.
function useComposerKeys(
  lists: ComposerLists,
  deliveryEnabled: boolean,
  submit: (mode?: CodingWorkbenchPromptDelivery) => void,
  setEnterIgnored: (ignored: boolean) => void,
): (event: KeyboardEvent<HTMLTextAreaElement>) => void {
  return (event): void => {
    if (ignoresHeldEnter(event, () => setEnterIgnored(false))) {
      setEnterIgnored(true);
      return;
    }
    if (
      lists.picker.handleKey(event) ||
      lists.menu.handleKey(event) ||
      lists.mentions.skillMenu.handleKey(event)
    )
      return;
    if (deliveryEnabled && isQueueChord(event)) {
      event.preventDefault();
      submit("queue");
      return;
    }
    if (composerEnterSubmits(event)) submit();
  };
}

/**
 * The Chat composer's dictation, unchanged (#3907): the completed transcript lands in the draft
 * (never sent), live dictation runs when the deployment offers it, and a changed run cancels a
 * capture that belonged to the previous one. Only the draft limit is the Workbench's own.
 */
function useComposerDictation(
  draft: {
    readonly taskIntent: string;
    readonly onTaskIntentChange: (value: string) => void;
    readonly runId?: string | undefined;
    readonly held: boolean;
  },
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): { readonly dictation: ReturnType<typeof useDictation>; readonly dictationVisible: boolean } {
  const { taskIntent, onTaskIntentChange, runId, held } = draft;
  const captureOwner = useId();
  const voiceCapability = useVoiceCapability();
  const dictationVisible =
    !held && supportsDictation(voiceCapability) && dictationCaptureSupported();
  const insertTranscript = useCallback(
    (text: string): void => {
      onTaskIntentChange(taskIntent.trim().length === 0 ? text : `${taskIntent.trimEnd()} ${text}`);
      textareaRef.current?.focus();
    },
    [onTaskIntentChange, taskIntent, textareaRef],
  );
  const dictation = useDictation({
    onInsert: insertTranscript,
    insertOnComplete: true,
    availableCharacters: remainingDictationCharacters(
      taskIntent,
      CODING_WORKBENCH_TASK_INTENT_MAX_CHARS,
    ),
    // Another task's draft on screen ends a capture as a changed run does: its words belong to the
    // draft they were spoken for.
    contextKey: held ? `held:${runId ?? ""}` : runId,
    captureOwner,
    // Turn-based speech-to-text only (ADR-0154): the Workbench never opens a live voice connection,
    // even where the deployment offers Realtime voice.
    realtime: { enabled: false },
  });
  return { dictation, dictationVisible };
}

// The window's retry controls send through the composer, with the files and references it shows.
function useComposerHandle(
  input: TaskStartSectionProps,
  submit: () => void,
  retryReferences: ComposerHandle["retryReferences"],
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): void {
  useImperativeHandle(input.composerHandle, () => {
    // After the next paint, so the caret lands after text the same gesture added to the draft.
    const focus = (): void => {
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        if (textarea === null) return;
        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      });
    };
    const contains = (element: Node): boolean =>
      textareaRef.current?.form?.contains(element) === true;
    const keepAnswer: ComposerHandle["keepAnswer"] = (runId, text) => {
      const area = textareaRef.current;
      if (area === null || input.runId !== runId || input.draftHeld === true) return false;
      if (text !== "") {
        const draft = area.value;
        const separator = draft === "" || /\s$/u.test(draft) ? "" : "\n";
        input.onTaskIntentChange(`${draft}${separator}${text}`);
      }
      return true;
    };
    return { submit, retryReferences, focus, contains, keepAnswer };
  });
}

// A chosen model that cannot be used now still says which files and efforts it takes.
function selectedComposerModel(input: TaskStartSectionProps): ModelCapability | undefined {
  return input.models.find((model) => model.id === input.selectedModelId) ?? input.heldModel;
}

// Images and PDFs from outside the workspace ride a prompt where the run's runtime takes files.
function useComposerAttachments(input: TaskStartSectionProps): {
  readonly model: ModelCapability | undefined;
  readonly attachments: WorkbenchAttachments;
} {
  const model = selectedComposerModel(input);
  const attachments = useCodingWorkbenchAttachments({
    enabled:
      input.temporaryDraft !== true &&
      input.draftHeld !== true &&
      input.runtimePreference === "managed-gateway" &&
      input.promptInputs?.references === true &&
      referencesOffered(input.runState),
    model,
    owner: input.draftOwner,
    shown: input.temporaryDraft === true,
  });
  // Reported whether the files are shown or not: they are the draft's either way.
  const present = attachments.preparing || attachments.attachments.length > 0;
  const report = input.onAttachmentsPresent;
  useEffect(() => {
    report?.(present);
    return (): void => report?.(false);
  }, [report, present]);
  return {
    model,
    attachments: input.temporaryDraft === true ? withoutSavedFiles(attachments) : attachments,
  };
}

// A temporary summary request stands in the composer for a while; the files belong to the draft it
// stands in for. They are neither shown nor sent with it, and are there again when the draft is.
function withoutSavedFiles(saved: WorkbenchAttachments): WorkbenchAttachments {
  return {
    ...saved,
    attachments: [],
    // A file refused just now is named here as well; the draft's own refusals wait with its files.
    rejection: saved.rejection === "off" ? "off" : undefined,
    refused: saved.rejection === "off" ? saved.refused : [],
    reading: [],
    preparing: false,
    sendable: () => ({ ids: [], references: [], acceptedByModel: true }),
  };
}

const LEAVE_DRAFT = (): void => undefined;

/**
 * A held draft belongs to a task that is not on screen. It stays readable, and nothing here may
 * change it: not typing, a picked file or command, dictation, or an added or removed file.
 */
function withHeldDraft(input: TaskStartSectionProps): TaskStartSectionProps {
  return input.draftHeld === true ? { ...input, onTaskIntentChange: LEAVE_DRAFT } : input;
}

function draftLocked(input: TaskStartSectionProps): boolean {
  return input.mutationPending || input.draftHeld === true;
}

function useTaskComposerController(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
): TaskComposerController {
  const { onTaskIntentChange, taskIntent } = input;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const micButtonRef = useRef<HTMLButtonElement>(null);
  const submitFeedbackId = useId();
  const { dictation, dictationVisible } = useComposerDictation(
    { taskIntent, onTaskIntentChange, runId: input.runId, held: input.draftHeld === true },
    textareaRef,
  );
  const mentions = useMentions(input, textareaRef);
  const picker = useComposerPicker(input, textareaRef, mentions);
  const menu = useComposerMenu(input, t, textareaRef);
  const { model, attachments } = useComposerAttachments(input);
  const lists: ComposerLists = { picker, menu, mentions, attachments };
  const submission = useComposerSubmit(input, t, textareaRef, lists);
  const { submit, submitFeedback } = submission;
  const deliveryEnabled = canDeliver(input);
  const [enterIgnored, setEnterIgnored] = useState(false);
  const onKeyDown = useComposerKeys(lists, deliveryEnabled, submit, setEnterIgnored);
  useComposerAutoGrow(textareaRef, taskIntent);
  return {
    textareaRef,
    micButtonRef,
    dictation,
    dictationVisible,
    ...submission,
    submitFeedback: enterIgnored ? t("codingWorkbench.composer.enterIgnored") : submitFeedback,
    submitFeedbackId,
    picker,
    menu,
    skillMenu: mentions.skillMenu,
    deliveryEnabled,
    deliveryBlocked:
      draftLocked(input) || input.newPlaceHeld === true || taskIntent.trim().length === 0,
    onKeyDown,
    attachments,
    model,
    onTextChange: (value, cursor): void => {
      picker.track(value, cursor);
      menu.track(cursor);
      mentions.skillMenu.track(cursor);
    },
  };
}

export function TaskStartSection(props: TaskStartSectionProps): ReactNode {
  const input = withHeldDraft(props);
  const t = useCodingWorkbenchTranslate();
  const wid = useWorkbenchDomId();
  const controller = useTaskComposerController(input, t);
  return (
    <form
      // As wide as the stream above it (no 760 px cap): the context line, the status line and the
      // composer share one left edge (#4586).
      className="composer composer-compact"
      aria-labelledby={wid("coding-workbench-task-title")}
      onSubmit={(event): void => {
        event.preventDefault();
        controller.submit();
      }}
    >
      <h3 className="sr-only" id={wid("coding-workbench-task-title")}>
        {t("codingWorkbench.task.title")}
      </h3>
      <label className="sr-only" htmlFor={wid("coding-workbench-task-intent")}>
        {t("codingWorkbench.task.instructions")}
      </label>
      <TaskComposerBox input={input} controller={controller} t={t} />
    </form>
  );
}

interface ComposerPlace {
  /** The conversation has begun, so its place is chosen. */
  readonly settled: boolean;
  readonly open: boolean;
  readonly toggle: () => void;
}

function useComposerPlace(input: TaskStartSectionProps): ComposerPlace {
  const settled = input.runId !== undefined || input.continuesConversation === true;
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!settled) setOpened(false);
  }, [settled]);
  return {
    settled,
    open: !settled || opened,
    toggle: (): void => setOpened((current) => !current),
  };
}

function composerPlaceholder(input: TaskStartSectionProps, t: CodingWorkbenchTranslate): string {
  return t(
    input.runId === undefined && input.continuesConversation !== true
      ? "codingWorkbench.task.placeholder"
      : "codingWorkbench.task.placeholder.followUp",
  );
}

/** Project, location and branch: their names arrive late and move the chips under a press. */
function PlaceLine({
  open,
  children,
}: {
  readonly open: boolean;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <div data-place-open={open} {...useComposerMenuPress()}>
      {children}
    </div>
  );
}

function TaskComposerBox({ input, controller, t }: ComposerViewProps): ReactNode {
  const place = useComposerPlace(input);
  const wid = useWorkbenchDomId();
  const followUpHelpId = useId();
  const showFollowUpHelp =
    input.runState === "running" && !controller.deliveryEnabled && input.taskIntent.trim() !== "";
  return (
    <>
      <PlaceLine open={place.open}>{input.workspaceControls}</PlaceLine>
      <div
        className={`cmp-box ${COMPOSER_BOX_CLASS}`}
        onCompositionStart={controller.composeOverDeferredStart}
      >
        <ComposerShell
          id={wid("coding-workbench-task-intent")}
          value={input.taskIntent}
          placeholder={composerPlaceholder(input, t)}
          textareaRef={controller.textareaRef}
          maxLength={CODING_WORKBENCH_TASK_INTENT_MAX_CHARS}
          readOnly={draftLocked(input)}
          ariaControls={
            controller.picker.controls ?? controller.menu.controls ?? controller.skillMenu.controls
          }
          ariaDescribedBy={showFollowUpHelp ? followUpHelpId : undefined}
          onChange={(event): void => {
            input.onTaskIntentChange(event.target.value);
            controller.onTextChange(event.target.value, event.target.selectionStart);
          }}
          onSelect={(event): void =>
            controller.onTextChange(event.currentTarget.value, event.currentTarget.selectionStart)
          }
          onKeyDown={controller.onKeyDown}
          onPasteFiles={controller.attachments.add}
          aboveInput={
            <ComposerPickers controller={controller} held={input.draftHeld === true} t={t} />
          }
          belowInput={
            <ComposerBelowInput
              input={input}
              controller={controller}
              helpId={showFollowUpHelp ? followUpHelpId : undefined}
              t={t}
            />
          }
          footer={<ComposerFooter input={input} controller={controller} place={place} t={t} />}
        />
      </div>
    </>
  );
}

function ComposerBelowInput({
  input,
  controller,
  helpId,
  t,
}: ComposerViewProps & { readonly helpId: string | undefined }): ReactNode {
  return (
    <>
      <FileReferenceChips picker={controller.picker} locked={input.draftHeld === true} t={t} />
      {input.draftLine === undefined || draftLocked(input) ? null : (
        <ComposerDraftNote
          line={input.draftLine}
          text={input.taskIntent}
          onChange={input.onTaskIntentChange}
          inputRef={controller.textareaRef}
          t={t}
        />
      )}
      <WorkbenchAttachmentNotice attachments={controller.attachments} t={t} />
      {helpId === undefined ? null : (
        <ComposerNotice tone="hint" actionable id={helpId}>
          {t("codingWorkbench.composer.help")}
        </ComposerNotice>
      )}
      <ComposerNotices controller={controller} input={input} t={t} />
    </>
  );
}

interface ControlProps {
  readonly input: TaskStartSectionProps;
  readonly t: CodingWorkbenchTranslate;
}

interface ComposerViewProps extends ControlProps {
  readonly controller: TaskComposerController;
}

function ComposerPickers({
  controller,
  held,
  t,
}: Pick<ComposerViewProps, "controller" | "t"> & { readonly held: boolean }): ReactNode {
  return (
    <>
      <SlashCommandPopover menu={controller.menu} t={t} />
      <SkillMentionPopover menu={controller.skillMenu} t={t} />
      <FileReferencePopover picker={controller.picker} t={t} />
      <AttachDropZone
        enabled={controller.attachments.enabled}
        onFiles={controller.attachments.add}
      />
      <AttachmentStrip
        attachments={controller.attachments.attachments}
        reading={controller.attachments.reading}
        onRemove={held ? undefined : controller.attachments.remove}
      />
    </>
  );
}

// What the last message sent to the running turn came to. A sent or queued message is only news
// while that turn runs; a refused one stays until the next action, because the draft it was
// written in is still there.
function DeliveryNotice({ input, t }: ControlProps): ReactNode {
  const notice = input.deliveryNotice;
  if (notice === undefined || notice === null) return null;
  if (notice !== "failed" && input.runState !== "running") return null;
  // The mutation notice names and classifies the refusal or failure. This caption locates the
  // retained draft, including when a valid authority boundary refused the request.
  return (
    <ComposerNotice tone={notice === "failed" ? "hint" : "info"} actionable={notice === "failed"}>
      {t(`codingWorkbench.composer.delivery.${notice}`)}
    </ComposerNotice>
  );
}

function ComposerNotices({ controller, input, t }: ComposerViewProps): ReactNode {
  return (
    <>
      {controller.dictationVisible ? (
        <VoiceDictationComposerStatus
          error={controller.dictation.error}
          emptyResult={controller.dictation.emptyResult}
        />
      ) : null}
      <SubmitBlockedFeedback controller={controller} />
      <DeliveryNotice input={input} t={t} />
    </>
  );
}

function SubmitBlockedFeedback({
  controller,
}: {
  readonly controller: TaskComposerController;
}): ReactNode {
  if (controller.submitFeedback === null) return null;
  return (
    <ComposerNotice tone="hint" actionable id={controller.submitFeedbackId}>
      {controller.submitFeedback}
    </ComposerNotice>
  );
}

function ComposerFooter({
  input,
  controller,
  place,
  t,
}: ComposerViewProps & { readonly place: ComposerPlace }): ReactNode {
  return (
    <ComposerBar actions={barActions(input, controller)}>
      <PlaceControl place={place} t={t} />
      <ComposerConfigurationControls
        input={input}
        t={t}
        leading={
          <WorkbenchAttachButton attachments={controller.attachments} model={controller.model} />
        }
      />
      <VoiceDictationWaveform
        controller={controller.dictation}
        visible={controller.dictationVisible}
      />
      <div className={COMPOSER_ACTIONS_CLASS}>
        <DictationControl controller={controller} />
        <ComposerControls input={input} controller={controller} t={t} />
      </div>
    </ComposerBar>
  );
}

/** Send and Stop, which never give way: how many of the two the run state shows. */
function barActions(input: TaskStartSectionProps, controller: TaskComposerController): number {
  if (input.runState === "paused") return 2;
  return input.runState === "running" && controller.deliveryEnabled ? 2 : 1;
}

// After the first message the place leaves the composer; the plus brings its line back.
function PlaceControl({
  place,
  t,
}: {
  readonly place: ComposerPlace;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  useComposerControl(
    place.settled
      ? {
          id: "place",
          width: 0,
          always: true,
          menu: {
            label: t(
              place.open
                ? "codingWorkbench.composer.place.hide"
                : "codingWorkbench.composer.place.show",
            ),
            icon: <FolderIcon size={16} />,
            onSelect: place.toggle,
          },
        }
      : null,
  );
  return null;
}

function DictationControl({
  controller,
}: {
  readonly controller: TaskComposerController;
}): ReactNode {
  return controller.dictationVisible ? (
    <VoiceDictationButton
      phase={controller.dictation.phase}
      insertionPending={dictationInsertionPending(controller.dictation)}
      onStart={controller.dictation.start}
      onStop={controller.dictation.stop}
      buttonRef={controller.micButtonRef}
    />
  ) : null;
}

const NO_CUSTOM_AGENTS: readonly CodingWorkbenchMentionableAgent[] = Object.freeze([]);

/**
 * The custom primary agents a paused native run's runtime lists (#3903 AC1), read from the run's
 * own listing when the agent can be chosen; none while a turn runs or before a run exists.
 */
function useCustomPrimaryAgents(
  input: TaskStartSectionProps,
): readonly CodingWorkbenchMentionableAgent[] {
  const wanted =
    input.runState === "paused" &&
    input.runId !== undefined &&
    input.promptInputs?.commands === true &&
    input.offeredAgents.includes("plan");
  const listing = useCodingWorkbenchCommands({ runId: wanted ? input.runId : undefined, wanted });
  return wanted ? listing.primaryAgents : NO_CUSTOM_AGENTS;
}

// The plus leads the row in both composers, then the model (components.html#composer).
function ComposerConfigurationControls({
  input,
  t,
  leading,
}: ControlProps & { readonly leading: ReactNode }): ReactNode {
  const menuPress = useComposerMenuPress();
  // #3563 owner directive: only Keiko Gateway ships today; a Codex-subscription source is not
  // decided yet. Hiding the source dropdown avoids offering a choice that does not exist. The
  // `SourceControl` component below stays defined so re-enabling it is a one-line change once
  // that decision lands (add `<SourceControl input={input} t={t} />` back into this row).
  return (
    <div className={COMPOSER_MODEL_GROUP_CLASS} {...menuPress}>
      {leading}
      <CodingModelControl input={input} t={t} />
      <ModelSpeedGauge />
      <ModeControl input={input} t={t} />
      <ConnectorsControl input={input} t={t} />
    </div>
  );
}

// #3873 live review: the chip ellipsized "gemma-4-31b-it" to "gemma-4-…" and named itself only
// "Coding model". It now grows with the identifier up to a bound (composer/composerParts.module.css),
// and its accessible name and tooltip always carry the full identifier of the selected model.
function modelChipNaming(
  input: TaskStartSectionProps,
  effort: string | undefined,
  t: CodingWorkbenchTranslate,
): { readonly name: string; readonly title: string | undefined } {
  // A chosen model that cannot be used now is not among the options, and is named all the same.
  if (input.selectedModelId === null) {
    return { name: t("codingWorkbench.composer.model.label"), title: undefined };
  }
  const model =
    effort === undefined ? input.selectedModelId : `${input.selectedModelId}, ${effort}`;
  const name = t("codingWorkbench.composer.model.selected", { model });
  return { name, title: name };
}

/** The model's thinking effort as a second choice in the model list; most models have none. */
function effortSections(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
): readonly KeikoSelectSection[] {
  const efforts = selectedComposerModel(input)?.reasoningEfforts ?? [];
  if (efforts.length < 2) return [];
  return [
    {
      label: t("codingWorkbench.composer.effort.label"),
      options: efforts.map((effort) => ({
        value: effort,
        label: t(`codingWorkbench.composer.effort.${effort}`),
      })),
      choice: {
        value: input.reasoningEffort ?? "",
        onValueChange: (value): void => {
          const effort = efforts.find((item) => item === value);
          if (effort !== undefined) input.onReasoningEffortChange(effort);
        },
      },
    },
  ];
}

/** The chosen thinking effort, named behind the model; none where the model offers no choice. */
function chosenEffort(
  input: TaskStartSectionProps,
  t: CodingWorkbenchTranslate,
): string | undefined {
  if (input.reasoningEffort === null || effortSections(input, t).length === 0) return undefined;
  return t(`codingWorkbench.composer.effort.${input.reasoningEffort}`);
}

function modelPlaceholder(
  input: TaskStartSectionProps,
  setupStep: ReturnType<typeof useWorkbenchModelSetupStep>,
  t: CodingWorkbenchTranslate,
): string {
  if (input.selectedModelId !== null) return input.selectedModelId;
  return setupStep === null
    ? t("codingWorkbench.composer.model.none")
    : t(`codingWorkbench.composer.model.setup.${setupStep}`);
}

interface ModelChip {
  readonly effort: string | undefined;
  readonly placeholder: string;
  readonly label: string | undefined;
  readonly iconOnly: boolean;
  /** Read behind the plus while a recording needs the room of its icon. */
  readonly inMenu: boolean;
}

/** What the model chip says, and whether the row still has room for the words. */
function useModelChip(
  input: TaskStartSectionProps,
  shown: boolean,
  t: CodingWorkbenchTranslate,
): ModelChip {
  const setupStep = useWorkbenchModelSetupStep();
  const effort = chosenEffort(input, t);
  const placeholder = modelPlaceholder(input, setupStep, t);
  const label = effort === undefined ? undefined : `${placeholder} · ${effort}`;
  const place = useModelPlace(
    label ?? placeholder,
    t("codingWorkbench.composer.model.label"),
    shown,
  );
  return { effort, placeholder, label, ...place };
}

function CodingModelControl({ input, t }: ControlProps): ReactNode {
  const pickers = useContext(WorkbenchPickers);
  const shown = input.runtimePreference === "managed-gateway";
  const empty = shown && input.models.length === 0;
  const { effort, placeholder, label, iconOnly, inMenu } = useModelChip(input, shown, t);
  useEffect(() => {
    if (empty) reportCodingWorkbenchInteraction({ interaction: "model-menu-unavailable" });
  }, [empty]);
  if (!shown || inMenu) return null;
  const options = input.models.map((model) => ({ value: model.id, label: model.id }));
  const naming = modelChipNaming(input, effort, t);
  return (
    <div
      className={`cmp-model mono ${iconOnly ? "cmp-model-compact" : (composerParts.cmpModelChip ?? "")}`}
    >
      <KeikoSelect
        triggerClassName={MODEL_CHIP_SELECT_CLASS}
        triggerTitle={naming.title}
        value={input.selectedModelId ?? ""}
        placeholder={placeholder}
        triggerLabel={label}
        openRef={pickers?.model ?? null}
        ariaLabel={naming.name}
        menuTitle={t("codingWorkbench.composer.model.menu")}
        menuMinWidth={280}
        menuPopoverMinWidth={280}
        menuPlacement="up"
        attached={false}
        disabled={input.configurationLocked}
        mono
        leadingVisual={<CubeIcon size={iconOnly ? 16 : 14} />}
        onOpen={(): void => {
          requestGatewayModelCatalogRefresh({ check: true });
        }}
        sections={[{ options }, ...effortSections(input, t)]}
        onValueChange={(value): void => {
          if (input.models.some((model) => model.id === value)) input.onSelectedModelChange(value);
        }}
      />
    </div>
  );
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- retained for the restore-path
function SourceControl({ input, t }: ControlProps): ReactNode {
  const options = runtimePreferenceOptions(t);
  return (
    <div className={`cmp-model mono ${styles.sourceControl}`}>
      <KeikoSelect
        value={input.runtimePreference}
        ariaLabel={t("codingWorkbench.composer.source.label")}
        menuTitle={t("codingWorkbench.composer.source.menu")}
        menuMinWidth={220}
        menuPopoverMinWidth={220}
        menuPlacement="up"
        attached={false}
        disabled={input.configurationLocked}
        mono
        sections={[{ options }]}
        onValueChange={(value): void => {
          const option = options.find((item) => item.value === value);
          if (option !== undefined) input.onRuntimePreferenceChange(option.value);
        }}
      />
    </div>
  );
}

// The run's connectors: MCP servers and a Jira Pod, switched in one menu like an ordinary Chat. A
// Pod is the run's Jira read grant; Jira writes keep following the autonomy mode.
function ConnectorsControl({ input, t }: ControlProps): ReactNode {
  const windows = useConnectorWindows();
  const connectors = input.connectors;
  if (connectors === undefined) return null;
  return (
    <ConnectorsMenu
      {...connectors}
      serverHelp={t("codingWorkbench.mcp.selectionHelp")}
      busy={input.configurationLocked}
      onManageServers={windows?.manageServers}
      onManagePods={windows?.managePods}
    />
  );
}

/** What Keiko may do without asking, in the words of the chip. */
function rightsSection(
  input: TaskStartSectionProps,
  shownMode: CodingWorkbenchMode,
  label: string | undefined,
  t: CodingWorkbenchTranslate,
): KeikoSelectSection {
  return {
    ...(label === undefined ? {} : { label }),
    options: autonomyOptions(t, (mode) => t(`codingWorkbench.mode.${mode}.short`)).map(
      (option) => ({ ...option, disabled: option.disabled || input.configurationLocked }),
    ),
    choice: {
      value: shownMode,
      onValueChange: (value): void => {
        if (isCodingWorkbenchMode(value)) input.onRequestedModeChange(value);
      },
    },
  };
}

interface ModeChip {
  readonly agents: readonly OfferedAgent[];
  readonly agent: OfferedAgent | undefined;
  readonly shownMode: CodingWorkbenchMode;
  readonly text: ReactNode;
  /** Two small lines in the chip's height, so that both words stay in a narrow row. */
  readonly stacked: boolean;
}

/** What the chip says: what Keiko does and what it may do, side by side or one above the other. */
function useModeChip(input: TaskStartSectionProps, t: CodingWorkbenchTranslate): ModeChip {
  const agents = offeredAgents(input.offeredAgents, useCustomPrimaryAgents(input), t);
  const agent = shownAgent(agents, input.agent, t);
  const shownMode = input.activeRunMode ?? input.requestedMode;
  const rights = t(`codingWorkbench.mode.${shownMode}.label`);
  const whole = agent === undefined ? rights : `${agent.label} · ${rights}`;
  const { reduced } = useComposerControl({
    id: "rights",
    width: chipWidth(whole),
    shortWidth: Math.min(chipWidth(whole), STACKED_CHIP_WIDTH),
  });
  const text =
    reduced && agent !== undefined ? (
      <span className={composerParts.cmpModeLines}>
        <span>{agent.label}</span>
        <span>{rights}</span>
      </span>
    ) : (
      whole
    );
  return { agents, agent, shownMode, text, stacked: reduced };
}

function agentSections(
  agents: readonly OfferedAgent[],
  locked: boolean | undefined,
  t: CodingWorkbenchTranslate,
): readonly KeikoSelectSection[] {
  if (agents.length === 0) return [];
  return [
    {
      label: t("codingWorkbench.composer.agent.label"),
      options: agents.map((offered) => ({
        value: offered.agent,
        label: offered.label,
        description: offered.description,
        disabled: locked === true,
      })),
    },
  ];
}

function modeTitle({ agent, shownMode }: ModeChip, t: CodingWorkbenchTranslate): string {
  const authority = t(`codingWorkbench.mode.${shownMode}.label`);
  const description = t(`codingWorkbench.mode.${shownMode}.description`);
  const own = agent === undefined ? "" : `${agent.label} · `;
  return `${own}${authority}. ${description}`;
}

function ConfirmedMode({ id, label }: { readonly id: string; readonly label: string }): ReactNode {
  return (
    <span className="sr-only" id={id}>
      {label}
    </span>
  );
}

// One chip for how Keiko works: what it does (Build, Plan or an own agent) and what it may do
// without asking. Both are read at every width; the icon is the rights'.
function ModeControl({ input, t }: ControlProps): ReactNode {
  const confirmedModeId = useId();
  const confirmed = input.autonomyMode !== null;
  const chip = useModeChip(input, t);
  const { agents, shownMode } = chip;
  const Mark = AUTHORITY_MARKS[shownMode];
  const name = t("codingWorkbench.composer.authority.label");
  const chooseAgent = (value: string): void => {
    const next = agents.find((offered) => offered.agent === value);
    if (next !== undefined && next.agent !== input.agent) input.onAgentChange(next.agent);
  };
  return (
    <div
      className={`cmp-model ${composerParts.cmpModeChip ?? ""}`}
      data-agent={chip.agent?.agent}
      data-rights={shownMode}
      data-stacked={chip.stacked ? "" : undefined}
      data-testid="coding-workbench-mode"
    >
      <KeikoSelect
        triggerClassName={MODE_CHIP_SELECT_CLASS}
        showChevron={!chip.stacked}
        value={input.agent}
        triggerLabel={chip.text}
        ariaLabel={name}
        ariaDescribedBy={confirmed ? confirmedModeId : undefined}
        triggerTitle={modeTitle(chip, t)}
        menuMinWidth={180}
        menuPopoverMinWidth={296}
        menuPlacement="up"
        attached={false}
        showMenuHeader={false}
        showTriggerDescription={false}
        disabled={input.configurationLocked && (input.agentLocked || agents.length === 0)}
        leadingVisual={<Mark size={14} aria-hidden="true" />}
        sections={[
          ...agentSections(agents, input.agentLocked, t),
          rightsSection(input, shownMode, agents.length === 0 ? undefined : name, t),
        ]}
        onValueChange={chooseAgent}
      />
      {confirmed ? <ConfirmedMode id={confirmedModeId} label={input.autonomyLabel} /> : null}
    </div>
  );
}

function ComposerControls({ input, controller, t }: ComposerViewProps): ReactNode {
  if (input.runState === "running") {
    return <RunningControl input={input} controller={controller} t={t} />;
  }
  if (input.runState === "paused") {
    return <PausedControls input={input} controller={controller} t={t} />;
  }
  if (
    input.runState === "starting" ||
    input.runState === "ready" ||
    input.runState === "awaiting-approval" ||
    input.runState === "stopping"
  ) {
    return (
      <div className={COMPOSER_ACTIONS_CLASS}>
        <StopControl input={input} t={t} />
      </div>
    );
  }
  return <StartControl input={input} controller={controller} t={t} />;
}

function StopControl({ input, t }: Pick<ComposerViewProps, "input" | "t">): ReactNode {
  return (
    <button
      className={`${COMPOSER_ICON_CLASS} ui-tip ${composerParts.cmpComposerStop ?? ""} ${styles.cmpRunStop}`}
      type="button"
      data-tip={t("codingWorkbench.controls.stop")}
      aria-label={t("codingWorkbench.controls.stop")}
      disabled={input.stopPending || input.runState === "stopping"}
      aria-busy={input.stopPending}
      onClick={input.actions.onStop}
    >
      <StopIcon size={14} />
    </button>
  );
}

const QUEUE_SHORTCUTS = "Control+Enter Meta+Enter";

function QueueControl({ input, controller, t }: ComposerViewProps): ReactNode {
  const blocked = controller.deliveryBlocked;
  const label = t("codingWorkbench.composer.queue");
  const { reduced } = useComposerControl({
    id: "queue",
    width: COMPOSER_ICON_WIDTH,
    menu: {
      label,
      icon: <LayersIcon size={16} />,
      disabled: input.mutationPending,
      blocked,
      help: t("codingWorkbench.composer.queue.help"),
      keyShortcuts: QUEUE_SHORTCUTS,
      onSelect: () => controller.submit("queue"),
    },
  });
  if (reduced) return null;
  return (
    <button
      className={`${COMPOSER_ICON_CLASS} ui-tip`}
      type="button"
      data-tip={t("codingWorkbench.composer.queue.help")}
      aria-label={label}
      aria-keyshortcuts={QUEUE_SHORTCUTS}
      aria-disabled={blocked}
      disabled={input.mutationPending}
      onClick={(): void => controller.submit("queue")}
    >
      <LayersIcon size={16} />
    </button>
  );
}

// Send now and Queue are the two ways to talk to a running turn (ADR-0137 D10). Both are plain
// buttons that submit with their mode; Enter sends now and Ctrl/Cmd+Enter queues from the draft.
function DeliveryControls({
  input,
  controller,
  stop,
  t,
}: ComposerViewProps & { readonly stop: ReactNode }): ReactNode {
  const blocked = controller.deliveryBlocked;
  return (
    <>
      <QueueControl input={input} controller={controller} t={t} />
      {stop}
      <button
        className={`cmp-send cmp-tip-end ${COMPOSER_SEND_CLASS}`}
        type="button"
        data-on={!blocked}
        data-tip={t("codingWorkbench.composer.sendNow.help")}
        aria-label={t("codingWorkbench.composer.sendNow")}
        aria-keyshortcuts="Enter"
        aria-disabled={blocked}
        disabled={input.mutationPending}
        aria-describedby={
          controller.submitFeedback === null ? undefined : controller.submitFeedbackId
        }
        onClick={(): void => controller.submit("steer")}
      >
        <ArrowUpIcon size={16} />
      </button>
    </>
  );
}

/** Pause or Resume: the last control that moves behind the plus. */
function PauseControl({
  label,
  icon,
  disabled,
  onSelect,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}): ReactNode {
  const { reduced } = useComposerControl({
    id: "pause",
    width: COMPOSER_ICON_WIDTH,
    menu: { label, icon, disabled, onSelect },
  });
  if (reduced) return null;
  return (
    <button
      className={`${COMPOSER_ICON_CLASS} ui-tip`}
      type="button"
      data-tip={label}
      aria-label={label}
      disabled={disabled}
      onClick={onSelect}
    >
      {icon}
    </button>
  );
}

function RunningControl({ input, controller, t }: ComposerViewProps): ReactNode {
  const stop = (
    <button
      className={`cmp-send cmp-send-cancel cmp-tip-end ${COMPOSER_SEND_CLASS} ${COMPOSER_CANCEL_CLASS}`}
      type="button"
      data-on="true"
      data-tip={t("codingWorkbench.controls.stop")}
      aria-label={t("codingWorkbench.controls.stop")}
      disabled={input.stopPending}
      onClick={input.actions.onStop}
    >
      <StopIcon size={16} />
    </button>
  );
  return (
    <div className={COMPOSER_ACTIONS_CLASS}>
      <PauseControl
        label={t("codingWorkbench.composer.pause")}
        icon={<PauseIcon size={16} />}
        disabled={input.mutationPending}
        onSelect={input.actions.onPause}
      />
      {controller.deliveryEnabled ? (
        <DeliveryControls input={input} controller={controller} t={t} stop={stop} />
      ) : (
        stop
      )}
    </div>
  );
}

function PausedControls({ input, controller, t }: ComposerViewProps): ReactNode {
  // A follow-up resumes the paused run on the server before it replaces the task, so it is offered
  // exactly where Resume is: a run paused for an operator decision keeps that decision as its one
  // exit (run 16, 2026-09-10: a follow-up sent into such a pause was refused by the runtime).
  const sendBlocked = controller.submitBlocked || !input.canResume;
  return (
    <div className={COMPOSER_ACTIONS_CLASS}>
      <PauseControl
        label={t("codingWorkbench.composer.resume")}
        icon={<FwdIcon size={16} />}
        disabled={input.mutationPending || !input.canResume}
        onSelect={input.actions.onResume}
      />
      <StopControl input={input} t={t} />
      <button
        className={`cmp-send cmp-tip-end ${COMPOSER_SEND_CLASS}`}
        type={sendBlocked ? "button" : "submit"}
        data-on={!sendBlocked}
        data-tip={t("codingWorkbench.composer.send")}
        aria-label={t("codingWorkbench.composer.send")}
        aria-disabled={sendBlocked}
        aria-describedby={
          controller.submitFeedback === null ? undefined : controller.submitFeedbackId
        }
        onClick={sendBlocked ? (): void => controller.submit() : undefined}
      >
        <ArrowUpIcon size={16} />
      </button>
    </div>
  );
}

function StartControl({ input, controller, t }: ComposerViewProps): ReactNode {
  if (input.startCancellable || controller.deferredStart) {
    const label = t(
      controller.deferredStart
        ? "codingWorkbench.task.cancelStart"
        : "codingWorkbench.controls.stop",
    );
    return (
      <button
        className={`cmp-send cmp-send-cancel cmp-tip-end ${COMPOSER_SEND_CLASS} ${COMPOSER_CANCEL_CLASS}`}
        type="button"
        data-on="true"
        data-tip={label}
        aria-label={label}
        onClick={(event): void => {
          // Cancelling can turn this button back into Submit before the browser's default action.
          event.preventDefault();
          if (controller.deferredStart) controller.cancelDeferredStart();
          else input.actions.onCancelStart();
        }}
      >
        <StopIcon size={16} />
      </button>
    );
  }
  const label =
    input.startBusy && input.startAwaitsAnswer !== true
      ? t("codingWorkbench.task.starting")
      : t("codingWorkbench.task.start");
  return (
    <button
      className={`cmp-send cmp-tip-end ${COMPOSER_SEND_CLASS}`}
      type={controller.submitBlocked ? "button" : "submit"}
      data-on={!controller.submitBlocked}
      data-tip={label}
      aria-label={label}
      aria-disabled={controller.submitBlocked}
      aria-describedby={
        controller.submitFeedback === null ? undefined : controller.submitFeedbackId
      }
      onClick={controller.submitBlocked ? (): void => controller.submit() : undefined}
    >
      <ArrowUpIcon size={16} />
    </button>
  );
}
