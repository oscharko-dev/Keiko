import type { ReactNode, Ref } from "react";
import type { OptionalWidgetMessageKey } from "@/lib/i18n-messages.optional.en";
import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import type { GuideReadingAction, GuideReadingState, GuideSegment } from "./guideReading";
import { ExchangeCaption, exchangeText, QuestionArea } from "./GuideQuestion";
import type { KeikoOrbState } from "./KeikoOrb";
import { PacedText, SpokenText } from "./PacedText";
import type { GuideSession } from "./useGuideSession";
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
  readonly session: GuideSession;
  readonly segment: GuideSegment;
  readonly segments: readonly GuideSegment[];
  readonly onOpenModelSettings: () => void;
  readonly onClose: () => void;
  readonly playRef: Ref<HTMLButtonElement>;
}

/** The panel Keiko stands on: what he reads or answers, the question field, the controls. */
export function GuideOrbPanel(props: GuideOrbPanelProps): ReactNode {
  const { t, guideTitle, session, segment, segments, onClose, playRef } = props;
  const { reading, questions, dispatch, spoken } = session;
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
      <PanelHeader t={t} session={session} segment={segment} onClose={onClose} />
      {/* The visible words are paced for the eye; assistive technology gets each text once, whole,
          and does not talk over Keiko's own voice. */}
      <output className="sr-only" aria-live={spoken === null ? "polite" : "off"}>
        {asked === null
          ? announcement(t, session, segment)
          : joined([asked.question, asked.answer, asked.source ?? undefined])}
      </output>
      <div className={styles.cmpCaption} aria-hidden="true">
        {asked === null ? (
          <Caption t={t} session={session} segment={segment} />
        ) : (
          <ExchangeCaption text={asked} />
        )}
      </div>
      <QuestionArea
        t={t}
        exchange={exchange}
        noModel={session.noModel}
        dialogue={session.dialogue}
        onAsk={session.ask}
        onOpenModelSettings={props.onOpenModelSettings}
      />
      {session.voiceFailed ? (
        <p className={styles.cmpNotice} role="status">
          {t("help.orb.voice.failed")}
        </p>
      ) : null}
      <ReadingControls t={t} status={reading.status} act={act} playRef={playRef} />
    </dialog>
  );
}

type SegmentProps = Pick<GuideOrbPanelProps, "t" | "session" | "segment">;

function stateKey({ presence, reading }: GuideSession): OptionalWidgetMessageKey {
  return presence.state === "idle" && reading.status === "paused"
    ? "help.orb.state.paused"
    : STATE_KEYS[presence.state];
}

function PanelHeader({
  t,
  session,
  segment,
  onClose,
}: SegmentProps & Pick<GuideOrbPanelProps, "onClose">): ReactNode {
  // While a question is open, the panel is not about the place in the reading.
  const placed = session.reading.status !== "idle" && session.questions.exchange === null;
  return (
    <header className={styles.cmpHeader}>
      <span className={styles.cmpState}>{t(stateKey(session))}</span>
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
function announcement(
  t: OptionalWidgetTranslate,
  { reading, spoken }: GuideSession,
  segment: GuideSegment,
): string {
  if (reading.status === "idle")
    return t(reading.finished ? "help.orb.finished" : "help.orb.ready");
  if (spoken?.kind === "greeting") return spoken.text;
  return joined([segment.label, segment.title, segment.text]);
}

function Caption({ t, session, segment }: SegmentProps): ReactNode {
  const { reading, spoken, dispatch } = session;
  if (reading.status === "idle")
    return (
      <p className={styles.cmpText}>
        {t(reading.finished ? "help.orb.finished" : "help.orb.ready")}
      </p>
    );
  if (spoken?.kind === "greeting")
    return <SpokenText text={spoken.text} spoken={spoken.text} progress={spoken.progress} />;
  return (
    <>
      {segment.title === undefined ? null : <p className={styles.cmpStepTitle}>{segment.title}</p>}
      {spoken === null ? (
        <PacedText
          key={reading.visit}
          text={segment.text}
          leadIn={segment.title ?? ""}
          running={reading.status === "reading"}
          onRead={() => {
            dispatch("read");
          }}
        />
      ) : (
        <SpokenText text={segment.text} spoken={spoken.text} progress={spoken.progress} />
      )}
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
