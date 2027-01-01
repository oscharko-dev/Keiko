"use client";

import { useId, useRef, useState, type SubmitEvent, type ReactNode, type RefObject } from "react";
import {
  ASK_HUMAN_LIMITS,
  type AskHumanWindowCard,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { LevelGlyph, type MessageLevel } from "@/app/local-knowledge/level-glyph";
import { useTranslate } from "@/lib/i18n";
import { CopyButton } from "../copy/CopyButton";
import { Icons } from "../Icons";
import { Button } from "../widgets/shared/Button";
import styles from "./AskHumanCard.module.css";

export type CardDecision = "send" | "refuse" | "stop-asking";
export type DecisionReceipt = "accepted" | "rejected" | "unavailable";

interface CardProps {
  readonly card: AskHumanWindowCard;
  readonly reveal?: () => void;
  readonly decide: (decision: CardDecision, text: string) => Promise<DecisionReceipt>;
}

const Chevron = Icons.chevronR;

function levelOf(state: AskHumanWindowCard["state"]): MessageLevel {
  if (state === "open") return "warn";
  return state === "sent" ? "ok" : "info";
}

function RequestDetails({
  card,
  heading,
}: {
  readonly card: AskHumanWindowCard;
  readonly heading: string;
}): ReactNode {
  const t = useTranslate();
  return (
    <>
      <p className={styles.cmpKind}>{t(`askHuman.${card.kind}`)}</p>
      <h3 id={heading}>{card.question}</h3>
      <dl className={styles.cmpFacts}>
        <dt>{t("askHuman.why")}</dt>
        <dd>{card.why}</dd>
        {card.reference === undefined ? null : (
          <>
            <dt>{t("askHuman.source")}</dt>
            <dd className={styles.cmpSource}>
              <span>{card.reference}</span>
              <CopyButton place="row" what="source" text={card.reference} />
            </dd>
          </>
        )}
      </dl>
    </>
  );
}

function useDecision(
  decide: CardProps["decide"],
  received: () => void,
): {
  readonly text: string;
  readonly setText: (text: string) => void;
  readonly pending: boolean;
  readonly problem: DecisionReceipt | undefined;
  readonly decideNow: (decision: CardDecision) => void;
} {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<DecisionReceipt>();
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const submit = async (decision: CardDecision): Promise<void> => {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    try {
      const result = await decide(decision, decision === "send" ? text : "");
      if (result === "accepted") received();
      else setProblem(result);
      if (result !== "unavailable") setText("");
    } finally {
      lock.current = false;
      setPending(false);
    }
  };
  return {
    text,
    setText,
    pending,
    problem,
    decideNow: (decision): void => {
      void submit(decision);
    },
  };
}

function InformationForm({
  manual,
  decide,
  heading,
  received,
}: {
  readonly manual: boolean;
  readonly decide: CardProps["decide"];
  readonly heading: string;
  readonly received: () => void;
}): ReactNode {
  const t = useTranslate();
  const id = useId();
  const { text, setText, pending, problem, decideNow } = useDecision(decide, received);
  const send = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    decideNow("send");
  };
  return (
    <form className={styles.cmpForm} aria-labelledby={heading} onSubmit={send} aria-busy={pending}>
      <label htmlFor={id}>{t("askHuman.entry")}</label>
      <textarea
        id={id}
        rows={4}
        required
        maxLength={ASK_HUMAN_LIMITS.materialMaxBytes}
        data-shell-chord-bypass=""
        className={styles.cmpInput}
        value={text}
        readOnly={pending}
        onChange={(event) => setText(event.currentTarget.value)}
      />
      <div className={styles.cmpActions}>
        <Button type="submit" variant="primary" disabled={pending || text.trim() === ""}>
          {t(manual ? "askHuman.saveLocally" : "askHuman.send")}
        </Button>
        <Button variant="ghost" disabled={pending} onClick={() => decideNow("refuse")}>
          {t("askHuman.refuse")}
        </Button>
        <Button variant="ghost" disabled={pending} onClick={() => decideNow("stop-asking")}>
          {t("askHuman.stop")}
        </Button>
      </div>
      {problem === undefined ? null : (
        <output>{t(problem === "rejected" ? "askHuman.rejected" : "askHuman.unavailable")}</output>
      )}
    </form>
  );
}

function cardLabel(
  card: AskHumanWindowCard,
):
  | Exclude<AskHumanWindowCard["restart"], "sent" | undefined>
  | AskHumanWindowCard["state"]
  | "used" {
  if (card.restart === "closed") return "closed";
  if (card.restart === "sent") return "used";
  return card.restart ?? card.state;
}

function SavedInformation({ card }: { readonly card: AskHumanWindowCard }): ReactNode {
  const t = useTranslate();
  if (card.restart === "closed") return <p className={styles.cmpKind}>{t("askHuman.endedNote")}</p>;
  if (card.restart === "manual")
    return <p className={styles.cmpKind}>{t("askHuman.manualNote")}</p>;
  if (card.restart === undefined) return null;
  return (
    <>
      {card.restart === "saved" ? (
        <p className={styles.cmpKind}>{t("askHuman.savedNote")}</p>
      ) : null}
      <dl className={styles.cmpFacts}>
        <dt>{t("askHuman.answer")}</dt>
        <dd>{card.information ?? t("askHuman.reading")}</dd>
      </dl>
    </>
  );
}

function CardSummary({
  card,
  toggle,
  open,
  panel,
  anchor,
}: {
  readonly card: AskHumanWindowCard;
  readonly toggle: () => void;
  readonly open: boolean;
  readonly panel: string;
  readonly anchor: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const t = useTranslate();
  const level = levelOf(card.state);
  const name = useId();
  const state = useId();
  return (
    <button
      ref={anchor}
      type="button"
      className={styles.cmpSummary}
      onClick={toggle}
      aria-expanded={open}
      aria-controls={panel}
      aria-labelledby={`${name} ${state}`}
    >
      <span className={styles.cmpMark} aria-hidden="true" data-level={level}>
        <LevelGlyph level={level} />
      </span>
      <span id={name}>{t("askHuman.name")}</span>{" "}
      <span id={state} aria-live="polite" className={styles.cmpState}>
        {t(`askHuman.${cardLabel(card)}`)}
      </span>
      <span className={styles.cmpChevron} aria-hidden="true">
        <Chevron size={14} />
      </span>
    </button>
  );
}

/** Plain-text information from the person, separate from the model's answer and from approvals. */
export function AskHumanCard({ card, decide, reveal }: CardProps): ReactNode {
  const panel = useId();
  const heading = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const [disclosure, setDisclosure] = useState<{
    state: AskHumanWindowCard["state"];
    open: boolean;
  }>();
  const open = disclosure?.state === card.state ? disclosure.open : card.state === "open";
  const setOpen = (next: boolean): void => setDisclosure({ state: card.state, open: next });
  const received = (): void => {
    setOpen(false);
    anchor.current?.focus();
  };
  return (
    <section className={styles.cmpCard}>
      <CardSummary
        card={card}
        anchor={anchor}
        open={open}
        panel={panel}
        toggle={() => {
          if (!open) reveal?.();
          setOpen(!open);
        }}
      />
      <div id={panel} hidden={!open} className={styles.cmpContent}>
        <RequestDetails card={card} heading={heading} />
        <SavedInformation card={card} />
        {card.state === "open" || card.restart === "manual" ? (
          <InformationForm
            manual={card.restart === "manual"}
            heading={heading}
            decide={decide}
            received={received}
          />
        ) : null}
      </div>
    </section>
  );
}
