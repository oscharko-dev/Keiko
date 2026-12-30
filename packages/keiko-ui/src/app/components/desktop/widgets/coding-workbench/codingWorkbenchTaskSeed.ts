"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  codingWorkbenchHandoffReceipt,
  codingWorkbenchHandoffReviewBinding,
  parseCodingWorkbenchHandoffSource,
  type ChatDraft,
  type CodingWorkbenchHandoffResolution,
  type MessagesResponse,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { fetchChatHandoffMessage } from "@/lib/api";
import { writeCodingWorkbenchDraft } from "@/lib/chat-draft-api";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { answerWithClaimNotice, messageForSelectedResponseVersion } from "../../codingTaskHandoff";
import { useClaimNoticeText } from "../../ClaimNoticeLine";
import { useTurnEndText } from "../../turnEndText";
import { joinAnswerNotes, useCutAnswerText } from "../../CutAnswerNotice";
import {
  useChatDraftUnloadGuard,
  usePrivateDraft,
  type ChatDraftPersistence,
} from "../../hooks/useChatDraft";
import {
  chatHandoffReferenceOf,
  workbenchHandoffReference,
  workbenchHandoffReviewKey,
  type ChatHandoffReference,
} from "../../hooks/codingWorkbenchSlots";
import type { WindowCfgRecord, WindowRenderContext } from "../../windows/WindowsRegistry";
import { registerWindowClosePreparation } from "../../windows/chatWindowActivity";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";

import { useAnswerClose } from "./CodingWorkbenchSlotScope";
import type { CodingTaskHandoff } from "./useCodingTaskSession";

/** A draft another window handed to the Workbench (a Chat answer), with the id of that handoff. */
export interface CodingWorkbenchTaskSeed {
  readonly id: string;
  readonly text: string;
  readonly reviewRequired?: true;
  readonly restoring?: true;
  readonly draft?: TaskSeedReviewDraft;
  readonly unavailable?: { readonly retry: () => void; readonly custody?: true };
}

interface TaskSeedReviewDraft {
  readonly windowId: string;
  readonly text: string | undefined;
  readonly waiting: boolean;
  readonly owned: boolean;
  readonly retry: () => void;
  readonly edit: (text: string) => void;
  readonly persistence: ChatDraftPersistence;
  readonly binding: string;
  readonly settled: boolean;
  readonly resolve: (
    action: CodingWorkbenchHandoffResolution["action"],
    apply: (command: CodingWorkbenchHandoffResolution) => Promise<boolean>,
  ) => Promise<boolean>;
}

function taskSeedPrefix(draft: string): string {
  return draft.length === 0 ? "" : draft + "\n\n";
}

function taskSeedRoom(draft: string): number {
  return Math.max(0, CODING_WORKBENCH_TASK_INTENT_MAX_CHARS - taskSeedPrefix(draft).length);
}

/**
 * Where a handed-over text may go now. `wait`: the window's read of its slot's run is pending.
 * `unread`: that read failed, so whether the slot holds a run is unknown (a reused slot can hold a
 * live run a later read restores); the text waits for a successful read. `held`: the window shows
 * a run (a closed window can leave a live run in the slot a new window receives), so the text must
 * not become that run's follow-up. `apply`: a fresh composer, known after a successful read.
 */
export type CodingWorkbenchTaskSeedGate = "wait" | "unread" | "held" | "apply";

type TaskSeedRecoveryReason = "seed-too-long" | "draft-too-full" | "ready";

export interface CodingWorkbenchTaskSeedOverflow {
  readonly kind: "overflow";
  readonly reason: TaskSeedRecoveryReason;
  readonly text: string;
  readonly remaining: number;
  readonly canAdd: boolean;
  readonly settling: boolean;
  readonly resolutionFailed: boolean;
  readonly persistence: ChatDraftPersistence | undefined;
  readonly edit: (text: string) => void;
  readonly add: () => boolean;
  readonly dismiss: () => boolean;
}

