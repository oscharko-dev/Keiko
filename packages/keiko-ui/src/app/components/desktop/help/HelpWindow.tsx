"use client";

import { useRef, type ReactNode } from "react";
import { useLocale } from "@/lib/i18n";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { Icons } from "../Icons";
import { localizedWindowTitle } from "../windows/WindowsRegistry";
import { HELP_CONTENT, type HelpStep } from "./helpContent";
import { HELP_TOPICS, isHelpTopic, type HelpTopic } from "./helpTopics";
import styles from "./HelpWindow.module.css";

const InfoIcon = Icons.info;

interface HelpWindowProps {
  readonly topic: unknown;
  readonly onTopicChange: (topic: HelpTopic) => void;
  readonly onAskChat: () => void;
}

/** The Help window: the shipped guide for one window, with real screenshots of the product. */
export function HelpWindow({ topic, onTopicChange, onAskChat }: HelpWindowProps): ReactNode {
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
      onTopicChange={onTopicChange}
      onAskChat={onAskChat}
    />
  );
}

interface HelpGuideProps {
  readonly t: OptionalWidgetTranslate;
  readonly topic: HelpTopic;
  readonly onTopicChange: (topic: HelpTopic) => void;
  readonly onAskChat: () => void;
}

function HelpGuide({ t, topic, onTopicChange, onAskChat }: HelpGuideProps): ReactNode {
  const content = HELP_CONTENT[topic];
  const stepRefs = useRef<(HTMLElement | null)[]>([]);
  const windowTitle = localizedWindowTitle(t, topic);
  return (
    <article className={styles.cmpGuide} aria-label={t(content.titleKey)}>
      <header>
        <div className={styles.cmpEyebrow}>{t("help.guide.eyebrow", { label: windowTitle })}</div>
        <h1 className={styles.cmpTitle}>{t(content.titleKey)}</h1>
        <p className={styles.cmpLead}>{t(content.leadKey)}</p>
      </header>
      <GuideContents
        t={t}
        steps={content.steps}
        onJump={(index) => {
          stepRefs.current[index]?.scrollIntoView?.({ block: "start", behavior: "smooth" });
        }}
      />
      <ol className={styles.cmpSteps}>
        {content.steps.map((step, index) => (
          <GuideStep
            key={step.titleKey}
            t={t}
            step={step}
            index={index}
            stepRef={(node) => {
              stepRefs.current[index] = node;
            }}
          />
        ))}
      </ol>
      <aside className={styles.cmpNote}>
        <InfoIcon size={16} />
        <p>
          <strong>{t("help.guide.noteLabel")}</strong> {t(content.noteKey)}
        </p>
      </aside>
      <footer className={styles.cmpFooter}>
        <TopicSwitcher t={t} current={topic} onTopicChange={onTopicChange} />
        <button type="button" className="lk-btn lk-btn-primary" onClick={onAskChat}>
          {t("help.guide.askChat")}
        </button>
      </footer>
    </article>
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
  readonly stepRef: (node: HTMLElement | null) => void;
}

function GuideStep({ t, step, index, stepRef }: GuideStepProps): ReactNode {
  const locale = useLocale();
  const number = index + 1;
  return (
    <li ref={stepRef} className={styles.cmpStep}>
      <span className={styles.cmpNumber} aria-hidden="true">
        {number}
      </span>
      <div>
        <h2 className={styles.cmpStepTitle}>{t(step.titleKey)}</h2>
        <p className={styles.cmpStepBody}>{t(step.bodyKey)}</p>
        {step.figure === undefined ? null : (
          <figure className={styles.cmpFigure}>
            {/* eslint-disable-next-line @next/next/no-img-element -- static export ships these screenshots as-is; width/height reserve their space */}
            <img
              src={step.figure.src[locale]}
              width={step.figure.width}
              height={step.figure.height}
              alt={t(step.figure.captionKey)}
              loading="lazy"
              decoding="async"
            />
            <figcaption className={styles.cmpCaption}>
              {t("help.guide.figure", { number, caption: t(step.figure.captionKey) })}
            </figcaption>
          </figure>
        )}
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
