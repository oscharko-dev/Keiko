import { useId, useState, type ReactNode, type SubmitEvent } from "react";
import {
  HELP_QUESTION_MAX_CHARS,
  type HelpAnswerSourceWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { ApiError } from "@/lib/api";
import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { formatUserError } from "../format-error";
import { Icons } from "../Icons";
import type { GuideSegment } from "./guideReading";
import type { GuideExchange } from "./useGuideQuestion";
import styles from "./GuideOrb.module.css";

const SendIcon = Icons.arrowUp;

/** The server's word for a chat model nobody activated, or that stopped being active. */
function needsModel(exchange: GuideExchange | null): boolean {
  return (
    exchange?.status === "failed" &&
    exchange.error instanceof ApiError &&
    exchange.error.code === "CONVERSATION_MODEL_NOT_READY"
  );
}

function failureText(error: unknown, t: OptionalWidgetTranslate): string {
  if (error instanceof ApiError && error.code === "HELP_ANSWER_UNUSABLE")
    return t("help.orb.question.unusable");
  // The transport's own words for a lost connection are no text for a person.
  return error instanceof ApiError
    ? formatUserError(error, t("help.orb.question.failed"))
    : t("help.orb.question.failed");
}

function sourceText(
  source: HelpAnswerSourceWire,
  segments: readonly GuideSegment[],
  t: OptionalWidgetTranslate,
): string | null {
  if (source.kind === "none") return null;
  if (source.kind === "guide")
    return t("help.orb.question.source", { part: t("help.orb.question.wholeGuide") });
  const segment = source.kind === "step" ? segments[source.step] : segments.at(-1);
  const part = [segment?.label, segment?.title].filter((text) => text !== undefined).join(" · ");
  return t("help.orb.question.source", { part });
}

interface ExchangeText {
  readonly question: string;
  readonly answer: string;
  readonly source: string | null;
}

/** What the panel says about a question: the question, its answer, and where in the guide it is. */
export function exchangeText(
  exchange: GuideExchange,
  segments: readonly GuideSegment[],
  t: OptionalWidgetTranslate,
): ExchangeText {
  const question = t("help.orb.question.asked", { question: exchange.question });
  switch (exchange.status) {
    case "thinking":
      return { question, answer: t("help.orb.question.thinking"), source: null };
    case "failed":
      return {
        question,
        answer: needsModel(exchange)
          ? t("help.orb.question.noModel")
          : failureText(exchange.error, t),
        source: null,
      };
    case "answered": {
      const { source, answer } = exchange.response;
      return {
        question,
        answer: source.kind === "none" ? t("help.orb.question.notCovered") : answer,
        source: sourceText(source, segments, t),
      };
    }
  }
}

export function ExchangeCaption({ text }: { readonly text: ExchangeText }): ReactNode {
  return (
    <>
      <p className={`${styles.cmpStepTitle} ${styles.cmpAsked}`}>{text.question}</p>
      <p className={`${styles.cmpText} ${styles.cmpAnswer}`}>{text.answer}</p>
      {text.source === null ? null : <p className={styles.cmpSource}>{text.source}</p>}
    </>
  );
}

interface QuestionAreaProps {
  readonly t: OptionalWidgetTranslate;
  readonly exchange: GuideExchange | null;
  /** Keiko knows that no chat model is active, so a question could not be answered. */
  readonly noModel: boolean;
  readonly onAsk: (question: string) => void;
  readonly onOpenModelSettings: () => void;
}

/** The question field; without an active chat model, what it needs and where to get it. */
export function QuestionArea({
  t,
  exchange,
  noModel,
  onAsk,
  onOpenModelSettings,
}: QuestionAreaProps): ReactNode {
  const refused = needsModel(exchange);
  return (
    <>
      {noModel || refused ? (
        <div className={styles.cmpNoModel}>
          {/* A refused question says this in its answer already. */}
          {refused ? null : <p className={styles.cmpText}>{t("help.orb.question.noModel")}</p>}
          <button type="button" className="lk-btn" onClick={onOpenModelSettings}>
            {t("help.orb.question.openModels")}
          </button>
        </div>
      ) : null}
      {noModel ? null : <QuestionForm t={t} onAsk={onAsk} />}
    </>
  );
}

function QuestionForm({ t, onAsk }: Pick<QuestionAreaProps, "t" | "onAsk">): ReactNode {
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const onSubmit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const question = draft.trim();
    if (question === "") return;
    setDraft("");
    onAsk(question);
  };
  return (
    <form className={styles.cmpQuestion} onSubmit={onSubmit}>
      <label className="sr-only" htmlFor={inputId}>
        {t("help.orb.question.label")}
      </label>
      <input
        id={inputId}
        type="text"
        className={styles.cmpInput}
        autoComplete="off"
        maxLength={HELP_QUESTION_MAX_CHARS}
        placeholder={t("help.orb.question.placeholder")}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
        }}
      />
      <button
        type="submit"
        className={`cmp-icon ${styles.cmpControl}`}
        aria-label={t("help.orb.question.send")}
      >
        <SendIcon size={16} />
      </button>
    </form>
  );
}