/** Why a handed-over text still waits, including the person's optional edited copy. */
export type CodingWorkbenchTaskSeedNotice =
  | "held"
  | "unread"
  | "source-loading"
  | CodingWorkbenchTaskSeedOverflow
  | {
      readonly kind: "source-unavailable";
      readonly retry: () => void;
      readonly custodyUnavailable: boolean;
      readonly dismiss: () => boolean;
      readonly settling: boolean;
      readonly resolutionFailed: boolean;
    }
  | null;

export type CommitTaskHandoff = (
  previousDraft: string,
  text: string,
  resolution: CodingWorkbenchHandoffResolution,
) => Promise<boolean>;

interface TaskSeedOwner {
  readonly seed: CodingWorkbenchTaskSeed | undefined;
  readonly draft: string;
  readonly setDraft: (value: string) => void;
  readonly onHandled: (() => void) | undefined;
  readonly commitHandoff: CommitTaskHandoff | undefined;
  readonly gate: CodingWorkbenchTaskSeedGate;
}

function ownsTaskSeed(owner: TaskSeedOwner, id: string, handled: string | null): boolean {
  return owner.gate === "apply" && owner.seed?.id === id && handled !== id;
}

function canAddTaskSeed(text: string, remaining: number): boolean {
  return text.length <= remaining && text.trim() !== "";
}

interface TaskSeedResolutionState {
  readonly id: string;
  readonly status: "saving" | "failed";
}

function reportAddedSeed(draft: string): void {
  reportCodingWorkbenchInteraction({ interaction: "task-seeded", appended: draft.length !== 0 });
}

type SubmitTaskSeedResolution = (
  owner: TaskSeedOwner,
  id: string,
  action: CodingWorkbenchHandoffResolution["action"],
  text?: string,
) => Promise<boolean> | undefined;

function useDurableSeedResolution(
  latest: RefObject<TaskSeedOwner>,
  handled: RefObject<string | null>,
): {
  readonly submit: SubmitTaskSeedResolution;
  readonly pending: RefObject<Promise<boolean> | null>;
  readonly resolution: TaskSeedResolutionState | undefined;
} {
  const pending = useRef<Promise<boolean> | null>(null);
  const [resolution, setResolution] = useState<TaskSeedResolutionState>();
  const submit = useCallback<SubmitTaskSeedResolution>(
    (owner, id, action, text = "") => {
      const custody = owner.seed?.draft;
      if (custody === undefined || pending.current !== null) return undefined;
      setResolution({ id, status: "saving" });
      const stillOwns = (): boolean =>
        latest.current.seed?.id === id && latest.current.seed.draft?.binding === custody.binding;
      const finish = (ok: boolean): boolean => {
        pending.current = null;
        setResolution(ok ? undefined : { id, status: "failed" });
        if (!ok || !stillOwns()) return false;
        handled.current = id;
        if (action === "add") reportAddedSeed(owner.draft);
        latest.current.onHandled?.();
        return true;
      };
      const operation = custody
        .resolve(action, async (command) => {
          if (!stillOwns() || (action === "add" && latest.current.gate !== "apply")) return false;
          return (await owner.commitHandoff?.(owner.draft, text, command)) ?? false;
        })
        .then(finish, () => finish(false));
      pending.current = operation;
      return operation;
    },
    [handled, latest],
  );
  return { submit, pending, resolution };
}

interface WorkbenchDraftClose extends Pick<ChatDraftPersistence, "prepareClose" | "isCloseReady"> {
  readonly windowId: string;
}

