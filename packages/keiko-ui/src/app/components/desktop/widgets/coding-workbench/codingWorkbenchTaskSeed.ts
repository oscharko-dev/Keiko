"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  codingWorkbenchHandoffDraftId,
  codingWorkbenchWindowId,
  type MessagesResponse,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { fetchChatHandoffMessage } from "@/lib/api";
import { answerWithClaimNotice, messageForSelectedResponseVersion } from "../../codingTaskHandoff";
import { useClaimNoticeText } from "../../ClaimNoticeLine";
import { useTurnEndText } from "../../turnEndText";
import {
  useChatDraftUnloadGuard,
  usePrivateDraft,
  type ChatDraftPersistence,
} from "../../hooks/useChatDraft";
import {
  chatHandoffReferenceOf,
  codingWindowSlot,
  type ChatHandoffReference,
} from "../../hooks/codingWorkbenchSlots";
import type { WindowCfgRecord, WindowRenderContext } from "../../windows/WindowsRegistry";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";

import type { CodingTaskHandoff } from "./useCodingTaskSession";

/** A draft another window handed to the Workbench (a Chat answer), with the id of that handoff. */
export interface CodingWorkbenchTaskSeed {
  readonly id: string;
  readonly text: string;
  readonly reviewRequired?: true;
  readonly restoring?: true;
  readonly draft?: TaskSeedReviewDraft;
  readonly unavailable?: { readonly retry: () => void };
}

interface TaskSeedReviewDraft {
  readonly text: string | undefined;
  readonly waiting: boolean;
  readonly edit: (text: string) => void;
  readonly persistence: ChatDraftPersistence;
}

/** The draft with a line reference after the person's own words. */
export function seededDraft(current: string, seed: string): string {
  return current.trim().length === 0 ? seed : current.trimEnd() + "\n\n" + seed;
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
      readonly dismiss: () => boolean;
    }
  | null;

interface TaskSeedOwner {
  readonly seed: CodingWorkbenchTaskSeed | undefined;
  readonly draft: string;
  readonly setDraft: (value: string) => void;
  readonly onHandled: (() => void) | undefined;
  readonly gate: CodingWorkbenchTaskSeedGate;
}

function ownsTaskSeed(owner: TaskSeedOwner, id: string, handled: string | null): boolean {
  return owner.gate === "apply" && owner.seed?.id === id && handled !== id;
}

function canAddTaskSeed(text: string, remaining: number): boolean {
  return text.length <= remaining && text.trim() !== "";
}

