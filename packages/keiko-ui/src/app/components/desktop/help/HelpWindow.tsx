"use client";

import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { prefersReducedMotion } from "@/lib/reduced-motion";
import { Icons } from "../Icons";
import { localizedWindowTitle } from "../windows/WindowsRegistry";
import { GuideOrb } from "./GuideOrb";
import { guideSegments, guideText, type GuideMark } from "./guideReading";
import { helpContent, type HelpStep, type HelpTopicContent } from "./helpContent";
import { HELP_TOPICS, isHelpTopic, type HelpTopic } from "./helpTopics";
import { MiniOrb } from "./KeikoOrb";
import { useGuideOrb, type GuideOrbControl } from "./useGuideOrb";
import { useGuidePointing, type GuidePointing } from "./useHelpPointing";
import styles from "./HelpWindow.module.css";

const InfoIcon = Icons.info;

interface HelpWindowProps {
  readonly topic: unknown;
  /** The window the guide was opened from, when it was opened from one. */
  readonly sourceWindowId: string | null;
  readonly onTopicChange: (topic: HelpTopic) => void;
  readonly onAskChat: () => void;
  readonly onOpenModelSettings: () => void;
}

/** The Help window: the shipped guide for one window, as text (#4709). */
export function HelpWindow({
  topic,
  sourceWindowId,
  onTopicChange,
  onAskChat,
  onOpenModelSettings,
}: HelpWindowProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (!isHelpTopic(topic)) {
    return (
      <div className={styles.cmpGuide}>
        <h1 className={styles.cmpTitle}>{t("help.guide.chooseTitle")}</h1>
        <TopicSwitcher t={t} current={null} onTopicChange={onTopicChange} />
      </div>
    );
  }
  return (
    <HelpGuide
      key={topic}
      t={t}
      topic={topic}
      sourceWindowId={sourceWindowId}
      onTopicChange={onTopicChange}
      onAskChat={onAskChat}
      onOpenModelSettings={onOpenModelSettings}
    />
  );
}

type SegmentRef = (node: HTMLElement | null) => void;

interface HelpGuideProps extends Omit<HelpWindowProps, "topic"> {
  readonly t: OptionalWidgetTranslate;
  readonly topic: HelpTopic;
}

function HelpGuide({
  t,
  topic,
  sourceWindowId,
  onTopicChange,
  onAskChat,
  onOpenModelSettings,
}: HelpGuideProps): ReactNode {
  const content = useMemo(() => helpContent(topic), [topic]);
  const orb = useGuideOrb();
  const { mark } = orb;
  const { refSegment, showSegment } = useGuideSegments(mark);
  const pointing = useGuidePointing(topic, mark, content.steps.length, sourceWindowId);
  return (
    <article ref={pointing.guideRef} className={styles.cmpGuide} aria-label={t(content.titleKey)}>
      <GuideIntroduction
        t={t}
        topic={topic}
        content={content}
        orb={orb}
        introductionRef={refSegment(0)}
      />
      <GuideContents
        t={t}
        steps={content.steps}
        onJump={(index) => {
          showSegment(index + 1);
        }}
      />
      <GuideSteps
        t={t}
        topic={topic}
        steps={content.steps}
        mark={mark}
        pointing={pointing}
        refSegment={refSegment}
      />
      <GuideNoteBox t={t} content={content} mark={mark} refSegment={refSegment} />
      <GuideFooter t={t} topic={topic} onTopicChange={onTopicChange} onAskChat={onAskChat} />
      <ReadingOrb
        t={t}
        topic={topic}
        content={content}
        orb={orb}
        onOpenModelSettings={onOpenModelSettings}
      />
    </article>
  );
}

interface GuideNoteBoxProps {
  readonly t: OptionalWidgetTranslate;
  readonly content: HelpTopicContent;
  readonly mark: GuideMark;
  readonly refSegment: (segment: number) => SegmentRef;
}

/** The note below the steps: the guide's last segment, after its steps. */
function GuideNoteBox({ t, content, mark, refSegment }: GuideNoteBoxProps): ReactNode {
  const note = content.steps.length + 1;
  return (
    <aside ref={refSegment(note)} className={styles.cmpNote} data-reading={isMarked(mark, note)}>
      <InfoIcon size={16} />
      <GuideNote t={t} content={content} />
    </aside>
  );
}

type GuideFooterProps = Pick<HelpGuideProps, "t" | "topic" | "onTopicChange" | "onAskChat">;