function useTaskSeedClosePreparation(
  draftWindowId: string | undefined,
  latest: RefObject<TaskSeedOwner>,
  handled: RefObject<string | null>,
  { pending, submit }: Pick<ReturnType<typeof useDurableSeedResolution>, "pending" | "submit">,
  drafts: WorkbenchDraftClose | undefined,
): void {
  const answers = useAnswerClose();
  // Restored windows can have local-only ids. They still participate in Close without acquiring a draft key.
  const windowId = draftWindowId ?? answers.windowId;
  const { prepareClose, isCloseReady } = drafts ?? {};
  useLayoutEffect(() => {
    if (windowId === undefined) return;
    const seedReady = (): boolean => {
      const seed = latest.current.seed;
      return seed?.draft?.windowId !== windowId || seed.id === handled.current;
    };
    const prepare = async (): Promise<boolean> => {
      if (!answers.approve()) return false;
      if (prepareClose !== undefined && !(await prepareClose())) return false;
      if (seedReady()) return true;
      const owner = latest.current;
      const seed = owner.seed;
      if (seed === undefined || seed.draft?.waiting === true) return false;
      return (await (pending.current ?? submit(owner, seed.id, "dismiss"))) ?? false;
    };
    const acceptsConfig = (cfg: WindowCfgRecord): boolean => {
      const owner = workbenchHandoffReference(cfg);
      return owner === undefined || latest.current.seed?.draft?.binding === sourceBinding(owner);
    };
    return registerWindowClosePreparation(
      windowId,
      prepare,
      () => answers.ready() && (isCloseReady?.() ?? true) && seedReady(),
      acceptsConfig,
    );
  }, [answers, handled, isCloseReady, latest, pending, prepareClose, submit, windowId]);
}

function canUseSeed(seed: CodingWorkbenchTaskSeed | undefined): boolean {
  return seed?.unavailable === undefined && (seed?.draft?.owned ?? true);
}

function useTaskSeedActions(
  latest: RefObject<TaskSeedOwner>,
  handled: RefObject<string | null>,
  seed: CodingWorkbenchTaskSeed | undefined,
  drafts: WorkbenchDraftClose | undefined,
): {
  readonly add: (id: string, text: string) => boolean;
  readonly dismiss: (id: string) => boolean;
  readonly resolution: TaskSeedResolutionState | undefined;
} {
  const durable = useDurableSeedResolution(latest, handled);
  const { submit, resolution } = durable;
  useTaskSeedClosePreparation(
    drafts?.windowId ?? seed?.draft?.windowId,
    latest,
    handled,
    durable,
    drafts,
  );
  const add = useCallback(
    (id: string, text: string): boolean => {
      const owner = latest.current;
      if (
        !ownsTaskSeed(owner, id, handled.current) ||
        !canUseSeed(owner.seed) ||
        !canAddTaskSeed(text, taskSeedRoom(owner.draft))
      )
        return false;
      const merged = taskSeedPrefix(owner.draft).concat(text);
      if (owner.seed?.draft !== undefined) return submit(owner, id, "add", merged) !== undefined;
      handled.current = id;
      owner.setDraft(merged);
      reportAddedSeed(owner.draft);
      owner.onHandled?.();
      return true;
    },
    [handled, latest, submit],
  );
  const dismiss = (id: string): boolean => {
    const owner = latest.current;
    if (owner.seed?.id !== id || handled.current === id || owner.seed.draft?.waiting === true)
      return false;
    if (owner.seed.unavailable === undefined && owner.gate !== "apply") return false;
    if (owner.seed.draft !== undefined) return submit(owner, id, "dismiss") !== undefined;
    handled.current = id;
    owner.onHandled?.();
    return true;
  };
  return { add, dismiss, resolution };
}

function useFreshTaskSeed(
  seed: CodingWorkbenchTaskSeed | undefined,
  gate: CodingWorkbenchTaskSeedGate,
  remaining: number,
  state: {
    readonly handled: RefObject<string | null>;
    readonly withheld: RefObject<string | null>;
    readonly add: (id: string, text: string) => boolean;
  },
): void {
  const { handled, withheld, add } = state;
  useEffect(() => {
    if (
      gate !== "apply" ||
      seed === undefined ||
      seed.reviewRequired === true ||
      seed.draft?.waiting === true ||
      handled.current === seed.id ||
      withheld.current === seed.id
    )
      return;
    if (seed.text.length > remaining) {
      withheld.current = seed.id;
      reportClientDiagnostic("[keiko] Chat handoff held at the Workbench prompt limit.");
      return;
    }
    if (seed.draft !== undefined) withheld.current = seed.id;
    add(seed.id, seed.text);
  }, [seed, gate, remaining, add, handled, withheld]);
}

