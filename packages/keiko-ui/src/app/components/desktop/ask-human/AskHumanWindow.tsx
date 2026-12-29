"use client";

import { Activity, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ASK_HUMAN_PRODUCT_ENABLED,
  type AskHumanProductSurface,
  type AskHumanWindowCard,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { LevelGlyph } from "@/app/local-knowledge/level-glyph";
import { ApiError } from "@/lib/api";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { useTranslate } from "@/lib/i18n";
import { InlineMessage } from "../widgets/shared/InlineMessage";
import { SavedCard } from "./SavedCard";
import type { DraftController, DraftDestination } from "./useRestartDraft";
import { type CardDecision, type DecisionReceipt } from "./AskHumanCard";
import { sendDecision, windowCard } from "./api";

interface WindowProps {
  readonly surface: AskHumanProductSurface;
  readonly scopeId: string | undefined;
  readonly runId?: string | undefined;
  readonly live: boolean;
  readonly retryInNote?: boolean | undefined;
  readonly bindComposer?: ((editor: DraftDestination | undefined) => void) | undefined;
  readonly editor?: DraftController | undefined;
  readonly noticeOnly?: boolean | undefined;
  readonly suspended?: boolean | undefined;
}

type BoundWindow = Omit<WindowProps, "scopeId"> & { readonly scopeId: string };

// Short paired reads let the windows observe the same durable card without taking a long-lived
// HTTP connection from the existing Chat and Workbench event streams.
const READ_INTERVAL_MS = 1_500;
const DECISIONS = { send: "sent", refuse: "refused", "stop-asking": "stopped" } as const;

function sessionUnavailable(error: unknown): boolean {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

function useWindowCard({ surface, scopeId, runId, live }: BoundWindow): {
  readonly card: AskHumanWindowCard | undefined;
  readonly refresh: (requestId?: string, decision?: CardDecision) => void;
} {
  const redemption = useCodingAppSessionRedemptions();
  const [card, setCard] = useState<AskHumanWindowCard>();
  const [revision, setRevision] = useState(0);
  const epoch = useRef(0);
  useEffect(() => {
    const read = new AbortController();
    const seen = epoch.current;
    let next: ReturnType<typeof setTimeout> | undefined;
    const current = (): boolean => !read.signal.aborted && epoch.current === seen;
    const complete = (card: AskHumanWindowCard | undefined): void => {
      if (!current()) return;
      setCard(card);
      if (live || card?.state === "open") next = setTimeout(poll, READ_INTERVAL_MS);
    };
    const fail = (error: unknown): void => {
      if (!current()) return;
      if (sessionUnavailable(error)) setCard(undefined);
      else next = setTimeout(poll, READ_INTERVAL_MS);
    };
    const poll = (): void => {
      const readCard =
        runId === undefined
          ? windowCard(surface, scopeId, read.signal)
          : windowCard(surface, scopeId, read.signal, runId);
      void readCard.then(complete, fail);
    };
    poll();
    return (): void => {
      clearTimeout(next);
      read.abort();
    };
  }, [live, redemption, revision, runId, scopeId, surface]);
  const refresh = (requestId?: string, decision?: CardDecision): void => {
    epoch.current += 1;
    if (decision !== undefined) {
      setCard((held) =>
        held?.requestId === requestId && held !== undefined
          ? { ...held, state: DECISIONS[decision] }
          : held,
      );
    }
    setRevision((value) => value + 1);
  };
  return { card, refresh };
}

function WorkbenchWaitingNotice(): ReactNode {
  const t = useTranslate();
  return (
    <InlineMessage
      compact
      tone="warn"
      announce
      icon={<LevelGlyph level="warn" />}
      title={t("askHuman.open")}
    />
  );
}

function WindowCard(scope: BoundWindow): ReactNode {
  const { surface, noticeOnly } = scope;
  const { card, refresh } = useWindowCard(scope);
  const observe = scope.editor?.observe;
  useEffect(() => {
    if (noticeOnly || observe === undefined) return;
    observe(card);
    return (): void => observe(undefined);
  }, [observe, card, noticeOnly]);
  if (card === undefined) return null;
  const decide = async (choice: CardDecision, text: string): Promise<DecisionReceipt> => {
    const result = await sendDecision(surface, scope.scopeId, card.requestId, choice, text);
    if (result === "accepted") refresh(card.requestId, choice);
    else if (result === "unavailable") refresh();
    return result;
  };
  return (
    <>
      {noticeOnly === true && card.state === "open" ? <WorkbenchWaitingNotice /> : null}
      <div hidden={noticeOnly}>
        <SavedCard
          retryInNote={scope.retryInNote}
          key={card.requestId}
          surface={scope.surface}
          scopeId={scope.scopeId}
          requestId={card.requestId}
          card={card}
          decide={decide}
          draft={scope.editor}
        />
      </div>
    </>
  );
}

export function AskHumanWindow({ scopeId, suspended, ...scope }: WindowProps): ReactNode {
  if (!ASK_HUMAN_PRODUCT_ENABLED || scopeId === undefined) return null;
  return (
    <Activity mode={suspended ? "hidden" : "visible"}>
      <WindowCard
        key={`${scope.surface}:${scopeId}:${scope.runId ?? ""}`}
        {...scope}
        scopeId={scopeId}
      />
    </Activity>
  );
}
