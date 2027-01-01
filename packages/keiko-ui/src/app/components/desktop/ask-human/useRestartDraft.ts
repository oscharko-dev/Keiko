"use client";

import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { newClientCorrelationId } from "@/lib/http";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AskHumanWindowCard,
  AskHumanProductSurface,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  beginSubmission,
  ReportedDraftError,
  registerDraft,
  ownsDraft,
  releaseDraft,
  retryReceipt,
  reconcilePreparation,
} from "./draftBinding";
import { savedCardAction, type SourceCard } from "./api";

export interface DraftDestination {
  readonly token?: string | undefined;
  readonly empty: () => boolean;
  readonly write: (text: string) => void;
  readonly focus: () => void;
}

type HistoryReader = (card: AskHumanWindowCard | undefined) => void;
export interface RestartChoice {
  readonly runId: string;
  readonly prepare: () => Promise<void>;
  readonly busy: boolean;
}
interface DraftSettlement {
  readonly sent: () => void;
  readonly rejected: () => void;
}

interface Binding extends SourceCard {
  readonly token?: string | undefined;
  readonly card: AskHumanWindowCard;
}

export interface DraftController {
  readonly observe: HistoryReader;
  readonly source: Binding | undefined;
  readonly choice: RestartChoice | undefined;
  readonly note: "busy" | "unavailable" | "ready" | undefined;
  readonly clear: () => void;
  readonly submitting: () => DraftSettlement | undefined;
  readonly sent: () => void;
}

function instruction(question: string, information: string): string {
  return `${question.replace(/\s+/gu, " ").trim()}\n${information}`;
}

function useLiveEditor(
  scopeId: string | undefined,
  editor: DraftDestination,
): () => DraftDestination | undefined {
  const current = useRef<{ scopeId: string | undefined; editor: DraftDestination } | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    current.current = { scopeId, editor };
    return (): void => {
      current.current = undefined;
    };
  });
  return (): DraftDestination | undefined => {
    const next = current.current;
    if (next?.scopeId !== scopeId || next?.editor.token !== editor.token) return undefined;
    return next?.editor;
  };
}

export function useRestartDraft(
  surface: AskHumanProductSurface,
  scopeId: string | undefined,
  editor: DraftDestination,
): DraftController {
  const current = useLiveEditor(scopeId, editor);

  const [held, setHeld] = useState<Binding>();
  const [notice, setNotice] = useState<{ id: string | undefined; text: DraftController["note"] }>();
  const source = useMemo(
    () =>
      held !== undefined && held.scopeId === scopeId ? { ...held, token: editor.token } : undefined,
    [editor.token, held, scopeId],
  );
  const setNote = useCallback(
    (text: DraftController["note"]): void => setNotice({ id: source?.requestId, text }),
    [source?.requestId],
  );
  const observe = useCallback(
    (card: AskHumanWindowCard | undefined): void => {
      if (!scopeId || !card?.restart) {
        setHeld(undefined);
        return;
      }
      setHeld({ surface, scopeId, requestId: card.requestId, card });
    },
    [surface, scopeId],
  );
  const choice = useRestartChoice({
    source,
    current,
    editor,
    onPrepared: (stored): void => {
      setHeld({ ...stored, card: { ...stored.card, restart: "draft" } });
    },
    setNote,
  });
  return {
    observe,
    source,
    choice,
    note: notice?.id === source?.requestId ? notice?.text : undefined,
    ...useDraftReceipts(source, setHeld, setNote),
  };
}

type Notice = DraftController["note"];

function useDraftReceipts(
  source: Binding | undefined,
  hold: (change: (value: Binding | undefined) => Binding | undefined) => void,
  notify: (text: Notice) => void,
): Pick<DraftController, "sent" | "submitting" | "clear"> {
  const confirm = useCallback(
    (state: "saved" | "sent" | undefined): void => {
      if (!state || !source) return;
      hold((previous) =>
        previous?.requestId === source.requestId
          ? { ...source, card: { ...source.card, restart: state } }
          : previous,
      );
      notify(undefined);
    },
    [hold, source, notify],
  );
  const failed = useCallback((): void => notify("unavailable"), [notify]);
  useEffect(() => {
    if (source?.card.restart !== "draft") return;
    const reconcile = (): void => {
      void retryReceipt(source)?.then(confirm, failed);
    };
    reconcile();
    window.addEventListener("online", reconcile);
    return (): void => window.removeEventListener("online", reconcile);
  }, [source, confirm, failed]);
  const submitting = (): DraftSettlement | undefined => {
    if (source?.card.restart !== "draft") return undefined;
    const complete = beginSubmission(source);
    if (!complete) return undefined;
    return {
      sent: (): void => {
        void complete.sent().then(confirm, failed);
      },
      rejected: complete.rejected,
    };
  };
  return {
    submitting,
    sent: (): void => submitting()?.sent(),
    clear: (): void => {
      if (source?.card.restart !== "draft" || !ownsDraft(source)) return;
      void releaseDraft(source).then(() => confirm("saved"), failed);
    },
  };
}
async function prepareDraft(
  source: Binding,
  current: () => DraftDestination | undefined,
): Promise<boolean> {
  const pending = reconcilePreparation(source);
  if (pending) await pending;
  const information = await savedCardAction(source, "read");
  if (!current()?.empty()) return false;
  return registerDraft(source, async () => {
    const target = current();
    if (!target?.empty()) {
      await releaseDraft(source);
      return false;
    }
    try {
      target.write(instruction(source.card.question, information));
    } catch (error) {
      if (target.empty()) await releaseDraft(source);
      throw error;
    }
    target.focus();
    return true;
  });
}

interface DraftOffer {
  readonly source: Binding | undefined;
  readonly current: () => DraftDestination | undefined;
  readonly editor: DraftDestination;
  readonly setNote: (value: DraftController["note"]) => void;
  readonly onPrepared: (source: Binding) => void;
}

function useRestartChoice({
  source,
  current,
  editor,
  setNote,
  onPrepared,
}: DraftOffer): RestartChoice | undefined {
  const touched = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const prepare = async (): Promise<void> => {
    if (!source || busy || touched.current === source.requestId) return;
    if (!editor.empty()) {
      setNote("busy");
      editor.focus();
      return;
    }
    touched.current = source.requestId;
    setBusy(true);
    try {
      const draft = await prepareDraft(source, current);
      if (!draft) {
        setNote("busy");
        return;
      }
      onPrepared(source);
      setNote("ready");
    } catch (error) {
      if (!(error instanceof ReportedDraftError))
        reportClientDiagnostic("Ask Human draft prepare failed.", {
          kind: "other",
          errorKind: "unknown",
          correlationId: newClientCorrelationId(),
        });
      setNote("unavailable");
    } finally {
      touched.current = undefined;
      setBusy(false);
    }
  };
  const choice =
    source?.card.restart === "saved" ? { runId: source.card.runId, prepare, busy } : undefined;
  return choice;
}
