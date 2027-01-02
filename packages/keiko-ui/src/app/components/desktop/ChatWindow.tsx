"use client";

import { isInterruptedAnswer } from "./chat-interrupted-answer";

import { askHumanScopeId } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { useRestartDraft } from "./ask-human/useRestartDraft";
import { AskHumanWindow } from "./ask-human/AskHumanWindow";
import { formatClockTime, formatDate } from "@/lib/format";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { isBrowserSessionRequired } from "@/lib/http";
import { useLocale } from "@/lib/i18n";
import { isToolCallingVerificationFresh } from "@oscharko-dev/keiko-contracts/runtime/gateway";
import {
  LIVE_CODING_SESSION_WARNING_CLASS,
  LiveCodingSessionWarning,
} from "./LiveCodingSessionWarning";
import { ChatConnectorsControl } from "./ChatConnectorsControl";
import {
  ConnectorWindowsProvider,
  useConnectorWindows,
  useWorkspaceConnectorWindows,
} from "./connector-windows-context";
import { isGitHubToolExchange } from "./github-result-view";
import { connectedGitTool } from "./connected-git-tool-presentation";
import { JiraChatTools } from "./JiraChatTools";
import {
  ClaimNoticeLine,
  ContextElisionLine,
  useClaimNoticeText,
  useContextElisionText,
} from "./ClaimNoticeLine";
import { useTurnEndText } from "./turnEndText";
import {
  ContinueAnswerProvider,
  CutAnswerNotice,
  joinAnswerNotes,
  useCutAnswerText,
} from "./CutAnswerNotice";
import { ChatJiraNames } from "./jiraNames";
import { ChatDraftStatus } from "./ChatDraftStatus";
import { MissingEvidenceActions } from "./MissingEvidenceActions";
import { mergeRepositoryFileScope, MAX_REPOSITORY_FOCUS_PATHS } from "./repositoryFileScope";
import { ChatAppDataNotice } from "./AppDataNotice";
import { ChatScopeNotice } from "./ChatScopeNotice";
import scopeNoticeStyles from "./ChatScopeNotice.module.css";
import { updateGroundingScopes } from "@/lib/chat-grounding-mutation";

/**
 * ChatWindow — the desktop chat surface (composer + conversation thread + voice/attachment controls).
 *
 * Ownership boundary: this component owns chat UI state and orchestration only. The domain contracts
 * (chat/message/grounding wire types, connected-scope semantics) live in `@oscharko-dev/keiko-contracts`
 * and `@/lib/types`; all BFF calls go through `@/lib/api`; chat session state is provided by
 * `ChatSessionContext`; and the pure, DOM-free repository-reference string helpers (root/path
 * normalization, `@path` mention insertion/removal, mention detection) live in the sibling leaf module
 * `./chatRepositoryReference` and are imported back here. `copyableMessageText` stays in this file as
 * an exported, test-referenced helper. This file is intentionally large because it composes many
 * controls, but the reusable pure logic is factored out to keep those pieces independently testable.
 */

