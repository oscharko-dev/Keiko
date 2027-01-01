"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useReducer } from "react";
import { flushSync } from "react-dom";
import type { PrivateDraftSurface } from "@/lib/chat-draft-api";
import { appSessionChangedAt } from "@/lib/app-session-state";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { ChatDraftController, type DraftPhase } from "./chat-draft-controller";
import { dirty, type DraftEntry } from "./chat-draft-state";

export interface ChatDraftPersistence {
  readonly phase: DraftPhase;
  readonly pending: boolean;
  /** Saving waits for this browser to be connected again. */
  readonly awaitsBrowser?: boolean;
  /** The last read or save was refused for a lost browser connection and has not been repeated. */
  readonly lostSession?: boolean;
  /** The save failed because this computer's disk is full. */
  readonly diskFull?: boolean;
  readonly readOnly?: boolean;
  readonly hasUnsavedChanges: boolean;
  /** The shown text last changed because a saved draft arrived, not through the person here. */
  readonly arrived?: boolean;
  readonly retry: () => Promise<void>;
  readonly prepareClose: () => Promise<boolean>;
  readonly isCloseReady: () => boolean;
  readonly keepLocal: () => Promise<void>;
  readonly restoreSaved: () => Promise<void>;
}
interface ChatDraftState {
  readonly text: string;
  readonly setText: (text: string, replacesSubmitted?: boolean) => void;
  /** No send can take this draft's text back any more: a saved draft read late may join it. */
  readonly releaseJoin: () => void;
  /** Records typing at once, without drawing the window; `setText` or any other change draws it. */
  readonly noteText: (text: string, replacesSubmitted?: boolean) => void;
  readonly persistence: ChatDraftPersistence;
  readonly controller: ChatDraftController;
}

// A session received since the refusal ends the wait, also for a chat that was not re-read yet.
function browserWait(entry: DraftEntry): { lostSession: boolean; awaitsBrowser: boolean } {
  const refusedAt = entry.phase === "unavailable" ? entry.refusedAt : undefined;
  return {
    lostSession: refusedAt !== undefined,
    awaitsBrowser: refusedAt !== undefined && appSessionChangedAt() <= refusedAt,
  };
}

// A session can also come back without a redemption (a repaired local session). A draft refused
// before is read again then, so its state never stays behind a wait that is over.
function useRereadAfterRefusal(retry: () => Promise<void>, resumed: boolean): void {
  useEffect(() => {
    if (resumed) void retry();
  }, [resumed, retry]);
}

function useDraftController(
  key: string,
  onReplace: (() => void) | undefined,
  surface: PrivateDraftSurface,
  shared: ChatDraftController | undefined,
): ChatDraftController {
  const replacement = useRef({ key, onReplace });
  replacement.current = { key, onReplace };
  const [, update] = useReducer((revision: number): number => revision + 1, 0);
  const mounted = useRef(false);
  const replacing = useRef(false);
  const controllerRef = useRef<ChatDraftController | null>(null);
  controllerRef.current ??=
    shared ??
    new ChatDraftController(
      () => {
        const replaced = replacing.current;
        replacing.current = false;
        if (!mounted.current) return;
        // Saved text that takes the input over is drawn before the next key can be pressed. A key
        // pressed on an input that still looks empty would otherwise overwrite the saved text.
        if (replaced) flushSync(update);
        else update();
      },
      (owner): void => {
        replacing.current = true;
        if (replacement.current.key === owner) replacement.current.onReplace?.();
      },
      surface,
    );
  const controller = controllerRef.current;
  useEffect(() => {
    if (shared !== undefined) return;
    mounted.current = true;
    return (): void => {
      mounted.current = false;
      controller.flush();
    };
  }, [controller, shared]);
  return controller;
}

function useDraftRecovery(
  controller: ChatDraftController,
  chatId: string | undefined,
): Pick<ChatDraftPersistence, "retry" | "keepLocal" | "restoreSaved"> {
  const retry = useCallback(async (): Promise<void> => {
    if (chatId !== undefined) await controller.refresh(chatId);
  }, [chatId, controller]);
  const keepLocal = useCallback(async (): Promise<void> => {
    if (chatId !== undefined) await controller.keepLocal(chatId);
  }, [chatId, controller]);
  const restoreSaved = useCallback(async (): Promise<void> => {
    if (chatId !== undefined) await controller.restoreSaved(chatId);
  }, [chatId, controller]);
  // Read again on focus and whenever this window receives a session.
  const redemptions = useCodingAppSessionRedemptions();
  useEffect(() => {
    void retry();
    window.addEventListener("focus", retry);
    return (): void => window.removeEventListener("focus", retry);
  }, [retry, redemptions]);
  return { retry, keepLocal, restoreSaved };
}