function GuideFooter({ t, topic, onTopicChange, onAskChat }: GuideFooterProps): ReactNode {
  return (
    <footer className={styles.cmpFooter}>
      <TopicSwitcher t={t} current={topic} onTopicChange={onTopicChange} />
      <button type="button" className="lk-btn lk-btn-primary" onClick={onAskChat}>
        {t("help.guide.askChat")}
      </button>
    </footer>
  );
}

interface GuideStepsProps {
  readonly t: OptionalWidgetTranslate;
  readonly topic: HelpTopic;
  readonly steps: readonly HelpStep[];
  readonly mark: GuideMark;
  readonly pointing: GuidePointing;
  readonly refSegment: (segment: number) => SegmentRef;
}

function GuideSteps({ t, topic, steps, mark, pointing, refSegment }: GuideStepsProps): ReactNode {
  return (
    <ol className={styles.cmpSteps}>
      {steps.map((step, index) => (
        <GuideStep
          key={step.titleKey}
          t={t}
          step={step}
          index={index}
          marked={isMarked(mark, index + 1)}
          current={mark === index + 1}
          stepRef={refSegment(index + 1)}
        >
          {pointing.canPoint(index + 1) ? (
            <StepPointing
              t={t}
              topic={topic}
              step={index + 1}
              titleId={stepTitleId(step)}
              pointing={pointing}
            />
          ) : null}
        </GuideStep>
      ))}
    </ol>
  );
}

const POINT_STATUS_KEYS = {
  shown: "help.point.shown",
  covered: "help.point.covered",
  "not-visible": "help.point.notVisible",
  "no-window": "help.point.noWindow",
} as const satisfies Readonly<Record<NonNullable<GuidePointing["outcome"]>, string>>;

interface StepPointingProps {
  readonly t: OptionalWidgetTranslate;
  readonly topic: HelpTopic;
  readonly step: number;
  /** The step's heading: it tells a screen reader which step the button shows. */
  readonly titleId: string;
  readonly pointing: GuidePointing;
}

/** A heading id no other step of any open guide has: message keys are unique. */
function stepTitleId(step: HelpStep): string {
  return `help-step-${step.titleKey}`;
}

/**
 * The button that shows a step's controls in the real window, and what became of it. The status is
 * also there while Keiko reads the step, so a control that is not on screen never stays unexplained.
 */
function StepPointing({ t, topic, step, titleId, pointing }: StepPointingProps): ReactNode {
  const outcome = pointing.pointedStep === step ? pointing.outcome : null;
  return (
    <div className={styles.cmpPoint}>
      <button
        type="button"
        className={styles.cmpChip}
        aria-pressed={pointing.selected === step}
        aria-describedby={titleId}
        onClick={() => {
          pointing.toggle(step);
        }}
      >
        {t("help.point.show")}
      </button>
      <output className={styles.cmpPointStatus}>
        {outcome === null
          ? null
          : t(POINT_STATUS_KEYS[outcome], {
              label: localizedWindowTitle(t, pointing.missingWindow ?? topic),
            })}
      </output>
    </div>
  );
}

interface GuideIntroductionProps extends OrbGuideProps {
  readonly introductionRef: SegmentRef;
}

function GuideIntroduction({
  t,
  topic,
  content,
  orb,
  introductionRef,
}: GuideIntroductionProps): ReactNode {
  return (
    <header
      ref={introductionRef}
      className={styles.cmpIntroduction}
      data-reading={isMarked(orb.mark, 0)}
    >
      <div className={styles.cmpGuideBar}>
        <div className={styles.cmpEyebrow}>
          {t("help.guide.eyebrow", { label: localizedWindowTitle(t, topic) })}
        </div>
        <OrbButton t={t} orb={orb} />
      </div>
      <h1 className={styles.cmpTitle}>{t(content.titleKey)}</h1>
      <p className={styles.cmpLead}>{t(content.leadKey)}</p>
    </header>
  );
}

function isMarked(mark: GuideMark, segment: number): "true" | undefined {
  return mark === segment || mark === "guide" ? "true" : undefined;
}

/**
 * The parts of the guide in reading order: the introduction, the steps, the note (see
 * guideSegments). Keeps the one part Keiko reads or answers from in view.
 */
