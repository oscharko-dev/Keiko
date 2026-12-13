import { useId, useState, type Dispatch, type ReactNode, type Ref, type SubmitEvent } from "react";
import type { OptionalWidgetMessageKey } from "@/lib/i18n-messages.optional.en";
import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import type { GuideReadingAction, GuideReadingState, GuideSegment } from "./guideReading";
import type { KeikoOrbState } from "./KeikoOrb";
import { PacedText } from "./PacedText";
import styles from "./GuideOrb.module.css";

const CloseIcon = Icons.close;
const PauseIcon = Icons.pause;
const PlayIcon = Icons.play;
const SendIcon = Icons.arrowUp;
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
  readonly dispatch: Dispatch<GuideReadingAction>;
  readonly onClose: () => void;
  readonly playRef: Ref<HTMLButtonElement>;
}

/** The panel under the orb: what Keiko reads, the reading controls and the question field. */
export function GuideOrbPanel(props: GuideOrbPanelProps): ReactNode {
  const { t, guideTitle, reading, dispatch, onClose, playRef } = props;
  const [question, setQuestion] = useState<string | null>(null);
  const act = (action: GuideReadingAction): void => {
    setQuestion(null);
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
      <output className="sr-only">{announcement(props, question)}</output>
      <div className={styles.cmpCaption} aria-hidden="true">
        {question === null ? (
          <Caption {...props} />
        ) : (
          <UnansweredQuestion t={t} question={question} />
        )}
      </div>
      <QuestionForm
        t={t}
        onAsk={(asked) => {
          dispatch("pause");
          setQuestion(asked);
        }}
      />
      <ReadingControls t={t} status={reading.status} act={act} playRef={playRef} />
    </dialog>
  );
}

function PanelHeader({
  t,
  orbState,
  reading,
  segment,
  onClose,
}: Pick<GuideOrbPanelProps, "t" | "orbState" | "reading" | "segment" | "onClose">): ReactNode {
  const paused = reading.status === "paused";
  return (
    <header className={styles.cmpHeader}>
      <span className={styles.cmpState}>
        {t(paused ? "help.orb.state.paused" : STATE_KEYS[orbState])}
      </span>
      {reading.status === "idle" ? null : (
        <span className={styles.cmpPosition}>{segment.label}</span>
      )}
      <IconButton label={t("help.orb.close")} onPress={onClose}>
        <CloseIcon size={16} />
      </IconButton>
    </header>
  );
}

// What the panel says right now, as one text.
function announcement(
  { t, reading, segment }: Pick<GuideOrbPanelProps, "t" | "reading" | "segment">,
  question: string | null,
): string {
  if (question !== null)
    return `${t("help.orb.question.asked", { question })} ${t("help.orb.question.unavailable")}`;
  if (reading.status === "idle")
    return t(reading.finished ? "help.orb.finished" : "help.orb.ready");
  return [segment.label, segment.title, segment.text]
    .filter((part) => part !== undefined)
    .join(" ");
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

// Answering a question from the guide is #4654. Until then the panel says so instead of staying silent.
function UnansweredQuestion({
  t,
  question,
}: {
  readonly t: OptionalWidgetTranslate;
  readonly question: string;
}): ReactNode {
  return (
    <>
      <p className={styles.cmpStepTitle}>{t("help.orb.question.asked", { question })}</p>
      <p className={styles.cmpText}>{t("help.orb.question.unavailable")}</p>
    </>
  );
}

function QuestionForm({
  t,
  onAsk,
}: {
  readonly t: OptionalWidgetTranslate;
  readonly onAsk: (question: string) => void;
}): ReactNode {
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