function useTaskSeedActions(
  latest: RefObject<TaskSeedOwner>,
  handled: RefObject<string | null>,
): {
  readonly add: (id: string, text: string) => boolean;
  readonly dismiss: (id: string) => boolean;
} {
  const add = useCallback(
    (id: string, text: string): boolean => {
      const owner = latest.current;
      if (
        !ownsTaskSeed(owner, id, handled.current) ||
        owner.seed?.unavailable !== undefined ||
        owner.seed?.draft?.persistence.phase === "load-failed" ||
        !canAddTaskSeed(text, taskSeedRoom(owner.draft))
      )
        return false;
      handled.current = id;
      owner.setDraft(taskSeedPrefix(owner.draft).concat(text));
      reportCodingWorkbenchInteraction({
        interaction: "task-seeded",
        appended: owner.draft.length !== 0,
      });
      owner.onHandled?.();
      return true;
    },
    [handled, latest],
  );
  const dismiss = (id: string): boolean => {
    const owner = latest.current;
    if (owner.seed?.id !== id || handled.current === id) return false;
    if (owner.seed.unavailable === undefined && owner.gate !== "apply") return false;
    handled.current = id;
    owner.onHandled?.();
    return true;
  };
  return { add, dismiss };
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
): CodingWorkbenchTaskSeedNotice {
  const handled = useRef<string | null>(null);
  const withheld = useRef<string | null>(null);
  const [copy, setCopy] = useState<CodingWorkbenchTaskSeed | null>(null);
  const latest = useRef({ seed, draft, setDraft, onHandled, gate });
  latest.current = { seed, draft, setDraft, onHandled, gate };
  const { add, dismiss } = useTaskSeedActions(latest, handled);
  const remaining = taskSeedRoom(draft);
  useFreshTaskSeed(seed, gate, remaining, { handled, withheld, add });

  if (seed === undefined || handled.current === seed.id) return null;
  if (seed.unavailable !== undefined) {
    return {
      kind: "source-unavailable",
      retry: seed.unavailable.retry,
      dismiss: () => dismiss(seed.id),
    };
  }
  if (gate !== "apply") return gate === "wait" ? null : gate;
  if (isTaskSeedLoading(seed)) return "source-loading";
  if (!requiresExplicitReview(seed, remaining, withheld.current)) return null;
  const localCopy = copy?.id === seed.id ? copy.text : undefined;
  return taskSeedReview(seed, remaining, localCopy, {
    mayEdit: () => ownsTaskSeed(latest.current, seed.id, handled.current),
    setCopy: (text) => setCopy({ id: seed.id, text }),
    add,
    dismiss,
  });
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
    canAdd: seed.draft?.persistence.phase !== "load-failed" && canAddTaskSeed(text, remaining),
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
  // the saved draft would arrive as a second version and the draft would stop saving in a conflict.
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

function useRestoredChatSeed(
  reference: ChatHandoffReference | undefined,
): CodingWorkbenchTaskSeed | undefined {
  const { response, retry } = useChatHandoffRead(reference);
  const message = exactHandoffMessage(reference, response);
  const facts = reference?.version === 1 ? response?.handoffTurn : undefined;
  const claim = useClaimNoticeText(facts?.claimNotice);
  const ending = useTurnEndText(facts?.turnEnd, message?.content ?? "");
  const text = restoredHandoffText(message, ending, claim);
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

/** Keeps edited text in the paired, revision-checked draft store. The slot row is reused safely. */
export function useWindowTaskSeed(
  cfg: WindowCfgRecord,
  context: Pick<WindowRenderContext, "windowId" | "updateCfg">,
): { readonly seed: CodingWorkbenchTaskSeed | undefined; readonly handled: () => void } {
  const reference = useMemo(
    () => chatHandoffReferenceOf(cfg.taskSeedReference),
    [cfg.taskSeedReference],
  );
  const live = transientTaskSeed(cfg, reference);
  const restored = useRestoredChatSeed(live === undefined ? reference : undefined);
  const seed = live ?? restored;
  const custody = useTaskSeedDraft(codingWindowSlot({ cfg }), context.windowId, reference);
  const handled = (): void => {
    custody?.clear();
    context.updateCfg({ taskSeed: undefined, taskSeedId: undefined, taskSeedReference: undefined });
  };
  return {
    seed: seed === undefined || custody === undefined ? seed : { ...seed, draft: custody },
    handled,
  };
}

function useTaskSeedDraft(
  slot: number,
  windowId: string,
  reference: ChatHandoffReference | undefined,
): (TaskSeedReviewDraft & { readonly clear: () => void }) | undefined {
  const key =
    reference !== undefined && windowId === codingWorkbenchWindowId(slot)
      ? codingWorkbenchHandoffDraftId(slot)
      : undefined;
  const custody = usePrivateDraft(key, "coding-workbench");
  useChatDraftUnloadGuard(custody.controller, 0);
  if (key === undefined || reference === undefined) return undefined;
  const prefix = `${JSON.stringify(reference)}\n`;
  const owned = custody.text.startsWith(prefix);
  return {
    text: owned ? custody.text.slice(prefix.length) : undefined,
    waiting: custody.persistence.phase === "loading",
    edit: (text): void => custody.setText(prefix.concat(text)),
    persistence: custody.persistence,
    clear: (): void => {
      if (owned) custody.setText("");
    },
  };
}