function overflowReason(length: number, remaining: number): TaskSeedRecoveryReason {
  if (length <= remaining) return "ready";
  return length > CODING_WORKBENCH_TASK_INTENT_MAX_CHARS ? "seed-too-long" : "draft-too-full";
}

/**
 * Puts a complete handoff into a fresh composer when it fits. Once held for length, the original
 * stays pending and adding any text takes an explicit choice. The composer remains unsent.
 */
export function useCodingWorkbenchTaskSeed(
  seed: CodingWorkbenchTaskSeed | undefined,
  draft: string,
  setDraft: (value: string) => void,
  onHandled: (() => void) | undefined,
  gate: CodingWorkbenchTaskSeedGate,
  commitHandoff?: CommitTaskHandoff,
  drafts?: WorkbenchDraftClose,
): CodingWorkbenchTaskSeedNotice {
  const handled = useRef<string | null>(null);
  const withheld = useRef<string | null>(null);
  const [copy, setCopy] = useState<CodingWorkbenchTaskSeed | null>(null);
  const owner = { seed, draft, setDraft, onHandled, gate, commitHandoff };
  const latest = useRef(owner);
  useLayoutEffect((): void => {
    latest.current = owner;
  });
  const actions = useTaskSeedActions(latest, handled, seed, drafts);
  const { add } = actions;
  const remaining = taskSeedRoom(draft);
  useFreshTaskSeed(seed, gate, remaining, { handled, withheld, add });

  if (seed === undefined || handled.current === seed.id) return null;
  if (seed.unavailable !== undefined)
    return unavailableTaskSeedNotice(seed, seed.unavailable, actions);
  if (gate !== "apply") return gate === "wait" ? null : gate;
  if (isTaskSeedLoading(seed)) return "source-loading";
  if (!requiresExplicitReview(seed, remaining, withheld.current)) return null;
  const localCopy = copy?.id === seed.id ? copy.text : undefined;
  return taskSeedReview(seed, remaining, localCopy, {
    ...actions,
    mayEdit: () => ownsTaskSeed(latest.current, seed.id, handled.current),
    setCopy: (text) => setCopy({ id: seed.id, text }),
  });
}

function unavailableTaskSeedNotice(
  seed: CodingWorkbenchTaskSeed,
  unavailable: NonNullable<CodingWorkbenchTaskSeed["unavailable"]>,
  actions: ReturnType<typeof useTaskSeedActions>,
): CodingWorkbenchTaskSeedNotice {
  const resolution = taskSeedResolutionStatus(actions, seed.id);
  return {
    kind: "source-unavailable",
    retry: unavailable.retry,
    custodyUnavailable: unavailable.custody === true,
    dismiss: () => actions.dismiss(seed.id),
    settling: isTaskSeedLoading(seed) || resolution === "saving",
    resolutionFailed: resolution === "failed",
  };
}

function taskSeedResolutionStatus(
  actions: ReturnType<typeof useTaskSeedActions>,
  id: string,
): TaskSeedResolutionState["status"] | undefined {
  return actions.resolution?.id === id ? actions.resolution.status : undefined;
}

function isTaskSeedLoading(seed: CodingWorkbenchTaskSeed): boolean {
  return seed.restoring === true || seed.draft?.waiting === true;
}

function requiresExplicitReview(
  seed: CodingWorkbenchTaskSeed,
  remaining: number,
  withheld: string | null,
): boolean {
  return seed.reviewRequired === true || withheld === seed.id || seed.text.length > remaining;
}

