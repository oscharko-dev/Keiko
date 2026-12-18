import type { Dispatch, ReactNode, Ref } from "react";
import type { OptionalWidgetMessageKey } from "@/lib/i18n-messages.optional.en";
import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import type { GuideReadingAction, GuideReadingState, GuideSegment } from "./guideReading";
import { ExchangeCaption, exchangeText, QuestionArea } from "./GuideQuestion";
import type { KeikoOrbState } from "./KeikoOrb";
import { PacedText } from "./PacedText";
import type { GuideQuestion } from "./useGuideQuestion";
import styles from "./GuideOrb.module.css";

const CloseIcon = Icons.close;
const PauseIcon = Icons.pause;
const PlayIcon = Icons.play;
const StepIcon = Icons.chevronR;
const StopIcon = Icons.stop;

const STATE_KEYS = {
  idle: "help.orb.state.idle",
  reading: "help.orb.state.reading",
  listening: "help.orb.state.listening",
  thinking: "help.orb.state.thinking",
  speaking: "help.orb.state.speaking",
} as const satisfies Record<KeikoOrbState, OptionalWidgetMessageKey>;

interface GuideOrbPanelProps {
  readonly t: OptionalWidgetTranslate;
  readonly guideTitle: string;
  readonly orbState: KeikoOrbState;
  readonly reading: GuideReadingState;
  readonly segment: GuideSegment;
  readonly segments: readonly GuideSegment[];
  readonly questions: GuideQuestion;
  readonly noModel: boolean;
  readonly onOpenModelSettings: () => void;
  readonly dispatch: Dispatch<GuideReadingAction>;
  readonly onClose: () => void;
  readonly playRef: Ref<HTMLButtonElement>;
}

/** The panel under the orb: what Keiko reads or answers, the question field, the reading controls. */
export function GuideOrbPanel(props: GuideOrbPanelProps): ReactNode {
  const { t, guideTitle, reading, questions, segments, dispatch, onClose, playRef } = props;
  const { exchange } = questions;
  const asked = exchange === null ? null : exchangeText(exchange, segments, t);
  const act = (action: GuideReadingAction): void => {
    questions.dismiss();
    dispatch(action);
  };
  return (
    <dialog
      open
      className={styles.cmpPanel}
      aria-label={t("help.orb.panel", { title: guideTitle })}
    >
      <PanelHeader {...props} onClose={onClose} />
      {/* The visible words are paced for the eye; assistive technology gets each text once, whole. */}
      <output className="sr-only">
        {asked === null
          ? announcement(props)
          : joined([asked.question, asked.answer, asked.source ?? undefined])}
      </output>
      <div className={styles.cmpCaption} aria-hidden="true">
        {asked === null ? <Caption {...props} /> : <ExchangeCaption text={asked} />}
      </div>
      <QuestionArea
        t={t}
        exchange={exchange}
        noModel={props.noModel}
        onAsk={(question) => {
          dispatch("pause");
          questions.ask(question);
        }}
        onOpenModelSettings={props.onOpenModelSettings}
      />
      <ReadingControls t={t} status={reading.status} act={act} playRef={playRef} />
    </dialog>
  );
}

function stateKey({
  orbState,
  reading,
}: Pick<GuideOrbPanelProps, "orbState" | "reading">): OptionalWidgetMessageKey {
  return orbState === "idle" && reading.status === "paused"
    ? "help.orb.state.paused"
    : STATE_KEYS[orbState];
}

function PanelHeader({
  t,
  orbState,
  reading,
  segment,
  questions,
  onClose,
}: Pick<
  GuideOrbPanelProps,
  "t" | "orbState" | "reading" | "segment" | "questions" | "onClose"
>): ReactNode {
  // While a question is open, the panel is not about the place in the reading.
  const placed = reading.status !== "idle" && questions.exchange === null;
  return (
    <header className={styles.cmpHeader}>
      <span className={styles.cmpState}>{t(stateKey({ orbState, reading }))}</span>
      {placed ? <span className={styles.cmpPosition}>{segment.label}</span> : null}
      <IconButton label={t("help.orb.close")} onPress={onClose}>
        <CloseIcon size={16} />
      </IconButton>
    </header>
  );
}

function joined(parts: readonly (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined).join(" ");
}

// What the reading says right now, as one text.
function announcement({
  t,
  reading,
  segment,
}: Pick<GuideOrbPanelProps, "t" | "reading" | "segment">): string {
  if (reading.status === "idle")
    return t(reading.finished ? "help.orb.finished" : "help.orb.ready");
  return joined([segment.label, segment.title, segment.text]);
}

function Caption({
  t,
  reading,
  segment,
  dispatch,
}: Pick<GuideOrbPanelProps, "t" | "reading" | "segment" | "dispatch">): ReactNode {
  if (reading.status === "idle")
    return (
      <p className={styles.cmpText}>
        {t(reading.finished ? "help.orb.finished" : "help.orb.ready")}
      </p>
    );
  return (
    <>
      {segment.title === undefined ? null : <p className={styles.cmpStepTitle}>{segment.title}</p>}
      <PacedText
        key={reading.visit}
        text={segment.text}
        leadIn={segment.title ?? ""}
        running={reading.status === "reading"}
        onRead={() => {
          dispatch("read");
        }}
      />
    </>
  );
}

function playLabel(status: GuideReadingState["status"]): OptionalWidgetMessageKey {
  if (status === "reading") return "help.orb.pause";
  return status === "paused" ? "help.orb.resume" : "help.orb.start";
}

const PLAY_ACTION = { idle: "start", reading: "pause", paused: "resume" } as const satisfies Record<
  GuideReadingState["status"],
  GuideReadingAction
>;

function ReadingControls({
  t,
  status,
  act,
  playRef,
}: {
  readonly t: OptionalWidgetTranslate;
  readonly status: GuideReadingState["status"];
  readonly act: (action: GuideReadingAction) => void;
  readonly playRef: Ref<HTMLButtonElement>;
}): ReactNode {
  const idle = status === "idle";
  const on = (action: GuideReadingAction) => (): void => {
    act(action);
  };
  return (
    <fieldset className={styles.cmpControls} aria-label={t("help.orb.controls")}>
      <IconButton label={t("help.orb.previous")} inactive={idle} onPress={on("previous")}>
        <span className={styles.cmpMirrored}>
          <StepIcon size={18} />
        </span>
      </IconButton>
      <IconButton
        label={t(playLabel(status))}
        onPress={on(PLAY_ACTION[status])}
        buttonRef={playRef}
      >
        {status === "reading" ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
      </IconButton>
      <IconButton label={t("help.orb.next")} inactive={idle} onPress={on("next")}>
        <StepIcon size={18} />
      </IconButton>
      <IconButton label={t("help.orb.stop")} inactive={idle} onPress={on("stop")}>
        <StopIcon size={18} />
      </IconButton>
    </fieldset>
  );
}

interface IconButtonProps {
  readonly label: string;
  readonly onPress: () => void;
  /** Keeps the button focusable while it has nothing to act on (no focus loss mid-use). */
  readonly inactive?: boolean;
  readonly buttonRef?: Ref<HTMLButtonElement>;
  readonly children: ReactNode;
}

function IconButton({
  label,
  onPress,
  inactive = false,
  buttonRef,
  children,
}: IconButtonProps): ReactNode {
  return (
    <button
      type="button"
      ref={buttonRef}
      className={`cmp-icon ui-tip ${styles.cmpControl}`}
      data-tip={label}
      aria-label={label}
      aria-disabled={inactive}
      onClick={() => {
        if (!inactive) onPress();
      }}
    >
      {children}
    </button>
  );
}