import Image from "next/image";
import { flushSync } from "react-dom";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type CSSProperties,
  type Dispatch,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  type SetStateAction,
  type SyntheticEvent,
} from "react";
import type { VoiceSessionChatContext } from "@oscharko-dev/keiko-contracts";
import {
  MAX_DESKTOP_CHAT_INPUT_CHARS,
  type ChatClaimNotice,
  type ChatToolContextElision,
  chatCutAnswerReason,
  type ChatCutAnswer,
  type ChatToolTranscript,
  type ChatToolTurnEnd,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  citationMarkerIndices,
  findCitationMarkerGroups,
  type CitationMarkerGroup,
} from "@oscharko-dev/keiko-contracts/runtime/citation-markers";
import type {
  ClientDiagnosticAnswerCopy,
  ClientDiagnosticAnswerSpeech,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { useWindowStageEvidence } from "./hooks/useWindowStageEvidence";
import {
  useChatSessionCatalog,
  useChatSessionComposer,
  useChatSessionContext,
} from "./context/ChatSessionContext";
import { BrowserSessionWait } from "./BrowserSessionWait";
import { InlineMessage } from "./widgets/shared/InlineMessage";
import { ErrorNoticeFromError } from "./ErrorNotice";
import { GroundedAnswer } from "./GroundedAnswer";
import { useBrowserReconnect } from "./hooks/useBrowserReconnect";
import type { ChatDraftPersistence } from "./hooks/useChatDraft";
import { useConnectedEvidenceReferences } from "./hooks/useConnectedEvidenceReferences";
import { ChatContextMeterContainer } from "./ChatContextMeterContainer";
import {
  chatSkillBlocksSend,
  expectedMarkdownSkillSelection,
  type ChatMarkdownSkill,
} from "./hooks/useChatMarkdownSkill";
import { MarkdownSkillControl, MarkdownSkillNotice } from "./skills/MarkdownSkillControl";
import {
  COMPOSER_ACTIONS_CLASS,
  COMPOSER_MODEL_GROUP_CLASS,
  COMPOSER_SELECT_CLASS,
} from "./composer/composerClasses";
import composerParts from "./composer/composerParts.module.css";
import { ContextStatusPanel } from "./ContextStatusPanel";
import { Icons } from "./Icons";
import { ChatModelProgressNotice, ToolWaitNotice } from "./model-speed/ModelSpeedIndicator";
import { useChatModelProgress } from "./model-speed/useChatModelProgress";
import { ModelSpeedGauge } from "./model-speed/ModelSpeedGauge";
import {
  ModelSpeedReadingProvider,
  useReportModelSpeed,
} from "./model-speed/ModelSpeedReadingContext";
import { CopyButton } from "./copy/CopyButton";
import {
  answerReadingText,
  answerWithClaimNotice,
  carriesOwnAssessment,
  messageForSelectedResponseVersion,
  StartCodingTaskButton,
} from "./codingTaskHandoff";
import type { ChatHandoffMessageSource } from "./hooks/codingWorkbenchSlots";
export { messageForSelectedResponseVersion } from "./codingTaskHandoff";
import KeikoSelect from "./KeikoSelect";
import { requestGatewayModelCatalogRefresh } from "./widgets/shared/gatewaySetupBus";
import {
  NATIVE_BLOCK_STYLE,
  NATIVE_LIST_KEEP_PADDING_STYLE,
  NATIVE_LIST_STYLE,
} from "./native-element-styles";
import dynamic from "next/dynamic";
import { SafeMarkdownBoundary } from "./SafeMarkdown";
import {
  repositoryReferenceRoots,
  repositoryReferenceRootsForScopes,
  repositoryRootLabel,
  sanitizeRepositoryEvidenceText,
  type OpenRepositoryReference,
  type RepositoryReferenceEvidence,
  type RepositoryReferenceRoot,
} from "./repositoryReferences";
import {
  appendRepositoryReference,
  normalizedRepositoryPath,
  omitAncestorRepositoryRoots,
  removeRepositoryReferenceFromDraft,
  repositoryReferenceId,
  repositoryReferenceMentionPaths,
} from "./chatRepositoryReference";
import {
  AttachButton,
  AttachDropZone,
  AttachmentStrip,
  AttachRejectionAlert,
  OmittedDocumentsNote,
  SendAttachmentWarning,
} from "./AttachmentStrip";
import { ChatSentFiles } from "./files/ChatSentFiles";
import { exceedsAttachmentLimit } from "./hooks/attachment-limits";
import { voiceAttachmentNotice } from "./voice-attachment-i18n";
import { isRunSummaryMessage, RunSummaryCard } from "./WorkflowHandoff";
import { FileTypeIcon } from "./files/FileTypeIcon";
import { useFileText } from "./files/file-text";
import { useChatFileIntake, userTurnCount } from "./files/useChatFileIntake";
import type { ShownFile } from "./files/file-model";
import { useReadingFiles, type ReadingFiles } from "./files/useReadingFiles";
import {
  gatewayModelsAwaitBrowser,
  isInFlight,
  type ChatSessionApi,
  type PendingAttachment,
  type SendMessageOutcome,
  type SendStatus,
  type SentDocumentDisclosure,
} from "./hooks/useChatSession";
import {
  supportsDictation,
  supportsRealtimeVoice,
  supportsSpeechOutput,
  useVoiceCapability,
} from "./hooks/useVoiceCapability";
import {
  useDictation,
  dictationInsertionPending,
  remainingDictationCharacters,
  type DictationController,
} from "./hooks/useDictation";
import { dictationCaptureSupported } from "./hooks/dictation-recorder";
import { realtimeVoiceTransportSupported } from "./hooks/voice-rtc-transport";
import { VoiceDictationButton, VoiceDictationComposerStatus } from "./VoiceDictation";
import { VoiceDictationWaveform } from "./VoiceDictationWaveform";
import { useComposerMenuPress } from "./composer/useComposerMenuPress";
import { ComposerBar, useModelPlace } from "./composer/ComposerBar";
import { useAssistantSpeech } from "./hooks/useAssistantSpeech";
import { VoicePlaybackMuteButton } from "./VoicePlayback";
import { useVoiceDialogMode } from "./hooks/useVoiceDialogMode";
import {
  useRealtimeVoice,
  type RealtimeVoiceController,
  type RealtimeVoicePhase,
} from "./hooks/useRealtimeVoice";
import { useBatchVoiceDialogue, type BatchVoiceDialogue } from "./hooks/useBatchVoiceDialogue";
import type { VoiceTurnState } from "./hooks/voice-turn-manager";
import type { VoiceDialogueCapture } from "./hooks/voice-dialogue-session";
import { VoiceRealtimeStatusFromController } from "./VoiceRealtime";
import {
  usePdfCitationPreviewController,
  type CitationPreviewController,
  type PdfCitationPreviewWindowApi,
} from "./hooks/usePdfCitationPreview";
import { registerPdfCitationPreviewMessageTarget } from "./widgets/cards/pdf-citation-preview-session";
import {
  deriveVoiceAuraState,
  deriveVoiceDialogState,
  playbackPhaseToTurnState,
  voiceAuraStateHeadline,
  type VoiceAuraIntensity,
  type VoiceAuraState,
  type VoiceAuraStateSnapshot,
} from "./hooks/voice-dialog-state";
import {
  VoiceDialogAnnouncement,
  VoiceDialogInterruptButton,
  VoiceDialogModeSwitch,
} from "./VoiceDialogMode";
import styles from "./ChatWindow.module.css";
import type {
  OpenEditorFileRequest,
  OpenEditorFileResult,
  WorkspaceLinkedGitChangeComparison,
} from "./hooks/useWorkspace.types";
import { ApiError, fetchFilesSearch } from "@/lib/api";
import { GitChangeScopePill } from "./GitChangeScopePill";
import { EarlierMessages, HiddenTurns, type LoadEarlierMessages } from "./EarlierMessages";
import {
  CHAT_TURN_ESTIMATED_BLOCK_SIZE_PX,
  useConversationTurnWindow,
  type ConversationTurn,
} from "./conversationTurnWindow";
import { ConnectedScopePill } from "./ConnectedScopePill";
import { ChatSourceList, type SourceListProps } from "./ChatSourceList";
import {
  connectedScopeLabel,
  connectedScopeSignature,
  connectedScopeFullPath,
} from "./connectedScopePresentation";
import { effectiveScopes, effectiveLocalKnowledgeScopes } from "./hooks/workspaceActions";
import { ConnectorScopePill, scopeKey, scopeLabel } from "./ConnectorScopePill";

import { useFollowNewest } from "@/lib/useFollowNewest";
import {
  COMPOSER_BOX_CLASS,
  COMPOSER_SEND_CLASS,
  ComposerNotice,
  ComposerShell,
  composerEnterSubmits,
} from "./composer/ComposerShell";
import { MarkdownComposer } from "./composer/MarkdownComposer";
import type { ComposerInputHandle, ComposerKeyEvent } from "./composer/composer-editor-types";
import {
  presentChatSessionError,
  useOptionalWidgetTranslate,
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";
import { sourceKindLabel } from "@/lib/memory-source-label";
import {
  liveCodingSessionSentenceKey,
  type LiveCodingSessionMemoryHold,
} from "@/lib/live-coding-session";
import { formatUserError } from "./format-error";
import type {
  CapsuleListEntry,
  CapsuleSetListEntry,
  KnowledgePodUiGuidance,
} from "@/lib/local-knowledge-api";
import {
  knowledgePodGuidanceText,
  useLocalKnowledgeTranslate,
  type I18nTranslate as LocalKnowledgeTranslate,
} from "@/app/local-knowledge/local-knowledge-i18n";
import {
  capsuleNameWithState,
  isReadyCapsule,
  isReadyCapsuleSet,
  useKnowledgeCatalog,
  type KnowledgeCatalog,
} from "./knowledge-catalog";
import type {
  Chat,
  ChatMessage,
  ChatConnectedScope,
  ChatLocalKnowledgeScope,
  ConversationMemoryActionWire,
  ConversationMemoryResultWire,
  FilesSearchResult,
  GroundedAnswer as GroundedAnswerWire,
  GroundedAnswerContextSummary as GroundedAnswerContextSummaryWire,
  ModelCapability,
  VoiceCapabilityResolution,
} from "@/lib/types";
import {
  catalogVerdicts,
  chatModelBlocker,
  classifySetup,
  modelSetupStep,
  type SetupCondition,
} from "@/lib/setup-condition";
import { SetupHint } from "./SetupHint";
import { useModelMemoryRefused } from "./useModelMemoryRefused";
import { latestRegenerableAssistantId } from "./chat-regenerate-eligibility";
import { useMemoryAllowed } from "./hooks/useMemoryAllowed";

// The model picker trigger: the global look plus the chip's own unbounded width.
const MODEL_CHIP_SELECT_CLASS = `${COMPOSER_SELECT_CLASS} ${composerParts.cmpModelChipSelect ?? ""}`;

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const ChevronIcon = Icons.chevron;
const CloseIcon = Icons.close;
const MicIcon = Icons.mic;
const CubeIcon = Icons.cube;
const ArrowUpIcon = Icons.arrowUp;
const StopIcon = Icons.stop;
const SparkIcon = Icons.spark;
const BrainIcon = Icons.brain;

type CurrentRef<T> = { current: T };

interface ChatWindowProps {
  readonly windowId?: string;
  readonly suspended?: boolean;
  readonly mini?: boolean;
  readonly minimalChat?: boolean;
  readonly compact?: boolean;
  readonly controlsNarrow?: boolean;
  readonly workflowCompact?: boolean;
  readonly linkedRoot?: string | null;
  readonly linkedRoots?: readonly string[];
  readonly linkedGitChangeComparisons?: readonly WorkspaceLinkedGitChangeComparison[] | undefined;
  readonly openEditorFile?: (request: OpenEditorFileRequest) => OpenEditorFileResult;
  readonly previewWindows?: PdfCitationPreviewWindowApi;
  readonly onOpenRunResult?: (message: ChatMessage) => void;
  /** Opens Settings > Models: the next step a first-run setup hint offers (#4848). */
  readonly onOpenModelSettings?: () => void;
}

// Stable id for the no-model alert so aria-describedby chains can reference it.
const NO_MODEL_ALERT_ID = "cmp-no-model-alert";

// Stable id for the "type a message" send-button hint for aria-describedby.
const SEND_HINT_ID = "cmp-send-hint";
const SKILL_SEND_HINT_ID = "cmp-skill-send-hint";

// Stable id for the loading status so blocked actions can reference it.
const LOADING_STATUS_ID = "cmp-loading-status";

// Stable id wiring the composer textarea to the visible repository result list. The popup is a
// semantic list of buttons rather than an ARIA listbox: Arrow keys move the visual highlight while
// DOM focus remains in the textarea, and each result stays directly reachable as a named button.
const REPO_FILE_PICKER_RESULTS_ID = "repo-file-picker-results";
const REPOSITORY_RESULT_ITEM_STYLE: CSSProperties = { display: "block" };
const REPOSITORY_RESULT_BUTTON_STYLE: CSSProperties = { width: "100%" };

const CHAT_CONTEXT_COMPACTION_BOUNDARY_TURNS = 48;
// Debounce for the spoken-dialogue status live region: rapid aura transitions in a fast turn exchange
// settle before a screen reader announces, so it hears the meaningful state, not every flicker.
const DIALOG_ANNOUNCE_DEBOUNCE_MS = 400;
const MAX_ADMITTED_CANONICAL_VOICE_TURNS = 128;

interface PendingVoiceAnswer {
  readonly chatId: string;
  readonly assistantMessageId: string;
  readonly dialogGeneration: number;
}

interface CanonicalVoiceTurnInput {
  readonly turnId: string;
  readonly text: string;
  readonly correlationId?: string;
}

interface CanonicalVoiceTurnOutcomeContext {
  readonly activeChatId: string | undefined;
  readonly admittedTurnIds: Set<string>;
  readonly chatId: string;
  readonly composerMounted: boolean;
  readonly currentDialogGeneration: number;
  readonly deliveryKey: string;
  readonly dialogGeneration: number;
  readonly setPendingVoiceAnswer: (answer: PendingVoiceAnswer) => void;
}

async function deliverCanonicalVoiceTurn(
  sendMessage: ChatSessionApi["sendMessage"],
  text: string,
  clientTurnId: string,
  correlationId?: string,
): Promise<SendMessageOutcome> {
  return sendMessage({
    text,
    clientTurnId,
    reportOutcome: true,
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

function rememberAdmittedCanonicalVoiceTurn(ids: Set<string>, deliveryKey: string): void {
  if (ids.has(deliveryKey)) return;
  if (ids.size >= MAX_ADMITTED_CANONICAL_VOICE_TURNS) {
    const oldest = ids.values().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  ids.add(deliveryKey);
}

function canonicalVoiceTurnAlreadyAdmitted(
  ids: ReadonlySet<string>,
  deliveries: ReadonlyMap<string, Promise<SendMessageOutcome>>,
  deliveryKey: string,
): boolean {
  return ids.has(deliveryKey) || deliveries.has(deliveryKey);
}

// Realtime retries a refused final through its original callback. Only a blocked
// selection may resolve later, and only for the chat that heard the turn.
function voiceSelectionRevision(
  chatId: string,
  initial: ChatMarkdownSkill | undefined,
  current: ChatMarkdownSkill | undefined,
): number | null | undefined | "blocked" {
  if (!chatSkillBlocksSend(initial)) return expectedMarkdownSkillSelection(initial);
  if (current?.chatId !== chatId || chatSkillBlocksSend(current)) return "blocked";
  return expectedMarkdownSkillSelection(current);
}

function queuedVoiceCaptureMustPause(
  queued: unknown,
  mustPause: (() => boolean) | undefined,
): boolean {
  return queued !== undefined && mustPause?.() === true;
}

function applyCanonicalVoiceTurnOutcome(
  outcome: SendMessageOutcome,
  context: CanonicalVoiceTurnOutcomeContext,
): SendMessageOutcome {
  if (
    outcome.status === "completed" ||
    (outcome.status === "cancelled" && outcome.userPersisted) ||
    (outcome.status === "failed" && outcome.userPersisted === true)
  ) {
    rememberAdmittedCanonicalVoiceTurn(context.admittedTurnIds, context.deliveryKey);
  }
  if (
    outcome.status === "completed" &&
    context.composerMounted &&
    context.activeChatId === context.chatId &&
    context.currentDialogGeneration === context.dialogGeneration
  ) {
    context.setPendingVoiceAnswer({
      chatId: context.chatId,
      assistantMessageId: outcome.assistantMessageId,
      dialogGeneration: context.dialogGeneration,
    });
  }
  return outcome;
}
// GEN-PERF-CHAT-015 — below the windowing threshold every turn is fully rendered; with
// code-block/citation-heavy answers that is ~150-200 DOM nodes per turn, all paying
// layout/paint even when scrolled out of the window's viewport. content-visibility lets
// the browser skip rendering work for off-screen turns (same idiom as WindowFrame's
// win-body containment and globals.css .fpv-line). `auto` in contain-intrinsic-size
// remembers each turn's real size after first render, so scrollbar geometry stays honest;
// the constant seeds the estimate exactly like the windowing spacer does. Inline style —
// globals.css is SHA-gated (#1300) and must not grow for this.
const CHAT_TURN_CONTENT_VISIBILITY_STYLE: CSSProperties = {
  contentVisibility: "auto",
  containIntrinsicSize: `auto ${String(CHAT_TURN_ESTIMATED_BLOCK_SIZE_PX)}px`,
};

function timeLabel(timestamp: number, locale: string): string {
  const date = new Date(timestamp);
  const time = formatClockTime(timestamp, locale);
  // uiux-fix F041 (C176) — chats persist across days/weeks: a bare "14:32" from
  // last week is indistinguishable from today's, so older messages carry a date.
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString(locale, { month: "short", day: "numeric" })}, ${time}`;
}

// Issue #153 — system messages that carry a workflow runId are rendered inline as
// RunSummaryCards (the chat-side projection of the run). Other system messages keep
// the historical "filtered out of the visible log" behaviour.
function visibleOnly(messages: readonly ChatMessage[]): ChatMessage[] {
  // Issue #152 — while the stream is empty, the pending turn is represented by
  // TypingBubble; empty assistant turns are hidden to avoid a duplicate "Keiko"
  // bubble during the contacting wait.
  // Persisted assistant turns are never empty; empty provider responses fail before persistence.
  return messages.filter(
    (m) =>
      m.role === "user" ||
      (m.role === "assistant" && m.content.length > 0) ||
      isRunSummaryMessage(m),
  );
}

function conversationTurns(messages: readonly ChatMessage[]): readonly ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let current: { id: string; user: ChatMessage | null; responses: ChatMessage[] } | null = null;

  for (const message of messages) {
    if (message.role === "user") {
      current = { id: message.id, user: message, responses: [] };
      turns.push(current);
      continue;
    }

    if (current === null) {
      current = { id: message.id, user: null, responses: [] };
      turns.push(current);
    }
    current.responses.push(message);
  }

  return turns;
}

// No fallback to a placeholder model id — when no eligible models are
// configured the caller renders a noEligibleModels error instead (AC #4).
function modelList(models: readonly ModelCapability[]): readonly ModelCapability[] {
  return models.filter((model) => model.kind === "chat");
}

// uiux-fix F042 (C208) — citation markers in grounded answers (ASCII [n], grouped [1, 7, 8], CJK
// lenticular 【n】, fullwidth ［n］ — the one grammar shared with the citation attacher and the
// answer renderer via keiko-contracts) are stripped together with their leading whitespace so
// copied prose stays clean. Only a grounded answer's markers are stripped, and only a group whose
// every index names one of the answer's references: `[1, 2, 3]` in an ordinary answer, `[80, 443]`
// beyond the references and any bracket inside Markdown code are content, not citations
// (PR #3678 review).
//
// Leading whitespace is trimmed by a bounded backward scan in stripCitationMarkers below rather
// than by a `\s*` in front of a marker pattern (SonarCloud S8786): an unbounded quantifier directly
// followed by a mandatory, rarely-occurring atom is the classic super-linear backtracking shape —
// for a long run of whitespace that never resolves into a marker, a backtracking engine retries the
// whole run from every offset inside it, which is O(n^2).
const CITATION_MARKER_WHITESPACE = /\s/u;
const COLLAPSIBLE_ANSWER_MIN_CHARS = 1800;
const COLLAPSIBLE_ANSWER_MIN_LINES = 32;
const QUESTION_MAP_PREVIEW_MAX = 76;

// Equivalent to removing every marker group together with the whitespace before it, but as a single
// forward pass plus a bounded backward whitespace scan per marker, so total work stays O(n)
// regardless of how much whitespace precedes a marker.
function citesWithin(group: CitationMarkerGroup, citationCeiling: number): boolean {
  return group.indices.every((index) => index >= 1 && index <= citationCeiling);
}

function stripCitationMarkers(text: string, citationCeiling: number): string {
  let result = "";
  let cursor = 0;
  for (const group of findCitationMarkerGroups(text)) {
    if (!citesWithin(group, citationCeiling)) continue;
    let markerStart = group.start;
    while (markerStart > cursor && CITATION_MARKER_WHITESPACE.test(text.charAt(markerStart - 1))) {
      markerStart -= 1;
    }
    result += text.slice(cursor, markerStart);
    cursor = group.end;
  }
  return result + text.slice(cursor);
}

/**
 * The copy text of an assistant message. `citationCeiling` is the highest reference index the
 * message's grounded answer can cite; 0 (an ordinary answer) strips no marker at all.
 */
export function copyableMessageText(content: string, citationCeiling = 0): string {
  return stripCitationMarkers(sanitizeRepositoryEvidenceText(content), citationCeiling);
}

/**
 * The text read aloud for an assistant answer: the answer itself with its grounded citation markers
 * removed by the same rule as the copy (every index names one of the answer's references), so
 * `[1, 7, 8]` of a grounded answer is never spoken while an ordinary answer's `[1, 2]` stays content.
 * The synthesis route sees only text and cannot tell the two apart (PR #3678 review). Only the
 * markers go: the copy's repository-evidence tidy-up is no speech rule, so a bracketed path is
 * spoken as the answer wrote it.
 */
export function speakableAnswerText(message: ChatMessage): string {
  return stripCitationMarkers(
    answerReadingText(message),
    groundedCitationCeiling(message.groundedAnswer),
  );
}

// Only an answer with Keiko's own assessment needs the split renderer and its labelled note; they
// load in their own chunk so the initial desktop paint stays under initialPageChunkGzipBytesCeiling.
const AssessedAnswerBody = dynamic(
  () => import("./OwnAssessment").then((mod) => mod.AssessedAnswerBody),
  { ssr: false, loading: () => null },
);

/**
 * The stored transcript of the turn an assistant answer closes (#4355): the closest earlier user
 * message's. Only the turn's first answer closes it; a regenerated one never does.
 */
function transcriptOfAnswer(
  messages: readonly ChatMessage[],
  answer: ChatMessage | undefined,
): ChatToolTranscript | undefined {
  if (answer === undefined || (answer.responseVersion ?? 1) !== 1) return undefined;
  const at = messages.findIndex((message) => message.id === answer.id);
  for (let index = at - 1; index >= 0; index -= 1) {
    const earlier = messages[index];
    if (earlier?.role === "user") return earlier.toolTranscript;
  }
  return undefined;
}

/** The stored claim marker of the turn an assistant answer closes (#4355). */
export function claimNoticeOfAnswer(
  messages: readonly ChatMessage[],
  answer: ChatMessage | undefined,
): ChatClaimNotice | undefined {
  return transcriptOfAnswer(messages, answer)?.claimNotice;
}

/** The stored ending of the turn an assistant answer closes, when it ended early (#4355). */
export function turnEndOfAnswer(
  messages: readonly ChatMessage[],
  answer: ChatMessage | undefined,
): ChatToolTurnEnd | undefined {
  return transcriptOfAnswer(messages, answer)?.turnEnd;
}

/**
 * The stored facts of the turn only its closing answer carries: the claim marker, the ending and
 * the context note.
 */
function turnClosingProps(
  userMessage: ChatMessage | null | undefined,
  closing: boolean,
  answer: ChatMessage,
): {
  readonly claimNotice?: ChatClaimNotice;
  readonly turnUserMessageId?: string;
  readonly turnEnd?: ChatToolTurnEnd;
  readonly contextElision?: ChatToolContextElision;
} {
  if (!closing || userMessage === null || userMessage === undefined) return {};
  const transcript = userMessage.toolTranscript;
  if (transcript === undefined) return {};
  const { claimNotice, turnEnd, contextElision } = transcript;
  return {
    ...(namesUserTurn(transcript, userMessage, answer)
      ? { turnUserMessageId: userMessage.id }
      : {}),
    ...(claimNotice === undefined ? {} : { claimNotice }),
    ...(turnEnd === undefined ? {} : { turnEnd }),
    ...(contextElision === undefined ? {} : { contextElision }),
  };
}

/**
 * Whether a note under the answer needs the user turn it belongs to. Another turn's question is
 * never named: the handoff read refuses it.
 */
function namesUserTurn(
  transcript: ChatToolTranscript,
  question: ChatMessage,
  answer: ChatMessage,
): boolean {
  const { claimNotice, turnEnd, cutAnswers } = transcript;
  if (question.canonicalTurnRef !== answer.canonicalTurnRef) return false;
  return claimNotice !== undefined || turnEnd !== undefined || cutAnswers !== undefined;
}

// A run summary may follow the answer; the turn's facts belong to the answer itself.
function closingAnswerIndex(responses: readonly ChatMessage[]): number {
  for (let index = responses.length - 1; index >= 0; index -= 1)
    if (responses[index]?.role === "assistant") return index;
  return responses.length - 1;
}

interface CutFacts {
  /** The records of every earlier question: two turns of one chat can overlap. */
  readonly records: readonly ChatCutAnswer[];
  /** The answer's own question when it holds a record; the handoff read accepts no other. */
  readonly ownTurnId: string | undefined;
}

/** The answer's own question: the same canonical turn, for a legacy row the one before it. */
function ownQuestionOf(
  before: readonly ChatMessage[],
  answer: ChatMessage,
): ChatMessage | undefined {
  const ref = answer.canonicalTurnRef;
  return before.findLast(
    (message) => message.role === "user" && (ref === undefined || message.canonicalTurnRef === ref),
  );
}

const NO_MESSAGES: readonly ChatMessage[] = [];

/** The records that name the answer or one of its versions; they are used up by it. */
function takeCutRecords(records: ChatCutAnswer[], answer: ChatMessage): readonly ChatCutAnswer[] {
  // A regenerated answer's current text is also its latest version.
  const texts = new Set([answer.content, ...(answer.responseVersions ?? []).map((v) => v.content)]);
  const taken: ChatCutAnswer[] = [];
  for (const text of texts) {
    const index = records.findIndex((record) => chatCutAnswerReason([record], text) !== undefined);
    if (index >= 0) taken.push(...records.splice(index, 1));
  }
  return taken;
}

function cutFactsOf(
  before: readonly ChatMessage[],
  answer: ChatMessage,
  records: readonly ChatCutAnswer[],
): CutFacts {
  const own = ownQuestionOf(before, answer);
  return {
    records,
    ownTurnId: own?.toolTranscript?.cutAnswers === undefined ? undefined : own.id,
  };
}

/**
 * Once per message list, so a streamed token neither hashes nor re-renders the settled answers. A
 * record marks one answer only, so a later finished answer with the same text stays finished.
 */
function useCutFacts(messages: readonly ChatMessage[]): ReadonlyMap<string, CutFacts> {
  return useMemo(() => {
    const found = new Map<string, CutFacts>();
    if (!messages.some((message) => message.toolTranscript?.cutAnswers !== undefined)) return found;
    const records: ChatCutAnswer[] = [];
    messages.forEach((message, index) => {
      records.push(...(message.toolTranscript?.cutAnswers ?? []));
      if (message.role !== "assistant") return;
      const taken = takeCutRecords(records, message);
      if (taken.length > 0)
        found.set(message.id, cutFactsOf(messages.slice(0, index), message, taken));
    });
    return found;
  }, [messages]);
}

/** The unfinished-answer records, and whether the model can be asked to go on. */
function unfinishedAnswerProps(
  facts: CutFacts | undefined,
  turn: { readonly closing: boolean; readonly latest: boolean },
): {
  readonly cutAnswers?: readonly ChatCutAnswer[];
  readonly canContinueAnswer?: boolean;
  readonly turnUserMessageId?: string;
} {
  return {
    canContinueAnswer: turn.closing && turn.latest,
    ...(facts === undefined ? {} : { cutAnswers: facts.records }),
    ...(facts?.ownTurnId === undefined ? {} : { turnUserMessageId: facts.ownTurnId }),
  };
}

/** What is read aloud: the answer, then Keiko's note when the turn carries one, as a copy does. */
export function speechTextWithNote(answerText: string, noteText: string | undefined): string {
  return noteText === undefined ? answerText : `${answerText}\n\n${noteText}`;
}

/**
 * The body-free evidence of `speakableAnswerText` by the same rule: whether the answer is grounded
 * and how many marker groups the spoken text drops and keeps (PR #3678 review). Never the text.
 */
export function speechPreparationEvidence(message: ChatMessage): ClientDiagnosticAnswerSpeech {
  const ceiling = groundedCitationCeiling(message.groundedAnswer);
  const groups = findCitationMarkerGroups(answerReadingText(message));
  const stripped = groups.filter((group) => citesWithin(group, ceiling)).length;
  return {
    grounded: message.groundedAnswer !== undefined,
    strippedGroupCount: stripped,
    keptGroupCount: groups.length - stripped,
  };
}

// The copy's body-free evidence (PR #3678 review): whether it succeeded, whether the answer was
// grounded, and how many marker groups the copy removed and kept — by the same rule as the copy
// itself. Never the copied text.
// `grounded` is whether the answer is grounded at all — a grounded refusal with no reference is
// still grounded — independent of the reference count that decides what is stripped (PR #3678
// review).
interface AnswerCopySubject {
  readonly content: string;
  readonly citationCeiling: number;
  readonly grounded: boolean;
}

function answerCopyEvidence(
  subject: AnswerCopySubject,
  outcome: ClientDiagnosticAnswerCopy["outcome"],
): ClientDiagnosticAnswerCopy {
  const groups = findCitationMarkerGroups(sanitizeRepositoryEvidenceText(subject.content));
  const stripped = groups.filter((group) => citesWithin(group, subject.citationCeiling)).length;
  return {
    outcome,
    grounded: subject.grounded,
    strippedGroupCount: stripped,
    keptGroupCount: groups.length - stripped,
  };
}

function reportAnswerCopy(subject: AnswerCopySubject, error?: unknown): void {
  if (error === undefined) {
    reportClientDiagnostic("Keiko chat answer copied.", {
      answerCopy: answerCopyEvidence(subject, "copied"),
    });
    return;
  }
  reportClientDiagnostic("Keiko chat answer copy failed.", {
    answerCopy: answerCopyEvidence(subject, "failed"),
    errorKind: "unavailable",
    errorEvidence: clientErrorEvidence(error),
  });
}

function highestCitedMarker(markers: readonly (string | number | undefined)[]): number {
  let highest = 0;
  for (const marker of markers) {
    const indices = typeof marker === "number" ? [marker] : citationMarkerIndices(marker ?? "");
    for (const index of indices) highest = Math.max(highest, index);
  }
  return highest;
}

/**
 * The highest reference index a grounded answer can cite: the references its prompt carried, and
 * never fewer than its attached citations or their own markers (answers that predate the prompt
 * context). Undefined answer: 0, so an ordinary answer keeps every bracket.
 */
function groundedCitationCeiling(answer: GroundedAnswerWire | undefined): number {
  if (answer === undefined) return 0;
  const knowledge = "knowledgeCitations" in answer ? answer.knowledgeCitations : [];
  const citations = [...answer.citations, ...knowledge];
  return Math.max(
    answer.promptContext?.sentReferenceCount ?? 0,
    citations.length,
    highestCitedMarker(citations.map((citation) => citation.marker)),
  );
}

function questionMapPreview(content: string): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  if (normalized.length <= QUESTION_MAP_PREVIEW_MAX) return normalized;
  return `${normalized.slice(0, QUESTION_MAP_PREVIEW_MAX - 3).trimEnd()}...`;
}

function isCollapsibleAssistantAnswer(content: string): boolean {
  return (
    content.length >= COLLAPSIBLE_ANSWER_MIN_CHARS ||
    content.split(/\r\n|\r|\n/u).length >= COLLAPSIBLE_ANSWER_MIN_LINES
  );
}

// uiux-fix F042 (C208) — quiet per-bubble copy affordance for assistant responses, shared with the
// Coding Workbench (CopyButton). The copied text drops the citation markers the grounded
// answer's references cannot resolve.
function MessageCopyButton({
  content,
  citationCeiling,
  grounded,
}: {
  readonly content: string;
  readonly citationCeiling: number;
  readonly grounded: boolean;
}): ReactNode {
  const onOutcome = useCallback(
    (error?: unknown) => {
      reportAnswerCopy({ content, citationCeiling, grounded }, error);
    },
    [citationCeiling, content, grounded],
  );
  return (
    <CopyButton
      what="answer"
      place="row"
      text={copyableMessageText(content, citationCeiling)}
      onOutcome={onOutcome}
    />
  );
}

function MessageRegenerateButton({
  messageId,
  usesImages,
  regenerating,
  onRegenerate,
  onCancel,
}: {
  readonly messageId: string;
  readonly usesImages: boolean;
  readonly regenerating: boolean;
  readonly onRegenerate: (assistantMessageId: string) => Promise<void>;
  readonly onCancel: () => void;
}): ReactNode {
  const t = useTranslate();
  const optionalT = useOptionalWidgetTranslate();
  const noteId = useId();
  const note = usesImages && !regenerating;
  const [status, setStatus] = useState("");
  const handleClick = useCallback(() => {
    if (regenerating) {
      onCancel();
      setStatus(t("chat.regenerate.cancelled"));
      return;
    }
    setStatus(t("chat.regenerate.running"));
    void onRegenerate(messageId);
  }, [messageId, onCancel, onRegenerate, regenerating, t]);
  return (
    <>
      <div className="ai-controls" data-live={regenerating ? "true" : "false"}>
        <button
          type="button"
          // A normal action, never the red stop style: red is for failures (messages.html).
          className="chat-msg-collapse"
          aria-describedby={note ? noteId : undefined}
          aria-label={regenerating ? t("chat.regenerate.cancel") : t("chat.regenerate.action")}
          aria-busy={regenerating ? "true" : undefined}
          onClick={handleClick}
        >
          {regenerating ? t("chat.regenerate.cancelShort") : t("chat.regenerate.short")}
        </button>
      </div>
      {note ? <p id={noteId}>{optionalT("chat.regenerate.imageNote")}</p> : null}
      <output className="sr-only">{status}</output>
    </>
  );
}

// Extracted from ChatBubbleImpl (SonarCloud S3776) — pure predicate, no JSX/hooks involved.
function canCollapseAssistantAnswer(
  streaming: boolean,
  isUser: boolean,
  isRunSummary: boolean,
  content: string,
): boolean {
  return !streaming && !isUser && !isRunSummary && isCollapsibleAssistantAnswer(content);
}

// Extracted from ChatBubbleImpl (SonarCloud S3776) — registers the bubble element as the PDF
// citation preview's scroll target for its assistant message. Same effect body/deps as before,
// now isolated as a named hook so the orchestrating component reads as a flat list of steps.
function useRegisterPdfCitationPreviewTarget(
  message: ChatMessage,
  activeChatId: string | undefined,
  windowId: string | undefined,
  bubbleRef: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const assistantMessageId = message.groundedAnswer?.assistantMessageId ?? message.id;
    if (
      message.role !== "assistant" ||
      activeChatId === undefined ||
      windowId === undefined ||
      bubbleRef.current === null
    ) {
      return;
    }
    return registerPdfCitationPreviewMessageTarget({
      assistantMessageId,
      chatId: activeChatId,
      chatWindowId: windowId,
      element: bubbleRef.current,
    });
  }, [
    activeChatId,
    bubbleRef,
    message.groundedAnswer?.assistantMessageId,
    message.id,
    message.role,
    windowId,
  ]);
}

// Extracted from ChatBubbleImpl (SonarCloud S3776) — both message roles use safe markdown
// so sent Composer formatting remains visible. A streaming
// assistant turn takes the SAME safe-markdown path as a settled one (#2404,
// #2783); only code-fence highlighting is deferred while tokens arrive.
type ChatBubbleMarkdownProps = {
  readonly repositoryEvidence: RepositoryReferenceEvidence | undefined;
  readonly message: ChatMessage;
  readonly isUser: boolean;
  readonly streaming: boolean;
  readonly repositoryRoots: readonly RepositoryReferenceRoot[];
  readonly openRepositoryReference: OpenRepositoryReference | undefined;
  readonly citationPreview: CitationPreviewController | undefined;
};

function proseRepositoryNavigationPolicy(
  groundingKind: GroundedAnswerWire["groundingKind"] | undefined,
  chat: Chat | undefined,
  streaming: boolean,
): "disabled" | "matched" | "ordinary" {
  if (groundingKind === "local-knowledge") return "disabled";
  if (groundingKind === "hybrid") return "matched";
  // Saved repository provenance stays authoritative when the Chat's current scopes change.
  if (groundingKind !== undefined) return "ordinary";
  if (chat !== undefined && groundingConnectorCount(chat) > 0) {
    return groundingFolderCount(chat) > 0 ? "matched" : "disabled";
  }
  return streaming ? "matched" : "ordinary";
}

// Streaming assistant turns use the same safe renderer as persisted answers; parser failures fall
// back to plain-text raw source for this bubble. SM-1: wrapped in a per-message boundary so a
// parser/render defect degrades this one bubble to plain text instead of crashing the view.
function ChatBubbleMarkdown(props: ChatBubbleMarkdownProps): ReactNode {
  const { message, isUser, streaming } = props;
  const { activeChat } = useChatSessionCatalog();
  const policy = proseRepositoryNavigationPolicy(
    message.groundedAnswer?.groundingKind,
    activeChat,
    streaming,
  );
  const repositoryEvidence = useMemo(
    () =>
      policy === "matched"
        ? { citations: [], readPaths: [], ...props.repositoryEvidence, requireSourceMatch: true }
        : props.repositoryEvidence,
    [policy, props.repositoryEvidence],
  );
  // Knowledge document lineage does not identify a repository path (#4443).
  const openRepositoryReference = policy === "disabled" ? undefined : props.openRepositoryReference;
  if (carriesOwnAssessment(message)) {
    return (
      <AssessedAnswerBody
        content={message.content}
        messageId={message.id}
        repositoryRoots={props.repositoryRoots}
        repositoryEvidence={repositoryEvidence}
        openRepositoryReference={openRepositoryReference}
        citationPreview={props.citationPreview}
      />
    );
  }
  return (
    <SafeMarkdownBoundary
      source={message.content}
      literalUserInput={isUser}
      diagnosticCorrelationId={message.id}
      repositoryRoots={props.repositoryRoots}
      repositoryEvidence={repositoryEvidence}
      openRepositoryReference={openRepositoryReference}
      citationPreview={props.citationPreview}
      streaming={streaming}
      trailing={streaming ? <span className="ai-stream-cursor" aria-hidden="true" /> : undefined}
    />
  );
}

function ChatBubbleContentArea({
  contentId,
  collapsed,
  canCollapse,
  ...markdown
}: ChatBubbleMarkdownProps & {
  readonly contentId: string;
  readonly collapsed: boolean;
  readonly canCollapse: boolean;
}): ReactNode {
  const { isUser } = markdown;
  return (
    <div
      id={isUser ? undefined : contentId}
      className="chat-msg-content"
      data-collapsed={!isUser && collapsed ? "true" : "false"}
      data-collapsible={canCollapse ? "true" : "false"}
    >
      <ChatBubbleMarkdown {...markdown} />
    </div>
  );
}

function ResponseVersionSelector({
  message,
  selectedVersion,
  onSelect,
}: {
  readonly message: ChatMessage;
  readonly selectedVersion: number | undefined;
  readonly onSelect: (version: number) => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const versions = message.responseVersions;
  const currentVersion = message.responseVersion ?? versions?.at(-1)?.version;
  const activeVersion = selectedVersion ?? currentVersion;
  if (versions === undefined || versions.length < 2 || activeVersion === undefined) return null;
  return (
    <div className={styles.responseVersionControl}>
      <label className={styles.responseVersionLabel}>
        <span>{t("chat.regenerate.versionSelector")}</span>
        <select
          className={styles.responseVersionSelect}
          value={String(activeVersion)}
          onChange={(event) => {
            onSelect(Number(event.target.value));
          }}
        >
          {versions.map((version) => (
            <option key={version.version} value={String(version.version)}>
              {t(
                version.version === currentVersion
                  ? "chat.regenerate.versionCurrent"
                  : "chat.regenerate.version",
                { version: version.version },
              )}
            </option>
          ))}
        </select>
      </label>
      <span className={styles.responseVersionSummary} aria-live="polite">
        {t("chat.regenerate.versionSummary", {
          version: activeVersion,
          count: versions.length,
        })}
      </span>
    </div>
  );
}

// Extracted from ChatBubbleImpl (SonarCloud S3776) — the assistant-only action row (regenerate,
// copy, collapse). Returns null for user messages, mirroring the original `isUser ? null : (…)`.
function ChatBubbleFooterActions({
  isUser,
  message,
  showRegenerate,
  usesImages,
  regenerating,
  onRegenerate,
  onCancelRegenerate,
  canCollapse,
  collapsed,
  onToggleCollapsed,
  contentId,
  claimNoticeText,
  handoffSource,
}: {
  readonly isUser: boolean;
  readonly message: ChatMessage;
  /** Keiko's note about the answer; a copy carries it, so the claim never travels without it. */
  readonly claimNoticeText: string | undefined;
  readonly handoffSource: ChatHandoffMessageSource | undefined;
  readonly showRegenerate: boolean;
  readonly usesImages: boolean;
  readonly regenerating: boolean;
  readonly onRegenerate: ((assistantMessageId: string) => Promise<void>) | undefined;
  readonly onCancelRegenerate: (() => void) | undefined;
  readonly canCollapse: boolean;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly contentId: string;
}): ReactNode {
  const t = useTranslate();
  if (isUser) return null;
  return (
    <div className="chat-msg-actions">
      {showRegenerate && onRegenerate !== undefined && onCancelRegenerate !== undefined ? (
        <MessageRegenerateButton
          messageId={message.id}
          usesImages={usesImages}
          regenerating={regenerating}
          onRegenerate={onRegenerate}
          onCancel={onCancelRegenerate}
        />
      ) : null}
      <MessageCopyButton
        content={answerWithClaimNotice(message, claimNoticeText)}
        citationCeiling={groundedCitationCeiling(message.groundedAnswer)}
        grounded={message.groundedAnswer !== undefined}
      />
      {handoffSource === undefined ? null : (
        <StartCodingTaskButton
          text={answerWithClaimNotice(message, claimNoticeText)}
          label={t("chat.answer.startCodingTask")}
          source={handoffSource}
        />
      )}
      {canCollapse ? (
        <button
          type="button"
          className="chat-msg-collapse"
          aria-controls={contentId}
          aria-expanded={!collapsed}
          onClick={onToggleCollapsed}
        >
          <ChevronIcon size={12} aria-hidden="true" />
          <span>{collapsed ? t("chat.answer.expand") : t("chat.answer.collapse")}</span>
        </button>
      ) : null}
    </div>
  );
}

// Extracted from ChatBubbleImpl (SonarCloud S3776) — the inline grounded-answer panel. Returns
// null for user messages or messages without a grounded answer, mirroring the original
// `!isUser && message.groundedAnswer !== undefined ? (…) : null`.
function ChatBubbleGroundedSection({
  message,
  isUser,
  repositoryRoots,
  openRepositoryReference,
  citationPreview,
  onReadPaths,
}: {
  readonly onReadPaths: (runId: string, paths: readonly string[]) => void;
  readonly message: ChatMessage;
  readonly isUser: boolean;
  readonly repositoryRoots: readonly RepositoryReferenceRoot[];
  readonly openRepositoryReference: OpenRepositoryReference | undefined;
  readonly citationPreview: CitationPreviewController | undefined;
}): ReactNode {
  if (isUser || message.groundedAnswer === undefined) return null;
  return (
    <div className="chatw-grounded chatw-grounded-inline">
      <GroundedAnswer
        answer={message.groundedAnswer}
        onReadPaths={onReadPaths}
        busy={false}
        repositoryRoots={repositoryRoots}
        openRepositoryReference={openRepositoryReference}
        citationPreview={citationPreview}
      />
      <ContextStatusPanel contextSummary={contextSummaryOf(message.groundedAnswer)} />
    </div>
  );
}

function chatHandoffSource(
  chat: Chat | undefined,
  message: ChatMessage,
  streaming: boolean,
  provisional: boolean,
  turnUserMessageId: string | undefined,
): ChatHandoffMessageSource | undefined {
  if (
    streaming ||
    provisional ||
    chat?.id !== message.chatId ||
    message.role !== "assistant" ||
    isInterruptedAnswer(message)
  ) {
    return undefined;
  }
  const version = message.responseVersion ?? 1;
  return {
    chatId: chat.id,
    messageId: message.id,
    projectPath: chat.projectPath,
    version,
    ...(turnUserMessageId === undefined ? {} : { turnUserMessageId }),
  };
}

function showsCurrentVersion(message: ChatMessage, selected: number | undefined): boolean {
  return selected === undefined || selected === (message.responseVersion ?? 1);
}

function currentGitHubPodId(chat: Chat | undefined, chatId: string): string | undefined {
  return chat?.id === chatId ? chat.githubPodBinding?.podId : undefined;
}

function cancelledQuestionAction(
  message: ChatMessage | null,
  latest: boolean,
  editor: RefObject<ComposerInputHandle | null>,
): ReactNode {
  if (!latest || message?.turnState !== "cancelled") return null;
  return <RetryCancelledQuestion message={message} editor={editor} />;
}

function RetryCancelledQuestion({
  message,
  editor,
}: {
  readonly message: ChatMessage;
  readonly editor: RefObject<ComposerInputHandle | null>;
}): ReactNode {
  const session = useChatSessionComposer();
  const t = useOptionalWidgetTranslate();
  if (
    session.activeChat?.id !== message.chatId ||
    session.loading ||
    session.sending ||
    session.draft !== "" ||
    (session.draftPersistence !== undefined && session.draftPersistence.phase !== "saved") ||
    session.pendingAttachments.length > 0 ||
    message.content.trim() === ""
  )
    return null;
  return (
    <button
      type="button"
      className="chat-msg-collapse"
      onClick={() => {
        // The editor publishes its text a frame later. A just-typed draft already belongs to the person.
        if (editor.current?.currentMarkdown !== "") return;
        session.setDraft(message.content);
        editor.current.focus();
      }}
    >
      {t("chat.turn.retryInComposer")}
    </button>
  );
}

function ChatTurnStatus({
  state,
  role,
}: {
  readonly state: ChatMessage["turnState"];
  readonly role: ChatMessage["role"];
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (state !== "failed" && state !== "cancelled") return null;
  const failureLabel = state === "failed" ? "chat.turn.failed" : "chat.turn.cancelled";
  const label = role === "assistant" ? "chat.turn.answerInterrupted" : failureLabel;
  return (
    <output className={styles.turnEndState} style={NATIVE_BLOCK_STYLE}>
      {t(label)}
    </output>
  );
}

// A short request may carry a whole review and decision (a GitHub publication, a Git change): its
// tools then take the conversation's width below the request, not the request's own short bubble.
function showToolsBelowBubble(message: ChatMessage): boolean {
  return (
    message.role === "user" &&
    message.toolTranscript?.exchanges.some(
      (exchange) => isGitHubToolExchange(exchange) || connectedGitTool(exchange) !== undefined,
    ) === true
  );
}

function canRegeneratePlainAnswer(message: ChatMessage, chat: Chat | undefined): boolean {
  return (
    !isInterruptedAnswer(message) &&
    message.groundedAnswer === undefined &&
    !hasGroundingScope(chat)
  );
}

function chatBubbleClasses(isUser: boolean): { readonly row: string; readonly bubble: string } {
  return isUser
    ? {
        row: `chat-msg ${styles.cmpUserMessage}`,
        bubble: `chat-msg-bubble ${styles.cmpUserMessageBubble}`,
      }
    : { row: "chat-msg", bubble: "chat-msg-bubble" };
}

function ChatBubbleImpl({
  message,
  onOpenRunResult,
  onRegenerate,
  onCancelRegenerate,
  showRegenerate = false,
  usesImages,
  regenerating = false,
  repositoryRoots,
  openRepositoryReference,
  previewWindows,
  windowId,
  streaming = false,
  provisional = false,
  waitingForDecision = false,
  layout = "stack",
  claimNotice,
  turnUserMessageId,
  turnEnd,
  contextElision,
  cutAnswers,
  canContinueAnswer = false,
}: {
  readonly message: ChatMessage;
  /** The turn's records of unfinished answers; each is bound to the exact text it describes. */
  readonly cutAnswers?: readonly ChatCutAnswer[] | undefined;
  readonly canContinueAnswer?: boolean;
  /** The stored turn's marker; only the first answer of the turn carries it, never a regeneration. */
  readonly claimNotice?: ChatClaimNotice | undefined;
  readonly turnUserMessageId?: string | undefined;
  /** Older tool results the turn sent the model only as a summary; first answer only, as above. */
  readonly contextElision?: ChatToolContextElision | undefined;
  /** The stored ending of a turn that ended early; the answer is then worded from it (#4355). */
  readonly turnEnd?: ChatToolTurnEnd | undefined;
  readonly onOpenRunResult: ((message: ChatMessage) => void) | undefined;
  readonly onRegenerate?: (assistantMessageId: string) => Promise<void>;
  readonly onCancelRegenerate?: () => void;
  readonly showRegenerate?: boolean;
  readonly usesImages?: boolean;
  readonly regenerating?: boolean;
  readonly repositoryRoots: readonly RepositoryReferenceRoot[];
  readonly openRepositoryReference: OpenRepositoryReference | undefined;
  readonly previewWindows: PdfCitationPreviewWindowApi | undefined;
  readonly windowId: string | undefined;
  // Issue #1296 — true only for the live assistant turn while tokens are arriving,
  // so the DS 0.4.0 streaming caret blinks at the growing edge of the text.
  readonly streaming?: boolean;
  readonly provisional?: boolean;
  readonly waitingForDecision?: boolean;
  readonly layout?: "stack" | "turn";
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  // GEN-PERF-CHAT-002 — settled bubbles only need activeChat (a low-frequency field). Reading it
  // from the catalog context (whose useMemo excludes draft/streamingAssistantMessage/sendStatus)
  // instead of the full-state context stops every settled bubble from re-rendering on each
  // keystroke or streamed token.
  const { activeChat } = useChatSessionCatalog();
  const contentId = useId();
  const bubbleRef = useRef<HTMLElement | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [responseSelection, setResponseSelection] = useState<{
    readonly currentVersion: number | undefined;
    readonly selectedVersion: number | undefined;
  }>({ currentVersion: message.responseVersion, selectedVersion: undefined });
  const selectedResponseVersion =
    responseSelection.currentVersion === message.responseVersion
      ? responseSelection.selectedVersion
      : undefined;
  const selectedMessage = messageForSelectedResponseVersion(message, selectedResponseVersion);
  const endText = useTurnEndText(
    message.role !== "user" && (selectedMessage.responseVersion ?? 1) === 1 ? turnEnd : undefined,
    selectedMessage.content,
  );
  // The stored English answer stays the fallback; the ending is worded from its closed facts.
  const displayedMessage =
    endText === undefined ? selectedMessage : { ...selectedMessage, content: endText };
  const evidence = useConnectedEvidenceReferences(displayedMessage.groundedAnswer, repositoryRoots);
  const isRunSummary = isRunSummaryMessage(message);
  const isUser = message.role === "user";
  const firstAnswer = !isUser && (displayedMessage.responseVersion ?? 1) === 1;
  const claimNoticeText = useClaimNoticeText(firstAnswer ? claimNotice : undefined);
  const contextElisionText = useContextElisionText(firstAnswer ? contextElision : undefined);
  const cutText = useCutAnswerText(cutAnswers, displayedMessage.content);
  // A copy and a handoff carry both notes, so the answer never travels as more than it is.
  const answerNoteText = joinAnswerNotes(claimNoticeText, cutText?.note);
  const citationPreview = usePdfCitationPreviewController({
    answer: displayedMessage.groundedAnswer,
    chatId: activeChat?.id,
    windowId,
    windows: previewWindows,
    openEditorFile: openRepositoryReference,
  });
  const canCollapse = canCollapseAssistantAnswer(
    streaming,
    isUser,
    isRunSummary,
    displayedMessage.content,
  );
  useRegisterPdfCitationPreviewTarget(displayedMessage, activeChat?.id, windowId, bubbleRef);

  // Issue #153 — system messages carrying a workflow runId render as a structural run-summary
  // card rather than a conversation bubble. AC#3: this keeps the run visible in the chat
  // without weakening evidence semantics (the BFF's persisted runId is still the source of
  // truth; this surface is read-only and never exposes apply/exec — AC#4).
  if (isRunSummary) {
    return <RunSummaryCard message={message} onOpenResult={onOpenRunResult} />;
  }
  const classes = chatBubbleClasses(isUser);
  const separateTools = showToolsBelowBubble(message);
  const tools = (
    <JiraChatTools
      transcript={message.toolTranscript}
      messageId={message.id}
      turnState={message.turnState}
      chatId={message.chatId}
      currentGitHubPodId={currentGitHubPodId(activeChat, message.chatId)}
      showPending={isUser && message.turnState === "pending"}
      waitingForDecision={waitingForDecision}
    />
  );
  return (
    <article
      ref={bubbleRef}
      className={classes.row}
      data-role={message.role}
      data-separate-tools={separateTools ? "true" : undefined}
      data-layout={layout}
      tabIndex={isUser ? undefined : -1}
    >
      <div className={classes.bubble}>
        {isUser ? <div className="chat-msg-role">{t("chat.role.user")}</div> : <KeikoMessageMark />}
        <ChatTurnStatus state={message.turnState} role={message.role} />
        <ChatBubbleContentArea
          repositoryEvidence={evidence.evidence}
          message={displayedMessage}
          isUser={isUser}
          streaming={streaming}
          contentId={contentId}
          collapsed={collapsed}
          canCollapse={canCollapse}
          repositoryRoots={repositoryRoots}
          openRepositoryReference={openRepositoryReference}
          citationPreview={citationPreview}
        />
        {isUser ? <ChatSentFiles message={message} /> : null}
        <ClaimNoticeLine text={claimNoticeText} />
        <ContextElisionLine text={contextElisionText} />
        <CutAnswerNotice
          text={cutText}
          // The model continues the stored answer, so only the current version offers it.
          canContinue={canContinueAnswer && showsCurrentVersion(message, selectedResponseVersion)}
        />
        {separateTools ? null : tools}
        <ResponseVersionSelector
          message={message}
          selectedVersion={selectedResponseVersion}
          onSelect={(version) => {
            setResponseSelection({
              currentVersion: message.responseVersion,
              selectedVersion: version,
            });
          }}
        />
        {/* uiux-fix F041 (C176) — full date+time stays reachable via title.
            uiux-fix F042 (C208) — footer row: timestamp left, assistant-only actions right. */}
        <div className="chat-msg-foot">
          <div className="chat-msg-time" title={formatDate(displayedMessage.timestamp, locale)}>
            {timeLabel(displayedMessage.timestamp, locale)}
          </div>
          <ChatBubbleFooterActions
            isUser={isUser}
            message={displayedMessage}
            claimNoticeText={answerNoteText}
            handoffSource={chatHandoffSource(
              activeChat,
              displayedMessage,
              streaming,
              provisional,
              turnUserMessageId,
            )}
            showRegenerate={showRegenerate && canRegeneratePlainAnswer(message, activeChat)}
            usesImages={usesImages === true}
            regenerating={regenerating}
            onRegenerate={onRegenerate}
            onCancelRegenerate={onCancelRegenerate}
            canCollapse={canCollapse}
            collapsed={collapsed}
            onToggleCollapsed={() => {
              setCollapsed((current) => !current);
            }}
            contentId={contentId}
          />
        </div>
        <ChatBubbleGroundedSection
          onReadPaths={evidence.onReadPaths}
          message={displayedMessage}
          isUser={isUser}
          repositoryRoots={repositoryRoots}
          openRepositoryReference={openRepositoryReference}
          citationPreview={citationPreview}
        />
      </div>
      {separateTools ? <div className={styles.cmpSeparateTools}>{tools}</div> : null}
    </article>
  );
}

// Issue #1580 — memoized so appending a message (or a streaming token) re-renders
// only the new/last bubble, not the whole transcript. The props are stable for
// settled bubbles: `message` keeps its identity, repositoryRoots is useMemo'd,
// openRepositoryReference === openEditorFile (a WindowFrame useCallback), and
// `streaming` is false for every bubble except the live one.
const ChatBubble = memo(ChatBubbleImpl);

function KeikoMessageMark({ pulsing = false }: { readonly pulsing?: boolean }): ReactNode {
  const t = useTranslate();
  return (
    <div
      className="chat-msg-brand"
      data-pulsing={pulsing ? "true" : "false"}
      role="img"
      aria-label={t("chat.keikoLogo")}
    >
      <Image src="/keiko-logo.svg" width={22} height={22} alt="" aria-hidden="true" />
    </div>
  );
}

function TypingBubble(): ReactNode {
  const t = useTranslate();
  return (
    <article className="chat-msg" data-role="assistant">
      <div className="chat-msg-bubble">
        <KeikoMessageMark pulsing />
        {/* uiux-fix F042 (C319) — aria-label is prohibited on a generic span and
            ignored by AT; role="img" makes the label exposed. The lifecycle
            announcement itself comes from SendLifecycleStatus. */}
        <span className="chat-typing" role="img" aria-label={t("chat.keikoResponding")}>
          <i />
          <i />
          <i />
        </span>
      </div>
    </article>
  );
}

interface ConversationThreadProps {
  readonly messages: readonly ChatMessage[];
  readonly streamingAssistantMessage: ChatMessage | undefined;
  readonly onOpenRunResult: ((message: ChatMessage) => void) | undefined;
  readonly repositoryRoots: readonly RepositoryReferenceRoot[];
  readonly openRepositoryReference: OpenRepositoryReference | undefined;
  readonly previewWindows: PdfCitationPreviewWindowApi | undefined;
  readonly windowId: string | undefined;
  readonly sending: boolean;
  readonly sendStatus: SendStatus;
  readonly regeneratingMessageId: string | undefined;
  readonly activeChat: Chat | undefined;
  readonly onCancelGrounded: () => void;
  readonly onRegenerate: (assistantMessageId: string) => Promise<void>;
  readonly onCancelRegenerate: () => void;
  readonly showRegenerateControls: boolean;
  readonly retryEditor: RefObject<ComposerInputHandle | null>;
  readonly registerQuestionAnchor?: (messageId: string, node: HTMLDivElement | null) => void;
  readonly focusedMessageId: string | null;
  readonly loadEarlierMessages: LoadEarlierMessages | undefined;
}

function chatQuestionHasImages(question: ChatMessage | null): boolean {
  return question?.attachments?.some((file) => file.kind === "image") === true;
}

function ConversationThreadImpl({
  messages,
  streamingAssistantMessage,
  onOpenRunResult,
  repositoryRoots,
  openRepositoryReference,
  previewWindows,
  windowId,
  sending,
  sendStatus,
  regeneratingMessageId,
  activeChat,
  onCancelGrounded,
  onRegenerate,
  onCancelRegenerate,
  showRegenerateControls,
  retryEditor,
  registerQuestionAnchor,
  focusedMessageId,
  loadEarlierMessages,
}: ConversationThreadProps): ReactNode {
  const optionalT = useOptionalWidgetTranslate();
  const turns = useMemo(() => conversationTurns(messages), [messages]);
  const threadRef = useRef<HTMLDivElement>(null);
  const {
    window: turnWindow,
    reveal,
    holdRows,
  } = useConversationTurnWindow(turns, focusedMessageId, threadRef);
  const liveAssistant =
    streamingAssistantMessage !== undefined && streamingAssistantMessage.content.length > 0
      ? streamingAssistantMessage
      : undefined;
  const lastTurnId = turns.at(-1)?.id;
  const latestAssistantId = useMemo(() => latestRegenerableAssistantId(messages), [messages]);
  const cutFacts = useCutFacts(messages);
  return (
    <div
      ref={threadRef}
      className="chatw-thread"
      data-windowed={turnWindow.beforeCount > 0 || turnWindow.afterCount > 0 ? "true" : "false"}
    >
      {turns.length > CHAT_CONTEXT_COMPACTION_BOUNDARY_TURNS ? (
        <output
          className={styles.contextWindowNotice}
          aria-label={optionalT("chat.contextWindow.label")}
          style={NATIVE_BLOCK_STYLE}
        >
          {optionalT("chat.contextWindow.notice", { count: turns.length })}
        </output>
      ) : null}
      {turnWindow.beforeCount > 0 ? (
        <HiddenTurns position="before" count={turnWindow.beforeCount} onReach={reveal} />
      ) : null}
      {turnWindow.beforeCount === 0 && loadEarlierMessages !== undefined ? (
        <EarlierMessages key={activeChat?.id} load={loadEarlierMessages} beforeInsert={holdRows} />
      ) : null}
      {turnWindow.turns.map((turn) => {
        const userMessage = turn.user;
        const isLastTurn = turn.id === lastTurnId;
        const closing = closingAnswerIndex(turn.responses);
        return (
          <div className="chat-turn" key={turn.id} style={CHAT_TURN_CONTENT_VISIBILITY_STYLE}>
            <div
              className="chat-turn-cell chat-turn-prompt"
              data-chat-question-id={userMessage?.id}
              ref={
                userMessage !== null && registerQuestionAnchor !== undefined
                  ? (node) => registerQuestionAnchor(userMessage.id, node)
                  : undefined
              }
            >
              {userMessage !== null ? (
                <ChatBubble
                  message={userMessage}
                  waitingForDecision={isLastTurn && sendStatus === "awaiting-decision"}
                  onOpenRunResult={onOpenRunResult}
                  repositoryRoots={repositoryRoots}
                  openRepositoryReference={openRepositoryReference}
                  previewWindows={previewWindows}
                  windowId={windowId}
                  layout="turn"
                />
              ) : null}
              {cancelledQuestionAction(userMessage, isLastTurn, retryEditor)}
            </div>
            <div className="chat-turn-cell chat-turn-answer">
              {turn.responses.map((response, index) => (
                <ChatBubble
                  key={response.id}
                  message={response}
                  onOpenRunResult={onOpenRunResult}
                  repositoryRoots={repositoryRoots}
                  openRepositoryReference={openRepositoryReference}
                  previewWindows={previewWindows}
                  windowId={windowId}
                  layout="turn"
                  {...turnClosingProps(userMessage, index === closing, response)}
                  {...unfinishedAnswerProps(cutFacts.get(response.id), {
                    closing: index === closing,
                    latest: isLastTurn && !sending,
                  })}
                  onRegenerate={onRegenerate}
                  onCancelRegenerate={onCancelRegenerate}
                  showRegenerate={showRegenerateControls && latestAssistantId === response.id}
                  usesImages={chatQuestionHasImages(userMessage)}
                  regenerating={regeneratingMessageId === response.id}
                  streaming={
                    liveAssistant === undefined &&
                    sendStatus === "streaming" &&
                    response.role === "assistant" &&
                    isLastTurn &&
                    index === turn.responses.length - 1
                  }
                />
              ))}
              {liveAssistant !== undefined && isLastTurn ? (
                <ChatBubble
                  key={liveAssistant.id}
                  message={liveAssistant}
                  provisional
                  onOpenRunResult={onOpenRunResult}
                  repositoryRoots={repositoryRoots}
                  openRepositoryReference={openRepositoryReference}
                  previewWindows={previewWindows}
                  windowId={windowId}
                  layout="turn"
                  streaming={sendStatus === "streaming"}
                />
              ) : null}
            </div>
          </div>
        );
      })}
      {turnWindow.afterCount > 0 ? (
        <HiddenTurns position="after" count={turnWindow.afterCount} onReach={reveal} />
      ) : null}
      {liveAssistant !== undefined && turns.length === 0 ? (
        <div className="chat-turn" key={liveAssistant.id}>
          <div className="chat-turn-cell chat-turn-prompt" />
          <div className="chat-turn-cell chat-turn-answer">
            <ChatBubble
              message={liveAssistant}
              provisional
              onOpenRunResult={onOpenRunResult}
              repositoryRoots={repositoryRoots}
              openRepositoryReference={openRepositoryReference}
              previewWindows={previewWindows}
              windowId={windowId}
              layout="turn"
              streaming={sendStatus === "streaming"}
            />
          </div>
        </div>
      ) : null}
      <ChatPendingTurn
        sending={sending}
        sendStatus={sendStatus}
        activeChat={activeChat}
        messages={messages}
        streamingAssistantMessage={streamingAssistantMessage}
        onCancelGrounded={onCancelGrounded}
      />
    </div>
  );
}

interface ChatPendingTurnProps {
  readonly sending: boolean;
  readonly sendStatus: SendStatus;
  readonly activeChat: Chat | undefined;
  readonly messages: readonly ChatMessage[];
  readonly streamingAssistantMessage: ChatMessage | undefined;
  readonly onCancelGrounded: () => void;
}

// The live turn's own rows: the typing row with its calm wait notices; the turn's speed goes to the
// composer's gauge (owner decisions 2026-12-12, 2026-12-18). Its once-a-second clock re-renders only
// these rows, never the conversation above them.
function ChatPendingTurn({
  sending,
  sendStatus,
  activeChat,
  messages,
  streamingAssistantMessage,
  onCancelGrounded,
}: ChatPendingTurnProps): ReactNode {
  const session = useChatSessionContext();
  const modelServiceRetrying = session.modelServiceRetrying === true;
  const chatKey = `${activeChat?.id ?? "new"}:${String(messages.length)}`;
  const progress = useChatModelProgress({
    live: sending,
    measuring: sendStatus === "contacting" || sendStatus === "streaming",
    chatKey,
    messages,
    streamingAssistantMessage,
    progress: session.modelProgress,
  });
  const { modelSpeed, toolWait, runningTool } = progress;
  // The turn's speed shows on the composer's gauge (owner decision 2026-12-18). While the service
  // is retried, the failed attempt's output is no speed: the gauge rests and the row says why.
  useReportModelSpeed(chatKey, modelSpeed, { resting: modelServiceRetrying });
  const tool =
    runningTool === undefined ? null : <ToolWaitNotice view={toolWait} tool={runningTool} />;
  if (sendStatus === "streaming")
    return tool === null ? null : (
      <div className="chat-turn chat-turn-pending">
        <div className="chat-turn-cell chat-turn-prompt" />
        <div className={`chat-turn-cell chat-turn-answer ${styles.cmpModelSpeedRow}`}>
          <WaitStatusRegion>{tool}</WaitStatusRegion>
        </div>
      </div>
    );
  if (!sending) return null;
  return (
    <ChatTypingRow
      typing={sendStatus !== "awaiting-decision"}
      notice={
        tool ?? (
          <ChatModelProgressNotice
            view={modelSpeed}
            retrying={modelServiceRetrying}
            searchingAgain={session.searchingAgain}
          />
        )
      }
      onCancelGrounded={hasGroundingScope(activeChat) ? onCancelGrounded : undefined}
    />
  );
}

// The calm wait sentences appear seconds after the row: a polite status region that is already in
// the page when they do, so a screen reader announces them (their per-second clock is hidden).
function WaitStatusRegion({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <span className="chatw-wait-status" role="status" aria-live="polite">
      {children}
    </span>
  );
}

function ChatTypingRow({
  typing,
  notice,
  onCancelGrounded,
}: {
  readonly typing: boolean;
  readonly notice: ReactNode;
  readonly onCancelGrounded: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className="chat-turn chat-turn-pending">
      <div className="chat-turn-cell chat-turn-prompt" />
      <div className="chat-turn-cell chat-turn-answer">
        <div className="chatw-typing-row">
          {typing ? <TypingBubble /> : null}
          <WaitStatusRegion>{notice}</WaitStatusRegion>
          {onCancelGrounded === undefined ? null : (
            <button
              type="button"
              className="grounded-cancel-btn"
              aria-label={t("chat.grounded.cancel")}
              onClick={onCancelGrounded}
            >
              {t("common.cancel")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ConversationQuestionMapItem {
  readonly id: string;
  /** Absent while earlier messages are not loaded: a count from the loaded ones would be wrong. */
  readonly index?: number | undefined;
  readonly preview: string;
  readonly time: string;
}

function questionMapLabel(
  { index, preview, time }: ConversationQuestionMapItem,
  t: I18nTranslate,
): string {
  return index === undefined
    ? t("chat.questionMap.jumpUnnumbered", { preview, time })
    : t("chat.questionMap.jump", { index, preview, time });
}

function setQuestionMapButtonWave(button: HTMLButtonElement, wave: number, peak: boolean): void {
  const clamped = Math.max(0, Math.min(1, wave));
  button.style.setProperty("--wave-width", `${(8 + clamped * 16).toFixed(1)}px`);
  button.dataset.peak = peak ? "true" : "false";
}

// Exported for the GEN-PERF-CHAT-012 two-phase read/write regression test.
function ConversationQuestionMapImpl({
  items,
  onJump,
}: {
  readonly items: readonly ConversationQuestionMapItem[];
  readonly onJump: (messageId: string) => void;
}): ReactNode {
  const t = useTranslate();
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  // GEN-PERF-CHAT-012 — last pointer Y and a single pending frame handle, so a burst of pointermove
  // events collapses to one rAF (last-event-wins) instead of one layout pass per event.
  const pendingWaveYRef = useRef<number | null>(null);
  const waveFrameRef = useRef<number | null>(null);

  // Applies the wave to every button in TWO phases: read ALL rects first, THEN write ALL
  // --wave-width values. Interleaving reads and writes (the pre-fix loop) forced a synchronous
  // reflow on every iteration because --wave-width drives a transitioned width; batching the reads
  // ahead of the writes collapses that to one read pass + one write pass.
  const applyWave = useCallback((clientY: number): void => {
    const buttons = Array.from(buttonRefs.current.values());
    if (buttons.length === 0) return;
    const sigmaPx = 23;
    // Phase 1 — read all geometry.
    let nearestIndex = -1;
    let nearestDistance = Number.POSITIVE_INFINITY;
    const waves = buttons.map((button, index) => {
      const rect = button.getBoundingClientRect();
      const centerY = rect.top + rect.height / 2;
      const distance = Math.abs(clientY - centerY);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestIndex = index;
      }
      return Math.exp(-(distance * distance) / (2 * sigmaPx * sigmaPx));
    });
    // Phase 2 — write all custom properties (no reads in between).
    buttons.forEach((button, index) => {
      const isPeak = index === nearestIndex;
      setQuestionMapButtonWave(button, isPeak ? 1 : (waves[index] ?? 0), isPeak);
    });
  }, []);

  const setWaveFromPointer = useCallback(
    (clientY: number): void => {
      pendingWaveYRef.current = clientY;
      if (typeof requestAnimationFrame !== "function") {
        applyWave(clientY);
        return;
      }
      if (waveFrameRef.current !== null) return;
      waveFrameRef.current = requestAnimationFrame(() => {
        waveFrameRef.current = null;
        const y = pendingWaveYRef.current;
        if (y !== null) applyWave(y);
      });
    },
    [applyWave],
  );

  const resetWave = useCallback((): void => {
    // Cancel any pending wave frame so a stale pointer position does not fight the reset.
    if (waveFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(waveFrameRef.current);
    }
    waveFrameRef.current = null;
    pendingWaveYRef.current = null;
    for (const button of buttonRefs.current.values()) {
      setQuestionMapButtonWave(button, 0, false);
    }
  }, []);
  const registerButton = useCallback((messageId: string, node: HTMLButtonElement | null): void => {
    if (node === null) {
      buttonRefs.current.delete(messageId);
      return;
    }
    buttonRefs.current.set(messageId, node);
  }, []);
  if (items.length < 2) return null;

  return (
    <nav
      className="chat-question-map"
      aria-label={t("chat.questionMap.label")}
      onPointerMove={(event) => setWaveFromPointer(event.clientY)}
      onPointerLeave={resetWave}
    >
      <ol className="chat-question-map-list">
        {items.map((item) => (
          <li key={item.id} className="chat-question-map-item">
            <button
              ref={(node) => registerButton(item.id, node)}
              type="button"
              className="chat-question-map-button"
              data-peak="false"
              style={
                {
                  "--wave-width": "8px",
                } as CSSProperties
              }
              aria-label={questionMapLabel(item, t)}
              onFocus={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setWaveFromPointer(rect.top + rect.height / 2);
              }}
              onBlur={resetWave}
              onClick={() => onJump(item.id)}
            >
              <span className="chat-question-map-mark" aria-hidden="true" />
              <span className="chat-question-map-card" aria-hidden="true">
                <span className="chat-question-map-card-title">{item.preview}</span>{" "}
                <span className="chat-question-map-card-time">{item.time}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}

// GEN-PERF-CHAT-014 — items are useMemo'd off the settled transcript and onJump is a
// stable callback, so the question map skips every per-frame stream-flush re-render.
export const ConversationQuestionMap = memo(ConversationQuestionMapImpl);

// Issue #1580 — memoized so a chat-window re-render that does not change the
// transcript inputs (e.g. a resize, or unrelated composer state) skips reconciling
// the whole thread; combined with the per-bubble memo above, a new message renders
// just the new bubble.
const ConversationThread = memo(ConversationThreadImpl);

const REPOSITORY_FILE_SEARCH_LIMIT = 24;

interface ComposerRepositoryReference {
  readonly id: string;
  readonly root: string;
  readonly path: string;
  readonly name: string;
  readonly directory: string;
  readonly verified: boolean;
  readonly source: "picker" | "draft";
}

function effectiveConnectedScopes(chat: Chat): readonly ChatConnectedScope[] {
  if (chat.connectedScopes !== undefined) return chat.connectedScopes;
  return chat.connectedScope !== undefined ? [chat.connectedScope] : [];
}

// Retained as a compatibility export for callers; labels have one shared implementation.
export { repositoryRootLabel as rootDisplayName } from "./repositoryReferences";

function connectedRepositoryRoots(chat: Chat | undefined): readonly RepositoryReferenceRoot[] {
  if (chat === undefined) return [];
  return repositoryReferenceRootsForScopes(effectiveConnectedScopes(chat), chat.projectPath);
}

function repositoryReferencesForChat(args: {
  readonly chat: Chat | undefined;
  readonly linkedRoot: string | null;
  readonly linkedRoots: readonly string[];
}): readonly RepositoryReferenceRoot[] {
  const connected = connectedRepositoryRoots(args.chat);
  const connectedPaths = new Set(connected.map(({ root }) => root));
  const fallbackLinked = args.linkedRoot === null ? [] : [args.linkedRoot];
  const linked = args.linkedRoots.length > 0 ? args.linkedRoots : fallbackLinked;
  const fallback = repositoryReferenceRoots(
    omitAncestorRepositoryRoots([...connectedPaths, ...linked]),
  );
  // Connected source identities remain authoritative even when a descendant is also connected.
  return [...connected, ...fallback.filter(({ root }) => !connectedPaths.has(root))];
}

function repositoryReferenceFromResult(
  result: FilesSearchResult,
  source: ComposerRepositoryReference["source"] = "picker",
): ComposerRepositoryReference {
  return {
    id: repositoryReferenceId(result.root, result.path),
    root: result.root,
    path: result.path,
    name: result.name,
    directory: result.directory,
    verified: true,
    source,
  };
}

function syntheticRepositoryReferenceFromPath(
  path: string,
  selectedRoot: string,
  roots: readonly RepositoryReferenceRoot[],
): ComposerRepositoryReference | null {
  const normalized = normalizedRepositoryPath(path);
  if (normalized.length === 0 || normalized.includes("..")) return null;
  const root = selectedRoot.length > 0 ? selectedRoot : (roots[0]?.root ?? "");
  if (root.length === 0) return null;
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  const name = segments.at(-1) ?? normalized;
  const directory = segments.length > 1 ? segments.slice(0, -1).join("/") : "";
  return {
    id: repositoryReferenceId(root, normalized),
    root,
    path: normalized,
    name,
    directory,
    verified: false,
    source: "draft",
  };
}

function mergeComposerRepositoryReference(
  current: readonly ComposerRepositoryReference[],
  reference: ComposerRepositoryReference,
): readonly ComposerRepositoryReference[] {
  if (current.some((item) => item.id === reference.id)) return current;
  return [...current, reference];
}

function synchronizeComposerRepositoryReferences(args: {
  readonly current: readonly ComposerRepositoryReference[];
  readonly draft: string;
  readonly selectedRoot: string;
  readonly roots: readonly RepositoryReferenceRoot[];
  readonly searchResults: readonly FilesSearchResult[];
}): readonly ComposerRepositoryReference[] {
  return repositoryReferenceMentionPaths(args.draft)
    .map((path) => {
      const existing = args.current.find((reference) => reference.path === path);
      if (existing?.verified === true) return existing;
      const searchResult = args.searchResults.find((result) => result.path === path);
      if (searchResult !== undefined) return repositoryReferenceFromResult(searchResult, "draft");
      return existing ?? syntheticRepositoryReferenceFromPath(path, args.selectedRoot, args.roots);
    })
    .filter((reference): reference is ComposerRepositoryReference => reference !== null);
}

interface RepositoryMentionRange {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

function repositoryMentionAtCursor(value: string, cursor: number): RepositoryMentionRange | null {
  const boundedCursor = Math.max(0, Math.min(cursor, value.length));
  const prefix = value.slice(0, boundedCursor);
  const atIndex = prefix.lastIndexOf("@");
  if (atIndex < 0) return null;
  const before = atIndex === 0 ? "" : (prefix[atIndex - 1] ?? "");
  if (before.length > 0 && !/\s|[([{]/u.test(before)) return null;
  const query = prefix.slice(atIndex + 1);
  if (query.includes("@") || /\s/u.test(query)) return null;
  return { start: atIndex, end: boundedCursor, query };
}

function replaceRepositoryMention(
  draft: string,
  mention: RepositoryMentionRange,
  path: string,
): { readonly value: string; readonly cursor: number } {
  const reference = `@${path}`;
  const prefix = draft.slice(0, mention.start);
  const suffix = draft.slice(mention.end);
  const needsSpace = suffix.length === 0 || !/^[\s.,;:!?)}\]]/u.test(suffix);
  const inserted = needsSpace ? `${reference} ` : reference;
  return {
    value: `${prefix}${inserted}${suffix}`,
    cursor: prefix.length + inserted.length,
  };
}

function resultDirectoryLabel(result: FilesSearchResult, t: I18nTranslate): string {
  return result.directory.length === 0 ? t("chat.repository.root") : result.directory;
}

function fileRoleLabel(role: FilesSearchResult["fileRole"] | undefined, t: I18nTranslate): string {
  switch (role) {
    case "source":
      return t("chat.repository.role.source");
    case "test":
      return t("chat.repository.role.test");
    case "config":
      return t("chat.repository.role.config");
    case "docs":
      return t("chat.repository.role.docs");
    case "generated":
      return t("chat.repository.role.generated");
    case "asset":
      return t("chat.repository.role.asset");
    case "other":
    case undefined:
      return t("chat.repository.role.file");
  }
}

function fileRoleClassName(role: FilesSearchResult["fileRole"] | undefined): string {
  return `repo-focus-badge repo-focus-badge-${role ?? "other"}`;
}

function fileSearchResultClassName(result: FilesSearchResult): string {
  const secondary = result.fileRole === "generated" || result.fileRole === "asset";
  return `repo-focus-result${secondary ? " repo-focus-result-secondary" : ""}`;
}

function matchQualityLabel(
  quality: FilesSearchResult["matchQuality"] | undefined,
  t: I18nTranslate,
): string {
  switch (quality) {
    case "exact":
      return t("chat.repository.match.exact");
    case "strong":
      return t("chat.repository.match.strong");
    case "path":
      return t("chat.repository.match.path");
    case "weak":
    case undefined:
      return t("chat.repository.match.weak");
  }
}

function nestedRootSuffixLabel(result: FilesSearchResult, t: I18nTranslate): string {
  return result.rootKind === "nested-git-root" ? `; ${t("chat.repository.nestedRoot")}` : "";
}

function formatRepositoryFocusError(error: unknown, t: I18nTranslate): string {
  if (error instanceof Error && error.message === "EMPTY_REPOSITORY_FILE_SELECTION") {
    return t("chat.repository.selectFirst");
  }
  if (error instanceof Error && error.message === "REPOSITORY_FILE_SCOPE_LIMIT") {
    return t("chat.repository.limit", { count: MAX_REPOSITORY_FOCUS_PATHS });
  }
  return formatUserError(error, t("chat.repository.error.reference"));
}

function isAbortError(error: unknown): boolean {
  return (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    error.name === "AbortError"
  );
}

interface RepositoryFileSearchState {
  readonly results: readonly FilesSearchResult[];
  readonly searching: boolean;
  readonly message: string;
  readonly error: string | null;
}

function useRepositoryFileSearch(
  open: boolean,
  selectedRoot: string,
  query: string,
): RepositoryFileSearchState {
  const t = useTranslate();
  const idleMessage = t("chat.repository.searchIdle");
  const [results, setResults] = useState<readonly FilesSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [message, setMessage] = useState(idleMessage);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setSearching(false);
      setResults([]);
      setMessage(idleMessage);
      setError(null);
      return undefined;
    }
    const trimmed = query.trim();
    if (selectedRoot.length === 0 || trimmed.length === 0) {
      setSearching(false);
      setResults([]);
      setMessage(idleMessage);
      setError(null);
      return undefined;
    }

    const controller = new AbortController();
    let cancelled = false;
    setSearching(true);
    setError(null);
    setMessage(t("chat.repository.searching"));
    const searchTimer = window.setTimeout(() => {
      void fetchFilesSearch(selectedRoot, trimmed, REPOSITORY_FILE_SEARCH_LIMIT, {
        signal: controller.signal,
      })
        .then((response) => {
          if (cancelled) return;
          setResults(response.results);
          if (response.results.length === 0) {
            setMessage(t("chat.repository.noMatches"));
          } else {
            const count = response.results.length;
            setMessage(
              response.truncated
                ? t("chat.repository.foundTruncated", { count })
                : t("chat.repository.found", { count }),
            );
          }
        })
        .catch((error: unknown) => {
          if (cancelled || isAbortError(error)) return;
          setResults([]);
          setError(formatRepositoryFocusError(error, t));
          setMessage(t("chat.repository.searchFailed"));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(searchTimer);
      controller.abort();
    };
  }, [idleMessage, open, query, selectedRoot, t]);

  return { results, searching, message, error };
}

interface RepositoryFilePickerPanelProps {
  readonly roots: readonly RepositoryReferenceRoot[];
  readonly selectedRoot: string;
  readonly onRootChange: (root: string) => void;
  readonly search: RepositoryFileSearchState;
  readonly pickingPath: string | null;
  readonly highlightedIndex: number;
  readonly pickError: string | null;
  readonly onPick: (result: FilesSearchResult) => void;
  readonly onClose: () => void;
}

function RepositoryFilePickerPanel({
  roots,
  selectedRoot,
  onRootChange,
  search,
  pickingPath,
  highlightedIndex,
  pickError,
  onPick,
  onClose,
}: RepositoryFilePickerPanelProps): ReactNode {
  const t = useTranslate();
  const activeRoot = roots.find((root) => root.root === selectedRoot) ?? roots[0];
  const displayedError = pickError ?? search.error;
  const resultsRef = useRef<HTMLUListElement | null>(null);
  const stopPickerPointer = (event: SyntheticEvent): void => {
    event.stopPropagation();
  };
  const pickFromPointer = (event: PointerEvent<HTMLButtonElement>, result: FilesSearchResult) => {
    if (event.button !== 0 || pickingPath !== null) return;
    event.preventDefault();
    event.stopPropagation();
    onPick(result);
  };
  // Keep the highlighted option visible as ArrowUp/ArrowDown move the selection.
  // Focus stays on the textarea (combobox), so we scroll the option manually.
  useEffect(() => {
    const list = resultsRef.current;
    if (list === null) return;
    const option = list.querySelector<HTMLElement>('[data-highlighted="true"]');
    option?.scrollIntoView({ block: "nearest" });
  }, [highlightedIndex, search.results]);
  return (
    // A combobox popup is not a modal dialog; keep it a plain container. It must
    // still be a pointer boundary inside draggable workspace windows, and the
    // selection controls below remain semantic buttons.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className="repo-focus-popover"
      onPointerDown={stopPickerPointer}
      onMouseDown={stopPickerPointer}
    >
      <div className="repo-focus-head">
        <div>
          <span className="repo-focus-title">{t("chat.repository.title")}</span>
          <span className="repo-focus-subtitle">
            {activeRoot?.label ?? t("chat.repository.connectedSource")}
          </span>
        </div>
        <button
          type="button"
          className="repo-focus-close"
          aria-label={t("chat.repository.closePicker")}
          onClick={onClose}
        >
          <CloseIcon size={13} />
        </button>
      </div>
      {roots.length > 1 ? (
        <KeikoSelect
          triggerClassName="repo-focus-source-select"
          value={selectedRoot}
          ariaLabel={t("chat.repository.source")}
          menuTitle={t("chat.repository.connectedRepositories")}
          menuClassName="repo-focus-source-menu"
          menuMinWidth={240}
          sections={[
            {
              options: roots.map((root) => ({
                value: root.root,
                label: root.label,
              })),
            },
          ]}
          onValueChange={onRootChange}
        />
      ) : null}
      <div className="repo-focus-message" role={displayedError === null ? "status" : "alert"}>
        {displayedError ?? (search.searching ? t("chat.repository.searching") : search.message)}
      </div>
      {search.results.length > 0 ? (
        <ul
          className="repo-focus-results"
          id={REPO_FILE_PICKER_RESULTS_ID}
          aria-label={t("chat.repository.results")}
          ref={resultsRef}
          style={NATIVE_LIST_STYLE}
        >
          {search.results.map((result, index) => (
            <li key={`${result.root}:${result.path}`} style={REPOSITORY_RESULT_ITEM_STYLE}>
              <button
                type="button"
                className={fileSearchResultClassName(result)}
                data-highlighted={index === highlightedIndex ? "true" : "false"}
                aria-label={t("chat.repository.reference", { path: result.path })}
                disabled={pickingPath !== null}
                style={REPOSITORY_RESULT_BUTTON_STYLE}
                onPointerDown={(event) => pickFromPointer(event, result)}
                onClick={(event) => {
                  event.stopPropagation();
                  if (event.detail === 0 && pickingPath === null) onPick(result);
                }}
              >
                <span className="repo-focus-result-main">
                  <span className="repo-focus-result-name">
                    <FileTypeIcon name={result.path} size={14} inline />
                    {result.name}
                  </span>
                  <span className="repo-focus-result-badges" aria-hidden="true">
                    <span className={fileRoleClassName(result.fileRole)}>
                      {fileRoleLabel(result.fileRole, t)}
                    </span>
                    {result.rootKind === "nested-git-root" ? (
                      <span className="repo-focus-badge repo-focus-badge-root">
                        {t("chat.repository.nestedRepo")}
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="repo-focus-result-path">{resultDirectoryLabel(result, t)}</span>
                <span className="sr-only">
                  {`${fileRoleLabel(result.fileRole, t)}; ${matchQualityLabel(result.matchQuality, t)}${nestedRootSuffixLabel(result, t)}.`}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

interface RepositoryReferenceStripProps {
  readonly references: readonly ComposerRepositoryReference[];
  readonly onRemove: (id: string) => void;
}

// #2721 — the strip is a real list, so it is a <ul>/<li> rather than a <div> pair carrying
// role="list"/role="listitem". NATIVE_LIST_KEEP_PADDING_STYLE drops the marker and the block
// margin but leaves the padding alone, so the strip's own `padding: 4px 2px` still applies.
function RepositoryReferenceStrip({
  references,
  onRemove,
}: RepositoryReferenceStripProps): ReactNode {
  const t = useTranslate();
  if (references.length === 0) return null;
  return (
    <ul
      className="repo-token-strip"
      style={NATIVE_LIST_KEEP_PADDING_STYLE}
      aria-label={t("chat.repository.references")}
    >
      {references.map((reference) => (
        <li
          key={reference.id}
          className={`repo-token${reference.verified ? "" : " repo-token-unverified"}`}
          title={
            reference.verified
              ? `${reference.path} - ${reference.root}`
              : `${t("chat.repository.notVerified")} - ${reference.path} - ${reference.root}`
          }
        >
          <span className="repo-token-icon" aria-hidden="true">
            <FileTypeIcon name={reference.name} />
          </span>
          <span className="repo-token-main">
            <span className="repo-token-name">
              {t("scope.pill.file", { name: reference.name })}
            </span>
            <span className="repo-token-path">
              {reference.directory.length === 0
                ? repositoryRootLabel(reference.root)
                : reference.directory}
            </span>
          </span>
          {reference.verified ? null : (
            <span className="repo-token-status" aria-label={t("chat.repository.notVerified")}>
              {t("chat.repository.unverified")}
            </span>
          )}
          <button
            type="button"
            className="repo-token-remove"
            aria-label={t("chat.repository.removeReference", { path: reference.path })}
            onClick={() => onRemove(reference.id)}
          >
            <CloseIcon size={12} />
          </button>
        </li>
      ))}
    </ul>
  );
}

interface ComposerBarProps {
  readonly session: ChatSessionApi;
  readonly ready: boolean;
  readonly selectedModelCapability: ModelCapability | undefined;
  readonly onAttachFiles: (files: readonly File[]) => void;
  // Issue #495 — capability-gated dictation. The mic affordance renders only when
  // `voiceDictationVisible` is true (STT advertised + browser can capture). `dictation` is the
  // composer-local state machine and `micButtonRef` lets the preview return focus to the button.
  readonly voiceDictationVisible: boolean;
  readonly dictation: DictationController;
  readonly micButtonRef: Ref<HTMLButtonElement>;
  // Issue #501 — capability-gated assistant speech output. The mute toggle renders only when the
  // deployment advertises speech output; a no-voice / STT-only deployment shows nothing (AC1).
  readonly voiceSpeechOutputVisible: boolean;
  readonly voiceMuted: boolean;
  readonly onToggleVoiceMute: () => void;
  readonly playbackButtonRef: Ref<HTMLButtonElement>;
  // Issue #1559/#1560 — capability-gated voice dialogue switch. Rendered only when
  // `voiceDialogAvailable` is true (speech capture + speech output + at least one persona).
  // `voiceDialogActive` drives aria-checked.
  readonly voiceDialogAvailable: boolean;
  readonly voiceDialogActive: boolean;
  readonly onToggleVoiceDialog: () => void;
  readonly voiceDialogButtonRef: Ref<HTMLButtonElement>;
  // #4371 — the composer's own handling of the running answer: a send refused while it runs, and
  // where focus goes when the stop control that held it disappears.
  readonly onSendRefusedWhileRunning?: () => void;
  /** Present while an added file is still being read. */
  readonly onSendRefusedWhileReading?: (() => void) | undefined;
  readonly onStopFocusReleased?: () => void;
}

interface VoiceDialogComposerControlsProps {
  readonly voiceMuted: boolean;
  readonly onToggleVoiceMute: () => void;
  readonly playbackButtonRef: Ref<HTMLButtonElement>;
  readonly voiceDialogActive: boolean;
  readonly onToggleVoiceDialog: () => void;
  readonly voiceDialogButtonRef: Ref<HTMLButtonElement>;
  // Issue #2894 (KEIKO-0217) — the barge-in affordance. `onInterrupt` is defined only once a
  // dialogue session is connected. The button then stays focusable between answers.
  readonly canInterrupt: boolean;
  readonly onInterrupt: (() => void) | undefined;
  readonly compact: boolean | undefined;
  readonly micMuteAvailable?: boolean | undefined;
  readonly onFinishSpeaking?: (() => void) | undefined;
}

interface ComposerContextControlsProps {
  readonly session: ChatSessionApi;
  readonly selectedModelCapability: ModelCapability | undefined;
  readonly onAttachFiles: (files: readonly File[]) => void;
}

interface VoiceDialogMicMuteButtonProps {
  readonly muted: boolean;
  readonly onToggle: () => void;
  readonly buttonRef: Ref<HTMLButtonElement> | undefined;
  readonly compact: boolean | undefined;
}

function VoiceDialogMicMuteButton({
  muted,
  onToggle,
  buttonRef,
  compact = false,
}: VoiceDialogMicMuteButtonProps): ReactNode {
  const tUi = useTranslate();
  const hintId = useId();
  const label = tUi(muted ? "voiceDialog.status.unmute" : "voiceDialog.status.mute");
  return (
    <button
      type="button"
      ref={buttonRef}
      className={`cmp-icon cmp-voice cmp-voice-dialog-mute ui-tip${compact ? " cmp-mode-compact" : ""}`}
      data-muted={muted ? "true" : "false"}
      data-tip={label}
      aria-label={label}
      aria-pressed={muted}
      aria-describedby={hintId}
      onClick={onToggle}
    >
      <span className="cmp-voice-dialog-mic-glyph" aria-hidden="true">
        <MicIcon size={16} />
        {muted ? <span className="cmp-voice-dialog-mic-slash" /> : null}
      </span>
      <span id={hintId} className="sr-only">
        {tUi("chatWindow.ui.whenMutedKeikoCannotHear")}
      </span>
    </button>
  );
}

/** An unfinished catalog read is unknown, not proof that no model is configured. */
function composerModelStatus(
  session: Pick<ChatSessionApi, "loading" | "noEligibleModels" | "modelCatalogStatus">,
  t: I18nTranslate,
): string | undefined {
  if (session.loading || session.modelCatalogStatus === "loading") return t("chat.model.loading");
  if (session.modelCatalogStatus === "failed") return t("chat.model.unavailable");
  return session.noEligibleModels ? t("chat.model.noEligible") : undefined;
}

// Extracted from ComposerContextControls (SonarCloud S3358) — the model-select option list: a
// single disabled placeholder option while loading or with no eligible models, else the real list.
function composerModelOptions(
  status: string | undefined,
  models: readonly ModelCapability[],
): readonly { readonly value: string; readonly label: string; readonly disabled?: boolean }[] {
  if (status !== undefined) return [{ value: "", label: status, disabled: true }];
  return modelList(models).map((model) => ({ value: model.id, label: model.id }));
}

function composerModelSearch(
  models: readonly ModelCapability[],
  t: I18nTranslate,
): string | undefined {
  return models.length >= 10 ? t("chat.model.search") : undefined;
}

function refreshComposerModels(status: ChatSessionApi["modelCatalogStatus"]): void {
  if (status !== "loading") requestGatewayModelCatalogRefresh({ check: true });
}

function composerModelCatalogReady(status: ChatSessionApi["modelCatalogStatus"]): boolean {
  return status === undefined || status === "ready";
}

// The chip shortens the name or shows only its icon, so its accessible name and tip always carry the
// selected model (#4883), as the Coding Workbench chip does.
function composerModelNaming(
  status: string | undefined,
  selected: string | undefined,
  t: I18nTranslate,
): { readonly modelName: string; readonly modelTip: string | undefined } {
  const menu = t("chat.model.menuTitle");
  if (status !== undefined) return { modelName: menu, modelTip: status };
  if (selected === undefined) return { modelName: menu, modelTip: t("chat.model.change") };
  const named = t("chat.model.selected", { model: selected });
  return { modelName: named, modelTip: named };
}

function composerModelValue(status: string | undefined, selected: string | undefined): string {
  return status === undefined ? (selected ?? "") : "";
}

function ChatSkillControl({ session }: { readonly session: ChatSessionApi }): ReactNode {
  return (
    <MarkdownSkillControl
      key={session.activeChat?.id}
      skill={session.markdownSkill}
      modelId={session.selectedModel}
      disabled={session.sending || session.regeneratingMessageId !== undefined}
    />
  );
}

function ComposerContextControls({
  session,
  selectedModelCapability,
  onAttachFiles,
}: ComposerContextControlsProps): ReactNode {
  const t = useTranslate();
  const { models, selectedModel, setSelectedModel, noEligibleModels, loading } = session;
  const status = composerModelStatus(session, t);
  const selectDescribedBy = noEligibleModels ? NO_MODEL_ALERT_ID : undefined;
  const selectValue = composerModelValue(status, selectedModel);
  const { iconOnly, inMenu } = useModelPlace(
    status ?? selectedModel ?? t("chat.model.menuTitle"),
    t("chat.model.menuTitle"),
  );
  const { modelName, modelTip } = composerModelNaming(status, selectedModel, t);
  const menuPress = useComposerMenuPress(() => {
    reportClientDiagnostic("Keiko kept a press on a moving Chat menu.", {
      composerActivity: "composer-menu-press-kept",
    });
  });

  return (
    <div className={COMPOSER_MODEL_GROUP_CLASS} {...menuPress}>
      <AttachButton model={selectedModelCapability} onFiles={onAttachFiles} />
      {inMenu ? null : (
        <div
          className={`cmp-model mono ${iconOnly ? "cmp-model-compact" : (composerParts.cmpModelChip ?? "")}`}
        >
          <KeikoSelect
            triggerClassName={MODEL_CHIP_SELECT_CLASS}
            value={selectValue}
            ariaLabel={modelName}
            triggerTitle={modelTip}
            ariaDescribedBy={selectDescribedBy}
            disabled={loading}
            placeholder={status ?? t("chat.model.menuTitle")}
            leadingVisual={<CubeIcon size={iconOnly ? 16 : 14} />}
            menuTitle={t("chat.model.menuTitle")}
            menuPlacement="up"
            attached={false}
            menuPopoverMinWidth={300}
            searchPlaceholder={composerModelSearch(models, t)}
            searchEmptyLabel={t("chat.model.searchEmpty")}
            menuClassName="cmp-model-menu"
            menuMinWidth={iconOnly ? 118 : 280}
            mono
            onOpen={() => {
              refreshComposerModels(session.modelCatalogStatus);
            }}
            sections={[
              {
                options: composerModelOptions(status, models),
              },
            ]}
            onValueChange={(next) => {
              if (status !== undefined) return;
              setSelectedModel(next);
            }}
          />
        </div>
      )}
      <ModelSpeedGauge />
      <ChatContextMeterContainer session={session} />
      <ChatSkillControl session={session} />
      <ComposerConnectorsControl session={session} />
    </div>
  );
}

// #4351: a model nobody had checked is checked once when a person picks it. The person sees that it
// is being checked, then nothing when it is ready, or a readable reason when it is not.
function ModelCheckNotice({ model }: { readonly model: ModelCapability | undefined }): ReactNode {
  const t = useTranslate();
  if (model === undefined) return null;
  if (model.conversationCheckPending === true)
    return (
      <ComposerNotice tone="hint">{t("chat.model.checking", { model: model.id })}</ComposerNotice>
    );
  if (model.conversationReady !== false) return null;
  return (
    <ComposerNotice tone="error">{t("chat.model.notReady", { model: model.id })}</ComposerNotice>
  );
}

// A GitHub Pod needs a model that calls tools; the composer says so under the input.
function GitHubModelNotice({ session }: { readonly session: ChatSessionApi }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const chat = session.activeChat;
  if (chat?.githubPodBinding === undefined) return null;
  const model = session.models.find(({ id }) => id === session.selectedModel);
  if (model === undefined) return null;
  if (model.toolCalling === true && isToolCallingVerificationFresh(model.toolCallingVerification))
    return null;
  return (
    <ComposerNotice tone="hint" actionable>
      {t("chat.connectors.githubModelUnavailable")}
    </ComposerNotice>
  );
}

// What the composer's controls have to say stands in one line each under the input, never in the
// control bar, so the bar keeps its single row (the same rule the Coding Workbench follows).
function ComposerControlNotices({
  session,
  selectedModelCapability,
}: {
  readonly session: ChatSessionApi;
  readonly selectedModelCapability: ModelCapability | undefined;
}): ReactNode {
  return (
    <>
      <ModelCheckNotice model={selectedModelCapability} />
      <GitHubModelNotice session={session} />
      <MarkdownSkillNotice skill={session.markdownSkill} />
    </>
  );
}

function ComposerConnectorsControl({ session }: { readonly session: ChatSessionApi }): ReactNode {
  const windows = useConnectorWindows();
  const chat = session.activeChat;
  if (chat === undefined) return null;
  return (
    <ChatConnectorsControl
      key={chat.id}
      chat={chat}
      onChatChanged={session.replaceChat}
      onManageServers={windows?.manageServers}
      onManagePods={windows?.managePods}
    />
  );
}

function VoiceFinishSpeakingButton({ onClick }: { readonly onClick: () => void }): ReactNode {
  const t = useTranslate();
  return (
    <button
      type="button"
      className="cmp-icon ui-tip"
      aria-label={t("chat.voice.batchFinish")}
      data-tip={t("chat.voice.batchFinish")}
      onClick={onClick}
    >
      <ArrowUpIcon size={18} />
    </button>
  );
}

function VoiceDialogComposerControls({
  voiceMuted,
  onToggleVoiceMute,
  playbackButtonRef,
  voiceDialogActive,
  onToggleVoiceDialog,
  voiceDialogButtonRef,
  canInterrupt,
  onInterrupt,
  compact = false,
  micMuteAvailable = true,
  onFinishSpeaking,
}: VoiceDialogComposerControlsProps): ReactNode {
  return (
    <div className="cmp-bar cmp-bar-voice-dialog">
      <div className="cmp-bar-main cmp-bar-main-voice-dialog">
        <VoiceDialogModeSwitch
          active={voiceDialogActive}
          onToggle={onToggleVoiceDialog}
          buttonRef={voiceDialogButtonRef}
          compact={compact}
        />
        {micMuteAvailable ? (
          <VoiceDialogMicMuteButton
            muted={voiceMuted}
            onToggle={onToggleVoiceMute}
            buttonRef={playbackButtonRef}
            compact={compact}
          />
        ) : null}
        {onFinishSpeaking !== undefined ? (
          <VoiceFinishSpeakingButton onClick={onFinishSpeaking} />
        ) : null}
        {onInterrupt !== undefined ? (
          <VoiceDialogInterruptButton
            iconOnly
            canInterrupt={canInterrupt}
            onInterrupt={onInterrupt}
          />
        ) : null}
      </div>
    </div>
  );
}

// Extracted from ComposerBar (SonarCloud S3776) — AC #2's aria-describedby chain as a small
// sequence of checks instead of a 3-deep nested ternary.
function sendDescribedById(
  noEligibleModels: boolean,
  loading: boolean,
  draftEmpty: boolean,
  skillBlocked: boolean,
): string | undefined {
  if (noEligibleModels) return NO_MODEL_ALERT_ID;
  if (loading) return LOADING_STATUS_ID;
  if (skillBlocked) return SKILL_SEND_HINT_ID;
  if (draftEmpty) return SEND_HINT_ID;
  return undefined;
}

// Extracted from ComposerBar (SonarCloud S3776) — the send button's data-tip label, previously a
// 2-deep nested ternary inline in JSX.
function sendButtonTip(noEligibleModels: boolean, loading: boolean, t: I18nTranslate): string {
  if (noEligibleModels) return t("chat.send.noModel");
  if (loading) return t("chat.send.connecting");
  return t("chat.send.label");
}

function cancelComposerSend(event: SyntheticEvent, cancelSend: () => void): void {
  // Cancellation can synchronously turn this same DOM button into a submit button. Prevent the
  // click's default activation before that render so it cannot submit a waiting draft (#4038).
  event.preventDefault();
  cancelSend();
  reportClientDiagnostic("Keiko composer cancellation requested.", {
    composerActivity: "send-cancel-requested",
  });
}

// #4371 — a send attempted while an answer runs (Enter in the composer, or a click on the inert Send)
// is refused with a visible, politely announced reason, and leaves the draft alone. The refusal lasts
// until the answer ends; the evidence is closed and body-free.
function useRunningSendRefusal(sending: boolean): {
  readonly refusals: number;
  readonly refuse: () => void;
} {
  const [refusals, setRefusals] = useState(0);
  const recordedRef = useRef(false);
  useEffect(() => {
    if (sending) return;
    setRefusals(0);
    recordedRef.current = false;
  }, [sending]);
  const refuse = useCallback((): void => {
    setRefusals((count) => count + 1);
    // One record per running turn: a held Enter repeats the key, not the evidence.
    if (recordedRef.current) return;
    recordedRef.current = true;
    reportClientDiagnostic("Keiko composer refused a send while a response runs.", {
      composerActivity: "send-refused-while-running",
    });
  }, []);
  return { refusals: sending ? refusals : 0, refuse };
}

// The stop control while an answer runs. It is its own element, never the Send button re-labelled:
// a Send that turned into Cancel in place let a double click, or a key press on the still focused
// button, cancel the answer the first activation had just started. It looks like what it does — a
// stop square in neutral chrome — and sits beside the inert Send, not in its place.
//
// Focus follows the person: when Send held it as the answer started, Stop takes it, so a keyboard
// user can stop without hunting; when Stop held it as the answer ended (or was stopped), it moves to
// the composer input instead of being lost with the unmounted button.
function ComposerStopButton({
  cancelSend,
  takeFocus,
  onFocusReleased,
}: {
  readonly cancelSend: () => void;
  readonly takeFocus: boolean;
  readonly onFocusReleased: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Only the mount takes focus and only the unmount releases it: the callback and the first
  // decision live in refs, so a re-render while the answer runs never moves focus.
  const takeFocusRef = useRef(takeFocus);
  const releaseRef = useRef(onFocusReleased);
  useLayoutEffect(() => {
    releaseRef.current = onFocusReleased;
  });
  useLayoutEffect(() => {
    const node = buttonRef.current;
    if (takeFocusRef.current) node?.focus();
    return (): void => {
      if (node !== null && document.activeElement === node) releaseRef.current?.();
    };
  }, []);
  return (
    <button
      ref={buttonRef}
      type="button"
      className={styles.cmpStop}
      aria-label={t("chat.send.cancel")}
      data-tip={t("chat.send.cancel")}
      onClick={(event) => cancelComposerSend(event, cancelSend)}
    >
      <StopIcon size={14} />
    </button>
  );
}

// Whether the element it is spread on holds focus right now, readable without a re-render.
function useFocusFlag(): {
  readonly focused: { current: boolean };
  readonly handlers: { readonly onFocus: () => void; readonly onBlur: () => void };
} {
  const focused = useRef(false);
  const handlers = useMemo(
    () => ({
      onFocus: (): void => {
        focused.current = true;
      },
      onBlur: (): void => {
        focused.current = false;
      },
    }),
    [],
  );
  return { focused, handlers };
}

/** A press on a send button that cannot send says why; one that can submits the form. */
function refusedSendClick(
  sending: boolean,
  inert: boolean,
  running: (() => void) | undefined,
  blocked: (() => void) | undefined,
): (() => void) | undefined {
  if (sending) return running;
  return inert ? blocked : undefined;
}

// Extracted from ComposerBar (SonarCloud S3776) — the primary action button. While a response runs
// it stays in place, as the same element, as an inert control (aria-disabled, never a submit) that
// says why it cannot send and records the refusal; the cancel control is the separate
// ComposerStopButton (#4371).
// A blocked send sends nothing; while only the browser connection is missing a click still answers.
// While files are still being read the click says so, as Enter does.
function blockedSendAnswer(
  session: ComposerBarProps["session"],
  draftEmpty: boolean,
  whileReading: (() => void) | undefined,
): (() => void) | undefined {
  const disconnected =
    session.markdownSkill?.connectionRequired === true || gatewayModelsAwaitBrowser() !== undefined;
  return disconnected && !draftEmpty ? session.sayBrowserWait : whileReading;
}

function ComposerSendButton({
  sending,
  cancelSend,
  sendBlocked,
  noEligibleModels,
  loading,
  sendDescribedBy,
  onRefusedWhileRunning,
  onRefusedWhileBlocked,
  onFocusReleased,
}: {
  readonly sending: boolean;
  readonly cancelSend: () => void;
  readonly sendBlocked: boolean;
  readonly noEligibleModels: boolean;
  readonly loading: boolean;
  readonly sendDescribedBy: string | undefined;
  readonly onRefusedWhileRunning: (() => void) | undefined;
  readonly onRefusedWhileBlocked: (() => void) | undefined;
  readonly onFocusReleased: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const focusTracking = useFocusFlag();
  const inert = sendBlocked || sending;
  const runningLabel = t("chat.send.running");
  return (
    <>
      {sending ? (
        <ComposerStopButton
          cancelSend={cancelSend}
          takeFocus={focusTracking.focused.current}
          onFocusReleased={onFocusReleased}
        />
      ) : null}
      <button
        type={inert ? "button" : "submit"}
        className={`cmp-send cmp-tip-end ${COMPOSER_SEND_CLASS}`}
        data-on={!inert}
        data-tip={sending ? runningLabel : sendButtonTip(noEligibleModels, loading, t)}
        aria-disabled={inert}
        aria-describedby={sending ? undefined : sendDescribedBy}
        aria-label={sending ? runningLabel : t("chat.send.label")}
        {...focusTracking.handlers}
        onClick={refusedSendClick(sending, inert, onRefusedWhileRunning, onRefusedWhileBlocked)}
      >
        <ArrowUpIcon size={16} />
      </button>
    </>
  );
}

function skillSendHint(skill: ChatMarkdownSkill | undefined, t: I18nTranslate): string {
  if (skill?.connectionRequired === true) return t("chat.skills.connectionRequired");
  return t(skill?.busy === true ? "chat.skills.loading" : "chat.skills.sendBlocked");
}

function ChatComposerBar({
  session,
  ready,
  selectedModelCapability,
  onAttachFiles,
  voiceDictationVisible,
  dictation,
  micButtonRef,
  voiceSpeechOutputVisible,
  voiceMuted,
  onToggleVoiceMute,
  playbackButtonRef,
  voiceDialogAvailable,
  voiceDialogActive,
  onToggleVoiceDialog,
  voiceDialogButtonRef,
  onSendRefusedWhileRunning,
  onSendRefusedWhileReading,
  onStopFocusReleased,
}: ComposerBarProps): ReactNode {
  const t = useTranslate();
  const { draft, noEligibleModels, loading, sending, cancelSend } = session;
  // AC #1 / AC #4: when no eligible model is configured the send button must be
  // focusable (so screen-reader users discover the error) but must not submit.
  // Use aria-disabled rather than the HTML disabled attribute so focus is retained.
  const sendBlocked = noEligibleModels || !ready;
  const draftEmpty = draft.trim().length === 0;

  // AC #2: aria-describedby chains:
  // - model select → NO_MODEL_ALERT_ID when noEligibleModels
  // - send button  → NO_MODEL_ALERT_ID when noEligibleModels,
  //                  LOADING_STATUS_ID while bootstrapping,
  //                  else SEND_HINT_ID when only the draft is empty
  const sendDescribedBy = sendDescribedById(
    noEligibleModels,
    loading,
    draftEmpty,
    chatSkillBlocksSend(session.markdownSkill),
  );

  return (
    <ComposerBar actions={1 + Number(sending) + Number(voiceDialogAvailable)}>
      {/* Issue #147: real AttachButton replaces the placeholder "Attach (coming soon)" button.
          uiux-fix F040 C207 — tell the button whether ANY configured model can attach, so its
          sr-only hint does not suggest a model switch that cannot succeed. */}
      <ComposerContextControls
        session={session}
        selectedModelCapability={selectedModelCapability}
        onAttachFiles={onAttachFiles}
      />
      <VoiceDictationWaveform controller={dictation} visible={voiceDictationVisible} />
      <div className={COMPOSER_ACTIONS_CLASS}>
        {/* Issue #495 — capability-gated dictation. Rendered only when the deployment advertises
            speech-to-text and the browser can capture audio; a no-voice deployment shows no mic at
            all so the composer stays clean and fully text-capable (AC1). The button is STT dictation
            only and never implies full voice conversation (AC5). */}
        {voiceDictationVisible ? (
          <VoiceDictationButton
            phase={dictation.phase}
            insertionPending={dictationInsertionPending(dictation)}
            onStart={dictation.start}
            onStop={dictation.stop}
            buttonRef={micButtonRef}
          />
        ) : null}
        {/* Issue #1559/#1560 — capability-gated voice dialogue switch. Rendered only when the deployment
            can capture speech, speak answers, and offers a voice persona; otherwise nothing new appears
            and the composer stays clean and fully text-capable (AC3). The switch enters / leaves spoken
            dialogue; the active-session status and controls render in the input stack above the bar. */}
        {voiceDialogAvailable ? (
          <VoiceDialogModeSwitch
            active={voiceDialogActive}
            disabled={!voiceDialogActive && chatSkillBlocksSend(session.markdownSkill)}
            onToggle={onToggleVoiceDialog}
            buttonRef={voiceDialogButtonRef}
          />
        ) : null}
        {/* Issue #501 — capability-gated assistant speech-output mute toggle. Rendered only when the
            deployment advertises speech output; a no-voice / STT-only deployment shows nothing new, so
            the assistant answers in text with no playback control (AC1). */}
        {voiceSpeechOutputVisible ? (
          <VoicePlaybackMuteButton
            muted={voiceMuted}
            onToggle={onToggleVoiceMute}
            buttonRef={playbackButtonRef}
          />
        ) : null}
        <ComposerSendButton
          sending={sending}
          cancelSend={cancelSend}
          sendBlocked={sendBlocked}
          noEligibleModels={noEligibleModels}
          loading={loading}
          sendDescribedBy={sendDescribedBy}
          onRefusedWhileRunning={onSendRefusedWhileRunning}
          onRefusedWhileBlocked={blockedSendAnswer(session, draftEmpty, onSendRefusedWhileReading)}
          onFocusReleased={onStopFocusReleased}
        />
      </div>
      {sendDescribedBy === SKILL_SEND_HINT_ID ? (
        <span id={SKILL_SEND_HINT_ID} className="sr-only">
          {skillSendHint(session.markdownSkill, t)}
        </span>
      ) : null}
      {/* AC #2: visually-hidden hint for screen readers when send is blocked by empty draft */}
      {sendDescribedBy === SEND_HINT_ID ? (
        <span id={SEND_HINT_ID} className="sr-only">
          {t("chat.send.hint")}
        </span>
      ) : null}
    </ComposerBar>
  );
}

// AC #1: rendered when no conversation-eligible model is configured. Uses
// role="alert" so screen readers announce immediately on mount. Uses gw-error
// CSS class (var(--fg) text) for WCAG AA contrast compliance.
// Stable id enables aria-describedby wiring from disabled controls (AC #2).
// design-system/messages.html#mapping: "Running, waiting, syncing, or stopped by you" → Info while
// the sources update; "Failed — an action could not complete" → Error when they could not.
function ChatSourceTransitionStatus({
  transition,
}: {
  readonly transition: ChatSessionApi["groundingScopeTransition"];
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (transition === undefined) return null;
  const pending = transition === "pending";
  const Mark = pending ? Icons.info : Icons.error;
  return (
    <InlineMessage
      role={pending ? "status" : "alert"}
      compact
      tone={pending ? "info" : "danger"}
      icon={<Mark size={18} />}
      title={t(
        pending
          ? "chat.grounding.sourceUpdatePendingTitle"
          : "chat.grounding.sourceUpdateFailedTitle",
      )}
      body={t(pending ? "chat.grounding.sourceUpdatePending" : "chat.grounding.sourceUpdateFailed")}
    />
  );
}

// #4848: no activated model is a setup step while nothing was checked and failed (a first start,
// an update, a changed connection): a calm hint that names the next step and opens Settings >
// Models. A catalog that proves a failure (a model failed its check, or none could be read) keeps
// the alert, with the same way to Settings > Models. `lib/setup-condition.ts` decides it for Chat and the Workbench alike.
function chatModelSetup(capabilities: readonly ModelCapability[] | undefined): SetupCondition {
  return classifySetup({
    modelBlocker: chatModelBlocker(capabilities),
    modelReadiness: null,
    catalog: catalogVerdicts(capabilities),
  });
}

function ModelAvailabilityFailure({
  onOpenModelSettings,
}: {
  readonly onOpenModelSettings: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const ErrorIcon = Icons.error;
  return (
    <div className="cmp-no-model">
      <InlineMessage
        id={NO_MODEL_ALERT_ID}
        role="alert"
        tone="danger"
        compact
        icon={<ErrorIcon size={18} />}
        title={t("chat.noModelAlert")}
        actions={
          onOpenModelSettings === undefined ? undefined : (
            <button type="button" className="gw-error-retry" onClick={onOpenModelSettings}>
              {t("chat.setupHint.action.activate-model")}
            </button>
          )
        }
      />
    </div>
  );
}

const SETUP_BODY_WITHOUT_ACTION = {
  "activate-model": "chat.noModelActivated",
  "choose-model": "chat.setupHint.choose-model.bodyWithPath",
} as const;

function NoModelAlert({
  onOpenModelSettings,
}: {
  readonly onOpenModelSettings: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const { modelCatalogRead } = useChatSessionCatalog();
  const setup = modelSetupStep(chatModelSetup(modelCatalogRead?.capabilities));
  // A removed choice is the composer's own sentence in Chat, so only two steps are left here.
  const step = setup === null || setup === "activate-model" ? setup : "choose-model";
  const refused = useModelMemoryRefused(step, "chat");
  useEffect(() => {
    // Body-free: the closed step name only.
    if (step !== null) reportClientDiagnostic(`[keiko] chat setup hint: ${step}`);
  }, [step]);
  if (step === null) return <ModelAvailabilityFailure onOpenModelSettings={onOpenModelSettings} />;
  // Beside its action the sentence names only what is missing; without one it names the path.
  const withoutAction = onOpenModelSettings === undefined;
  let body: string;
  if (refused) {
    const path = withoutAction ? ` ${t("chat.noModelActivated")}` : "";
    body = `${t("chat.setupHint.memory-refused.body")}${path}`;
  } else {
    body = t(withoutAction ? SETUP_BODY_WITHOUT_ACTION[step] : `chat.setupHint.${step}.body`);
  }
  return (
    <SetupHint
      id={NO_MODEL_ALERT_ID}
      mark="model"
      testId="chat-setup-hint"
      flush
      title={t(`chat.setupHint.${refused ? "memory-refused" : step}.title`)}
      body={body}
      actions={
        onOpenModelSettings === undefined
          ? []
          : [
              {
                label: t(`chat.setupHint.action.${step}`),
                onSelect: onOpenModelSettings,
                primary: true,
              },
            ]
      }
    />
  );
}

// AC #3: rendered while session.loading is true. <output> is the element that
// owns role="status" (polite), so screen-reader users hear the state without
// interruption. No fake progress percentage — engineering note forbids it.
function LoadingStatus(): ReactNode {
  const t = useTranslate();
  return (
    <output id={LOADING_STATUS_ID} className="cmp-loading-status">
      <span className="cmp-loading-dot" aria-hidden="true" />
      {t("chat.loadingGateway")}
    </output>
  );
}

// Issue #152 — user-facing copy per lifecycle state. Engineering note: NO
// fake progress percentage. The strings here are the only progress signal.
// Exported so the Streaming.test asserts on canonical copy without
// duplicating it.
export function sendStatusLabel(status: SendStatus): string {
  switch (status) {
    case "idle":
      return "";
    case "queued":
      return "Submitting your message…";
    case "contacting":
      return "Preparing response…";
    case "waiting-for-connection":
      return "Waiting for a free connection…";
    case "awaiting-decision":
      return "Waiting for your decision";
    case "streaming":
      return "Receiving response…";
    case "completed":
      return "";
    case "failed":
      return "";
    case "cancelled":
      return "Response cancelled.";
  }
}

// Extracted from SendLifecycleStatus (SonarCloud S3358) — the per-status live-region label.
// idle/completed/failed fall through to "" (the error string carries its own role="alert").
function sendLifecycleStatusLabel(status: SendStatus, t: I18nTranslate): string {
  switch (status) {
    case "queued":
      return t("chat.send.statusQueued");
    case "contacting":
      return t("chat.send.statusContacting");
    case "waiting-for-connection":
      return t("chat.send.statusWaitingForConnection");
    case "awaiting-decision":
      return t("chat.send.statusAwaitingDecision");
    case "streaming":
      return t("chat.send.statusStreaming");
    case "cancelled":
      return t("chat.send.statusCancelled");
    default:
      return "";
  }
}

// Issue #152 / AC#1 + AC#4 — assistive announcement of the send lifecycle.
// role="status" + aria-live="polite" so screen-reader users hear transitions
// without interruption. Hidden when there is nothing to say (idle/completed/
// failed — the error string carries its own role="alert").
function SendLifecycleStatus({
  status,
  sendRefusals = 0,
}: {
  readonly status: SendStatus;
  /**
   * Sends attempted while the answer runs: say why they were not sent, at that moment (#4371). The
   * reason sits in a child keyed by the attempt, so every attempt inserts a new node into the polite
   * region and a repeated refusal is announced again.
   */
  readonly sendRefusals?: number;
}): ReactNode {
  const t = useTranslate();
  const label = sendLifecycleStatusLabel(status, t);
  const refused = sendRefusals > 0 && isInFlight(status);
  // uiux-fix F041 (C170, WCAG 4.1.3) — the live region stays permanently mounted
  // and only its CONTENT changes: a role="status" region inserted into the DOM
  // together with its first message is unreliably announced (VoiceOver/Safari,
  // partly NVDA), so "Submitting your message…" could be lost. The empty region
  // is collapsed via .cmp-send-status:empty in globals.css (not display:none —
  // hidden live regions are dropped by some screen readers).
  return (
    <div role="status" aria-live="polite" data-send-status={status} className="cmp-send-status">
      {label.length === 0 ? null : (
        <>
          <span className="cmp-loading-dot" aria-hidden="true" />
          {label}
          {refused ? (
            <span key={sendRefusals} data-send-refusal>
              {` ${t("chat.send.runningHint")}`}
            </span>
          ) : null}
        </>
      )}
    </div>
  );
}

interface ComposerCoreProps {
  readonly ready: boolean;
  readonly placeholder: string;
  readonly inputRef: RefObject<ComposerInputHandle | null>;
  readonly suspended?: boolean;
  readonly minimal?: boolean;
  readonly compact?: boolean;
  readonly controlsNarrow?: boolean;
  /** The added files still being read; a typed message waits for them. */
  readonly reading: ReadingFiles;
  readonly sendAfterFiles: FilesBeforeSend["send"];
  readonly sendTypedMessage: (text: string) => void;
  readonly onEditorCleared: () => void;
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — the realtime voice session's chat context
// payload: undefined with no active chat, otherwise only the chat id needed to bind lifecycle and
// diagnostics. Retrieval, memory, and history belong to the canonical chat request and are deliberately
// not duplicated into the transcription-only Realtime session.
function composerRealtimeVoiceChatContext(
  activeChat: Chat | undefined,
): VoiceSessionChatContext | undefined {
  if (activeChat === undefined) return undefined;
  return { chatId: activeChat.id };
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — when the active voice composer layer
// (normal vs. voice dialogue) actually changes, move focus to the switch in the newly active
// layer so a keyboard user is not dropped onto <body> (WCAG 2.4.3). Runs only for a user-driven
// toggle — programmatic auto-leave never sets `restoreFocusRef`.
function syncVoiceDialogLayerFocus(params: {
  readonly active: boolean;
  readonly previousActiveRef: CurrentRef<boolean>;
  readonly restoreFocusRef: CurrentRef<boolean>;
  readonly voiceDialogButton: HTMLButtonElement | null;
  readonly normalVoiceDialogButton: HTMLButtonElement | null;
}): void {
  const { active, previousActiveRef, restoreFocusRef, voiceDialogButton, normalVoiceDialogButton } =
    params;
  if (previousActiveRef.current === active) return;
  previousActiveRef.current = active;
  if (!restoreFocusRef.current) return;
  restoreFocusRef.current = false;
  const target = active ? voiceDialogButton : normalVoiceDialogButton;
  target?.focus();
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — the @-mention repository picker's
// keyboard navigation: Escape closes it, arrow keys move the highlight, and Enter/Tab accept
// the highlighted (or first) result. Returns true when the key was handled so the caller skips
// the default composer key-down flow, matching the original if-chain's fall-through behavior.
function handleRepositoryPickerKeyDown(
  event: ComposerKeyEvent,
  params: {
    readonly results: readonly FilesSearchResult[];
    readonly highlightedIndex: number;
    readonly setHighlightedIndex: Dispatch<SetStateAction<number>>;
    readonly closeMention: () => void;
    readonly pickResult: (result: FilesSearchResult) => void;
  },
): boolean {
  const { results, highlightedIndex, setHighlightedIndex, closeMention, pickResult } = params;
  if (event.key === "Escape") {
    event.preventDefault();
    closeMention();
    return true;
  }
  if (event.key === "ArrowDown" && results.length > 0) {
    event.preventDefault();
    setHighlightedIndex((current) => Math.min(results.length - 1, current + 1));
    return true;
  }
  if (event.key === "ArrowUp" && results.length > 0) {
    event.preventDefault();
    setHighlightedIndex((current) => Math.max(0, current - 1));
    return true;
  }
  if ((event.key === "Enter" || event.key === "Tab") && results.length > 0) {
    event.preventDefault();
    const picked = results[highlightedIndex] ?? results[0];
    if (picked !== undefined) pickResult(picked);
    return true;
  }
  return false;
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — resolves where an accepted repository
// file result lands in the draft: appended at the end when there is no active @-mention, or
// substituted into the mention range when there is one. Same two-branch shape as the original
// inline ternary/IIFE.
function resolveRepositoryMentionInsertion(
  draft: string,
  mention: RepositoryMentionRange | null,
  path: string,
): { readonly value: string; readonly cursor: number } {
  if (mention === null) {
    const value = appendRepositoryReference(draft, path);
    return { value, cursor: value.length };
  }
  return replaceRepositoryMention(draft, mention, path);
}

function movedMention(
  original: string,
  live: string,
  mention: RepositoryMentionRange,
): RepositoryMentionRange | undefined {
  const prefix = live.startsWith(original.slice(0, mention.end));
  const suffix = live.endsWith(original.slice(mention.start));
  if (prefix === suffix) return undefined;
  const start = mention.start + (prefix ? 0 : live.length - original.length);
  const match = repositoryMentionAtCursor(live, start + mention.end - mention.start);
  return match?.start === start && match.query === mention.query ? match : undefined;
}

// The picker belongs to the mention that opened it. An edit on either side can move
// that range. Never substitute a different mention just because the caret moved there.
function connectedFileInsertion(
  original: string,
  mention: RepositoryMentionRange | null,
  editor: ComposerInputHandle,
  path: string,
): { readonly value: string; readonly cursor: number } | undefined {
  const live = editor.currentMarkdown;
  if (live === original) return resolveRepositoryMentionInsertion(live, mention, path);
  if (mention === null) return resolveRepositoryMentionInsertion(live, null, path);
  const range = movedMention(original, live, mention);
  if (!range) return undefined;
  const { start, end } = range;
  const next = replaceRepositoryMention(live, range, path);
  const caret = editor.selectionStart;
  if (caret < start) return { ...next, cursor: caret };
  if (caret > end) return { ...next, cursor: caret + next.value.length - live.length };
  return next;
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — the composer box's outer className: the
// base class plus the compact and voice-dialog-active modifiers, filtered and joined.
function composerBoxClassNameFor(compact: boolean, voiceDialogActive: boolean): string {
  return [
    "cmp-box",
    COMPOSER_BOX_CLASS,
    styles.cmpBox,
    compact ? "cmp-box-compact" : "",
    voiceDialogActive ? styles.voiceDialogBox : "",
  ]
    .filter(Boolean)
    .join(" ");
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — aria-controls is present only while the
// repository result list exists, so the textarea never carries a dangling idref.
function composerRepositoryResultsId(
  repositoryPickerOpen: boolean,
  resultsCount: number,
): string | undefined {
  return repositoryPickerOpen && resultsCount > 0 ? REPO_FILE_PICKER_RESULTS_ID : undefined;
}

interface ComposerVoiceAuraDataAttributes {
  readonly dataVoiceAura: "on" | undefined;
  readonly dataVoiceAuraState: VoiceAuraState | undefined;
  readonly dataVoiceAuraIntensity: VoiceAuraIntensity | undefined;
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — the voice-aura `data-*` attributes on the
// composer box, present only while the aura is active.
function composerVoiceAuraDataAttributes(
  voiceAura: VoiceAuraStateSnapshot,
): ComposerVoiceAuraDataAttributes {
  if (!voiceAura.active) {
    return {
      dataVoiceAura: undefined,
      dataVoiceAuraState: undefined,
      dataVoiceAuraIntensity: undefined,
    };
  }
  return {
    dataVoiceAura: "on",
    dataVoiceAuraState: voiceAura.state,
    dataVoiceAuraIntensity: voiceAura.intensity,
  };
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — the inline @-mention repository picker: a
// status live-region plus the picker panel, rendered only while a mention is active.
function ComposerRepositoryPickerInline(props: RepositoryFilePickerPanelProps): ReactNode {
  return (
    <div className="repo-focus repo-focus-inline">
      <span className="sr-only" role="status" aria-live="polite">
        {props.pickError ?? props.search.error ?? props.search.message}
      </span>
      <RepositoryFilePickerPanel {...props} />
    </div>
  );
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — whether the attachment drop zone /
// picker is enabled: once a model is selected. A document reaches every model as its text (owner
// decision 2026-11-29), so no model capability closes the picker.
function composerAttachEnabled(selectedModelCapability: ModelCapability | undefined): boolean {
  return selectedModelCapability !== undefined;
}

interface ComposerDictationVisibility {
  readonly voiceDictationVisible: boolean;
  readonly liveDictationEnabled: boolean;
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — Issue #495's capability gate: the mic
// affordance appears once the deployment advertises speech-to-text AND the browser can capture
// audio; live (realtime) dictation further requires realtime voice + transport support.
function composerDictationVisibility(
  voiceCapability: VoiceCapabilityResolution | undefined,
): ComposerDictationVisibility {
  const voiceDictationVisible = supportsDictation(voiceCapability) && dictationCaptureSupported();
  const liveDictationEnabled =
    voiceDictationVisible &&
    supportsRealtimeVoice(voiceCapability) &&
    realtimeVoiceTransportSupported();
  return { voiceDictationVisible, liveDictationEnabled };
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — the composer's post-textarea status row:
// the send-lifecycle announcement and inline dictation errors (hidden during Voice Dialogue).
function ComposerStatusRow({
  voiceDialogActive,
  sendStatus,
  sendRefusals,
  voiceDictationVisible,
  dictation,
}: {
  readonly voiceDialogActive: boolean;
  readonly sendStatus: SendStatus;
  readonly sendRefusals: number;
  readonly voiceDictationVisible: boolean;
  readonly dictation: DictationController;
}): ReactNode {
  return (
    <>
      {voiceDialogActive ? null : (
        <SendLifecycleStatus status={sendStatus} sendRefusals={sendRefusals} />
      )}
      {!voiceDialogActive && voiceDictationVisible ? (
        <VoiceDictationComposerStatus error={dictation.error} emptyResult={dictation.emptyResult} />
      ) : null}
    </>
  );
}

// Extracted from ComposerCoreImpl (SonarCloud S3776) — the voice-dialogue overlay: the announced
// headline live region (only while the aura is active) and the Voice Dialogue control layer
// (only while available), each independently gated.
// #2843 — the composer's chip strip lives in the normal layer, which becomes `inert` + `aria-hidden`
// while dialogue is active. A spoken turn carries the staged attachments exactly like a typed one
// (useChatSession `executeSendAttempt`), so the user must be able to see and remove them in the layer
// that is actually interactive — previously the chips were silently unreachable for the whole
// dialogue. Rendered only while dialogue is active so the accessible chip set is never duplicated.
function VoiceDialogAttachments({
  attachments,
  reading,
  onRemove,
}: {
  readonly attachments: readonly PendingAttachment[];
  readonly reading: readonly ShownFile[];
  readonly onRemove: (id: string) => void;
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  if (attachments.length + reading.length === 0) return null;
  // A spoken turn does not wait: a file still being read goes with a later one.
  const stillReading = reading.length > 0 ? "reading" : undefined;
  const note = exceedsAttachmentLimit(attachments.length + reading.length)
    ? "staged"
    : stillReading;
  return (
    <div className={styles["cmp-voice-attachments"]}>
      <p className={styles["cmp-voice-attachments-label"]} aria-live="polite">
        {note === undefined ? t("attachment.voiceStaged") : voiceAttachmentNotice(locale, note)}
      </p>
      <AttachmentStrip attachments={attachments} reading={reading} onRemove={onRemove} />
    </div>
  );
}

// KEIKO-0217: the Interrupt control mounts once a dialogue session is actually connected (there
// is nothing to barge in on before that); `canInterrupt` then governs whether the mounted button
// is actionable. Gating presence on `phase === "connected"` (rather than on `voiceDialogActive`
// alone) keeps it out of the DOM through requesting/negotiating/error, the same way
// VoiceRealtimeStatusFromController is gated on the error phase specifically. Extracted so
// ComposerVoiceOverlay's cyclomatic complexity stays under the eslint bar.
function isVoiceInterruptReachable(
  voiceDialogActive: boolean,
  controller: RealtimeVoiceController,
): boolean {
  return voiceDialogActive && controller.phase === "connected";
}

function composerVoiceInterruptAction(
  batchDialogue: BatchVoiceDialogue | undefined,
  voiceDialogActive: boolean,
  controller: RealtimeVoiceController,
): (() => void) | undefined {
  if (batchDialogue !== undefined) {
    return batchDialogue.canInterrupt ? batchDialogue.interrupt : undefined;
  }
  if (!isVoiceInterruptReachable(voiceDialogActive, controller)) return undefined;
  return controller.interrupt;
}

function composerFinishSpeakingAction(
  dialogue: BatchVoiceDialogue,
  active: boolean,
): (() => void) | undefined {
  if (!active || dialogue.waitingForAnswer || dialogue.canInterrupt) return undefined;
  return dialogue.dictation.phase === "recording" ? dialogue.dictation.stop : undefined;
}

function batchVoicePhase(dialogue: BatchVoiceDialogue, active: boolean): RealtimeVoicePhase {
  if (dialogue.error !== undefined || dialogue.dictation.phase === "error") return "error";
  if (dialogue.preparing || dialogue.dictation.phase === "requesting") return "requesting";
  return active ? "connected" : "idle";
}

function batchVoiceTurnState(
  dialogue: BatchVoiceDialogue,
  playbackTurnState: VoiceTurnState,
): VoiceTurnState {
  if (playbackTurnState !== "idle") return playbackTurnState;
  if (
    dialogue.waitingForAnswer ||
    dialogue.dictation.phase === "transcribing" ||
    dialogue.dictation.phase === "finalizing"
  )
    return "thinking";
  return dialogue.dictation.phase === "recording" ? "listening" : "idle";
}

function composerVoiceTurnState(
  batchActive: boolean,
  batchTurnState: VoiceTurnState,
  playbackTurnState: VoiceTurnState,
  realtimeTurnState: VoiceTurnState,
): VoiceTurnState {
  if (batchActive) return batchTurnState;
  return playbackTurnState === "idle" ? realtimeTurnState : playbackTurnState;
}

interface ComposerVoiceAuraInputs {
  readonly active: boolean;
  readonly available: boolean;
  readonly batchActive: boolean;
  readonly batchDialogue: BatchVoiceDialogue;
  readonly chatHasError: boolean;
  readonly playback: ReturnType<typeof useAssistantSpeech>;
  readonly realtimeVoice: ReturnType<typeof useRealtimeVoice>;
  readonly retrieving: boolean;
  readonly sending: boolean;
  readonly sendStatus: string;
  readonly state: Parameters<typeof deriveVoiceAuraState>[0]["voiceDialogState"];
}

function composerVoiceAura(inputs: ComposerVoiceAuraInputs): VoiceAuraStateSnapshot {
  const batchError =
    inputs.batchDialogue.error !== undefined || inputs.batchDialogue.dictation.error !== undefined;
  const listening = inputs.batchActive
    ? inputs.batchDialogue.dictation.phase === "recording" &&
      inputs.batchDialogue.dictation.micReady
    : inputs.realtimeVoice.listening && !inputs.playback.snapshot.active;
  return deriveVoiceAuraState({
    voiceDialogActive: inputs.active,
    voiceDialogAvailable: inputs.available,
    voiceDialogState: inputs.state,
    listening,
    speaking: inputs.playback.snapshot.speaking,
    sending: inputs.sending,
    sendStatus: inputs.sendStatus,
    hasSessionError:
      inputs.chatHasError ||
      (inputs.batchActive ? batchError : inputs.realtimeVoice.error !== undefined),
    reconnecting: !inputs.batchActive && inputs.realtimeVoice.turnSnapshot.recovering,
    retrieving: inputs.batchActive ? inputs.retrieving : inputs.realtimeVoice.retrieving,
  });
}

function BatchVoiceStatus({
  dialogue,
  onUseFailedTranscript,
}: {
  readonly dialogue: BatchVoiceDialogue;
  readonly onUseFailedTranscript: () => void;
}): ReactNode {
  const t = useTranslate();
  const error = dialogue.error ?? dialogue.dictation.error?.message;
  return (
    <>
      <span className="sr-only">{t("chat.voice.batchMode")}</span>
      {error !== undefined ? (
        <div role="alert" className="cmp-voice-memory-error">
          {error}
          <button type="button" onClick={dialogue.retry}>
            {t("chat.voice.batchRetry")}
          </button>
          {dialogue.failedTranscript !== undefined ? (
            <>
              <p className={styles.cmpBatchFailedTranscript}>{dialogue.failedTranscript}</p>
              <button type="button" onClick={onUseFailedTranscript}>
                {t("chat.voice.batchUseText")}
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function VoiceTranscriptStatus({
  active,
  transcript,
  controller,
  batchActive,
  onDismiss,
}: {
  readonly active: boolean;
  readonly transcript: string | undefined;
  readonly controller: RealtimeVoiceController;
  readonly batchActive: boolean;
  readonly onDismiss: () => void;
}): ReactNode {
  return (
    <>
      {active && transcript !== undefined ? (
        <p className={styles["cmp-partial-transcript"]} aria-live="off">
          {transcript}
        </p>
      ) : null}
      {!batchActive && active && controller.phase === "error" ? (
        <VoiceRealtimeStatusFromController controller={controller} onAfterDismiss={onDismiss} />
      ) : null}
    </>
  );
}

function ComposerVoiceOverlay({
  voiceAuraActive,
  announcedVoiceHeadline,
  voiceDialogAvailable,
  voiceLayerRef,
  voiceDialogActive,
  partialUserTranscript,
  realtimeVoiceMuted,
  realtimeVoiceController,
  batchDialogue,
  batchActive,
  onUseFailedTranscript,
  onToggleVoiceMute,
  playbackButtonRef,
  onToggleVoiceDialog,
  onDismissVoiceError,
  voiceDialogButtonRef,
  compact,
  pendingAttachments,
  readingFiles,
  onRemoveAttachment,
}: {
  readonly voiceAuraActive: boolean;
  readonly announcedVoiceHeadline: string;
  readonly voiceDialogAvailable: boolean;
  readonly voiceLayerRef: Ref<HTMLDivElement>;
  readonly voiceDialogActive: boolean;
  readonly partialUserTranscript: string | undefined;
  readonly realtimeVoiceMuted: boolean;
  readonly realtimeVoiceController: RealtimeVoiceController;
  readonly batchDialogue: BatchVoiceDialogue;
  readonly batchActive: boolean;
  readonly onUseFailedTranscript: () => void;
  readonly onToggleVoiceMute: () => void;
  readonly playbackButtonRef: Ref<HTMLButtonElement>;
  readonly onToggleVoiceDialog: () => void;
  readonly onDismissVoiceError: () => void;
  readonly voiceDialogButtonRef: Ref<HTMLButtonElement>;
  readonly compact: boolean;
  readonly pendingAttachments: readonly PendingAttachment[];
  readonly readingFiles: readonly ShownFile[];
  readonly onRemoveAttachment: (id: string) => void;
}): ReactNode {
  return (
    <>
      {voiceAuraActive ? <VoiceDialogAnnouncement headline={announcedVoiceHeadline} /> : null}
      {voiceDialogAvailable ? (
        <div
          ref={voiceLayerRef}
          className={`${styles.composerLayer} ${styles.voiceLayer}`}
          data-composer-layer="voice"
          aria-hidden={voiceDialogActive ? undefined : true}
        >
          <div className={styles["cmp-voice-content"]}>
            {batchActive ? (
              <p className={styles.cmpBatchModeLabel}>{announcedVoiceHeadline}</p>
            ) : null}
            {batchActive ? (
              <BatchVoiceStatus
                dialogue={batchDialogue}
                onUseFailedTranscript={onUseFailedTranscript}
              />
            ) : null}
            <VoiceTranscriptStatus
              active={voiceDialogActive}
              transcript={partialUserTranscript}
              controller={realtimeVoiceController}
              batchActive={batchActive}
              onDismiss={onDismissVoiceError}
            />
            {voiceDialogActive ? (
              <VoiceDialogAttachments
                attachments={pendingAttachments}
                reading={readingFiles}
                onRemove={onRemoveAttachment}
              />
            ) : null}
            <VoiceDialogComposerControls
              voiceMuted={realtimeVoiceMuted}
              onToggleVoiceMute={onToggleVoiceMute}
              playbackButtonRef={playbackButtonRef}
              voiceDialogActive={voiceDialogActive}
              onToggleVoiceDialog={onToggleVoiceDialog}
              canInterrupt={
                batchActive ? batchDialogue.canInterrupt : realtimeVoiceController.canInterrupt
              }
              onFinishSpeaking={composerFinishSpeakingAction(batchDialogue, batchActive)}
              onInterrupt={composerVoiceInterruptAction(
                batchActive ? batchDialogue : undefined,
                voiceDialogActive,
                realtimeVoiceController,
              )}
              micMuteAvailable={!batchActive}
              voiceDialogButtonRef={voiceDialogButtonRef}
              compact={compact}
            />
          </div>
        </div>
      ) : null}
    </>
  );
}

function voiceTurnModelId(
  selected: ModelCapability | undefined,
  chat: Chat | undefined,
): string | undefined {
  return selected?.kind === "chat" ? selected.id : chat?.selectedModel;
}

// The cut note of the answer being spoken; the transcript is read only while there is one.
function useSpokenCutNote(
  messages: readonly ChatMessage[],
  answer: ChatMessage | undefined,
): string | undefined {
  const facts = useCutFacts(answer === undefined ? NO_MESSAGES : messages);
  return useCutAnswerText(facts.get(answer?.id ?? "")?.records, answer?.content ?? "")?.note;
}

function ComposerCoreImpl({
  ready,
  reading,
  sendAfterFiles,
  sendTypedMessage,
  onEditorCleared,
  placeholder,
  inputRef,
  suspended = false,
  minimal = false,
  compact = false,
  controlsNarrow = false,
}: ComposerCoreProps): ReactNode {
  const t = useTranslate();
  // GEN-PERF-CHAT-014 — the settled slice: identical to the full session API minus the
  // per-frame streaming delta, which the composer never renders. Combined with the memo
  // wrapper below, a token flush no longer re-executes this whole subtree (textarea
  // auto-grow, attachment intake, mention autocomplete, voice-capability gating) up to
  // 60×/s while a reply streams.
  const session = useChatSessionComposer();
  const { refusals: sendRefusals, refuse: refuseSend } = useRunningSendRefusal(session.sending);
  const {
    draft,
    sending,
    sendStatus,
    setDraft,
    sendMessage,
    enqueueCanonicalVoiceTurn,
    canonicalVoiceCaptureMustPause,
    interruptCanonicalVoiceDelivery,
    models,
    selectedModel,
    pendingAttachments,
    error,
    messages,
    activeChat,
    replaceChat,
  } = session;
  const taRef = inputRef;
  const selectedModelCapability = models.find((m) => m.id === selectedModel);
  const canonicalVoiceTargetModelId = voiceTurnModelId(selectedModelCapability, activeChat);
  const canonicalVoiceModelReady = models.some(
    (model) => model.id === canonicalVoiceTargetModelId && model.kind === "chat",
  );

  // Derive whether any attachment kinds are supported by the selected model.
  const attachEnabled = composerAttachEnabled(selectedModelCapability);

  const activeChatId = activeChat?.id;
  const intake = useChatFileIntake(session, reading.cards, {
    chatId: activeChatId,
    userTurns: userTurnCount(messages),
  });

  // Issue #495 — capability-gated composer dictation. The probe is non-blocking: the composer
  // renders fully while `useVoiceCapability` resolves, and the mic affordance appears only once the
  // deployment advertises speech-to-text AND the browser can capture audio. A no-voice / unsupported
  // environment shows no voice control at all, so the composer stays clean and fully text-capable.
  const voiceCapability = useVoiceCapability();
  const { voiceDictationVisible, liveDictationEnabled } =
    composerDictationVisibility(voiceCapability);
  // Issue #501 — assistant speech-output gate: reuse the already-fetched voiceCapability probe (no
  // second fetch). Only true when the deployment advertises speech output; STT-only and no-voice
  // deployments leave it false, so no playback control appears and Keiko answers in text (AC1).
  const voiceSpeechOutputVisible = supportsSpeechOutput(voiceCapability);
  const micButtonRef = useRef<HTMLButtonElement>(null);
  const playbackButtonRef = useRef<HTMLButtonElement>(null);
  const voiceDialogButtonRef = useRef<HTMLButtonElement>(null);
  const normalVoiceDialogButtonRef = useRef<HTMLButtonElement>(null);
  const voiceCaptureOwner = useId();
  // Stop appends the completed transcript into the existing draft (separated by a space) and returns
  // focus to the composer so the keyboard-first text workflow is preserved; it never auto-sends.
  const insertTranscript = useCallback(
    (text: string): void => {
      // SonarCloud S8786 — `/\s+$/` unanchored at the start is O(n^2) under backtracking
      // for a long trailing-whitespace run (see stripCitationMarkers above for the same
      // shape); `trimEnd()` is the native, non-regex equivalent for trailing whitespace.
      // The input can be one frame ahead of the drawn draft.
      const typed = taRef.current?.currentMarkdown ?? draft;
      setDraft(typed.trim().length === 0 ? text : `${typed.trimEnd()} ${text}`);
      taRef.current?.focus();
    },
    [draft, setDraft, taRef],
  );
  const dictation = useDictation({
    onInsert: insertTranscript,
    insertOnComplete: true,
    availableCharacters: remainingDictationCharacters(draft),
    contextKey: activeChat?.id,
    captureOwner: voiceCaptureOwner,
    realtime: { enabled: liveDictationEnabled },
  });
  // Voice Dialogue selects native Realtime when available and otherwise uses STT, canonical chat,
  // and TTS. Both paths keep the same conversation and persona controls.
  const voiceDialog = useVoiceDialogMode({
    capability: voiceCapability,
    captureOwner: voiceCaptureOwner,
  });
  const { cancel: cancelDictation } = dictation;
  const { leave: leaveVoiceMode } = voiceDialog;
  useEffect(() => {
    if (!suspended) return;
    cancelDictation();
    leaveVoiceMode();
  }, [cancelDictation, leaveVoiceMode, suspended]);
  // The canonical send result identifies the assistant row created for this exact spoken turn. TTS
  // remains disabled until that row is visible in the active chat; no latest-message or timestamp
  // heuristic may associate an unrelated concurrent answer with the voice turn.
  const [pendingVoiceAnswer, setPendingVoiceAnswer] = useState<PendingVoiceAnswer | null>(null);
  const activeChatIdRef = useRef(activeChat?.id);
  activeChatIdRef.current = activeChat?.id;
  const voiceDialogSessionChatIdRef = useRef<string | undefined>(undefined);
  const voiceDialogSessionCaptureRef = useRef<VoiceDialogueCapture>("none");
  const batchSpeechSettledRef = useRef<((assistantMessageId: string) => void) | undefined>(
    undefined,
  );
  // Issue #2727 — ONE snapshot of the session binding per render. The toggle handler advances this
  // ref, and a ref write schedules no render, so every consumer must read it exactly once here and
  // then judge that snapshot. A consumer that re-reads `.current` later (the teardown effect below
  // used to) pairs an older render's `voiceDialog.active` with an already-advanced ref, concludes a
  // session was orphaned, and tears down the session the click just started.
  const voiceDialogSessionChatId = voiceDialogSessionChatIdRef.current;
  const voiceDialogSessionBound = voiceDialogSessionChatId !== undefined;
  const voiceDialogActive = voiceDialog.active && voiceDialogSessionChatId === activeChat?.id;
  const voiceDialogGenerationRef = useRef(0);
  const previousVoiceDialogChatIdRef = useRef(activeChat?.id);
  useEffect(() => {
    if (previousVoiceDialogChatIdRef.current === activeChat?.id) return;
    previousVoiceDialogChatIdRef.current = activeChat?.id;
    voiceDialogGenerationRef.current += 1;
  }, [activeChat?.id]);
  const admittedCanonicalVoiceTurnIdsRef = useRef<Set<string>>(new Set());
  const canonicalVoiceTurnDeliveriesRef = useRef<Map<string, Promise<SendMessageOutcome>>>(
    new Map(),
  );
  const composerMountedRef = useRef(true);
  useEffect(() => {
    composerMountedRef.current = true;
    return () => {
      composerMountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (pendingVoiceAnswer?.chatId !== activeChat?.id) {
      if (pendingVoiceAnswer !== null) setPendingVoiceAnswer(null);
    }
  }, [activeChat?.id, pendingVoiceAnswer]);
  const voiceAnswer =
    pendingVoiceAnswer === null ||
    pendingVoiceAnswer.chatId !== activeChat?.id ||
    pendingVoiceAnswer.dialogGeneration !== voiceDialogGenerationRef.current
      ? undefined
      : messages.find(
          (message) =>
            message.id === pendingVoiceAnswer.assistantMessageId &&
            message.chatId === pendingVoiceAnswer.chatId &&
            message.role === "assistant",
        );
  const voiceClaimNoticeText = useClaimNoticeText(claimNoticeOfAnswer(messages, voiceAnswer));
  const voiceTurnEndText = useTurnEndText(
    turnEndOfAnswer(messages, voiceAnswer),
    voiceAnswer?.content ?? "",
  );
  const voiceCutNote = useSpokenCutNote(messages, voiceAnswer);
  const playback = useAssistantSpeech({
    profile: voiceCapability?.profile ?? "none",
    // Only the canonical assistant answer produced after a spoken user turn is eligible. Typed chat and
    // pre-existing history remain silent, while synthesized speech is the visible answer followed by
    // Keiko's visible note, when the turn carries one.
    enabled: voiceDialogActive && voiceAnswer !== undefined,
    text:
      voiceAnswer === undefined
        ? undefined
        : speechTextWithNote(
            voiceTurnEndText ?? speakableAnswerText(voiceAnswer),
            joinAnswerNotes(voiceClaimNoticeText, voiceCutNote),
          ),
    preparation: voiceAnswer === undefined ? undefined : speechPreparationEvidence(voiceAnswer),
    messageId: voiceAnswer?.id,
    persona: voiceDialog.persona,
    onSettled: (assistantMessageId) => batchSpeechSettledRef.current?.(assistantMessageId),
  });
  const primeAudioOutput = playback.primeAudioOutput;
  const voiceSkillBlocked = chatSkillBlocksSend(session.markdownSkill);
  const voiceTarget = useMemo(() => {
    if (activeChat === undefined || canonicalVoiceTargetModelId === undefined) return undefined;
    return { chat: activeChat, modelId: canonicalVoiceTargetModelId };
  }, [activeChat, canonicalVoiceTargetModelId]);
  const currentSkill = useRef(session.markdownSkill);
  currentSkill.current = session.markdownSkill;
  const commitCanonicalVoiceTurn = useCallback(
    ({ turnId, text, correlationId }: CanonicalVoiceTurnInput): boolean | "accepted-stop" => {
      if (voiceTarget === undefined) return false;
      const chatId = voiceTarget.chat.id;
      const dialogGeneration = voiceDialogGenerationRef.current;
      const deliveryKey = `${chatId}:${turnId}`;
      if (
        canonicalVoiceTurnAlreadyAdmitted(
          admittedCanonicalVoiceTurnIdsRef.current,
          canonicalVoiceTurnDeliveriesRef.current,
          deliveryKey,
        )
      )
        return true;
      const revision = voiceSelectionRevision(chatId, session.markdownSkill, currentSkill.current);
      if (revision === "blocked") return false;
      const queued = enqueueCanonicalVoiceTurn?.({
        text,
        clientTurnId: turnId,
        ...(correlationId === undefined ? {} : { correlationId }),
        target: {
          ...voiceTarget,
          expectedSkillSelectionRevision: revision,
        },
        allowReservedCapacity: true,
      });
      if (enqueueCanonicalVoiceTurn !== undefined && queued === undefined) return false;
      const delivery = (
        queued ?? deliverCanonicalVoiceTurn(sendMessage, text, turnId, correlationId)
      )
        .then((outcome): SendMessageOutcome =>
          applyCanonicalVoiceTurnOutcome(outcome, {
            activeChatId: activeChatIdRef.current,
            admittedTurnIds: admittedCanonicalVoiceTurnIdsRef.current,
            chatId,
            composerMounted: composerMountedRef.current,
            currentDialogGeneration: voiceDialogGenerationRef.current,
            deliveryKey,
            dialogGeneration,
            setPendingVoiceAnswer,
          }),
        )
        .finally((): void => {
          canonicalVoiceTurnDeliveriesRef.current.delete(deliveryKey);
        });
      canonicalVoiceTurnDeliveriesRef.current.set(deliveryKey, delivery);
      return queuedVoiceCaptureMustPause(queued, canonicalVoiceCaptureMustPause)
        ? "accepted-stop"
        : true;
    },
    [
      canonicalVoiceCaptureMustPause,
      voiceTarget,
      session.markdownSkill,
      enqueueCanonicalVoiceTurn,
      sendMessage,
    ],
  );
  const submitBatchVoiceTurn = useCallback(
    (text: string, correlationId: string): Promise<SendMessageOutcome> | undefined => {
      const chatId = activeChat?.id;
      if (chatId === undefined) return undefined;
      const turnId = crypto.randomUUID();
      if (commitCanonicalVoiceTurn({ turnId, text, correlationId }) === false) return undefined;
      return canonicalVoiceTurnDeliveriesRef.current.get(`${chatId}:${turnId}`);
    },
    [activeChat?.id, commitCanonicalVoiceTurn],
  );
  const batchDialogue = useBatchVoiceDialogue({
    captureOwner: voiceCaptureOwner,
    captureLease: voiceDialog.captureLease,
    submit: submitBatchVoiceTurn,
    playback: { active: playback.snapshot.active, interrupt: playback.interrupt },
  });
  const { start: startBatchDialogue, stop: stopBatchDialogue } = batchDialogue;
  batchSpeechSettledRef.current = batchDialogue.onSpeechSettled;
  // ADR-0154 D4 — barge-in stops local playback and returns the floor to capture. It must NOT reach
  // for the blanket cancelSend: that aborted whatever happened to be in flight, including a typed
  // composer send Voice does not own, and left the interrupted turn to be re-sent by the Chat-owned
  // queue (#2842). The session's owner-scoped interrupt cancels only a canonical Voice delivery and
  // makes that cancellation terminal for the utterance the user just talked over.
  const interruptCanonicalVoiceTurn = useCallback((): void => {
    voiceDialogGenerationRef.current += 1;
    playback.interrupt();
    interruptCanonicalVoiceDelivery?.();
    setPendingVoiceAnswer(null);
  }, [interruptCanonicalVoiceDelivery, playback]);
  const canStartCanonicalVoiceCapture = useCallback(
    (): boolean => !voiceSkillBlocked && canonicalVoiceCaptureMustPause?.() !== true,
    [canonicalVoiceCaptureMustPause, voiceSkillBlocked],
  );
  // Issue #2894 (KEIKO-0364) — ADR-0154 D1/D5: grounded retrieval runs in the canonical chat
  // pipeline AFTER the spoken final is handed off, never inside Realtime itself, so this reads
  // the canonical send state useChatSession already owns instead of standing up a second store.
  // While voice dialogue is active the typed composer layer is inert (#2843), so a grounded send
  // in flight can only be the pending canonical voice turn.
  const canonicalVoiceRetrieving = voiceDialogActive && sending && hasGroundingScope(activeChat);
  const realtimeVoice = useRealtimeVoice({
    chatContext: composerRealtimeVoiceChatContext(activeChat),
    canStartCapture: canStartCanonicalVoiceCapture,
    onCanonicalUserTurn: commitCanonicalVoiceTurn,
    onUserSpeechStart: interruptCanonicalVoiceTurn,
    assistantSpeaking: playback.snapshot.speaking,
    retrieving: canonicalVoiceRetrieving,
  });
  const batchActive = voiceDialogActive && voiceDialog.capture === "batch";
  const voiceDialogAvailable =
    voiceDialog.available && activeChat !== undefined && canonicalVoiceModelReady;
  const playbackTurnState = playbackPhaseToTurnState(playback.snapshot.phase);
  const effectiveVoicePhase = batchActive
    ? batchVoicePhase(batchDialogue, batchActive)
    : realtimeVoice.phase;
  const voiceDialogState = deriveVoiceDialogState({
    realtimePhase: effectiveVoicePhase,
    turnState: composerVoiceTurnState(
      batchActive,
      batchVoiceTurnState(batchDialogue, playbackTurnState),
      playbackTurnState,
      realtimeVoice.turnSnapshot.state,
    ),
    muted: !batchActive && realtimeVoice.muted,
  });
  const voiceAura = composerVoiceAura({
    active: voiceDialogActive,
    available: voiceDialogAvailable,
    state: voiceDialogState,
    batchActive,
    batchDialogue,
    playback,
    realtimeVoice,
    chatHasError: error !== undefined,
    sending,
    sendStatus,
    retrieving: canonicalVoiceRetrieving,
  });
  // Throttle the spoken-dialogue live region: a fast turn exchange can flip listening→thinking→speaking
  // within a second, and an unthrottled aria-live would read every transition aloud. Debouncing to the
  // settled state (after DIALOG_ANNOUNCE_DEBOUNCE_MS of quiet) announces what matters without the chatter,
  // while text chat's own SendLifecycleStatus keeps its immediate announcements.
  const [announcedVoiceHeadline, setAnnouncedVoiceHeadline] = useState("");
  useEffect(() => {
    if (!voiceAura.active) {
      setAnnouncedVoiceHeadline("");
      return undefined;
    }
    const headline = voiceAuraStateHeadline(voiceAura.state, t);
    const timer = setTimeout(() => {
      setAnnouncedVoiceHeadline(headline);
    }, DIALOG_ANNOUNCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [voiceAura.active, voiceAura.state, t]);
  const enterVoiceDialog = useCallback(() => {
    if (!voiceDialogAvailable || voiceSkillBlocked) {
      return;
    }
    primeAudioOutput();
    setPendingVoiceAnswer(null);
    voiceDialogSessionChatIdRef.current = undefined;
    if (!voiceDialog.enter()) return;
    voiceDialogSessionChatIdRef.current = activeChat?.id;
    voiceDialogSessionCaptureRef.current = voiceDialog.capture;
    if (voiceDialog.capture === "batch") startBatchDialogue();
    else realtimeVoice.start();
  }, [
    activeChat?.id,
    startBatchDialogue,
    primeAudioOutput,
    voiceDialog,
    voiceDialogAvailable,
    voiceSkillBlocked,
    realtimeVoice,
  ]);
  const leaveVoiceDialog = useCallback(() => {
    // The live ref read here is the one-shot teardown latch, not a rendering decision: a second
    // leave for the same session finds it already cleared and skips the transport teardown.
    const hadActiveSession = voiceDialogSessionChatIdRef.current !== undefined;
    const capture = voiceDialogSessionCaptureRef.current;
    voiceDialogSessionChatIdRef.current = undefined;
    voiceDialogSessionCaptureRef.current = "none";
    if (hadActiveSession) {
      voiceDialogGenerationRef.current += 1;
      if (capture === "batch") stopBatchDialogue();
      else realtimeVoice.stop();
      playback.stop();
      setPendingVoiceAnswer(null);
    }
    voiceDialog.leave();
  }, [stopBatchDialogue, playback, realtimeVoice, voiceDialog]);
  const useFailedTranscriptAsText = useCallback((): void => {
    if (!batchActive || batchDialogue.failedTranscript === undefined) return;
    const transcript = batchDialogue.failedTranscript;
    leaveVoiceDialog();
    insertTranscript(transcript);
  }, [batchActive, batchDialogue.failedTranscript, leaveVoiceDialog, insertTranscript]);
  // Tear a live session down as soon as a render stops showing it as active — the chat was switched
  // away or the deployment stopped offering dialogue. Every input is a snapshot of the render this
  // effect belongs to, so a passive effect flushed after a later toggle can no longer act on a
  // session that did not exist in its own render (#2727).
  useEffect(() => {
    if (voiceDialogActive) return;
    if (!voiceDialogSessionBound && !voiceDialog.active) return;
    leaveVoiceDialog();
  }, [leaveVoiceDialog, voiceDialog.active, voiceDialogActive, voiceDialogSessionBound]);
  // The normal and dialogue layers use distinct controls so each state can cross-fade without
  // moving layout. Flag a user-driven toggle and hand focus to the newly active layer (WCAG 2.4.3).
  // Programmatic auto-leave never sets the flag, so it never steals focus from the user.
  const restoreVoiceDialogFocusRef = useRef(false);
  const toggleVoiceDialog = useCallback(() => {
    restoreVoiceDialogFocusRef.current = true;
    if (voiceDialogActive) {
      leaveVoiceDialog();
    } else {
      enterVoiceDialog();
    }
  }, [voiceDialogActive, enterVoiceDialog, leaveVoiceDialog]);
  const previousVoiceDialogActiveRef = useRef(voiceDialogActive);
  useEffect(() => {
    if (voiceDialogActive && effectiveVoicePhase === "error") {
      restoreVoiceDialogFocusRef.current = false;
      return;
    }
    // The previously active layer becomes inert; move focus to the switch in the newly active
    // layer so a keyboard user is not dropped onto <body>. Runs only for a user-driven toggle.
    syncVoiceDialogLayerFocus({
      active: voiceDialogActive,
      previousActiveRef: previousVoiceDialogActiveRef,
      restoreFocusRef: restoreVoiceDialogFocusRef,
      voiceDialogButton: voiceDialogButtonRef.current,
      normalVoiceDialogButton: normalVoiceDialogButtonRef.current,
    });
  }, [effectiveVoicePhase, voiceDialogActive]);

  const repositoryRoots = useMemo(() => connectedRepositoryRoots(activeChat), [activeChat]);
  const repositoryRootKey = repositoryRoots.map((root) => root.root).join("\u0001");
  const [selectedRepositoryRoot, setSelectedRepositoryRoot] = useState(
    repositoryRoots[0]?.root ?? "",
  );
  const [repositoryMention, setRepositoryMention] = useState<RepositoryMentionRange | null>(null);
  const pickEpoch = useRef(0);
  useLayoutEffect(() => {
    setRepositoryMention(null);
    setRepositoryPickingPath(null);
    setRepositoryPickError(null);
    return (): void => {
      pickEpoch.current += 1;
    };
  }, [activeChatId]);
  const [repositoryPickingPath, setRepositoryPickingPath] = useState<string | null>(null);
  const [repositoryPickError, setRepositoryPickError] = useState<string | null>(null);
  const [repositoryHighlightedIndex, setRepositoryHighlightedIndex] = useState(0);
  const [repositoryReferences, setRepositoryReferences] = useState<
    readonly ComposerRepositoryReference[]
  >([]);
  const repositoryPickerOpen = repositoryMention !== null && repositoryRoots.length > 0;
  const repositorySearch = useRepositoryFileSearch(
    repositoryPickerOpen,
    selectedRepositoryRoot,
    repositoryMention?.query ?? "",
  );

  useEffect(() => {
    if (repositoryRoots.length === 0) {
      setSelectedRepositoryRoot("");
      setRepositoryMention(null);
      return;
    }
    if (!repositoryRoots.some((root) => root.root === selectedRepositoryRoot)) {
      setSelectedRepositoryRoot(repositoryRoots[0]?.root ?? "");
    }
  }, [repositoryRootKey, repositoryRoots, selectedRepositoryRoot]);

  useEffect(() => {
    setRepositoryHighlightedIndex(0);
  }, [repositoryMention?.query, repositorySearch.results]);

  useEffect(() => {
    setRepositoryReferences((current) =>
      synchronizeComposerRepositoryReferences({
        current,
        draft,
        selectedRoot: selectedRepositoryRoot,
        roots: repositoryRoots,
        searchResults: repositorySearch.results,
      }),
    );
  }, [draft, repositoryRootKey, repositoryRoots, repositorySearch.results, selectedRepositoryRoot]);

  const updateRepositoryMentionFromTextarea = useCallback(
    (value: string, cursor: number): void => {
      if (repositoryRoots.length === 0) {
        setRepositoryMention(null);
        return;
      }
      const mention = repositoryMentionAtCursor(value, cursor);
      setRepositoryMention(mention);
      if (mention !== null) setRepositoryPickError(null);
    },
    [repositoryRoots.length],
  );

  const insertRepositoryFileReference = useCallback(
    async (result: FilesSearchResult): Promise<void> => {
      if (activeChat === undefined) return;
      const editor = taRef.current;
      if (editor === null) return;
      const epoch = ++pickEpoch.current;
      const current = (): boolean => epoch === pickEpoch.current && taRef.current === editor;
      const original = editor.currentMarkdown;
      const mention =
        repositoryMention ?? repositoryMentionAtCursor(original, editor.selectionStart);
      setRepositoryPickingPath(result.path);
      setRepositoryPickError(null);
      try {
        const merged = mergeRepositoryFileScope(activeChat, result.root, result.path);
        if (merged.changed) {
          const updated = await updateGroundingScopes(
            activeChat,
            { connectedScopes: merged.scopes },
            replaceChat,
          );
          replaceChat(updated);
          if (!current()) return;
        }
        const next = connectedFileInsertion(original, mention, editor, result.path);
        if (!next) return;
        setRepositoryReferences((current) =>
          mergeComposerRepositoryReference(current, repositoryReferenceFromResult(result)),
        );
        setDraft(next.value);
        setRepositoryMention(null);
        requestAnimationFrame(() => {
          if (!current() || editor.currentMarkdown !== next.value) return;
          editor.focus();
          editor.setSelectionRange(next.cursor, next.cursor);
        });
      } catch (error) {
        if (current()) setRepositoryPickError(formatRepositoryFocusError(error, t));
      } finally {
        if (current()) setRepositoryPickingPath(null);
      }
    },
    [activeChat, replaceChat, repositoryMention, setDraft, t, taRef],
  );
  const pickRepositoryResult = useCallback(
    (result: FilesSearchResult): void => {
      insertRepositoryFileReference(result).catch((error: unknown) => {
        setRepositoryPickError(formatRepositoryFocusError(error, t));
      });
    },
    [insertRepositoryFileReference, t],
  );

  const removeRepositoryReference = useCallback(
    (id: string): void => {
      const reference = repositoryReferences.find((item) => item.id === id);
      if (reference === undefined) return;
      setRepositoryReferences((current) => current.filter((item) => item.id !== id));
      setDraft(removeRepositoryReferenceFromDraft(draft, reference.path));
      requestAnimationFrame(() => {
        taRef.current?.focus();
      });
    },
    [draft, repositoryReferences, setDraft, taRef],
  );

  const handleDraftChange = useCallback(
    (next: string, cursor: number): number | void => {
      if (next === "") onEditorCleared();
      const revision = setDraft(next);
      if (cursor < 0) setRepositoryMention(null);
      else updateRepositoryMentionFromTextarea(next, cursor);
      return revision;
    },
    [setDraft, updateRepositoryMentionFromTextarea, onEditorCleared],
  );

  const handleDraftSelect = useCallback(
    (value: string, cursor: number): void => {
      if (repositoryMention === null) return;
      if (cursor < 0) setRepositoryMention(null);
      else updateRepositoryMentionFromTextarea(value, cursor);
    },
    [repositoryMention, updateRepositoryMentionFromTextarea],
  );

  // While the skill selection still loads, the Send button is unavailable and says so; Enter waits
  // the same way instead of refusing the send with a "could not be updated" error.
  const skillSelectionLoading = session.markdownSkill?.busy === true;
  const handleDraftKeyDown = useCallback(
    (event: ComposerKeyEvent, value: string): void => {
      if (repositoryPickerOpen) {
        const handled = handleRepositoryPickerKeyDown(event, {
          results: repositorySearch.results,
          highlightedIndex: repositoryHighlightedIndex,
          setHighlightedIndex: setRepositoryHighlightedIndex,
          closeMention: () => setRepositoryMention(null),
          pickResult: pickRepositoryResult,
        });
        if (handled) return;
      }
      if (!composerEnterSubmits(event) || skillSelectionLoading) return;
      // A send while an answer runs is refused with a reason, and the draft stays (#4371).
      if (sending) refuseSend();
      else
        sendAfterFiles(() => {
          sendTypedMessage(value);
        });
    },
    [
      refuseSend,
      sendAfterFiles,
      sending,
      pickRepositoryResult,
      repositoryHighlightedIndex,
      repositoryPickerOpen,
      repositorySearch.results,
      sendTypedMessage,
      skillSelectionLoading,
    ],
  );

  const composerBoxClassName = composerBoxClassNameFor(compact, voiceDialogActive);
  // Both composer layers stay mounted so the mode change can cross-fade, and each renders its own
  // copy of the controls. Toggle the native attribute in the commit ref so `inert` follows
  // `voiceDialogActive` rather than the transition: the outgoing layer leaves the focus order,
  // hit-testing, and the accessibility tree the instant the mode flips, leaving exactly one
  // reachable copy. Focus handoff reads the attribute itself (`closest("[inert]")` in
  // useModalInteractionLock), so exact presence on one layer and absence on the other is the
  // contract.
  const normalLayerRef = useCallback(
    (node: HTMLDivElement | null): void => {
      node?.toggleAttribute("inert", voiceDialogActive);
    },
    [voiceDialogActive],
  );
  const voiceLayerRef = useCallback(
    (node: HTMLDivElement | null): void => {
      node?.toggleAttribute("inert", !voiceDialogActive);
    },
    [voiceDialogActive],
  );

  const voiceAuraDataAttributes = composerVoiceAuraDataAttributes(voiceAura);
  const repositoryResultsId = composerRepositoryResultsId(
    repositoryPickerOpen,
    repositorySearch.results.length,
  );

  return (
    <div
      className={composerBoxClassName}
      data-voice-aura={voiceAuraDataAttributes.dataVoiceAura}
      data-voice-aura-state={voiceAuraDataAttributes.dataVoiceAuraState}
      data-voice-aura-intensity={voiceAuraDataAttributes.dataVoiceAuraIntensity}
    >
      <div
        ref={normalLayerRef}
        className={`${styles.composerLayer} ${styles.normalLayer}`}
        data-composer-layer="normal"
        aria-hidden={voiceDialogActive ? true : undefined}
      >
        <ComposerShell
          value={draft}
          placeholder={placeholder}
          input={
            <MarkdownComposer
              value={draft}
              valueRevision={session.draftRevision}
              placeholder={placeholder}
              inputRef={taRef}
              documentKey={activeChat?.id ?? "new-chat"}
              ariaLabel={t("chat.messageLabel")}
              ariaControls={repositoryResultsId}
              maxLength={MAX_DESKTOP_CHAT_INPUT_CHARS}
              onInput={session.noteDraft}
              onChange={handleDraftChange}
              onSelect={handleDraftSelect}
              onKeyDown={handleDraftKeyDown}
              labels={{
                code: t("chat.composer.code"),
                plainText: t("chat.composer.plainText"),
                language: t("chat.composer.codeLanguage"),
                continueText: t("chat.composer.continueText"),
                loading: t("chat.composer.codeLoading"),
                unavailable: t("chat.composer.codeUnavailable"),
                limit: t("chat.composer.inputLimit"),
                hint: t("chat.composer.markdownHint"),
              }}
            />
          }
          // Keep editing the next draft while the preceding answer streams.
          aboveInput={
            <>
              <AttachDropZone enabled={attachEnabled} onFiles={intake.add} />
              <AttachmentStrip
                attachments={pendingAttachments}
                reading={reading.files}
                onRemove={intake.remove}
              />
            </>
          }
          // A pasted screenshot or file joins the attachments like a dropped one.
          onPasteFiles={attachEnabled ? intake.add : undefined}
          belowInput={
            <>
              {repositoryPickerOpen ? (
                <ComposerRepositoryPickerInline
                  roots={repositoryRoots}
                  selectedRoot={selectedRepositoryRoot}
                  onRootChange={(next) => {
                    setSelectedRepositoryRoot(next);
                    setRepositoryHighlightedIndex(0);
                  }}
                  search={repositorySearch}
                  pickingPath={repositoryPickingPath}
                  highlightedIndex={repositoryHighlightedIndex}
                  pickError={repositoryPickError}
                  onPick={pickRepositoryResult}
                  onClose={() => setRepositoryMention(null)}
                />
              ) : null}
              <RepositoryReferenceStrip
                references={repositoryReferences}
                onRemove={removeRepositoryReference}
              />
              <ComposerControlNotices
                session={session}
                selectedModelCapability={selectedModelCapability}
              />
              {intake.refusals.map((refusal) => (
                <AttachRejectionAlert key={`${refusal.reason}:${refusal.mimeType}`} {...refusal} />
              ))}
              {/* Issue #152 / AC#1 + AC#4 — lifecycle status announcement next to the textarea so
                SR users hear the state without losing composer focus. Issue #495 — dictation
                inline dictation error. */}
              <ComposerStatusRow
                voiceDialogActive={voiceDialogActive}
                sendStatus={sendStatus}
                sendRefusals={sendRefusals}
                voiceDictationVisible={voiceDictationVisible}
                dictation={dictation}
              />
            </>
          }
          footer={
            <ChatComposerBar
              session={session}
              ready={ready}
              selectedModelCapability={selectedModelCapability}
              onAttachFiles={intake.add}
              voiceDictationVisible={voiceDictationVisible}
              dictation={dictation}
              micButtonRef={micButtonRef}
              voiceSpeechOutputVisible={voiceSpeechOutputVisible}
              voiceMuted={playback.snapshot.muted}
              onToggleVoiceMute={playback.toggleMute}
              playbackButtonRef={playbackButtonRef}
              voiceDialogAvailable={voiceDialogAvailable}
              voiceDialogActive={false}
              onToggleVoiceDialog={toggleVoiceDialog}
              voiceDialogButtonRef={normalVoiceDialogButtonRef}
              onSendRefusedWhileRunning={refuseSend}
              onSendRefusedWhileReading={
                reading.files.length > 0 ? (): void => sendAfterFiles(() => undefined) : undefined
              }
              onStopFocusReleased={() => inputRef.current?.focus()}
            />
          }
        />
      </div>
      <ComposerVoiceOverlay
        voiceAuraActive={voiceAura.active}
        announcedVoiceHeadline={announcedVoiceHeadline}
        voiceDialogAvailable={voiceDialogAvailable}
        voiceLayerRef={voiceLayerRef}
        voiceDialogActive={voiceDialogActive}
        partialUserTranscript={realtimeVoice.partialUserTranscript}
        realtimeVoiceMuted={realtimeVoice.muted}
        realtimeVoiceController={realtimeVoice}
        batchDialogue={batchDialogue}
        batchActive={batchActive}
        onUseFailedTranscript={useFailedTranscriptAsText}
        onToggleVoiceMute={realtimeVoice.toggleMute}
        playbackButtonRef={playbackButtonRef}
        onToggleVoiceDialog={toggleVoiceDialog}
        onDismissVoiceError={leaveVoiceDialog}
        voiceDialogButtonRef={voiceDialogButtonRef}
        compact={controlsNarrow}
        pendingAttachments={pendingAttachments}
        readingFiles={reading.files}
        onRemoveAttachment={intake.remove}
      />
    </div>
  );
}

// GEN-PERF-CHAT-014 — bail out of stream-flush renders: all props are primitives and the
// consumed contexts (settled state + actions + translate) keep their identity across a
// token flush, so the default shallow comparison is sufficient.
const ComposerCore = memo(ComposerCoreImpl);

// Deliverable: polished empty state when no messages are present and an active
// chat exists. Keep the center copy intentionally minimal so the composer
// remains the primary action.
interface EmptyComposerStateProps {
  readonly minimal?: boolean;
}

function EmptyComposerState({ minimal = false }: EmptyComposerStateProps): ReactNode {
  const t = useTranslate();
  if (minimal) {
    return (
      <div
        className="chatw-empty chatw-empty-minimal"
        role="note"
        aria-label={t("chat.conversationReady")}
      >
        <h2 className="chatw-empty-headline">{t("chat.empty.headline")}</h2>
      </div>
    );
  }
  return (
    <div className="chatw-empty">
      <h2 className="chatw-empty-headline">{t("chat.empty.headline")}</h2>
    </div>
  );
}

// Rendered when no chat has been selected yet (activeChat is undefined).
// Instructs the user to pick or start a chat from the project sidebar.
function NoChatState(): ReactNode {
  const t = useTranslate();
  return (
    <div className="chatw-empty-no-chat">
      <div className="chatw-empty-no-chat-icon" aria-hidden="true">
        <SparkIcon size={20} />
      </div>
      <p className="chatw-empty-no-chat-label">{t("chat.empty.noChat.title")}</p>
      <p className="chatw-empty-no-chat-hint">{t("chat.empty.noChat.hint")}</p>
    </div>
  );
}

// Extracted from activeGroundingSourceCount (SonarCloud S3358) — the folder-scope count: the
// list length when present, else 1 for the legacy single-scope field, else 0.
function groundingFolderCount(chat: Chat): number {
  if (chat.connectedScopes !== undefined) return chat.connectedScopes.length;
  if (chat.connectedScope !== undefined) return 1;
  return 0;
}

// Extracted from activeGroundingSourceCount (SonarCloud S3358) — the connector-scope count,
// mirroring groundingFolderCount for the local-knowledge (connector) scope fields.
function groundingConnectorCount(chat: Chat): number {
  if (chat.localKnowledgeScopes !== undefined) return chat.localKnowledgeScopes.length;
  if (chat.localKnowledgeScope !== undefined) return 1;
  return 0;
}

// #28 — When multiple grounding sources are active (multiple connectors, or a
// connector plus folder scopes), we cannot represent them as a single select
// value. Return the dedicated sentinel "multi" so the select shows a read-only
// "Multiple sources" summary label instead of silently showing only the first.
function activeGroundingSourceCount(chat: Chat): number {
  return groundingFolderCount(chat) + groundingConnectorCount(chat);
}

function groundedModeValue(chat: Chat): string {
  // Multi-source: more than one grounding scope of any kind.
  if (activeGroundingSourceCount(chat) > 1) return "multi";
  const firstLocalKnowledgeScope = chat.localKnowledgeScopes?.[0] ?? chat.localKnowledgeScope;
  if (firstLocalKnowledgeScope?.kind === "capsule") {
    return `capsule:${firstLocalKnowledgeScope.capsuleId}`;
  }
  if (firstLocalKnowledgeScope?.kind === "capsule-set") {
    return `capsule-set:${firstLocalKnowledgeScope.capsuleSetId}`;
  }
  if (hasFolderGroundingScope(chat)) return "files";
  return "none";
}

// GRD-009: the current connector (local-knowledge) scopes for a chat, normalising the legacy
// single-scope field into the list shape. Used so connecting a connector appends rather than
// replaces, keeping hybrid (folder + connector) grounding intact.
function currentConnectorScopes(chat: Chat): readonly ChatLocalKnowledgeScope[] {
  if (chat.localKnowledgeScopes !== undefined) return chat.localKnowledgeScopes;
  return chat.localKnowledgeScope !== undefined ? [chat.localKnowledgeScope] : [];
}

function hasFolderGroundingScope(chat: Chat | undefined): boolean {
  return (
    chat !== undefined &&
    (chat.connectedScope !== undefined ||
      (chat.connectedScopes !== undefined && chat.connectedScopes.length > 0))
  );
}

function hasConnectorGroundingScope(chat: Chat | undefined): boolean {
  return (
    chat !== undefined &&
    (chat.localKnowledgeScope !== undefined ||
      (chat.localKnowledgeScopes !== undefined && chat.localKnowledgeScopes.length > 0))
  );
}

function hasGitChangeGroundingScope(chat: Chat | undefined): boolean {
  return chat !== undefined && (chat.gitChangeScopes ?? []).length > 0;
}

function hasGroundingScope(chat: Chat | undefined): boolean {
  return (
    hasFolderGroundingScope(chat) ||
    hasConnectorGroundingScope(chat) ||
    hasGitChangeGroundingScope(chat)
  );
}

// A refusal holds only while a file is staged on a grounded chat; then it goes by itself
// (design-system/messages.html).
function heldAttachmentWarning(
  warning: ChatSessionApi["attachmentWarning"],
  stagedCount: number,
  chat: Chat | undefined,
): ChatSessionApi["attachmentWarning"] {
  if (warning?.kind !== "grounded-refused") return warning;
  return stagedCount > 0 && hasGroundingScope(chat) ? warning : undefined;
}

function isKnowledgePodUnavailable(error: unknown): boolean {
  return error instanceof ApiError && error.code === "KNOWLEDGE_POD_UNAVAILABLE";
}

function formatScopeUpdateError(error: unknown, t: I18nTranslate): string {
  // uiux-fix F041 (C171) — message first, machine code as trailing detail.
  return formatUserError(error, t("chat.error.scopeUpdate"));
}

interface ScopeOption {
  readonly value: string;
  readonly label: string;
  readonly badge?: string;
  readonly description?: string;
  readonly disabled?: boolean;
}

const UNAVAILABLE_CAPSULE_LABEL = "Knowledge Pod";
const UNAVAILABLE_CAPSULE_SET_LABEL = "Knowledge Pod Set";

// The bound Knowledge Pod that is not a selectable option (not ready, or hidden while the catalog
// refreshes) keeps its name and real state whenever the catalog lists it; only a pod the catalog
// does not list at all reads as unavailable.
function boundCapsuleOption(
  selectedValue: string,
  knownCapsules: readonly CapsuleListEntry[],
  t: I18nTranslate,
): ScopeOption {
  const known = knownCapsules.find((capsule) => `capsule:${capsule.id}` === selectedValue);
  if (known === undefined) {
    return {
      value: selectedValue,
      // uiux-fix F041 (C173) — "(unavailable)" matches the capsule-set degraded
      // suffix; two different words previously named the same state.
      label: t("chat.grounding.unavailable", {
        label: UNAVAILABLE_CAPSULE_LABEL,
      }),
      disabled: true,
    };
  }
  return {
    value: selectedValue,
    label: capsuleNameWithState(known, t, (name) => t("chat.grounding.capsule", { name })),
    disabled: true,
  };
}

// The option badge and description of a Knowledge Pod guidance, in the user's language. The wording
// lives in the Local Knowledge catalog; the guidance itself is a closed code.
function guidanceOption(
  guidance: KnowledgePodUiGuidance | undefined,
  lk: LocalKnowledgeTranslate,
): Pick<ScopeOption, "badge" | "description"> {
  if (guidance === undefined) return {};
  const { label, description } = knowledgePodGuidanceText(guidance, lk);
  return { badge: label, description };
}

// `capsules` are the selectable (ready) pods; `knownCapsules` is every listed pod in any state.
function capsuleOptions(
  chat: Chat,
  capsules: readonly CapsuleListEntry[],
  knownCapsules: readonly CapsuleListEntry[],
  t: I18nTranslate,
  lk: LocalKnowledgeTranslate,
): readonly ScopeOption[] {
  const options = capsules.map((capsule) => ({
    value: `capsule:${capsule.id}`,
    label: t("chat.grounding.capsule", { name: capsule.displayName }),
    ...guidanceOption(capsule.knowledgePod?.guidance, lk),
  }));
  const selectedValue = groundedModeValue(chat);
  if (!selectedValue.startsWith("capsule:")) {
    return options;
  }
  if (options.some((option) => option.value === selectedValue)) {
    return options;
  }
  return [...options, boundCapsuleOption(selectedValue, knownCapsules, t)];
}

function capsuleSetOptions(
  chat: Chat,
  capsuleSets: readonly CapsuleSetListEntry[],
  t: I18nTranslate,
  lk: LocalKnowledgeTranslate,
): readonly ScopeOption[] {
  const options = capsuleSets.map((capsuleSet) => ({
    value: `capsule-set:${capsuleSet.id}`,
    label: t("chat.grounding.capsuleSet", { name: capsuleSet.displayName }),
    ...guidanceOption(capsuleSet.knowledgePod?.guidance, lk),
  }));
  const selectedValue = groundedModeValue(chat);
  if (!selectedValue.startsWith("capsule-set:")) {
    return options;
  }
  if (options.some((option) => option.value === selectedValue)) {
    return options;
  }
  return [
    ...options,
    {
      value: selectedValue,
      label: t("chat.grounding.unavailable", {
        label: UNAVAILABLE_CAPSULE_SET_LABEL,
      }),
      disabled: true,
    },
  ];
}

// uiux-fix F041 (C172) — the capsule/set catalog is loaded ONCE at the scope-header level and
// shared by the grounding select and the connector pills; its cache, refresh policy and
// diagnostics live in ./knowledge-catalog.
export { clearKnowledgeCatalogCacheForTests } from "./knowledge-catalog";

// The "Model only" branch clears active sources after explicit confirmation.
async function disconnectAllGroundingScopes(
  chat: Chat,
  t: I18nTranslate,
  onChatChanged: (chat: Chat) => void,
): Promise<void> {
  const sourceCount = activeGroundingSourceCount(chat);
  if (sourceCount > 0) {
    const confirmed = window.confirm(
      t("chat.grounding.disconnectConfirm", {
        count: sourceCount,
        sourceLabel:
          sourceCount === 1 ? t("chat.grounding.sourceSingular") : t("chat.grounding.sourcePlural"),
      }),
    );
    if (!confirmed) return;
  }
  const updated = await updateGroundingScopes(
    chat,
    { connectedScopes: null, localKnowledgeScopes: null },
    onChatChanged,
  );
  onChatChanged(updated);
}

// Extracted from LocalKnowledgeScopeControl's handleChange (SonarCloud S3776) — the "Live files"
// branch.
async function connectLiveFilesScope(
  chat: Chat,
  onChatChanged: (chat: Chat) => void,
): Promise<void> {
  const updated = await updateGroundingScopes(chat, { localKnowledgeScopes: null }, onChatChanged);
  onChatChanged(updated);
}

// Extracted from LocalKnowledgeScopeControl's handleChange (SonarCloud S3776) — the
// "capsule-set:" branch. GRD-009: additive + non-destructive. The server fully supports hybrid
// grounding (folder scopes + connectors, RRF over both, 16-each cap), so connecting a connector
// must NOT clear connected folders (no `connectedScopes: null`) or drop already-bound connectors.
// Append to the existing list (deduped); the BFF enforces the cap.
async function connectCapsuleSetScope(
  chat: Chat,
  capsuleSetId: string,
  onChatChanged: (chat: Chat) => void,
): Promise<void> {
  const scope: ChatLocalKnowledgeScope = {
    kind: "capsule-set",
    capsuleSetId: capsuleSetId as Extract<
      ChatLocalKnowledgeScope,
      { readonly kind: "capsule-set" }
    >["capsuleSetId"],
    connectedAtMs: Date.now(),
  };
  const current = currentConnectorScopes(chat);
  const next = current.some(
    (s) => s.kind === "capsule-set" && s.capsuleSetId === scope.capsuleSetId,
  )
    ? current
    : [...current, scope];
  const updated = await updateGroundingScopes(chat, { localKnowledgeScopes: next }, onChatChanged);
  onChatChanged(updated);
}

// Extracted from LocalKnowledgeScopeControl's handleChange (SonarCloud S3776) — the "capsule:"
// branch (see capsule-set branch above for the additive/non-destructive rationale).
async function connectCapsuleScope(
  chat: Chat,
  capsuleId: string,
  onChatChanged: (chat: Chat) => void,
): Promise<void> {
  const scope: ChatLocalKnowledgeScope = {
    kind: "capsule",
    capsuleId: capsuleId as Extract<
      ChatLocalKnowledgeScope,
      { readonly kind: "capsule" }
    >["capsuleId"],
    connectedAtMs: Date.now(),
  };
  const current = currentConnectorScopes(chat);
  const next = current.some((s) => s.kind === "capsule" && s.capsuleId === scope.capsuleId)
    ? current
    : [...current, scope];
  const updated = await updateGroundingScopes(chat, { localKnowledgeScopes: next }, onChatChanged);
  onChatChanged(updated);
}

// Extracted from LocalKnowledgeScopeControl's handleChange (SonarCloud S3776) — the classifier
// that dispatches the selected <select> value to its handler. Same value-space and behavior as
// the original if-chain (unmatched values are a no-op, matching the original's fall-through).
async function applyLocalKnowledgeScopeChange(
  value: string,
  chat: Chat,
  t: I18nTranslate,
  onChatChanged: (chat: Chat) => void,
): Promise<void> {
  if (value === "none") return disconnectAllGroundingScopes(chat, t, onChatChanged);
  if (value === "files") return connectLiveFilesScope(chat, onChatChanged);
  if (value.startsWith("capsule-set:")) {
    return connectCapsuleSetScope(chat, value.slice("capsule-set:".length), onChatChanged);
  }
  if (value.startsWith("capsule:")) {
    return connectCapsuleScope(chat, value.slice("capsule:".length), onChatChanged);
  }
}

// Audit F-12 — a disabled option must say why. Choosing "Live Files context" only removes the
// connected Knowledge Pods, so with several folder or file scopes and no pod it would change
// nothing (#4987).
function liveFilesDisabledHint(chat: Chat, t: I18nTranslate): string | undefined {
  if (!hasFolderGroundingScope(chat)) return t("chat.grounding.liveFilesUnavailableHint");
  if (groundingFolderCount(chat) > 1 && !hasConnectorGroundingScope(chat)) {
    return t("chat.grounding.liveFilesMultipleSourcesHint");
  }
  return undefined;
}

function staticGroundingOptions(
  value: string,
  loading: boolean,
  liveFilesHint: string | undefined,
  t: I18nTranslate,
  noneLabel: string,
): ScopeOption[] {
  const options: ScopeOption[] = [
    { value: "none", label: noneLabel, disabled: loading },
    {
      value: "files",
      label: t("chat.grounding.liveFiles"),
      disabled: loading || liveFilesHint !== undefined,
      ...(liveFilesHint === undefined ? {} : { description: liveFilesHint }),
    },
  ];
  if (value === "multi") {
    options.push({
      value: "multi",
      label: t("chat.grounding.multiple"),
      disabled: true,
    });
  }
  return options;
}

function catalogGroundingOption(option: ScopeOption, loading: boolean): ScopeOption {
  return loading ? { ...option, disabled: true } : option;
}

function catalogGroundingOptions(
  capsuleChoices: readonly ScopeOption[],
  capsuleSetChoices: readonly ScopeOption[],
  loading: boolean,
): ScopeOption[] {
  return [
    ...capsuleChoices.map((capsule) => catalogGroundingOption(capsule, loading)),
    ...capsuleSetChoices.map((capsuleSet) => catalogGroundingOption(capsuleSet, loading)),
  ];
}

function GroundingModeSelect({
  value,
  noneLabel,
  loading,
  disabled,
  liveFilesHint,
  capsuleChoices,
  capsuleSetChoices,
  t,
  onOpen,
  onValueChange,
}: {
  readonly value: string;
  readonly noneLabel: string;
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly liveFilesHint: string | undefined;
  readonly capsuleChoices: readonly ScopeOption[];
  readonly capsuleSetChoices: readonly ScopeOption[];
  readonly t: I18nTranslate;
  readonly onOpen: () => void;
  readonly onValueChange: (next: string) => void;
}): ReactNode {
  const options = [
    ...staticGroundingOptions(value, loading, liveFilesHint, t, noneLabel),
    ...catalogGroundingOptions(capsuleChoices, capsuleSetChoices, loading),
  ];
  return (
    <KeikoSelect
      triggerClassName={`scope-grounding-select ${scopeNoticeStyles.cmpGroundingSelect}`}
      value={value}
      disabled={disabled}
      ariaLabel={t("chat.grounding.mode")}
      menuTitle={t("chat.grounding.strategy")}
      onOpen={onOpen}
      sections={[{ options }]}
      onValueChange={onValueChange}
    />
  );
}

function GroundingCatalogStatus({
  loading,
  empty,
  emptyLabel,
  error,
  onRetry,
  t,
}: {
  readonly loading: boolean;
  readonly empty: boolean;
  /** Absent while something else is active (a Jira Pod): no empty sentence then. */
  readonly emptyLabel: string | undefined;
  readonly error: string | null;
  /** Present only when the catalog itself failed to load: a failed load is retryable, not empty. */
  readonly onRetry: (() => void) | undefined;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <>
      {loading ? (
        <span className="scope-connect-hint" role="status" aria-live="polite">
          {t("chat.grounding.catalogLoading")}
        </span>
      ) : null}
      {empty && emptyLabel !== undefined ? (
        <span className="scope-connect-hint">{emptyLabel}</span>
      ) : null}
      {error !== null ? (
        <span role="alert" className="scope-connect-error">
          {error}
        </span>
      ) : null}
      {onRetry !== undefined ? (
        <button type="button" className="scope-connect-btn" onClick={onRetry}>
          {t("chat.grounding.catalogRetry")}
        </button>
      ) : null}
    </>
  );
}

interface KnowledgeScopeChoices {
  readonly capsuleChoices: readonly ScopeOption[];
  readonly capsuleSetChoices: readonly ScopeOption[];
  readonly catalogEmpty: boolean;
}

// While a refresh has nothing to show (the first load, or after a failed one) no pod reads as
// selectable: only the bound scope stays visible (by name and real state) as a disabled row. A
// refresh that still holds a good snapshot keeps the known pods listed and selectable.
function knowledgeScopeChoices(
  chat: Chat,
  catalog: KnowledgeCatalog,
  t: I18nTranslate,
  lk: LocalKnowledgeTranslate,
): KnowledgeScopeChoices {
  const { capsules, capsuleSets, loadError } = catalog;
  const loading = catalog.loading && !catalog.refreshing;
  const readyCapsules = loading ? [] : capsules.filter(isReadyCapsule);
  const selectableSets = loading ? [] : capsuleSets.filter(isReadyCapsuleSet);
  const capsuleSetChoices = capsuleSetOptions(chat, selectableSets, t, lk);
  return {
    capsuleChoices: capsuleOptions(chat, readyCapsules, capsules, t, lk),
    capsuleSetChoices,
    // "No ready pods" is only true when the load succeeded: a failed load is an error, not empty.
    catalogEmpty:
      !loading &&
      loadError === null &&
      capsules.every((capsule) => !isReadyCapsule(capsule)) &&
      selectableSets.length === 0,
  };
}

// With a Jira Pod on, the picker keeps the product's ordinary terms: its "none" entry names what is
// active instead of claiming there are no sources, and no empty-catalog sentence contradicts the
// Pod that is on (#4371).
function groundingTerminology(
  chat: Chat,
  t: I18nTranslate,
): { label: string; none: string; empty: string | undefined } {
  if (chat.jiraPodBinding !== undefined || chat.githubPodBinding !== undefined)
    return {
      label: t("chat.grounding.label"),
      none: t(livePodGroundingKey(chat)),
      empty: undefined,
    };
  return {
    label: t("chat.grounding.label"),
    none: t("chat.grounding.modelOnly"),
    empty: t("chat.grounding.catalogEmpty"),
  };
}

function livePodGroundingKey(
  chat: Chat,
): "chat.grounding.jiraOnly" | "chat.grounding.githubOnly" | "chat.grounding.jiraAndGithub" {
  if (chat.githubPodBinding === undefined) return "chat.grounding.jiraOnly";
  return chat.jiraPodBinding === undefined
    ? "chat.grounding.githubOnly"
    : "chat.grounding.jiraAndGithub";
}

function LocalKnowledgeScopeControl({
  chat,
  onChatChanged,
  catalog,
  connected,
}: {
  readonly chat: Chat;
  readonly onChatChanged: (chat: Chat) => void;
  readonly catalog: KnowledgeCatalog;
  readonly connected: boolean;
}): ReactNode {
  const t = useTranslate();
  const lk = useLocalKnowledgeTranslate();
  const { refresh, refreshOnPickerOpen } = catalog;
  // A refresh that still serves the last good snapshot neither hides nor disables the picker.
  const loading = catalog.loading && !catalog.refreshing;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleChange(value: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await applyLocalKnowledgeScopeChange(value, chat, t, onChatChanged);
    } catch (error_) {
      setError(formatScopeUpdateError(error_, t));
      // The list offered a pod the server no longer has: the scope stays as it was, and the list is
      // read again so the pod disappears from it (#4371).
      if (isKnowledgePodUnavailable(error_)) refresh();
    } finally {
      setBusy(false);
    }
  }

  const value = groundedModeValue(chat);
  const terminology = groundingTerminology(chat, t);
  const { capsuleChoices, capsuleSetChoices, catalogEmpty } = knowledgeScopeChoices(
    chat,
    catalog,
    t,
    lk,
  );
  // C172 — a catalog load failure surfaces here too, with a retry; an update error wins.
  // A lost browser connection is the header's to say; the catalog reloads once it is back.
  const loadFailure =
    catalog.loadError === null || isBrowserSessionRequired(catalog.loadError)
      ? null
      : formatScopeUpdateError(catalog.loadError, t);
  const displayedError = error ?? loadFailure;
  const controlsDisabled = busy || loading;
  // uiux-fix F041 (C178) — classed instead of inline-styled (theme/hover/focus
  // layer lives in globals.css; the select was the shell's only raw UA widget).
  return (
    <div
      className={`scope-grounding ${scopeNoticeStyles.cmpGrounding}`}
      data-connected={connected ? "true" : "false"}
    >
      <span className="scope-grounding-label mono">{terminology.label}</span>
      <GroundingModeSelect
        value={value}
        noneLabel={terminology.none}
        loading={loading}
        disabled={controlsDisabled}
        liveFilesHint={liveFilesDisabledHint(chat, t)}
        capsuleChoices={capsuleChoices}
        capsuleSetChoices={capsuleSetChoices}
        t={t}
        onOpen={refreshOnPickerOpen}
        onValueChange={(next) => {
          void handleChange(next);
        }}
      />
      <GroundingCatalogStatus
        loading={loading}
        empty={catalogEmpty && !connected}
        emptyLabel={terminology.empty}
        error={displayedError}
        onRetry={error === null && loadFailure !== null ? refresh : undefined}
        t={t}
      />
    </div>
  );
}

// uiux-fix F041 (C172) — the same catalog load that feeds the grounding select's option lists
// also names the connector pills, so a connected capsule/capsule-set shows its display name
// instead of a raw id (ConnectorScopePill falls back to the id when a key is absent).
// A pod that is listed but not ready keeps its name and shows its real state.
function connectorScopeLabels(
  catalog: KnowledgeCatalog,
  t: I18nTranslate,
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const capsule of catalog.capsules) {
    labels.set(`capsule:${capsule.id}`, capsuleNameWithState(capsule, t));
  }
  for (const capsuleSet of catalog.capsuleSets) {
    labels.set(`set:${capsuleSet.id}`, capsuleSet.displayName);
  }
  return labels;
}

function sourceSummary(
  chat: Chat,
  catalog: KnowledgeCatalog,
  labels: ReadonlyMap<string, string>,
  t: I18nTranslate,
  lk: LocalKnowledgeTranslate,
): Omit<SourceListProps, "children" | "failed"> {
  const folders = effectiveScopes(chat);
  const scopes = effectiveLocalKnowledgeScopes(chat);
  const count = folders.length + scopes.length;
  const names =
    count > 2
      ? []
      : [
          ...folders.map((scope) => ({
            key: connectedScopeSignature([scope]),
            title: connectedScopeFullPath(scope),
            name: connectedScopeLabel(scope, t),
          })),
          ...scopes.map((scope) => ({
            key: scopeKey(scope),
            name: scopeLabel(scope, labels, catalog.loaded, lk),
          })),
        ];
  const ready = new Set<string>();
  for (const pod of catalog.capsules) {
    if (pod.lifecycleState === "ready" && isReadyCapsule(pod)) ready.add(`capsule:${pod.id}`);
  }
  for (const set of catalog.capsuleSets) {
    if (isReadyCapsuleSet(set)) ready.add(`set:${set.id}`);
  }
  const unavailable = catalog.loaded
    ? scopes.filter((scope) => !ready.has(scopeKey(scope))).length
    : 0;
  return { count, names, unavailable, checking: scopes.length > 0 && !catalog.loaded };
}

interface ChatScopeHeaderProps {
  readonly chat: Chat;
  readonly onChatChanged: (chat: Chat) => void;
  readonly memoryControl?: ReactNode;
  readonly pendingGitChangeComparisons?: readonly WorkspaceLinkedGitChangeComparison[];
}

function ChatScopeHeaderImpl(props: ChatScopeHeaderProps): ReactNode {
  const { chat, onChatChanged, memoryControl, pendingGitChangeComparisons } = props;
  // uiux-fix F041 (C172) — one catalog load feeds both the connector-pill display
  // names and the grounding select's option lists.
  const catalog = useKnowledgeCatalog(currentConnectorScopes(chat));
  const t = useTranslate();
  const labels = connectorScopeLabels(catalog, t);
  const summary = sourceSummary(chat, catalog, labels, t, useLocalKnowledgeTranslate());
  // uiux-fix F041 (C178/C179) — layout moved from inline styles to the
  // .chat-scope-header rule in globals.css (16px inset, themeable).
  const pendingGitChanges = pendingGitChangeComparisons ?? [];
  const connected = hasGroundingScope(chat) || pendingGitChanges.length > 0;
  return (
    <div
      className={`chat-scope-header ${scopeNoticeStyles.cmpScopeHeader}`}
      data-grounded={connected ? "true" : "false"}
    >
      <LocalKnowledgeScopeControl
        chat={chat}
        onChatChanged={onChatChanged}
        catalog={catalog}
        connected={connected}
      />
      {memoryControl !== undefined && (
        <div className="chat-scope-header-actions">{memoryControl}</div>
      )}
      <ChatScopeNotice chat={chat} />
      <ChatSourceList
        key={chat.id + String(summary.count > 0)}
        {...summary}
        failed={catalog.loadError !== null && currentConnectorScopes(chat).length > 0}
      >
        <ConnectedScopePill chat={chat} onDisconnect={onChatChanged} />
        <ConnectorScopePill
          chat={chat}
          onDisconnect={onChatChanged}
          labels={labels}
          labelsSettled={(!catalog.loading || catalog.refreshing) && catalog.loadError === null}
        />
      </ChatSourceList>
      {/* Issue #3400 — the git-change comparison connected via the Git window's "Connect to
          Chat" action renders here, alongside the grounding scope control, so its current /
          stale / blocked status and refresh/disconnect actions are visible where a turn is
          actually sent. Renders nothing when the chat has no connected git-change scope. */}
      <GitChangeScopePill
        chat={chat}
        pendingComparisons={pendingGitChanges}
        onDisconnect={onChatChanged}
        onRefreshed={onChatChanged}
      />
      <ChatAppDataNotice chat={chat} />
    </div>
  );
}

// GEN-PERF-CHAT-014 — `chat` keeps identity across a token flush, `onChatChanged` is a
// stable action, and `memoryControl` is memoized at the call site, so the memo skips the
// per-frame stream re-render (this header runs the knowledge-catalog hook — the single
// most expensive sibling of the message list).
const ChatScopeHeader = memo(ChatScopeHeaderImpl);

// Issue #185 — surface the latest grounded answer's citations + uncertainty + omitted-count
// directly under the assistant bubble it explains. Hidden when there is no grounded turn yet
// or when the active chat carries no connectedScope binding (regular gateway chats never
// produce one). Rendered inside the role="log" conversation container, which already announces
// additions politely — no own aria-live (uiux-fix F040 C167: nested live regions caused double
// announcements of the same update).
// ADR-0057 D2 — the path-free context-assembly aggregate is carried on the folder/repo pack
// summary (connected-context answers, and the folder leg of hybrid answers). Local-knowledge
// answers and legacy packs have no such summary; the panel self-guards (renders null) on undefined.
function contextSummaryOf(
  answer: GroundedAnswerWire | undefined,
): GroundedAnswerContextSummaryWire | undefined {
  if (answer === undefined) return undefined;
  if (answer.groundingKind === "connected-context") return answer.contextPack.contextSummary;
  if (answer.groundingKind === "hybrid") return answer.contextPack.folder.contextSummary;
  return undefined;
}

function GroundedAnswerPanelImpl({
  chat,
  busy,
}: {
  readonly chat: Chat | undefined;
  readonly busy: boolean;
}): ReactNode {
  if (chat === undefined) return null;
  // Show the grounded panel when the chat has ANY scope binding (folder or connector, singular or
  // plural). This covers the legacy single-source fields and the #532/#189 plural list fields.
  if (!hasGroundingScope(chat)) return null;
  if (!busy) return null;
  return (
    <div className="chatw-grounded">
      <GroundedAnswer answer={undefined} busy={busy} />
    </div>
  );
}

// Shared shape of MemoryActionCard's async action runner, threaded into each per-kind card below.
// A callback may resolve to a sentence that the settled message adds to its success message.
type MemoryActionRunner = (
  actionCallback: () => Promise<string | undefined | void>,
  successMessage: string,
  errorMessage: string,
) => void;

function MemoryActionCandidateCard({
  action,
}: {
  readonly action: Extract<ConversationMemoryActionWire, { readonly kind: "candidate" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <article className="chat-memory-action">
      <div className="chat-memory-action-head">
        <strong>{action.scopeLabel}</strong>
        <span>
          {t(
            action.status === "accepted"
              ? "chat.memory.rememberedStatement"
              : "chat.memory.notUsed",
          )}
        </span>
      </div>
      <p>{action.body}</p>
    </article>
  );
}

/** The sentence a Forget adds when a running Coding task holds, or may hold, the memory. */
function LiveCodingSessionSentence({
  hold,
}: {
  readonly hold: LiveCodingSessionMemoryHold | undefined;
}): ReactNode {
  const t = useTranslate();
  return <LiveCodingSessionWarning hold={hold} translate={t} />;
}

// Extracted from MemoryActionCard (SonarCloud S3776) — the "update" kind's card.
function MemoryActionUpdateCard({
  action,
}: {
  readonly action: Extract<ConversationMemoryActionWire, { readonly kind: "update" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <article className="chat-memory-action">
      <div className="chat-memory-action-head">
        <strong>{t("chat.memory.updateDetected")}</strong>
        <span>{action.memoryId}</span>
      </div>
      <p>
        {action.bodyPatch !== undefined
          ? t("chat.memory.suggestedUpdate", { body: action.bodyPatch })
          : t("chat.memory.suggestedUpdateFallback")}
      </p>
    </article>
  );
}

// Extracted from MemoryActionForgetCard (SonarCloud S3358) — the three action-button states
// (plain forget / review-then-confirm / confirm-or-cancel), previously a nested ternary chain
// picking between three JSX blocks in the card body. Exported so ChatWindow.test.tsx can drive
// the busy-guard branches directly — the guarded (busy) states this button ships are for a
// review/cancel click that arrives while ANOTHER action on the same card is in flight, a
// combination the full ChatWindow render can't reach because busy only ever turns true once
// `executeForget` itself has been invoked (see ChatWindow.test.tsx for detail).
export function MemoryActionForgetButtons({
  action,
  busy,
  confirmForget,
  forgetConfirmText,
  executeForget,
  clearError,
  setConfirmForget,
  setForgetConfirmText,
  t,
}: {
  readonly action: Extract<ConversationMemoryActionWire, { readonly kind: "forget" }>;
  readonly busy: boolean;
  readonly confirmForget: boolean;
  readonly forgetConfirmText: string;
  readonly executeForget: () => void;
  readonly clearError: () => void;
  readonly setConfirmForget: Dispatch<SetStateAction<boolean>>;
  readonly setForgetConfirmText: Dispatch<SetStateAction<string>>;
  readonly t: I18nTranslate;
}): ReactNode {
  if (!action.requiresConfirmation) {
    return (
      <button type="button" disabled={busy} aria-busy={busy} onClick={executeForget}>
        {t("chat.memory.forget")}
      </button>
    );
  }
  if (!confirmForget) {
    return (
      <button
        type="button"
        disabled={busy}
        aria-busy={busy}
        onClick={() => {
          if (busy) return;
          clearError();
          setConfirmForget(true);
          setForgetConfirmText("");
        }}
      >
        {t("chat.memory.reviewForget")}
      </button>
    );
  }
  return (
    <>
      <button
        type="button"
        disabled={busy || forgetConfirmText !== "FORGET"}
        aria-busy={busy}
        onClick={executeForget}
      >
        {t("chat.memory.forgetPermanently")}
      </button>
      <button
        type="button"
        disabled={busy}
        aria-busy={busy}
        onClick={() => {
          if (busy) return;
          clearError();
          setConfirmForget(false);
          setForgetConfirmText("");
        }}
      >
        {t("common.cancel")}
      </button>
    </>
  );
}

// Extracted from MemoryActionCard (SonarCloud S3776) — the "forget" kind's card. `confirmForget`
// and `forgetConfirmText` were previously parent state used only by this branch; they move down
// with it (each action instance keeps a stable React key, so this is not a behavior change — see
// the render site's key expression).
function MemoryActionForgetCard({
  action,
  busy,
  error,
  runAction,
  forgetMemoryAction,
  clearError,
}: {
  readonly action: Extract<ConversationMemoryActionWire, { readonly kind: "forget" }>;
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly runAction: MemoryActionRunner;
  readonly forgetMemoryAction: (
    memoryId: string,
  ) => Promise<LiveCodingSessionMemoryHold | undefined>;
  readonly clearError: () => void;
}): ReactNode {
  const t = useTranslate();
  const [confirmForget, setConfirmForget] = useState(false);
  const [forgetConfirmText, setForgetConfirmText] = useState("");
  const executeForget = (): void => {
    if (busy) return;
    if (action.requiresConfirmation && forgetConfirmText !== "FORGET") return;
    runAction(
      () =>
        forgetMemoryAction(action.memoryId).then((hold) => {
          setConfirmForget(false);
          setForgetConfirmText("");
          const sentence = liveCodingSessionSentenceKey(hold);
          return sentence === undefined ? undefined : t(sentence);
        }),
      t("chat.memory.forgetCompleted"),
      t("chat.memory.forgetError"),
    );
  };
  return (
    <article className={`chat-memory-action${confirmForget ? " ai-danger" : ""}`}>
      <div className={`chat-memory-action-head${confirmForget ? " ai-danger-h" : ""}`}>
        {confirmForget ? (
          <span className="ic" aria-hidden="true">
            !
          </span>
        ) : null}
        <strong>{t("chat.memory.forgetDetected")}</strong>
        <span>
          {action.requiresConfirmation ? t("chat.memory.confirmationRequired") : action.memoryId}
        </span>
      </div>
      <p>{t("chat.memory.forgetMatched", { id: action.memoryId })}</p>
      {confirmForget ? (
        <label className="chat-memory-confirm">
          <span>{`Type FORGET to remove ${action.memoryId}.`}</span>
          <input
            value={forgetConfirmText}
            onChange={(event) => setForgetConfirmText(event.currentTarget.value)}
            autoComplete="off"
          />
        </label>
      ) : null}
      <div className="chat-memory-action-buttons">
        <MemoryActionForgetButtons
          action={action}
          busy={busy}
          confirmForget={confirmForget}
          forgetConfirmText={forgetConfirmText}
          executeForget={executeForget}
          clearError={clearError}
          setConfirmForget={setConfirmForget}
          setForgetConfirmText={setForgetConfirmText}
          t={t}
        />
      </div>
      {error !== undefined ? (
        <ErrorNoticeFromError
          error={error}
          fallback={t("chat.error.memoryUpdate")}
          onDismiss={clearError}
        />
      ) : null}
    </article>
  );
}

// Extracted from MemoryActionCard (SonarCloud S3776) — the "rejected" kind's card.
// #28 — explicit case for kind "rejected" (memory proposal declined by the governed capture
// pipeline). Previously fell through to the default with the misleading title "MemoriaViva
// action not created".
function MemoryActionRejectedCard({
  action,
}: {
  readonly action: Extract<ConversationMemoryActionWire, { readonly kind: "rejected" }>;
}): ReactNode {
  const t = useTranslate();
  return (
    <article className="chat-memory-action">
      <p>{t(memoryRefusalSentenceKey(action.reason))}</p>
    </article>
  );
}

type MemoryRefusalSentenceKey = Parameters<I18nTranslate>[0];

const MEMORY_REFUSAL_SENTENCE_KEYS: Readonly<Record<string, MemoryRefusalSentenceKey>> = {
  "ambiguous-forget": "chat.memory.refusal.whichMemory",
  "ambiguous-update": "chat.memory.refusal.whichMemory",
  "forget-not-applied": "chat.memory.refusal.forgetFailed",
  "suppressed-by-forget": "chat.memory.refusal.forgotten",
  "suppressed-by-rejection": "chat.memory.refusal.forgotten",
  "credential-shape": "chat.memory.refusal.secret",
  "private-credential-path": "chat.memory.refusal.secret",
  "provider-base-url": "chat.memory.refusal.secret",
  "customer-identifier": "chat.memory.refusal.sensitive",
  "denied-category": "chat.memory.refusal.sensitive",
  "restricted-sensitivity": "chat.memory.refusal.sensitive",
  "sensitive-memory-requires-approval": "chat.memory.refusal.sensitive",
};

// The closed reason stays in the Activity Log; the person reads one plain sentence.
function memoryRefusalSentenceKey(reason: string): MemoryRefusalSentenceKey {
  return MEMORY_REFUSAL_SENTENCE_KEYS[reason] ?? "chat.memory.refusal.notSaved";
}

function memoryStatementSentenceKeys(
  action: ConversationMemoryActionWire,
): readonly MemoryRefusalSentenceKey[] {
  if (action.kind === "forget" && action.forgotten === true) {
    // A running Coding task keeps what it already received: the Forget never promises more.
    const sentence = liveCodingSessionSentenceKey(action.liveCodingSessionKeeps);
    return sentence === undefined
      ? ["chat.memory.forgottenStatement"]
      : ["chat.memory.forgottenStatement", sentence];
  }
  if (action.kind === "rejected" && action.explicitStatement === true) {
    return [memoryRefusalSentenceKey(action.reason)];
  }
  if (action.kind === "candidate" && action.status === "accepted" && action.explicitStatement) {
    return ["chat.memory.rememberedStatement"];
  }
  return [];
}

function memoryStatementKeys(
  actions: readonly ConversationMemoryActionWire[],
): readonly MemoryRefusalSentenceKey[] {
  return [...new Set(actions.flatMap((action) => memoryStatementSentenceKeys(action)))];
}

// What a clear "Merke dir" or "Vergiss das" did. The person said it in the chat, so the answer is
// in the chat, not behind the memory disclosure. The region is mounted before any result exists,
// because a screen reader announces only a change inside a region it already knows. A new turn
// remounts the sentences, so the same answer twice is announced twice; opening the disclosure,
// whose cards show the same results, only hides them and announces nothing.
function MemoryStatementResults({
  latestMemory,
  shown,
}: {
  readonly latestMemory: ConversationMemoryResultWire | undefined;
  readonly shown: boolean;
}): ReactNode {
  const t = useTranslate();
  const [announced, setAnnounced] = useState({ memory: latestMemory, turn: 0 });
  if (announced.memory !== latestMemory) {
    setAnnounced({ memory: latestMemory, turn: announced.turn + 1 });
  }
  const keys = memoryStatementKeys(latestMemory?.actions ?? []);
  return (
    <div
      className={shown && keys.length > 0 ? "chat-memory-panel" : "sr-only"}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="chat-memory-statements"
    >
      <Fragment key={announced.turn}>
        {keys.map((key) => (
          <p
            key={key}
            className={
              // The live-task warning reads as body text that follows the reader's size.
              key.startsWith("memory.liveCodingSession")
                ? `chat-memory-summary ${LIVE_CODING_SESSION_WARNING_CLASS}`
                : "chat-memory-summary"
            }
          >
            {t(key)}
          </p>
        ))}
      </Fragment>
    </div>
  );
}

function MemoryActionCard({
  action,
  forgetMemoryAction,
  onActionSettled,
}: {
  readonly action: ConversationMemoryActionWire;
  readonly forgetMemoryAction: (
    memoryId: string,
  ) => Promise<LiveCodingSessionMemoryHold | undefined>;
  readonly onActionSettled: (message: string) => void;
}): ReactNode {
  const t = useTranslate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const clearError = useCallback(() => setError(undefined), []);
  const runAction: MemoryActionRunner = useCallback(
    (actionCallback, successMessage, errorMessage) => {
      if (busy) return;
      setBusy(true);
      setError(undefined);
      actionCallback()
        .then((addition) => {
          onActionSettled(
            typeof addition === "string" ? `${successMessage} ${addition}` : successMessage,
          );
        })
        .catch((error) => {
          setError(error instanceof Error ? error.message : errorMessage);
        })
        .finally(() => setBusy(false));
    },
    [busy, onActionSettled],
  );
  if (action.kind === "candidate") {
    return <MemoryActionCandidateCard action={action} />;
  }
  if (action.kind === "update") {
    return <MemoryActionUpdateCard action={action} />;
  }
  if (action.kind === "forget" && action.forgotten === true) {
    return (
      <article className="chat-memory-action">
        <p>{t("chat.memory.forgottenStatement")}</p>
        <LiveCodingSessionSentence hold={action.liveCodingSessionKeeps} />
      </article>
    );
  }
  if (action.kind === "forget") {
    return (
      <MemoryActionForgetCard
        action={action}
        busy={busy}
        error={error}
        runAction={runAction}
        forgetMemoryAction={forgetMemoryAction}
        clearError={clearError}
      />
    );
  }
  if (action.kind === "rejected") {
    return <MemoryActionRejectedCard action={action} />;
  }
  return (
    <article className="chat-memory-action">
      <div className="chat-memory-action-head">
        <strong>{t("chat.memory.actionNotCreated")}</strong>
      </div>
    </article>
  );
}

// GEN-PERF-CHAT-014 — both props are stable across a token flush (chat identity, sending
// constant while a stream runs), so the memo skips the per-frame re-render.
const GroundedAnswerPanel = memo(GroundedAnswerPanelImpl);

function formatMemoryCapturedAt(capturedAt: number): string {
  return new Date(capturedAt).toISOString().slice(0, 10);
}

interface MemoryDisclosureState {
  readonly open: boolean;
  readonly actionStatus: string;
  readonly disclosureId: string;
  readonly disclosureButtonRef: RefObject<HTMLButtonElement | null>;
  readonly memoryCount: number;
  readonly empty: boolean;
  readonly memoryCountLabel: string;
  readonly memoryDisclosureLabel: string;
  readonly toggleDisclosure: () => void;
  readonly handleActionSettled: (message: string) => void;
}

function memoryDisclosureButtonLabel(
  memoryCount: number,
  profileCount: number,
  t: I18nTranslate,
): string {
  if (profileCount > 0) {
    if (memoryCount > 0) {
      return t("chat.memory.retrievedAndProfile", {
        retrieved: memoryCount,
        profile: profileCount,
      });
    }
    return t("chat.memory.profileIncluded", { count: profileCount });
  }
  return memoryCount > 0
    ? t("chat.memory.included", { count: memoryCount })
    : t("chat.memory.noneIncluded");
}

function memoryDisclosureCounts(
  latestMemory: ConversationMemoryResultWire | undefined,
  t: I18nTranslate,
): Pick<
  MemoryDisclosureState,
  "memoryCount" | "empty" | "memoryCountLabel" | "memoryDisclosureLabel"
> {
  const context = latestMemory?.context;
  const memoryCount = context?.enabled === true ? context.memories.length : 0;
  const profileCount = context?.enabled === true ? (context.profile?.entries.length ?? 0) : 0;
  return {
    memoryCount,
    empty: memoryCount === 0 && profileCount === 0,
    memoryCountLabel: memoryCount > 99 ? "99+" : String(memoryCount),
    memoryDisclosureLabel: memoryDisclosureButtonLabel(memoryCount, profileCount, t),
  };
}

function useMemoryDisclosureState(
  latestMemory: ConversationMemoryResultWire | undefined,
  memoryAllowed: boolean,
): MemoryDisclosureState {
  const t = useTranslate();
  const [opened, setOpened] = useState(false);
  // Its button is gone once memory is switched off, so the panel closes with it.
  const open = opened && memoryAllowed;
  const [actionStatus, setActionStatus] = useState("");
  const generatedId = useId();
  const disclosureId = `${generatedId}-chat-memory-disclosure`;
  const disclosureButtonRef = useRef<HTMLButtonElement>(null);
  const handleActionSettled = useCallback((message: string): void => {
    setActionStatus(message);
    disclosureButtonRef.current?.focus();
  }, []);
  const toggleDisclosure = useCallback((): void => {
    setOpened((current) => !current);
  }, []);
  const { memoryCount, empty, memoryCountLabel, memoryDisclosureLabel } = memoryDisclosureCounts(
    latestMemory,
    t,
  );

  // GEN-PERF-CHAT-014 — a fresh object literal here defeated the memo on every consumer
  // (ChatScopeHeader via memoryControl, MemoryPanel via disclosure) on every ChatWindow
  // render, including each per-frame stream flush. The ref is intentionally not a dep —
  // it is identity-stable for the component lifetime.
  return useMemo(
    () => ({
      open,
      actionStatus,
      disclosureId,
      disclosureButtonRef,
      memoryCount,
      empty,
      memoryCountLabel,
      memoryDisclosureLabel,
      toggleDisclosure,
      handleActionSettled,
    }),
    [
      open,
      actionStatus,
      disclosureId,
      memoryCount,
      empty,
      memoryCountLabel,
      memoryDisclosureLabel,
      toggleDisclosure,
      handleActionSettled,
    ],
  );
}

function MemoryDisclosureButton({
  disclosure,
}: {
  readonly disclosure: MemoryDisclosureState;
}): ReactNode {
  return (
    <button
      ref={disclosure.disclosureButtonRef}
      type="button"
      className="chat-memory-disclosure-toggle ui-tip cmp-tip-end"
      aria-expanded={disclosure.open}
      aria-controls={disclosure.disclosureId}
      aria-label={disclosure.memoryDisclosureLabel}
      data-empty={disclosure.empty ? "true" : "false"}
      data-tip={disclosure.memoryDisclosureLabel}
      onClick={disclosure.toggleDisclosure}
    >
      <ChevronIcon size={16} />
      {disclosure.memoryCount > 0 ? (
        <span className="chat-memory-count" aria-hidden="true">
          {disclosure.memoryCountLabel}
        </span>
      ) : null}
    </button>
  );
}

function MemoryActivationButton({
  enabled,
  onChange,
}: {
  readonly enabled: boolean;
  readonly onChange: (next: boolean) => void;
}): ReactNode {
  const t = useTranslate();
  const label = enabled ? t("chat.memory.disableForChat") : t("chat.memory.enableForChat");
  return (
    <button
      type="button"
      className={`chat-memory-activation-toggle ui-tip cmp-tip-end ${styles.memoryActivationButton}`}
      aria-label={label}
      aria-pressed={enabled}
      data-enabled={enabled ? "true" : "false"}
      data-tip={label}
      onClick={() => {
        onChange(!enabled);
      }}
    >
      <BrainIcon size={16} />
    </button>
  );
}

export function normalizeMemoryBudgetInput(value: string): number {
  const next = Number(value);
  return Number.isFinite(next) && next > 0 ? Math.floor(next) : 0;
}

function MemoryBudgetSetting({
  budgetTokens,
  setBudgetTokens,
}: {
  readonly budgetTokens: number;
  readonly setBudgetTokens: (next: number) => void;
}): ReactNode {
  const t = useTranslate();
  const generatedId = useId();
  const inputId = `${generatedId}-chat-memory-budget`;
  const helpId = `${generatedId}-chat-memory-budget-help`;
  const change = useCallback(
    (event: ChangeEvent<HTMLInputElement>): void => {
      setBudgetTokens(normalizeMemoryBudgetInput(event.target.value));
    },
    [setBudgetTokens],
  );
  return (
    <div className={styles.memoryBudgetSetting}>
      <label htmlFor={inputId}>{t("memoria.settings.budget")}</label>
      <div className={styles.memoryBudgetControl}>
        <input
          id={inputId}
          type="number"
          min={0}
          step={100}
          value={budgetTokens}
          aria-describedby={helpId}
          onChange={change}
        />
        <span>{t("memoria.settings.budgetUnit")}</span>
      </div>
      <p id={helpId}>{t("memoria.settings.budgetHelp")}</p>
    </div>
  );
}

// Extracted from MemoryPanelImpl (SonarCloud S3358) — the memory-disclosure summary line: pending
// while no result has arrived yet, else the token-budget copy, else "memory disabled".
function memorySummaryLabel(
  latestMemory: ConversationMemoryResultWire | undefined,
  t: I18nTranslate,
): string {
  if (latestMemory === undefined) return t("chat.memory.disclosurePending");
  const { enabled, budget, profile, profileRetrievedCount = 0 } = latestMemory.context;
  if (!enabled) return t("chat.memory.disabledLast");
  // The wire budget is for retrieval, after the server reserves tokens for the profile.
  const key =
    profile === undefined && profileRetrievedCount === 0
      ? "chat.memory.usedTokens"
      : "chat.memory.retrievalTokens";
  return t(key, { used: budget.used, tokens: budget.tokens });
}

function StandingMemoryProfile({
  profile,
  t,
}: {
  readonly profile: NonNullable<ConversationMemoryResultWire["context"]["profile"]>;
  readonly t: I18nTranslate;
}): ReactNode {
  useWindowStageEvidence("chat memory profile disclosure");
  return (
    <section className={styles.cmpMemoryContextGroup} aria-label={t("chat.memory.profileHeading")}>
      <h2>{t("chat.memory.profileHeading")}</h2>
      {profile.entries.length > 0 ? (
        <>
          <p className="chat-memory-summary">{t("chat.memory.profileDescription")}</p>
          <ul className={styles.cmpMemoryProfileFacts}>
            {profile.entries.map((entry) => (
              <li key={entry.memoryId}>{entry.text}</li>
            ))}
          </ul>
          <p className="chat-memory-summary">
            {t("chat.memory.profileTokens", { tokens: profile.tokens })}
          </p>
        </>
      ) : null}
      {profile.droppedCount !== undefined && profile.droppedCount > 0 ? (
        <p className="chat-memory-summary">
          {t("chat.memory.profileDropped", { count: profile.droppedCount })}
        </p>
      ) : null}
    </section>
  );
}

function RetrievedMemoryCard({
  memory,
  t,
}: {
  readonly memory: ConversationMemoryResultWire["context"]["memories"][number];
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <article className="chat-memory-item">
      <div className="chat-memory-item-head">
        <strong>{memory.memoryId}</strong>
        <span>{memory.inclusionReason}</span>
      </div>
      <p>{memory.bodyExcerpt}</p>
      <dl
        className="chat-memory-meta"
        aria-label={t("chat.memory.provenance", { id: memory.memoryId })}
      >
        <div>
          <dt>{t("chat.memory.source")}</dt>
          <dd>{sourceKindLabel(memory.sourceKind, t)}</dd>
        </div>
        <div>
          <dt>{t("chat.memory.sensitivity")}</dt>
          <dd>{memory.sensitivity}</dd>
        </div>
        <div>
          <dt>{t("chat.memory.status")}</dt>
          <dd>{memory.status}</dd>
        </div>
        <div>
          <dt>{t("chat.memory.confidence")}</dt>
          <dd>{`${String(Math.round(memory.confidence * 100))}%`}</dd>
        </div>
        <div>
          <dt>{t("chat.memory.captured")}</dt>
          <dd>{formatMemoryCapturedAt(memory.capturedAt)}</dd>
        </div>
      </dl>
      {memory.captureRationale !== undefined ? (
        <p className="chat-memory-rationale">{memory.captureRationale}</p>
      ) : null}
    </article>
  );
}

function emptyMemoryMessage(
  context: ConversationMemoryResultWire["context"],
  t: I18nTranslate,
): string {
  const evidence = context.lexicalEvidence;
  if (evidence !== undefined && evidence.poolSize > 0 && evidence.floorDrops > 0) {
    if (evidence.queryWordGap === "common-only") return t("chat.memory.commonTopic");
    if (evidence.queryWordGap === "no-topic") return t("chat.memory.missingTopic");
  }
  return t("chat.memory.noneRetrieved");
}

function MemoryContextDetails({
  context,
  t,
}: {
  readonly context: ConversationMemoryResultWire["context"];
  readonly t: I18nTranslate;
}): ReactNode {
  const { memories, profile, profileRetrievedCount = 0, belowFloorCount = 0 } = context;
  return (
    <>
      {memories.length > 0 ? (
        <section
          className={styles.cmpMemoryContextGroup}
          aria-label={t("chat.memory.retrievedHeading")}
        >
          <h2>{t("chat.memory.retrievedHeading")}</h2>
          {profileRetrievedCount > 0 ? (
            <p className="chat-memory-summary">
              {t("chat.memory.profileRetrieved", { count: profileRetrievedCount })}
            </p>
          ) : null}
          {memories.map((memory) => (
            <RetrievedMemoryCard key={memory.memoryId} memory={memory} t={t} />
          ))}
        </section>
      ) : (
        <p className="chat-memory-summary">{emptyMemoryMessage(context, t)}</p>
      )}
      {profile !== undefined && (profile.entries.length > 0 || (profile.droppedCount ?? 0) > 0) ? (
        <StandingMemoryProfile profile={profile} t={t} />
      ) : null}
      {belowFloorCount > 0 ? (
        <p className="chat-memory-summary">
          {t("chat.memory.belowRelevance", { count: belowFloorCount })}
        </p>
      ) : null}
    </>
  );
}

// Extracted from MemoryPanelImpl (SonarCloud S3358) — the stable React key per memory action kind.
function memoryActionKey(action: ConversationMemoryActionWire): string {
  if (action.kind === "candidate") return action.proposalId;
  if (action.kind === "rejected") return action.reason;
  return action.memoryId;
}

function MemoryPanelImpl({
  latestMemory,
  memoryBudgetTokens,
  setMemoryBudgetTokens,
  forgetMemoryAction,
  disclosure,
}: {
  readonly latestMemory: ConversationMemoryResultWire | undefined;
  readonly memoryBudgetTokens: number;
  readonly setMemoryBudgetTokens: (next: number) => void;
  readonly forgetMemoryAction: (
    memoryId: string,
  ) => Promise<LiveCodingSessionMemoryHold | undefined>;
  readonly disclosure: MemoryDisclosureState;
}): ReactNode {
  const t = useTranslate();
  if (!disclosure.open) return null;

  return (
    <section className="chat-memory-panel" aria-label={t("chat.memory.panel")}>
      <div id={disclosure.disclosureId} className="chat-memory-disclosure">
        <p className="chat-memory-summary">{memorySummaryLabel(latestMemory, t)}</p>
        <MemoryBudgetSetting
          budgetTokens={memoryBudgetTokens}
          setBudgetTokens={setMemoryBudgetTokens}
        />
        {latestMemory?.context.enabled === true ? (
          <MemoryContextDetails context={latestMemory.context} t={t} />
        ) : null}
        {latestMemory?.actions.map((action) => (
          <MemoryActionCard
            key={memoryActionKey(action)}
            action={action}
            forgetMemoryAction={forgetMemoryAction}
            onActionSettled={disclosure.handleActionSettled}
          />
        ))}
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {disclosure.actionStatus}
        </p>
      </div>
    </section>
  );
}

// GEN-PERF-CHAT-014 — memory props and the (memoized) disclosure object keep identity
// across a token flush, so the memo skips the per-frame re-render.
const MemoryPanel = memo(MemoryPanelImpl);

// Extracted from ChatWindow (SonarCloud S3776) — AC #1: block ready when no model is available.
function isComposerReadyToSend(
  draft: string,
  sending: boolean,
  loading: boolean,
  noEligibleModels: boolean,
): boolean {
  return draft.trim().length > 0 && !sending && !loading && !noEligibleModels;
}

// Extracted from ChatWindow (SonarCloud S3776).
function hasLiveStreamingAssistantContent(
  streamingAssistantMessage: ChatMessage | undefined,
): boolean {
  return streamingAssistantMessage !== undefined && streamingAssistantMessage.content.length > 0;
}

// Extracted from ChatWindow (SonarCloud S3776) — the stick-to-bottom autoscroll's notion of "the
// last message on screen", live-streaming turn first.
function lastVisibleChatMessage(
  hasLiveStreamingAssistant: boolean,
  streamingAssistantMessage: ChatMessage | undefined,
  visible: readonly ChatMessage[],
): ChatMessage | undefined {
  if (hasLiveStreamingAssistant) return streamingAssistantMessage;
  if (visible.length > 0) return visible.at(-1);
  return undefined;
}

// Extracted from ChatWindow (SonarCloud S3776) — the mini/compact/minimal/workflow-compact
// prop combination collapsed into the three "effective" flags the render tree consumes.
function composerFooterEffectiveFlags(
  compact: boolean,
  mini: boolean,
  minimalChat: boolean,
  controlsNarrow: boolean,
  workflowCompact: boolean,
): {
  readonly effectiveCompact: boolean;
  readonly effectiveControlsNarrow: boolean;
} {
  return {
    effectiveCompact: compact || mini,
    effectiveControlsNarrow: controlsNarrow || mini || minimalChat || workflowCompact,
  };
}

// Extracted from ChatWindow (SonarCloud S3776) — uiux-fix F009 C090's onScroll handler body:
// track whether the reader is near the bottom, and drop a stale pending question-jump once they
// scroll back near it themselves.
function handleChatWindowLogScroll(
  onLogScroll: () => void,
  stickRef: CurrentRef<boolean>,
  pendingQuestionScrollRef: CurrentRef<string | null>,
  focusedQuestionId: string | null,
  setFocusedQuestionId: (id: string | null) => void,
): void {
  onLogScroll();
  if (stickRef.current && focusedQuestionId !== null) {
    pendingQuestionScrollRef.current = null;
    setFocusedQuestionId(null);
  }
}

// Extracted from ChatWindow (SonarCloud S3776) — the composer's placeholder text.
function composerPlaceholder(visibleCount: number, loading: boolean, t: I18nTranslate): string {
  if (visibleCount === 0 && loading) return t("chat.loadingGateway");
  return t("chat.composer.placeholder");
}

// Extracted from ChatWindow (SonarCloud S3776) — the chat-scope header, memory panel, and
// no-model/loading alerts that sit above the scrollable log.
function ChatWindowStatusHeader({
  activeChat,
  replaceChat,
  memoryControl,
  pendingGitChangeComparisons,
  latestMemory,
  memoryBudgetTokens,
  setMemoryBudgetTokens,
  forgetMemoryAction,
  memoryDisclosure,
  noEligibleModels,
  loading,
  onOpenModelSettings,
}: {
  readonly activeChat: Chat | undefined;
  readonly replaceChat: (chat: Chat) => void;
  readonly memoryControl: ReactNode;
  readonly pendingGitChangeComparisons: readonly WorkspaceLinkedGitChangeComparison[];
  readonly latestMemory: ConversationMemoryResultWire | undefined;
  readonly memoryBudgetTokens: number;
  readonly setMemoryBudgetTokens: (next: number) => void;
  readonly forgetMemoryAction: (
    memoryId: string,
  ) => Promise<LiveCodingSessionMemoryHold | undefined>;
  readonly memoryDisclosure: MemoryDisclosureState;
  readonly noEligibleModels: boolean;
  readonly loading: boolean;
  readonly onOpenModelSettings: (() => void) | undefined;
}): ReactNode {
  return (
    <>
      {activeChat !== undefined ? (
        <ChatScopeHeader
          chat={activeChat}
          onChatChanged={replaceChat}
          memoryControl={memoryControl}
          pendingGitChangeComparisons={pendingGitChangeComparisons}
        />
      ) : null}
      {activeChat !== undefined ? (
        <>
          <MemoryStatementResults latestMemory={latestMemory} shown={!memoryDisclosure.open} />
          <MemoryPanel
            latestMemory={latestMemory}
            memoryBudgetTokens={memoryBudgetTokens}
            setMemoryBudgetTokens={setMemoryBudgetTokens}
            forgetMemoryAction={forgetMemoryAction}
            disclosure={memoryDisclosure}
          />
        </>
      ) : null}
      {noEligibleModels ? (
        <div className="chatw-foot">
          <NoModelAlert onOpenModelSettings={onOpenModelSettings} />
        </div>
      ) : null}
      {/* AC #3: loading status — polite live region, non-technical wording */}
      {loading ? (
        <div className="chatw-foot">
          <LoadingStatus />
        </div>
      ) : null}
    </>
  );
}

// Extracted from ChatWindowLog (SonarCloud S3358) — which empty state to show when there is
// nothing to render yet: the composer's empty state when a chat is open, else "no chat selected".
function EmptyOrNoChatState({
  activeChat,
  effectiveMinimal,
}: {
  readonly activeChat: Chat | undefined;
  readonly effectiveMinimal: boolean;
}): ReactNode {
  if (activeChat !== undefined) return <EmptyComposerState minimal={effectiveMinimal} />;
  return <NoChatState />;
}

// Extracted from ChatWindow (SonarCloud S3776) — the scrollable conversation log: empty state
// (per whether a chat is open) vs. the question map + conversation thread + grounded panel +
// sent-documents note.
function ChatWindowLog({
  regionRef,
  stickRef,
  onLogScroll,
  pendingQuestionScrollRef,
  focusedQuestionId,
  setFocusedQuestionId,
  visible,
  hasLiveStreamingAssistant,
  activeChat,
  effectiveMinimal,
  showQuestionMap,
  questionMapItems,
  scrollToQuestion,
  streamingAssistantMessage,
  onOpenRunResult,
  repositoryRoots,
  openRepositoryReference,
  previewWindows,
  windowId,
  sending,
  sendStatus,
  regeneratingMessageId,
  cancelGrounded,
  regenerateMessage,
  cancelSend,
  retryEditor,
  registerQuestionAnchor,
  lastSentDocuments,
}: {
  readonly regionRef: Ref<HTMLDivElement>;
  readonly stickRef: CurrentRef<boolean>;
  readonly onLogScroll: () => void;
  readonly pendingQuestionScrollRef: CurrentRef<string | null>;
  readonly focusedQuestionId: string | null;
  readonly setFocusedQuestionId: (id: string | null) => void;
  readonly visible: readonly ChatMessage[];
  readonly hasLiveStreamingAssistant: boolean;
  readonly activeChat: Chat | undefined;
  readonly effectiveMinimal: boolean;
  readonly showQuestionMap: boolean;
  readonly questionMapItems: readonly ConversationQuestionMapItem[];
  readonly scrollToQuestion: (messageId: string) => void;
  readonly streamingAssistantMessage: ChatMessage | undefined;
  readonly onOpenRunResult: ((message: ChatMessage) => void) | undefined;
  readonly repositoryRoots: readonly RepositoryReferenceRoot[];
  readonly openRepositoryReference: OpenRepositoryReference | undefined;
  readonly previewWindows: PdfCitationPreviewWindowApi | undefined;
  readonly windowId: string | undefined;
  readonly sending: boolean;
  readonly sendStatus: SendStatus;
  readonly regeneratingMessageId: string | undefined;
  readonly cancelGrounded: () => void;
  readonly regenerateMessage: (assistantMessageId: string) => Promise<void>;
  readonly cancelSend: () => void;
  readonly retryEditor: RefObject<ComposerInputHandle | null>;
  readonly registerQuestionAnchor: (messageId: string, node: HTMLDivElement | null) => void;
  readonly lastSentDocuments: readonly SentDocumentDisclosure[];
}): ReactNode {
  const { loadEarlierMessages } = useChatSessionComposer();
  const t = useTranslate();
  return (
    <div
      className="chatw-scroll"
      ref={regionRef}
      role="log"
      aria-label={t("chat.conversation")}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable log region must be keyboard-focusable (axe scrollable-region-focusable)
      tabIndex={0}
      onScroll={() => {
        handleChatWindowLogScroll(
          onLogScroll,
          stickRef,
          pendingQuestionScrollRef,
          focusedQuestionId,
          setFocusedQuestionId,
        );
      }}
    >
      {visible.length === 0 && !hasLiveStreamingAssistant && loadEarlierMessages === undefined ? (
        <EmptyOrNoChatState activeChat={activeChat} effectiveMinimal={effectiveMinimal} />
      ) : (
        <div className={`chatw-log-shell${showQuestionMap ? " chatw-log-shell-with-map" : ""}`}>
          {showQuestionMap ? (
            <ConversationQuestionMap items={questionMapItems} onJump={scrollToQuestion} />
          ) : null}
          <div className="chatw-log">
            <ChatJiraNames messages={visible}>
              <ConversationThread
                messages={visible}
                streamingAssistantMessage={streamingAssistantMessage}
                onOpenRunResult={onOpenRunResult}
                repositoryRoots={repositoryRoots}
                openRepositoryReference={openRepositoryReference}
                previewWindows={previewWindows}
                windowId={windowId}
                sending={sending}
                sendStatus={sendStatus}
                regeneratingMessageId={regeneratingMessageId}
                activeChat={activeChat}
                onCancelGrounded={cancelGrounded}
                onRegenerate={regenerateMessage}
                onCancelRegenerate={cancelSend}
                showRegenerateControls={!effectiveMinimal}
                retryEditor={retryEditor}
                registerQuestionAnchor={registerQuestionAnchor}
                focusedMessageId={focusedQuestionId}
                loadEarlierMessages={loadEarlierMessages}
              />
            </ChatJiraNames>
            <GroundedAnswerPanel chat={activeChat} busy={sending} />
            {/* Issue #148 — disclose which attached documents the model was not given. */}
            <OmittedDocumentsNote documents={lastSentDocuments} />
          </div>
        </div>
      )}
    </div>
  );
}

// Extracted from ChatWindow (SonarCloud S3776) — the composer form and its two error-notice
// slots (Issue #1560's single stable composer render site, see the render-site comment kept at
// the call site).
function SessionNotice({
  notice,
  onDismiss,
}: {
  readonly notice: string;
  readonly onDismiss: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  return (
    <output className={styles.sessionNotice}>
      <span>{notice}</span>
      {onDismiss === undefined ? null : (
        <button type="button" className="cmp-voice-btn" onClick={onDismiss}>
          {t("common.dismiss")}
        </button>
      )}
    </output>
  );
}

function EmptySessionFeedback({
  error,
  clearError,
  notice,
  clearNotice,
}: {
  readonly error: string | undefined;
  readonly clearError: (() => void) | undefined;
  readonly notice: string | undefined;
  readonly clearNotice: (() => void) | undefined;
}): ReactNode {
  if (error !== undefined) {
    return (
      <ErrorNoticeFromError error={error} fallback="Could not load chat." onDismiss={clearError} />
    );
  }
  if (notice !== undefined) {
    return <SessionNotice notice={notice} onDismiss={clearNotice} />;
  }
  return null;
}

function ComposerSkillNotice(): ReactNode {
  const { markdownSkill } = useChatSessionComposer();
  const t = useTranslate();
  // A missing browser connection is the header's to say, not every chat's (#4407).
  if (markdownSkill?.connectionRequired === true || !chatSkillBlocksSend(markdownSkill))
    return null;
  return <output className={styles.sessionNotice}>{skillSendHint(markdownSkill, t)}</output>;
}

function ComposerSendNotice({
  canonicalVoiceTurnRequiresRetry,
  retryPendingCanonicalVoiceTurn,
  discardPendingCanonicalVoiceTurn,
  error,
  clearError,
  notice,
  clearNotice,
}: {
  readonly canonicalVoiceTurnRequiresRetry: boolean;
  readonly retryPendingCanonicalVoiceTurn: (() => void) | undefined;
  readonly discardPendingCanonicalVoiceTurn: (() => void) | undefined;
  readonly error: string | undefined;
  readonly clearError: (() => void) | undefined;
  readonly notice: string | undefined;
  readonly clearNotice: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  if (canonicalVoiceTurnRequiresRetry) {
    // #2842 — retry alone is not an exit: a delivery that keeps failing would leave this chat's
    // composer disabled indefinitely. Discard drops the queued transcript and hands the composer
    // back, so the wedge is always the user's decision to end.
    return (
      <div className={styles.pendingVoiceTurnNotice} role="alert">
        <span>{t("chat.voice.pendingTurn")}</span>
        <button
          type="button"
          className="cmp-voice-btn cmp-voice-btn-primary"
          onClick={retryPendingCanonicalVoiceTurn}
        >
          {t("chat.voice.retryPendingTurn")}
        </button>
        <button type="button" className="cmp-voice-btn" onClick={discardPendingCanonicalVoiceTurn}>
          {t("chat.voice.discardPendingTurn")}
        </button>
      </div>
    );
  }
  if (error !== undefined) {
    return (
      <ErrorNoticeFromError error={error} fallback={t("chat.error.send")} onDismiss={clearError} />
    );
  }
  if (notice === undefined) return null;
  return <SessionNotice notice={notice} onDismiss={clearNotice} />;
}

// While the browser is not connected the composer says so once, under the input. That one notice
// stands in for the refusal of a request and for the draft's own save notice; every other error and
// notice, and a draft that has a choice to make, still speak.
function ComposerStateNotices({
  draftPersistence,
  draftEmpty,
  ...send
}: ComponentProps<typeof ComposerSendNotice> & {
  readonly draftPersistence: ChatDraftPersistence | undefined;
  readonly draftEmpty: boolean;
}): ReactNode {
  const draftWaits = draftPersistence?.awaitsBrowser === true && draftPersistence.hasUnsavedChanges;
  const refused = isBrowserSessionWait(send.error);
  return (
    <>
      {draftWaits || refused ? (
        <BrowserSessionWait
          draft={!draftEmpty && !send.canonicalVoiceTurnRequiresRetry}
          holds={draftWaits}
        />
      ) : null}
      {draftPersistence?.lostSession === true ? null : (
        <ChatDraftStatus persistence={draftPersistence} composer />
      )}
      <ComposerSendNotice {...send} error={refused ? undefined : send.error} />
    </>
  );
}

/**
 * The files being added to a chat, and the gate a typed message goes through. A spoken turn and a
 * result card's own request do not wait: a file still being read stays for the next message.
 */
interface FilesBeforeSend {
  readonly reading: ReadingFiles;
  /** Sends, or says that the files are still being read; Send and Enter both come here. */
  readonly send: (go: () => void) => void;
  /** A send was pressed while a file was still being read. */
  readonly held: boolean;
}

function useFilesBeforeSend(chatId: string | undefined): FilesBeforeSend {
  const reading = useReadingFiles();
  const { cards } = reading;
  const waits = reading.files.length > 0;
  // Files being added belong to the chat they were added in: another chat never gets them.
  useEffect(() => cards.clear, [chatId, cards]);
  const [held, setHeld] = useState(false);
  if (held && !waits) setHeld(false);
  const send = useCallback(
    (go: () => void): void => {
      if (waits) setHeld(true);
      else go();
    },
    [waits],
  );
  return { reading, send, held };
}

function FilesBeingReadNotice({ shown }: { readonly shown: boolean }): ReactNode {
  const t = useFileText();
  return shown ? (
    <ComposerNotice tone="hint" actionable>
      {t("send.waits")}
    </ComposerNotice>
  ) : null;
}

function ChatWindowComposerFooter({
  visible,
  activeChat,
  suspended,
  effectiveCompact,
  effectiveMinimal,
  effectiveControlsNarrow,
  ready,
  loading,
  sendTypedMessage,
  onEditorCleared,
  onSubmit,
  inputRef,
  draftPersistence,
  draftEmpty,
  sourceTransition,
  error,
  clearError,
  notice,
  clearNotice,
  attachmentWarning,
  canonicalVoiceTurnRequiresRetry,
  retryPendingCanonicalVoiceTurn,
  discardPendingCanonicalVoiceTurn,
}: {
  readonly draftPersistence: ChatDraftPersistence | undefined;
  readonly draftEmpty: boolean;
  readonly sourceTransition: ChatSessionApi["groundingScopeTransition"];
  readonly visible: readonly ChatMessage[];
  readonly activeChat: Chat | undefined;
  readonly suspended: boolean;
  readonly effectiveCompact: boolean;
  readonly effectiveMinimal: boolean;
  readonly effectiveControlsNarrow: boolean;
  readonly ready: boolean;
  readonly loading: boolean;
  readonly sendTypedMessage: (text: string) => void;
  readonly onEditorCleared: () => void;
  readonly onSubmit: () => void;
  readonly inputRef: RefObject<ComposerInputHandle | null>;
  readonly error: string | undefined;
  readonly clearError: (() => void) | undefined;
  readonly notice: string | undefined;
  readonly clearNotice: (() => void) | undefined;
  readonly attachmentWarning: ChatSessionApi["attachmentWarning"];
  readonly canonicalVoiceTurnRequiresRetry: boolean;
  readonly retryPendingCanonicalVoiceTurn: (() => void) | undefined;
  readonly discardPendingCanonicalVoiceTurn: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const files = useFilesBeforeSend(activeChat?.id);
  return (
    <>
      {visible.length > 0 || activeChat !== undefined ? (
        <div className={`chatw-foot ${styles.cmpFooter}`}>
          <form
            className={`composer${effectiveCompact ? " composer-chat-compact" : ""}`}
            onSubmit={(event) => {
              event.preventDefault();
              files.send(onSubmit);
            }}
          >
            <ComposerCore
              ready={ready && files.reading.files.length === 0}
              reading={files.reading}
              sendAfterFiles={files.send}
              sendTypedMessage={sendTypedMessage}
              onEditorCleared={onEditorCleared}
              placeholder={composerPlaceholder(visible.length, loading, t)}
              inputRef={inputRef}
              suspended={suspended}
              minimal={effectiveMinimal}
              compact={effectiveCompact}
              controlsNarrow={effectiveControlsNarrow}
            />
            <FilesBeingReadNotice shown={files.held} />
            <SendAttachmentWarning warning={attachmentWarning} />
            <ComposerSkillNotice />
            <ChatSourceTransitionStatus transition={sourceTransition} />
            <ComposerStateNotices
              draftPersistence={draftPersistence}
              draftEmpty={draftEmpty}
              canonicalVoiceTurnRequiresRetry={canonicalVoiceTurnRequiresRetry}
              retryPendingCanonicalVoiceTurn={retryPendingCanonicalVoiceTurn}
              discardPendingCanonicalVoiceTurn={discardPendingCanonicalVoiceTurn}
              error={error}
              clearError={clearError}
              notice={notice}
              clearNotice={clearNotice}
            />
          </form>
        </div>
      ) : null}

      {visible.length === 0 &&
      activeChat === undefined &&
      (error !== undefined || notice !== undefined) ? (
        <div className="chatw-foot">
          <EmptySessionFeedback
            error={error}
            clearError={clearError}
            notice={notice}
            clearNotice={clearNotice}
          />
        </div>
      ) : null}
    </>
  );
}

export function ChatWindow({
  windowId,
  suspended = false,
  mini = false,
  minimalChat = false,
  compact = false,
  controlsNarrow = false,
  workflowCompact = false,
  linkedRoot = null,
  linkedRoots = [],
  linkedGitChangeComparisons = [],
  openEditorFile,
  previewWindows,
  onOpenRunResult,
  onOpenModelSettings,
}: ChatWindowProps): ReactNode {
  const locale = useLocale();
  const session = useChatSessionContext();
  const composerInputRef = useRef<ComposerInputHandle>(null);
  const optionalT = useOptionalWidgetTranslate();
  const {
    messages,
    streamingAssistantMessage,
    draft,
    loading,
    sending,
    sendStatus,
    regeneratingMessageId,
    error,
    notice,
    attachmentWarning,
    noEligibleModels,
    sendMessage,
    regenerateMessage,
    cancelSend,
    cancelGrounded,
    activeChat,
    canonicalVoiceTurnRequiresRetry,
    retryPendingCanonicalVoiceTurn,
    discardPendingCanonicalVoiceTurn,
    replaceChat,
    memoryEnabled,
    setMemoryEnabled,
    memoryBudgetTokens,
    setMemoryBudgetTokens,
    latestMemory,
    lastSentDocuments,
    forgetMemoryAction,
  } = session;
  const chatScope = activeChat
    ? askHumanScopeId({ surface: "chat", chatId: activeChat.id })
    : undefined;
  const restart = useRestartDraft("chat", chatScope, {
    token: windowId,
    empty: () =>
      !loading &&
      !sending &&
      draft === "" &&
      composerInputRef.current?.currentMarkdown === "" &&
      session.draftPersistence?.phase === "saved" &&
      session.pendingAttachments.length === 0,
    write: (text): void => {
      session.setDraft(text);
    },
    focus: () => composerInputRef.current?.focus(),
  });
  const sendTypedMessage = (text: string): void => {
    const options = { text, clearDraftOnAdmission: true } as const;
    if (restart.source?.card.restart !== "draft") {
      void sendMessage(options);
      return;
    }
    const complete = restart.submitting();
    void sendMessage({ ...options, reportOutcome: true }).then((result) => {
      const accepted =
        result.status === "completed" ||
        ("userPersisted" in result && result.userPersisted === true);
      if (accepted) complete?.sent();
      else complete?.rejected();
    });
  };
  const submitComposer = (): void => {
    const live = composerInputRef.current?.currentMarkdown;
    if (live === undefined) {
      void sendMessage();
      return;
    }
    if (live !== draft) {
      flushSync(() => session.setDraft(live));
      reportClientDiagnostic("Keiko composer submitted the current editor draft.", {
        composerActivity: "literal-input-preserved",
      });
    }
    sendTypedMessage(live);
  };
  useBrowserReconnect(error, session.clearError);
  const displayedError = presentChatSessionError(error, optionalT);
  const ready =
    composerModelCatalogReady(session.modelCatalogStatus) &&
    !chatSkillBlocksSend(session.markdownSkill) &&
    session.groundingScopeTransition === undefined &&
    isComposerReadyToSend(draft, sending, loading, noEligibleModels) &&
    canonicalVoiceTurnRequiresRetry !== true;
  const visible = useMemo(() => visibleOnly(messages), [messages]);
  const hasLiveStreamingAssistant = hasLiveStreamingAssistantContent(streamingAssistantMessage);
  const scrollRef = useRef<HTMLDivElement>(null);
  const repositoryRoots = useMemo(
    () => repositoryReferencesForChat({ chat: activeChat, linkedRoot, linkedRoots }),
    [activeChat, linkedRoot, linkedRoots],
  );
  const openRepositoryReference: OpenRepositoryReference | undefined = openEditorFile;
  // uiux-fix F009 C090 — stick-to-bottom autoscroll: follow new messages AND
  // streaming content growth (lastContent dependency), but only while the
  // reader is near the bottom; never yank someone who scrolled up into the
  // history. Starting an own send (sending false→true) always jumps down. The
  // behaviour lives in the shared useFollowNewest hook (also the Coding
  // Workbench session stream) — one implementation, AGENTS.md §5.
  const prevSendingRef = useRef(false);
  const lastVisible = lastVisibleChatMessage(
    hasLiveStreamingAssistant,
    streamingAssistantMessage,
    visible,
  );
  const lastContent = lastVisible === undefined ? "" : lastVisible.content;
  // GEN-PERF-CHAT-013 — the growth key changes on every coalesced stream flush
  // (lastContent per chunk commit); the hook keeps at most ONE pending frame,
  // and a scheduled frame reads the live refs, so it covers newer chunks too.
  const {
    stickRef,
    onScroll: onLogScroll,
    regionRef: logRegionRef,
    resume: followNewest,
  } = useFollowNewest(
    scrollRef,
    `${String(visible.length)}:${sending ? "1" : "0"}:${String(lastContent.length)}`,
  );
  useEffect(() => {
    if (sending && !prevSendingRef.current) followNewest();
    prevSendingRef.current = sending;
  }, [followNewest, sending]);
  const effectiveMinimal = minimalChat;
  const { effectiveCompact, effectiveControlsNarrow } = composerFooterEffectiveFlags(
    compact,
    mini,
    minimalChat,
    controlsNarrow,
    workflowCompact,
  );
  const memoryAllowed = useMemoryAllowed();
  const memoryDisclosure = useMemoryDisclosureState(latestMemory, memoryAllowed);
  // GEN-PERF-CHAT-014 — a JSX literal in the header prop would hand ChatScopeHeader a
  // fresh element identity every render and defeat its memo.
  const memoryControl = useMemo(
    () =>
      memoryAllowed ? (
        <div className={styles.memoryControls}>
          <MemoryActivationButton enabled={memoryEnabled} onChange={setMemoryEnabled} />
          <MemoryDisclosureButton disclosure={memoryDisclosure} />
        </div>
      ) : undefined,
    [memoryAllowed, memoryDisclosure, memoryEnabled, setMemoryEnabled],
  );
  const questionAnchorsRef = useRef(new Map<string, HTMLDivElement>());
  const [focusedQuestionId, setFocusedQuestionId] = useState<string | null>(null);
  const pendingQuestionScrollRef = useRef<string | null>(null);
  const startLoaded = session.loadEarlierMessages === undefined;
  const questionMapItems = useMemo<readonly ConversationQuestionMapItem[]>(() => {
    return visible
      .filter((message) => message.role === "user")
      .map((message, index) => ({
        id: message.id,
        index: startLoaded ? index + 1 : undefined,
        preview: questionMapPreview(message.content),
        time: timeLabel(message.timestamp, locale),
      }));
  }, [visible, locale, startLoaded]);
  const showQuestionMap = questionMapItems.length >= 2;
  const registerQuestionAnchor = useCallback(
    (messageId: string, node: HTMLDivElement | null): void => {
      if (node === null) {
        questionAnchorsRef.current.delete(messageId);
        return;
      }
      questionAnchorsRef.current.set(messageId, node);
    },
    [],
  );
  const scrollToQuestion = useCallback(
    (messageId: string): void => {
      setFocusedQuestionId(messageId);
      const node = questionAnchorsRef.current.get(messageId);
      if (node === undefined) {
        pendingQuestionScrollRef.current = messageId;
        return;
      }
      stickRef.current = false;
      node.scrollIntoView({ block: "start", behavior: "smooth" });
    },
    [stickRef],
  );
  useEffect(() => {
    const pending = pendingQuestionScrollRef.current;
    if (pending === null) return;
    const node = questionAnchorsRef.current.get(pending);
    if (node === undefined) return;
    pendingQuestionScrollRef.current = null;
    stickRef.current = false;
    node.scrollIntoView({ block: "start", behavior: "smooth" });
  }, [focusedQuestionId, stickRef, visible.length]);
  useEffect(() => {
    if (!sending) return;
    pendingQuestionScrollRef.current = null;
    setFocusedQuestionId(null);
  }, [sending]);
  useEffect(() => {
    pendingQuestionScrollRef.current = null;
    setFocusedQuestionId(null);
  }, [activeChat?.id]);

  const connectorWindows = useWorkspaceConnectorWindows(previewWindows?.add);
  return (
    <ConnectorWindowsProvider value={connectorWindows}>
      <ModelSpeedReadingProvider modelKey={session.selectedModel}>
        <div
          className={`chatw${effectiveCompact ? " chatw-compact" : ""}${effectiveMinimal ? " chatw-minimal" : ""}`}
        >
          <ChatWindowStatusHeader
            activeChat={activeChat}
            replaceChat={replaceChat}
            memoryControl={memoryControl}
            pendingGitChangeComparisons={linkedGitChangeComparisons}
            latestMemory={latestMemory}
            memoryBudgetTokens={memoryBudgetTokens}
            setMemoryBudgetTokens={setMemoryBudgetTokens}
            forgetMemoryAction={forgetMemoryAction}
            memoryDisclosure={memoryDisclosure}
            noEligibleModels={noEligibleModels}
            loading={loading}
            onOpenModelSettings={onOpenModelSettings}
          />
          <AskHumanWindow
            surface="chat"
            editor={restart}
            scopeId={chatScope}
            live={sending && !suspended}
          />
          {/* uiux-fix F009 C078 — the log is a scrollable region with (often) no
          focusable children: tabIndex makes it keyboard-scrollable (axe
          scrollable-region-focusable); role="log" keeps the implicit polite
          live-region semantics the previous aria-live="polite" provided.
          C090 — onScroll tracks whether the reader is near the bottom. */}
          <ContinueAnswerProvider
            send={
              hasGroundingScope(activeChat) || (linkedGitChangeComparisons?.length ?? 0) > 0
                ? undefined
                : sendMessage
            }
            composerRef={composerInputRef}
          >
            <ChatWindowLog
              regionRef={logRegionRef}
              stickRef={stickRef}
              onLogScroll={onLogScroll}
              pendingQuestionScrollRef={pendingQuestionScrollRef}
              focusedQuestionId={focusedQuestionId}
              setFocusedQuestionId={setFocusedQuestionId}
              visible={visible}
              hasLiveStreamingAssistant={hasLiveStreamingAssistant}
              activeChat={activeChat}
              effectiveMinimal={effectiveMinimal}
              showQuestionMap={showQuestionMap}
              questionMapItems={questionMapItems}
              scrollToQuestion={scrollToQuestion}
              streamingAssistantMessage={streamingAssistantMessage}
              onOpenRunResult={onOpenRunResult}
              repositoryRoots={repositoryRoots}
              openRepositoryReference={openRepositoryReference}
              previewWindows={previewWindows}
              windowId={windowId}
              sending={sending}
              sendStatus={sendStatus}
              regeneratingMessageId={regeneratingMessageId}
              cancelGrounded={cancelGrounded}
              regenerateMessage={regenerateMessage}
              cancelSend={cancelSend}
              retryEditor={composerInputRef}
              registerQuestionAnchor={registerQuestionAnchor}
              lastSentDocuments={lastSentDocuments}
            />
          </ContinueAnswerProvider>

          {/* Issue #1560 — ONE composer render site across the empty→populated transition. The composer was
          previously rendered in two separate conditional slots (one for visible.length === 0, one for
          > 0). Because those are distinct positions in the child list, React unmounted the empty-state
          ComposerCore and mounted a fresh one the instant the first message landed — resetting its local
          voice-dialogue state (voiceDialog.active / persona, and the freshly-undefined useVoiceCapability
          probe), which silently kicked the user out of an active spoken dialogue right after their first
          committed turn. Rendering a single ComposerCore at one stable position preserves the instance —
          and its live dialogue session — across the empty→populated transition. The condition is the
          exact union of the two prior slots (a chat is open, or messages exist), and the placeholder
          keeps the empty+loading "Connecting…" wording, so the rendered surface is unchanged. */}
          <MissingEvidenceActions
            chat={activeChat}
            answer={
              session.latestGrounded ??
              messages.findLast(
                (message) => message.role === "assistant" && message.groundedAnswer !== undefined,
              )?.groundedAnswer
            }
            onChatChanged={replaceChat}
            setDraft={session.setDraft}
            draft={draft}
            focusComposer={() => composerInputRef.current?.focus()}
          />
          <ChatWindowComposerFooter
            visible={visible}
            activeChat={activeChat}
            suspended={suspended}
            effectiveCompact={effectiveCompact}
            effectiveMinimal={effectiveMinimal}
            effectiveControlsNarrow={effectiveControlsNarrow}
            ready={ready}
            loading={loading}
            sendTypedMessage={sendTypedMessage}
            onEditorCleared={restart.clear}
            onSubmit={submitComposer}
            inputRef={composerInputRef}
            draftPersistence={session.draftPersistence}
            sourceTransition={session.groundingScopeTransition}
            draftEmpty={draft.trim() === ""}
            error={displayedError}
            clearError={session.clearError}
            notice={notice}
            clearNotice={session.clearNotice}
            attachmentWarning={heldAttachmentWarning(
              attachmentWarning,
              session.pendingAttachments.length,
              activeChat,
            )}
            canonicalVoiceTurnRequiresRetry={canonicalVoiceTurnRequiresRetry === true}
            retryPendingCanonicalVoiceTurn={retryPendingCanonicalVoiceTurn}
            discardPendingCanonicalVoiceTurn={discardPendingCanonicalVoiceTurn}
          />
        </div>
      </ModelSpeedReadingProvider>
    </ConnectorWindowsProvider>
  );
}