function taskSeedReview(
  seed: CodingWorkbenchTaskSeed,
  remaining: number,
  localCopy: string | undefined,
  actions: ReturnType<typeof useTaskSeedActions> & {
    readonly mayEdit: () => boolean;
    readonly setCopy: (text: string) => void;
  },
): CodingWorkbenchTaskSeedOverflow {
  const text = seed.draft?.text ?? localCopy ?? seed.text;
  return {
    kind: "overflow",
    reason: overflowReason(seed.text.length, remaining),
    text,
    remaining,
    canAdd: canUseSeed(seed) && canAddTaskSeed(text, remaining),
    settling: taskSeedResolutionStatus(actions, seed.id) === "saving",
    resolutionFailed: taskSeedResolutionStatus(actions, seed.id) === "failed",
    persistence: seed.draft?.persistence,
    edit: (edited): void => {
      if (!actions.mayEdit()) return;
      if (seed.draft !== undefined) seed.draft.edit(edited);
      else actions.setCopy(edited);
    },
    add: (): boolean => actions.add(seed.id, text),
    dismiss: (): boolean => actions.dismiss(seed.id),
  };
}

/**
 * The gate for a handed-over text: wait while the window's read of its slot's run is pending or the
 * history owner has not resolved the task that run names (a reused slot's first render shows
 * nothing yet, #4698 review); hold while the window shows a run or task (its composer would continue
 * that one); apply only after a successful read with nothing to continue; a failed read leaves the
 * slot unknown. It also waits until the window's saved draft is read (#4698 review).
 */
export function taskSeedGate(
  runStatus: string,
  handoff: CodingTaskHandoff,
  draftLoading: boolean,
): CodingWorkbenchTaskSeedGate {
  // The window's saved draft is the base the text is appended to: applied before that base is read,
  // the saved draft would go before it only later, and the room left for the text would be wrong.
  if (draftLoading) return "wait";
  if (runStatus === "idle" || runStatus === "loading" || handoff === "pending") return "wait";
  if (handoff === "task") return "held";
  if (handoff === "unread") return "unread";
  return runStatus === "ready" || runStatus === "empty" ? "apply" : "unread";
}

interface HandoffRead {
  readonly reference: ChatHandoffReference;
  readonly response: MessagesResponse | null;
}

function useChatHandoffRead(reference: ChatHandoffReference | undefined): {
  readonly response: MessagesResponse | null | undefined;
  readonly retry: () => void;
} {
  const [read, setRead] = useState<HandoffRead>();
  const [attempt, setAttempt] = useState(0);
  const retry = (): void => {
    setRead(undefined);
    setAttempt((previous) => previous + 1);
  };
  useEffect(() => {
    if (reference === undefined) return;
    const request = new AbortController();
    void fetchChatHandoffMessage(reference, request.signal).then(
      (response) => {
        if (!request.signal.aborted) setRead({ reference, response });
      },
      () => {
        if (request.signal.aborted) return;
        // i18n-exempt: body-free Activity Log evidence, not UI copy.
        reportClientDiagnostic("[keiko] Chat handoff source could not be restored.");
        setRead({ reference, response: null });
      },
    );
    return (): void => request.abort();
  }, [reference, attempt]);
  return { response: read?.reference === reference ? read?.response : undefined, retry };
}

function exactHandoffMessage(
  reference: ChatHandoffReference | undefined,
  response: MessagesResponse | null | undefined,
): MessagesResponse["messages"][number] | undefined {
  if (reference === undefined || response?.messages.length !== 1) return undefined;
  if (reference.turnUserMessageId !== undefined && response.handoffTurn === undefined)
    return undefined;
  return selectedHandoffVersion(reference, response.messages[0]);
}

function selectedHandoffVersion(
  reference: ChatHandoffReference,
  message: MessagesResponse["messages"][number] | undefined,
): MessagesResponse["messages"][number] | undefined {
  if (
    message?.id !== reference.messageId ||
    message.chatId !== reference.chatId ||
    message.role !== "assistant"
  )
    return undefined;
  const selected = messageForSelectedResponseVersion(message, reference.version);
  return (selected.responseVersion ?? 1) === reference.version ? selected : undefined;
}

