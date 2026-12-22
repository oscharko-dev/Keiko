"use client";

import { useId, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useLocale } from "@/lib/i18n";
import {
  formatFirstTokenTime,
  formatTokensPerSecond,
  type ModelSpeedLevel,
  type ModelSpeedThresholds,
} from "@/lib/model-speed";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { useModelSpeedGaugeSnapshot } from "./ModelSpeedReadingContext";
import { useModelSpeedThresholds } from "./ModelSpeedThresholdsContext";
import type { ModelSpeedGaugeSnapshot, ModelSpeedReading } from "./modelSpeedReading";
import styles from "./ModelSpeedGauge.module.css";

// The dial is the Lift `gauge` glyph (design-system/lift-icons.jsx): an open arc from 150° to 390°
// around (12, 14). The needle and the filled share of the arc carry the level, so it reads without
// its colour too (design-system/components.html#speed).
const DIAL = "M4.90 18.10 A8.2 8.2 0 1 1 19.10 18.10";

const LEVEL_KEYS = {
  fast: "modelSpeed.level.fast",
  moderate: "modelSpeed.level.moderate",
  slow: "modelSpeed.level.slow",
} as const;

function Dial(): ReactNode {
  return (
    <svg
      className={styles.cmpSpeedDial}
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth="1.7"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path className={styles.cmpSpeedTrack} d={DIAL} />
      <path className={styles.cmpSpeedFill} d={DIAL} pathLength={100} />
      <path className={styles.cmpSpeedNeedle} d="M12 14 V8.6" />
    </svg>
  );
}

interface GaugeCopy {
  readonly label: string;
  readonly details: ReactNode;
}

function boundsLine(
  thresholds: ModelSpeedThresholds,
  locale: string,
  t: OptionalWidgetTranslate,
): string {
  return t("modelSpeed.gauge.bounds", {
    fast: formatTokensPerSecond(thresholds.fastTokensPerSecond, locale),
    slow: formatTokensPerSecond(thresholds.slowTokensPerSecond, locale),
  });
}

function liveCopy(
  reading: ModelSpeedReading,
  bounds: string,
  locale: string,
  t: OptionalWidgetTranslate,
): GaugeCopy {
  const rate = formatTokensPerSecond(reading.tokensPerSecond, locale);
  const level = t(LEVEL_KEYS[reading.level]);
  const first =
    reading.firstTokenMs === undefined
      ? undefined
      : formatFirstTokenTime(reading.firstTokenMs, locale);
  const label =
    first === undefined
      ? t("modelSpeed.details", { level, rate })
      : t("modelSpeed.detailsWithFirst", { level, rate, firstToken: first });
  return {
    label,
    details: (
      <>
        <span className={styles.cmpSpeedTipTitle}>
          <span className={styles.cmpSpeedTipDot} aria-hidden="true" />
          {t("modelSpeed.gauge.title")} · {level}
        </span>
        <span className={styles.cmpSpeedTipRate}>{t("modelSpeed.gauge.rate", { rate })}</span>
        {first === undefined ? null : (
          <span className={styles.cmpSpeedTipLine}>
            {t("modelSpeed.gauge.firstText", { time: first })}
          </span>
        )}
        <span className={styles.cmpSpeedTipFoot}>{bounds}</span>
      </>
    ),
  };
}

function restCopy(
  { last, outputSeen }: ModelSpeedGaugeSnapshot,
  bounds: string,
  locale: string,
  t: OptionalWidgetTranslate,
): GaugeCopy {
  const rate = last === undefined ? undefined : formatTokensPerSecond(last.tokensPerSecond, locale);
  const unavailable = outputSeen ? "modelSpeed.gauge.unrated" : "modelSpeed.gauge.none";
  const unavailableLabel = outputSeen
    ? "modelSpeed.gauge.unratedLabel"
    : "modelSpeed.gauge.noneLabel";
  return {
    label: rate === undefined ? t(unavailableLabel) : t("modelSpeed.gauge.restLabel", { rate }),
    details: (
      <>
        <span className={styles.cmpSpeedTipTitle}>{t("modelSpeed.gauge.title")}</span>
        <span className={styles.cmpSpeedTipLine}>
          {rate === undefined ? t(unavailable) : t("modelSpeed.gauge.last", { rate })}
        </span>
        <span className={styles.cmpSpeedTipFoot}>
          {t("modelSpeed.gauge.live")} {bounds}
        </span>
      </>
    ),
  };
}

interface SpeedDisclosure {
  readonly open: boolean;
  readonly dismissed: boolean;
  readonly handlers: {
    readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
    readonly onPointerUp: (event: PointerEvent<HTMLButtonElement>) => void;
    readonly onMouseEnter: () => void;
    readonly onFocus: () => void;
    readonly onBlur: () => void;
  };
}

// A touch or pen tap opens the details and a second tap closes them (no hover there, and Safari
// does not focus a tapped button). The mouse shows them on hover, the keyboard on focus-visible;
// Escape hides them until the pointer or focus returns.
function useSpeedDisclosure(): SpeedDisclosure {
  const [dismissed, setDismissed] = useState(false);
  const [tapped, setTapped] = useState(false);
  const rearm = (): void => {
    setDismissed(false);
  };
  return {
    open: tapped && !dismissed,
    dismissed,
    handlers: {
      onKeyDown: (event): void => {
        if (event.key !== "Escape") return;
        setDismissed(true);
        setTapped(false);
      },
      onPointerUp: (event): void => {
        if (event.pointerType === "mouse") return;
        rearm();
        setTapped((was) => !was);
      },
      onMouseEnter: rearm,
      onFocus: rearm,
      onBlur: (): void => {
        rearm();
        setTapped(false);
      },
    },
  };
}

/**
 * The composer's model speed gauge (owner decision 2026-12-18): always present right of the model
 * chip, coloured while the window's model answers, grey at rest. It is a button that only reveals
 * its details: they open on hover, on keyboard focus and on a tap (a second tap closes them), never
 * by themselves; Escape hides them and keeps focus where it is, until the pointer or focus returns.
 */
export function ModelSpeedGauge(): ReactNode {
  const t = useOptionalWidgetTranslate();
  const locale = useLocale();
  const thresholds = useModelSpeedThresholds();
  const snapshot = useModelSpeedGaugeSnapshot();
  const { live } = snapshot;
  const tipId = useId();
  const bounds = boundsLine(thresholds, locale, t);
  const copy =
    live === undefined ? restCopy(snapshot, bounds, locale, t) : liveCopy(live, bounds, locale, t);
  const level: ModelSpeedLevel | undefined = live?.level;
  const disclosure = useSpeedDisclosure();
  return (
    <span
      className={styles.cmpSpeed}
      data-model-speed
      data-level={level}
      data-open={disclosure.open ? "" : undefined}
      data-dismissed={disclosure.dismissed ? "" : undefined}
    >
      <button
        type="button"
        className={styles.cmpSpeedFace}
        aria-label={copy.label}
        aria-describedby={tipId}
        {...disclosure.handlers}
      >
        <Dial />
      </button>
      <span id={tipId} role="tooltip" className={styles.cmpSpeedTip}>
        {copy.details}
      </span>
    </span>
  );
}