export function useChatDraft(chatId: string | undefined, onReplace?: () => void): ChatDraftState {
  return usePrivateDraft(chatId, "chat", onReplace);
}

function useDraftEditor(
  controller: ChatDraftController,
  key: string,
): Pick<ChatDraftState, "setText" | "noteText" | "releaseJoin"> {
  const setText = useCallback(
    (text: string, replacesSubmitted?: boolean): void =>
      controller.setText(key, text, replacesSubmitted),
    [controller, key],
  );
  const noteText = useCallback(
    (text: string, replacesSubmitted?: boolean): void =>
      controller.noteText(key, text, replacesSubmitted),
    [controller, key],
  );
  const releaseJoin = useCallback((): void => controller.releaseJoin(key), [controller, key]);
  return { setText, noteText, releaseJoin };
}

/**
 * One owner's private, revision-checked draft (ADR-0114 D1): a chat's unsent message, or a Coding
 * Workbench window's unsent task or follow-up text, so a reload restores what was typed.
 */
export function usePrivateDraft(
  chatId: string | undefined,
  surface: PrivateDraftSurface,
  onReplace?: () => void,
  sharedController?: ChatDraftController,
): ChatDraftState {
  const key = chatId ?? "";
  const controller = useDraftController(key, onReplace, surface, sharedController);
  const entry = controller.entry(key);
  // The notice describes local content; an unknown saved base still retains its CAS intent.
  const hasUnsavedChanges = dirty(entry) && (entry.text !== "" || entry.base !== undefined);
  const editor = useDraftEditor(controller, key);
  const { retry, keepLocal, restoreSaved } = useDraftRecovery(controller, chatId);
  const prepareClose = useCallback((): Promise<boolean> => controller.prepareClose(), [controller]);
  const isCloseReady = useCallback((): boolean => !controller.hasUnsaved(), [controller]);
  const { lostSession, awaitsBrowser } = browserWait(entry);
  useRereadAfterRefusal(retry, lostSession && !awaitsBrowser);
  const persistence = useMemo(
    () => ({
      phase: entry.phase,
      awaitsBrowser,
      lostSession,
      diskFull: entry.diskFull === true,
      readOnly: entry.readOnly === true,
      pending: entry.pending,
      hasUnsavedChanges,
      arrived: entry.arrived,
      retry,
      keepLocal,
      restoreSaved,
      prepareClose,
      isCloseReady,
    }),
    [
      entry.phase,
      awaitsBrowser,
      lostSession,
      entry.diskFull,
      entry.readOnly,
      entry.pending,
      hasUnsavedChanges,
      entry.arrived,
      retry,
      keepLocal,
      restoreSaved,
      prepareClose,
      isCloseReady,
    ],
  );
  return { text: entry.text, ...editor, persistence, controller };
}

/** Registers the native navigation warning for an unacknowledged private draft. */
export function useBeforeDraftUnload(hasPendingDraft: () => boolean, flush?: () => void): void {
  useLayoutEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent): void => {
      if (!hasPendingDraft()) return;
      flush?.();
      event.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return (): void => window.removeEventListener("beforeunload", beforeUnload);
  }, [flush, hasPendingDraft]);
}

/** A private save must be acknowledged before leaving; staged attachments remain transient. */
export function useChatDraftUnloadGuard(
  controller: ChatDraftController,
  attachments: number,
): void {
  const flush = useCallback((): void => controller.flush(), [controller]);
  const hasPendingDraft = useCallback(
    (): boolean => controller.hasUnsaved() || attachments !== 0,
    [attachments, controller],
  );
  useBeforeDraftUnload(hasPendingDraft, flush);
  useEffect(() => {
    const visibilityChanged = (): void => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", visibilityChanged);
    return (): void => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [flush]);
}