function restoredHandoffText(
  message: MessagesResponse["messages"][number] | undefined,
  ending: string | undefined,
  claim: string | undefined,
): string {
  if (message === undefined || message.content.trim() === "") return "";
  return answerWithClaimNotice({ ...message, content: ending ?? message.content }, claim);
}

function firstVersionFacts(
  reference: ChatHandoffReference | undefined,
  turn: MessagesResponse["handoffTurn"],
): MessagesResponse["handoffTurn"] {
  return reference?.version === 1 ? turn : undefined;
}

/** The restored answer as the Chat shows it: its ending and its notes, or nothing to hand over. */
function useRestoredHandoffText(
  reference: ChatHandoffReference | undefined,
  response: MessagesResponse | null | undefined,
): string {
  const message = exactHandoffMessage(reference, response);
  const content = message?.content ?? "";
  const turn = response?.handoffTurn;
  const facts = firstVersionFacts(reference, turn);
  const claim = useClaimNoticeText(facts?.claimNotice);
  // A cut record is bound to the text, so it holds for every response version.
  const cut = useCutAnswerText(turn?.cutAnswers, content);
  const ending = useTurnEndText(facts?.turnEnd, content);
  return restoredHandoffText(message, ending, joinAnswerNotes(claim, cut?.note));
}

function useRestoredChatSeed(
  reference: ChatHandoffReference | undefined,
): CodingWorkbenchTaskSeed | undefined {
  const { response, retry } = useChatHandoffRead(reference);
  const text = useRestoredHandoffText(reference, response);
  return reference === undefined
    ? undefined
    : restoredTaskSeed(reference.id, response, text, retry);
}

function restoredTaskSeed(
  id: string,
  response: MessagesResponse | null | undefined,
  text: string,
  retry: () => void,
): CodingWorkbenchTaskSeed {
  if (response === undefined) return { id, text: "", reviewRequired: true, restoring: true };
  return text.trim() === ""
    ? { id, text: "", reviewRequired: true, unavailable: { retry } }
    : { id, text, reviewRequired: true };
}

function transientTaskSeed(
  cfg: WindowCfgRecord,
  reference: ChatHandoffReference | undefined,
): CodingWorkbenchTaskSeed | undefined {
  const { taskSeed, taskSeedId } = cfg;
  if (reference !== undefined && reference.id !== taskSeedId) return undefined;
  return typeof taskSeed === "string" && taskSeed.trim() !== "" && typeof taskSeedId === "string"
    ? { id: taskSeedId, text: taskSeed }
    : undefined;
}

interface TaskSeedReferences {
  readonly pending: ChatHandoffReference | undefined;
  readonly active: ChatHandoffReference | undefined;
}

function sourceBinding(reference: ChatHandoffReference): string {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(reference))));
}

function custodialSource(review: ChatDraft | undefined): ChatHandoffReference | undefined {
  const source = parseCodingWorkbenchHandoffSource(review?.handoffSource);
  return source !== undefined &&
    review !== undefined &&
    sourceBinding(source) === codingWorkbenchHandoffReviewBinding(review.text)
    ? source
    : undefined;
}

function useTaskSeedReferences(
  cfg: WindowCfgRecord,
  review: ChatDraft | undefined,
  updateCfg: WindowRenderContext["updateCfg"],
): TaskSeedReferences {
  const { taskSeedPendingReference, taskSeedReference } = cfg;
  const pending = useMemo(
    () => chatHandoffReferenceOf(taskSeedPendingReference),
    [taskSeedPendingReference],
  );
  const persisted = useMemo(() => chatHandoffReferenceOf(taskSeedReference), [taskSeedReference]);
  const owned = useMemo(() => {
    const source = custodialSource(review);
    return source === undefined ? undefined : JSON.stringify(source);
  }, [review]);
  const confirmed = useMemo(() => chatHandoffReferenceOf(owned), [owned]);
  const active = pending ?? confirmed ?? persisted;
  useEffect(() => {
    if (owned !== undefined && owned !== taskSeedReference && owned === JSON.stringify(active))
      updateCfg({ taskSeedReference: owned, taskSeedPendingReference: undefined });
  }, [active, owned, taskSeedReference, updateCfg]);
  return { pending, active };
}

