"use client";
import { useState, type ReactNode } from "react";
import type { AskHumanWindowCard } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { useTranslate } from "@/lib/i18n";
import { Button } from "../widgets/shared/Button";
import { savedCardAction, type SourceCard } from "./api";
import type { DraftController } from "./useRestartDraft";
import { AskHumanCard, type CardDecision, type DecisionReceipt } from "./AskHumanCard";

interface SavedProps extends SourceCard {
  readonly retryInNote?: boolean | undefined;
  readonly card: AskHumanWindowCard;
  readonly draft: DraftController | undefined;
  readonly decide: (decision: CardDecision, text: string) => Promise<DecisionReceipt>;
}

export function SavedCard(props: SavedProps): ReactNode {
  const { card, decide, draft, surface } = props;
  const [detail, setDetail] = useState<string>();
  const [failed, setFailed] = useState(false);
  const t = useTranslate();
  const read = (): void => {
    if (!needsDetail(card, detail)) return;
    void savedCardAction(
      { surface, scopeId: props.scopeId, requestId: card.requestId },
      "read",
    ).then(setDetail, () => setFailed(true));
  };
  const current = draft?.source?.requestId === card.requestId ? draft : undefined;
  const data = current?.source?.card ?? card;
  return (
    <>
      <AskHumanCard
        card={{ ...data, ...(detail === undefined ? {} : { information: detail }) }}
        decide={decide}
        reveal={read}
      />
      {failed ? <output>{t("askHuman.unavailable")}</output> : null}
      {props.retryInNote === true ? null : <RestartButton editor={current} />}
      <DraftHint card={data} editor={current} />
    </>
  );
}

function DraftHint({
  card,
  editor,
}: {
  readonly card: AskHumanWindowCard;
  readonly editor: DraftController | undefined;
}): ReactNode {
  const t = useTranslate();
  if (!editor || card.restart === "sent") return null;
  const state = editor.note ?? (card.restart === "saved" ? "prepare" : undefined);
  return state ? <output>{t(`askHuman.${state}`)}</output> : null;
}

function needsDetail(card: AskHumanWindowCard, value: string | undefined): boolean {
  return card.restart !== undefined && card.restart !== "closed" && value === undefined;
}

function RestartButton({ editor }: { readonly editor: DraftController | undefined }): ReactNode {
  const t = useTranslate();
  const choice = editor?.choice;
  if (choice === undefined) return null;
  return (
    <Button
      size="sm"
      disabled={choice.busy}
      onClick={() => {
        void choice.prepare();
      }}
    >
      {t("askHuman.again")}
    </Button>
  );
}
