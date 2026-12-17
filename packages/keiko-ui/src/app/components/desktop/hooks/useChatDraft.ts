"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useReducer } from "react";
import type { PrivateDraftSurface } from "@/lib/chat-draft-api";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { ChatDraftController, type DraftPhase } from "./chat-draft-controller";
import { dirty } from "./chat-draft-state";

export interface ChatDraftPersistence {
  readonly phase: DraftPhase;
  readonly pending: boolean;
  readonly hasUnsavedChanges: boolean;
  readonly retry: () => Promise<void>;
  readonly prepareClose: () => Promise<boolean>;
  readonly isCloseReady: () => boolean;
  readonly keepLocal: () => Promise<void>;
  readonly restoreSaved: () => Promise<void>;
}
interface ChatDraftState {
  readonly text: string;
  readonly setText: (text: string) => void;
  readonly persistence: ChatDraftPersistence;
  readonly controller: ChatDraftController;
}

function useDraftController(
  onReplace: (() => void) | undefined,
  surface: PrivateDraftSurface,
): ChatDraftController {
  const replacement = useRef(onReplace);
  replacement.current = onReplace;
  const [, update] = useReducer((revision: number): number => revision + 1, 0);
  const mounted = useRef(false);
  const controllerRef = useRef<ChatDraftController | null>(null);
  controllerRef.current ??= new ChatDraftController(
    () => {
      if (mounted.current) update();
    },
    () => replacement.current?.(),
    surface,
  );
  const controller = controllerRef.current;
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
      controller.flush();
    };
  }, [controller]);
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
  return { retry, keepLocal, restoreSaved };
}

export function useChatDraft(chatId: string | undefined, onReplace?: () => void): ChatDraftState {
  return usePrivateDraft(chatId, "chat", onReplace);
}

/**
 * One owner's private, revision-checked draft (ADR-0114 D1): a chat's unsent message, or a Coding
 * Workbench window's unsent task or follow-up text, so a reload restores what was typed.
 */
export function usePrivateDraft(
  chatId: string | undefined,
  surface: PrivateDraftSurface,
  onReplace?: () => void,
): ChatDraftState {
  const controller = useDraftController(onReplace, surface);
  const redemptions = useCodingAppSessionRedemptions();
  const key = chatId ?? "";
  const entry = controller.entry(key);
  // The notice describes local content; an unknown saved base still retains its CAS intent.
  const hasUnsavedChanges = dirty(entry) && (entry.text !== "" || entry.base !== undefined);
  const setText = useCallback(
    (text: string): void => controller.setText(key, text),
    [controller, key],
  );
  const { retry, keepLocal, restoreSaved } = useDraftRecovery(controller, chatId);
  useEffect(() => {
    void retry();
    window.addEventListener("focus", retry);
    return (): void => window.removeEventListener("focus", retry);
  }, [retry, redemptions]);
  const prepareClose = useCallback((): Promise<boolean> => controller.prepareClose(), [controller]);
  const isCloseReady = useCallback((): boolean => !controller.hasUnsaved(), [controller]);
  const persistence = useMemo(
    () => ({
      phase: entry.phase,
      pending: entry.pending,
      hasUnsavedChanges,
      retry,
      keepLocal,
      restoreSaved,
      prepareClose,
      isCloseReady,
    }),
    [
      entry.phase,
      entry.pending,
      hasUnsavedChanges,
      retry,
      keepLocal,
      restoreSaved,
      prepareClose,
      isCloseReady,
    ],
  );
  return { text: entry.text, setText, persistence, controller };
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