function useHandoffLayoutUpdater(
  cfg: WindowCfgRecord,
  updateCfg: WindowRenderContext["updateCfg"],
): (patch: WindowCfgRecord) => void {
  const { taskSeedId, taskSeedPendingReference, taskSeedReference } = cfg;
  return useCallback(
    (patch): void =>
      updateCfg(
        patch,
        (current) =>
          current["taskSeedId"] === taskSeedId &&
          current["taskSeedPendingReference"] === taskSeedPendingReference &&
          current["taskSeedReference"] === taskSeedReference,
      ),
    [taskSeedId, taskSeedPendingReference, taskSeedReference, updateCfg],
  );
}

/** Keeps edited text and its source under the paired, revision-checked owner of the reused slot. */
export function useWindowTaskSeed(
  cfg: WindowCfgRecord,
  context: Pick<WindowRenderContext, "windowId" | "updateCfg">,
): { readonly seed: CodingWorkbenchTaskSeed | undefined; readonly handled: () => void } {
  const { windowId } = context;
  const updateCfg = useHandoffLayoutUpdater(cfg, context.updateCfg);
  const key = workbenchHandoffReviewKey({ id: windowId, cfg });
  const custody = usePrivateDraft(key, "coding-workbench");
  const review = custody.controller.entry(key ?? "").base;
  const references = useTaskSeedReferences(cfg, review, updateCfg);
  const live = transientTaskSeed(cfg, references.active);
  const restored = useRestoredChatSeed(live === undefined ? references.active : undefined);
  const draft = useTaskSeedDraft(
    key,
    windowId,
    custody,
    references.active,
    live === undefined ? undefined : references.pending,
  );
  const pending = references.pending !== undefined;
  const handled = useCallback((): void => {
    updateCfg({
      taskSeed: undefined,
      taskSeedId: undefined,
      taskSeedReference: undefined,
      ...(pending ? { taskSeedPendingReference: undefined } : {}),
    });
  }, [pending, updateCfg]);
  const settled = draft?.settled === true;
  useEffect(() => {
    if (settled) handled();
  }, [handled, settled]);
  return { seed: settled ? undefined : withTaskSeedCustody(live ?? restored, draft), handled };
}

function withTaskSeedCustody(
  seed: CodingWorkbenchTaskSeed | undefined,
  custody: TaskSeedReviewDraft | undefined,
): CodingWorkbenchTaskSeed | undefined {
  if (seed === undefined || custody === undefined) return seed;
  return !custody.owned && !custody.waiting
    ? { ...seed, draft: custody, unavailable: { retry: custody.retry, custody: true } }
    : { ...seed, draft: custody };
}

interface HandoffClaimAttempt {
  readonly binding: string;
  readonly revision: number;
  readonly attempt: number;
}

function useHandoffClaim(
  key: string | undefined,
  binding: string | undefined,
  revision: number | undefined,
  refresh: () => Promise<void>,
  source: ChatHandoffReference | undefined,
): { readonly waiting: boolean; readonly retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState<HandoffClaimAttempt>();
  const last = useRef<HandoffClaimAttempt>(null);
  useEffect(() => {
    if (
      key === undefined ||
      binding === undefined ||
      revision === undefined ||
      source === undefined
    )
      return;
    if (last.current?.binding === binding) {
      if (last.current.revision !== revision || last.current.attempt === attempt) return;
    }
    const claim = { binding, revision, attempt };
    last.current = claim;
    void writeCodingWorkbenchDraft(key, {
      text: binding,
      expectedRevision: revision,
      handoffClaim: source,
    }).then(refresh, async () => {
      reportClientDiagnostic("[keiko] Chat handoff review claim was not acknowledged.");
      setFailed(claim);
      await refresh();
    });
  }, [attempt, binding, key, refresh, revision, source]);
  const sameClaim = last.current?.binding !== binding || last.current?.revision === revision;
  return {
    waiting:
      revision !== undefined &&
      sameClaim &&
      (failed?.binding !== binding || failed?.attempt !== attempt),
    retry: (): void => {
      if (revision !== undefined) setAttempt((previous) => previous + 1);
      void refresh();
    },
  };
}