function useGuideSegments(mark: GuideMark): {
  readonly refSegment: (segment: number) => SegmentRef;
  readonly showSegment: (segment: number) => void;
} {
  const segments = useRef<(HTMLElement | null)[]>([]);
  const showSegment = useCallback((segment: number): void => {
    segments.current[segment]?.scrollIntoView({
      block: "start",
      behavior: prefersReducedMotion() ? "auto" : "smooth",
    });
  }, []);
  useEffect(() => {
    if (typeof mark === "number") showSegment(mark);
  }, [mark, showSegment]);
  const refSegment =
    (segment: number): SegmentRef =>
    (node) => {
      segments.current[segment] = node;
    };
  return { refSegment, showSegment };
}

function GuideNote({ t, content }: Pick<OrbGuideProps, "t" | "content">): ReactNode {
  return (
    <p>
      <strong>{t("help.guide.noteLabel")}</strong> {t(content.noteKey)}
    </p>
  );
}

function OrbButton({
  t,
  orb,
}: {
  readonly t: OptionalWidgetTranslate;
  readonly orb: GuideOrbControl;
}): ReactNode {
  const out = orb.stage !== null;
  return (
    <button
      type="button"
      ref={orb.buttonRef}
      className={styles.cmpOrbButton}
      aria-haspopup="dialog"
      aria-expanded={out}
      onClick={orb.toggle}
    >
      <MiniOrb away={out} orbRef={orb.miniOrbRef} />
      {t("help.orb.open")}
    </button>
  );
}

interface OrbGuideProps {
  readonly t: OptionalWidgetTranslate;
  readonly topic: HelpTopic;
  readonly content: HelpTopicContent;
  readonly orb: GuideOrbControl;
}

function ReadingOrb({
  t,
  topic,
  content,
  orb,
  onOpenModelSettings,
}: OrbGuideProps & Pick<HelpWindowProps, "onOpenModelSettings">): ReactNode {
  if (orb.stage === null) return null;
  return (
    <GuideOrb
      t={t}
      topic={topic}
      guide={guideText(content, t)}
      segments={guideSegments(content, t)}
      stage={orb.stage}
      takenOver={orb.takenOver}
      leaving={orb.leaving}
      onClose={orb.close}
      onClosed={orb.closed}
      onMarkChange={orb.setMark}
      onOpenModelSettings={onOpenModelSettings}
    />
  );
}

interface GuideContentsProps {
  readonly t: OptionalWidgetTranslate;
  readonly steps: readonly HelpStep[];
  readonly onJump: (index: number) => void;
}

function GuideContents({ t, steps, onJump }: GuideContentsProps): ReactNode {
  return (
    <nav className={styles.cmpToc} aria-label={t("help.guide.contents")}>
      {steps.map((step, index) => (
        <button
          key={step.titleKey}
          type="button"
          className={styles.cmpChip}
          onClick={() => {
            onJump(index);
          }}
        >
          {`${String(index + 1)} · ${t(step.titleKey)}`}
        </button>
      ))}
    </nav>
  );
}

interface GuideStepProps {
  readonly t: OptionalWidgetTranslate;
  readonly step: HelpStep;
  readonly index: number;
  readonly marked: "true" | undefined;
  /** The one step Keiko is at, as opposed to a step marked with the whole guide. */
  readonly current: boolean;
  readonly stepRef: SegmentRef;
  readonly children?: ReactNode;
}

function GuideStep({
  t,
  step,
  index,
  marked,
  current,
  stepRef,
  children,
}: GuideStepProps): ReactNode {
  return (
    <li
      ref={stepRef}
      className={styles.cmpStep}
      data-reading={marked}
      aria-current={current ? "step" : undefined}
    >
      <span className={styles.cmpNumber} aria-hidden="true">
        {index + 1}
      </span>
      <div>
        <h2 id={stepTitleId(step)} className={styles.cmpStepTitle}>
          {t(step.titleKey)}
        </h2>
        <p className={styles.cmpStepBody}>{t(step.bodyKey)}</p>
        {children}
      </div>
    </li>
  );
}

interface TopicSwitcherProps {
  readonly t: OptionalWidgetTranslate;
  readonly current: HelpTopic | null;
  readonly onTopicChange: (topic: HelpTopic) => void;
}

function TopicSwitcher({ t, current, onTopicChange }: TopicSwitcherProps): ReactNode {
  return (
    <nav className={styles.cmpTopics} aria-label={t("help.guide.otherTopics")}>
      {HELP_TOPICS.filter((candidate) => candidate !== current).map((candidate) => (
        <button
          key={candidate}
          type="button"
          className={styles.cmpChip}
          onClick={() => {
            onTopicChange(candidate);
          }}
        >
          {localizedWindowTitle(t, candidate)}
        </button>
      ))}
    </nav>
  );
}
