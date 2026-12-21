"use client";

import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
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
import type { ModelSpeedReading } from "./modelSpeedReading";
import { viewportOverlayPosition, type OverlayPosition } from "../viewport-overlay";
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
  last: ModelSpeedReading | undefined,
  bounds: string,
  locale: string,
  t: OptionalWidgetTranslate,
): GaugeCopy {
  const rate = last === undefined ? undefined : formatTokensPerSecond(last.tokensPerSecond, locale);
  return {
    label:
      rate === undefined
        ? t("modelSpeed.gauge.noneLabel")
        : t("modelSpeed.gauge.restLabel", { rate }),
    details: (
      <>
        <span className={styles.cmpSpeedTipTitle}>{t("modelSpeed.gauge.title")}</span>
        <span className={styles.cmpSpeedTipLine}>
          {rate === undefined ? t("modelSpeed.gauge.none") : t("modelSpeed.gauge.last", { rate })}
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
  readonly showTip: boolean;
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
  readonly handlers: {
    readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
    readonly onPointerUp: (event: PointerEvent<HTMLButtonElement>) => void;
    readonly onFocus: (event: FocusEvent<HTMLButtonElement>) => void;
    readonly onBlur: () => void;
  };
}

// A touch or pen tap opens the details and a second tap closes them (no hover there, and Safari
// does not focus a tapped button). The mouse shows them on hover, the keyboard on focus-visible;
// Escape hides them until the pointer or focus returns.
function useSpeedDisclosure(): SpeedDisclosure {
  const [dismissed, setDismissed] = useState(false);
  const [tapped, setTapped] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);
  return {
    open: tapped && !dismissed,
    dismissed,
    showTip: !dismissed && (tapped || hovered || keyboardFocused),
    onMouseEnter: (): void => {
      setHovered(true);
      setDismissed(false);
    },
    onMouseLeave: (): void => setHovered(false),
    handlers: {
      onKeyDown: (event): void => {
        if (event.key !== "Escape") return;
        setDismissed(true);
        setTapped(false);
      },
      onPointerUp: (event): void => {
        if (event.pointerType === "mouse") return;
        setDismissed(false);
        setTapped((was) => !was);
      },
      onFocus: (event): void => {
        setKeyboardFocused(event.currentTarget.matches(":focus-visible"));
        setDismissed(false);
      },
      onBlur: (): void => {
        setKeyboardFocused(false);
        setDismissed(false);
        setTapped(false);
      },
    },
  };
}

function useGaugeTipPosition(
  trigger: RefObject<HTMLButtonElement | null>,
  panel: RefObject<HTMLSpanElement | null>,
): OverlayPosition | undefined {
  const [position, setPosition] = useState<OverlayPosition>();
  useLayoutEffect(() => {
    const anchor = trigger.current;
    const tip = panel.current;
    if (anchor === null || tip === null) return;
    const update = (): void => {
      const gap = parseFloat(window.getComputedStyle(tip).getPropertyValue("--space-4")) || 0;
      setPosition(
        viewportOverlayPosition({
          anchor: anchor.getBoundingClientRect(),
          width: tip.offsetWidth,
          height: tip.offsetHeight,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          gap,
          preferUp: true,
        }),
      );
    };
    update();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    resize?.observe(tip);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return (): void => {
      resize?.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [panel, trigger]);
  return position;
}

function GaugeTip({
  id,
  level,
  trigger,
  children,
}: {
  readonly id: string;
  readonly level: ModelSpeedLevel | undefined;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly children: ReactNode;
}): ReactNode {
  const panel = useRef<HTMLSpanElement>(null);
  const position = useGaugeTipPosition(trigger, panel);
  return createPortal(
    <span
      ref={panel}
      id={id}
      role="tooltip"
      className={styles.cmpSpeedTip}
      data-level={level}
      data-side={position?.openUp === false ? "below" : "above"}
      style={{
        left: position?.left,
        top: position?.top,
        visibility: position ? undefined : "hidden",
      }}
    >
      {children}
    </span>,
    trigger.current?.closest("dialog[open]") ?? document.body,
  );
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
  const { live, last } = useModelSpeedGaugeSnapshot();
  const tipId = useId();
  const bounds = boundsLine(thresholds, locale, t);
  const copy =
    live === undefined ? restCopy(last, bounds, locale, t) : liveCopy(live, bounds, locale, t);
  const level: ModelSpeedLevel | undefined = live?.level;
  const disclosure = useSpeedDisclosure();
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <span
      className={styles.cmpSpeed}
      data-model-speed
      data-level={level}
      data-open={disclosure.open ? "" : undefined}
      data-dismissed={disclosure.dismissed ? "" : undefined}
      onMouseEnter={disclosure.onMouseEnter}
      onMouseLeave={disclosure.onMouseLeave}
    >
      <button
        type="button"
        ref={trigger}
        className={styles.cmpSpeedFace}
        aria-label={copy.label}
        aria-describedby={tipId}
        {...disclosure.handlers}
      >
        <Dial />
      </button>
      {disclosure.showTip ? (
        <GaugeTip id={tipId} level={level} trigger={trigger}>
          {copy.details}
        </GaugeTip>
      ) : (
        <span id={tipId} role="tooltip" hidden>
          {copy.details}
        </span>
      )}
    </span>
  );
}