function handoffClaimRevision(
  review: ChatDraft | undefined,
  binding: string | undefined,
  fresh: ChatHandoffReference | undefined,
): number | undefined {
  if (review === undefined || binding === undefined || fresh === undefined) return undefined;
  if (codingWorkbenchHandoffReviewBinding(review.text) === binding) return undefined;
  if (review.text === codingWorkbenchHandoffReceipt(binding)) return undefined;
  return review.revision;
}

interface TaskSeedDraftIdentity {
  readonly key: string;
  readonly binding: string;
}

function useTaskSeedDraft(
  key: string | undefined,
  windowId: string,
  custody: ReturnType<typeof usePrivateDraft>,
  reference: ChatHandoffReference | undefined,
  fresh: ChatHandoffReference | undefined,
): TaskSeedReviewDraft | undefined {
  useChatDraftUnloadGuard(custody.controller, 0);
  const review = custody.controller.entry(key ?? "").base;
  const binding = reference === undefined ? undefined : sourceBinding(reference);
  const revision = handoffClaimRevision(review, binding, fresh);
  const claim = useHandoffClaim(key, binding, revision, custody.persistence.retry, fresh);
  return key === undefined || binding === undefined
    ? undefined
    : taskSeedReviewDraft({ key, binding }, windowId, custody, claim);
}

function taskSeedReviewDraft(
  { key, binding }: TaskSeedDraftIdentity,
  windowId: string,
  custody: ReturnType<typeof usePrivateDraft>,
  claim: ReturnType<typeof useHandoffClaim>,
): TaskSeedReviewDraft {
  const saved = custody.controller.entry(key).base?.text ?? "";
  const prefix = `${binding}\n`;
  const owned = codingWorkbenchHandoffReviewBinding(saved) === binding;
  return {
    windowId,
    binding,
    owned,
    text: owned && custody.text.startsWith(prefix) ? custody.text.slice(prefix.length) : undefined,
    waiting: custody.persistence.phase === "loading" || claim.waiting,
    retry: claim.retry,
    edit: (text): void => {
      if (owned) custody.setText(prefix.concat(text));
    },
    persistence: custody.persistence,
    settled: saved === codingWorkbenchHandoffReceipt(binding),
    resolve: resolveTaskSeedDraft(custody, key, windowId, binding),
  };
}

function resolveTaskSeedDraft(
  custody: ReturnType<typeof usePrivateDraft>,
  key: string,
  windowId: string,
  binding: string,
): TaskSeedReviewDraft["resolve"] {
  return async (action, apply): Promise<boolean> => {
    if (action === "add" && !(await custody.persistence.prepareClose())) return false;
    const entry = custody.controller.entry(key);
    const base = entry.base;
    if (base === undefined) return false;
    const request = { binding, expectedReviewRevision: base.revision, action };
    if (action === "add") {
      return codingWorkbenchHandoffReviewBinding(base.text) === binding &&
        entry.text === custody.text
        ? apply(request)
        : false;
    }
    try {
      await writeCodingWorkbenchDraft(windowId, {
        text: "",
        expectedRevision: 0,
        handoff: request,
      });
      return true;
    } catch {
      reportClientDiagnostic("[keiko] Chat handoff dismissal was not acknowledged.");
      await custody.persistence.retry();
      return false;
    }
  };
}
