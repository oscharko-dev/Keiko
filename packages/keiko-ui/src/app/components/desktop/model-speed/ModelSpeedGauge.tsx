"use client";

import {
  useCallback,
  useEffect,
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
import type { ModelSpeedGaugeSnapshot, ModelSpeedReading } from "./modelSpeedReading";
import { viewportOverlayPosition, type OverlayPosition } from "../viewport-overlay";
import { COMPOSER_ICON_WIDTH } from "../composer/composerBarPlan";
import { useComposerControl } from "../composer/ComposerBar";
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

interface GaugeFoot {
  readonly bounds: string;
  readonly thresholds: ModelSpeedThresholds;
  readonly footId: string;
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

function gaugeRate(t: OptionalWidgetTranslate, rate: string, spoken = false): string {
  const unit = t(spoken ? "modelSpeed.gauge.spokenUnit" : "modelSpeed.gauge.unit");
  return t("modelSpeed.gauge.rate", { rate, unit });
}

function liveCopy(
  reading: ModelSpeedReading,
  { bounds, footId, thresholds }: GaugeFoot,
  locale: string,
  t: OptionalWidgetTranslate,
): GaugeCopy {
  const rate = formatTokensPerSecond(reading.tokensPerSecond, locale, thresholds);
  const level = t(LEVEL_KEYS[reading.level]);
  const first =
    reading.firstTokenMs === undefined
      ? undefined
      : formatFirstTokenTime(reading.firstTokenMs, locale);
  const spokenRate = gaugeRate(t, rate, true);
  const label =
    first === undefined
      ? t("modelSpeed.details", { level, rate: spokenRate })
      : t("modelSpeed.detailsWithFirst", { level, rate: spokenRate, firstToken: first });
  return {
    label,
    details: (
      <>
        <span className={styles.cmpSpeedTipTitle}>
          <span className={styles.cmpSpeedTipDot} aria-hidden="true" />
          {t("modelSpeed.gauge.title")} · {level}
        </span>
        <span className={styles.cmpSpeedTipRate}>{gaugeRate(t, rate)}</span>
        {first === undefined ? null : (
          <span className={styles.cmpSpeedTipLine}>
            {t("modelSpeed.gauge.firstText", { time: first })}
          </span>
        )}
        <span id={footId} className={styles.cmpSpeedTipFoot}>
          {bounds}
        </span>
      </>
    ),
  };
}

// The wait for the first output, shown until two counts give a rate.
function measuringCopy(
  firstMs: number,
  { bounds, footId }: GaugeFoot,
  locale: string,
  t: OptionalWidgetTranslate,
): GaugeCopy {
  const label = t("modelSpeed.gauge.measuring");
  const first = t("modelSpeed.gauge.firstText", { time: formatFirstTokenTime(firstMs, locale) });
  return {
    label: `${label} ${first}.`,
    details: (
      <>
        <span className={styles.cmpSpeedTipTitle}>{label}</span>
        <span className={styles.cmpSpeedTipLine}>{first}</span>
        <span id={footId} className={styles.cmpSpeedTipFoot}>
          {bounds}
        </span>
      </>
    ),
  };
}

function restCopy(
  { last, outputSeen, measuringFirstMs }: ModelSpeedGaugeSnapshot,
  { bounds, footId, thresholds }: GaugeFoot,
  locale: string,
  t: OptionalWidgetTranslate,
): GaugeCopy {
  const rate =
    last === undefined || measuringFirstMs === null
      ? undefined
      : formatTokensPerSecond(last.tokensPerSecond, locale, thresholds);
  if (typeof measuringFirstMs === "number") {
    return measuringCopy(measuringFirstMs, { bounds, footId, thresholds }, locale, t);
  }
  const unavailable = outputSeen ? "modelSpeed.gauge.unrated" : "modelSpeed.gauge.none";
  const unavailableLabel = outputSeen
    ? "modelSpeed.gauge.unratedLabel"
    : "modelSpeed.gauge.noneLabel";
  return {
    label:
      rate === undefined
        ? t(unavailableLabel)
        : t("modelSpeed.gauge.restLabel", { rate: gaugeRate(t, rate, true) }),
    details: (
      <>
        <span className={styles.cmpSpeedTipTitle}>{t("modelSpeed.gauge.title")}</span>
        <span className={styles.cmpSpeedTipLine}>
          {rate === undefined
            ? t(unavailable)
            : t("modelSpeed.gauge.last", { rate: gaugeRate(t, rate) })}
        </span>
        <span id={footId} className={styles.cmpSpeedTipFoot}>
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
  readonly dismiss: () => void;
  readonly onPointerEnter: (event: PointerEvent<HTMLSpanElement>) => void;
  readonly onPointerLeave: (event: PointerEvent<HTMLSpanElement>) => void;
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
  const dismiss = useCallback((): void => {
    setDismissed(true);
    setTapped(false);
  }, []);
  return {
    open: tapped && !dismissed,
    dismissed,
    showTip: !dismissed && (tapped || hovered || keyboardFocused),
    dismiss,
    onPointerEnter: (event): void => {
      if (event.pointerType !== "mouse") return;
      setHovered(true);
      setDismissed(false);
    },
    onPointerLeave: (event): void => {
      if (event.pointerType === "mouse") setHovered(false);
    },
    handlers: {
      onKeyDown: (event): void => {
        if (event.key !== "Escape") return;
        dismiss();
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
  content: RefObject<HTMLSpanElement | null>,
): OverlayPosition | undefined {
  const [position, setPosition] = useState<OverlayPosition>();
  useLayoutEffect(() => {
    const anchor = trigger.current;
    const tip = panel.current;
    const reading = content.current;
    if (anchor === null || tip === null || reading === null) return;
    let frame = 0;
    let previous = "";
    const gap = Number.parseFloat(window.getComputedStyle(tip).getPropertyValue("--space-4")) || 0;
    const update = (): void => {
      const height = reading.scrollHeight + tip.offsetHeight - tip.clientHeight;
      const position = viewportOverlayPosition({
        anchor: anchor.getBoundingClientRect(),
        width: tip.offsetWidth,
        height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        gap,
        preferUp: true,
        minimumHeightAbove: height,
      });
      const key = JSON.stringify(position);
      if (key !== previous) {
        previous = key;
        setPosition(position);
      }
      // Floating windows and the workspace can move using transforms without firing a resize
      // or scroll event. Follow the anchor only while the tooltip is mounted.
      frame = requestAnimationFrame(update);
    };
    update();
    return (): void => cancelAnimationFrame(frame);
  }, [content, panel, trigger]);
  return position;
}

// Escape on these surfaces stops a run. While the tooltip covers them it only closes the tooltip.
const STOP_SURFACES = 'textarea, [role="log"]';

function useGaugeTipDismissal(
  trigger: RefObject<HTMLButtonElement | null>,
  panel: RefObject<HTMLSpanElement | null>,
  dismiss: () => void,
): void {
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (event.target === trigger.current) {
        event.preventDefault();
        event.stopPropagation();
      } else if (event.target instanceof Element && event.target.matches(STOP_SURFACES)) {
        event.preventDefault();
      }
      dismiss();
    };
    const onPointerDown = (event: globalThis.PointerEvent): void => {
      const { target } = event;
      if (!(target instanceof Node)) return;
      if (trigger.current?.contains(target) || panel.current?.contains(target)) return;
      dismiss();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [dismiss, panel, trigger]);
}

function GaugeTip({
  id,
  level,
  trigger,
  dismiss,
  children,
}: {
  readonly id: string;
  readonly level: ModelSpeedLevel | undefined;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly dismiss: () => void;
  readonly children: ReactNode;
}): ReactNode {
  const panel = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const position = useGaugeTipPosition(trigger, panel, content);
  useGaugeTipDismissal(trigger, panel, dismiss);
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
        maxBlockSize: position?.maxHeight,
        visibility: position ? undefined : "hidden",
      }}
    >
      <span className={styles.cmpSpeedTipContent} ref={content}>
        {children}
      </span>
    </span>,
    trigger.current?.closest("dialog[open]") ?? document.body,
  );
}

/** The gauge's place in the row; in the plus menu it is one line that says the same. */
function useGaugePlace(
  snapshot: ReturnType<typeof useModelSpeedGaugeSnapshot>,
  thresholds: ReturnType<typeof useModelSpeedThresholds>,
): boolean {
  const t = useOptionalWidgetTranslate();
  const locale = useLocale();
  const reading =
    snapshot.measuringFirstMs === undefined ? (snapshot.live ?? snapshot.last) : undefined;
  const level = snapshot.live?.level;
  const withoutReading = snapshot.outputSeen
    ? "modelSpeed.gauge.unratedShort"
    : "modelSpeed.gauge.noneShort";
  const detail = [
    ...(level === undefined ? [] : [t(LEVEL_KEYS[level])]),
    ...(reading === undefined
      ? []
      : [gaugeRate(t, formatTokensPerSecond(reading.tokensPerSecond, locale, thresholds))]),
  ].join(" · ");
  return useComposerControl({
    id: "speed",
    width: COMPOSER_ICON_WIDTH,
    menu: {
      label: t("modelSpeed.gauge.title"),
      icon: <Dial />,
      detail:
        typeof snapshot.measuringFirstMs === "number"
          ? t("modelSpeed.gauge.measuring")
          : detail || t(withoutReading),
    },
  }).reduced;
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
  // The name already says the reading, so the description adds only what it leaves out.
  const footId = `${tipId}-foot`;
  const foot = { bounds, footId, thresholds };
  const copy =
    live === undefined ? restCopy(snapshot, foot, locale, t) : liveCopy(live, foot, locale, t);
  const level: ModelSpeedLevel | undefined = live?.level;
  const disclosure = useSpeedDisclosure();
  const trigger = useRef<HTMLButtonElement>(null);
  if (useGaugePlace(snapshot, thresholds)) return null;
  return (
    <span
      className={styles.cmpSpeed}
      data-model-speed
      data-measuring={snapshot.measuringFirstMs === undefined ? undefined : "true"}
      data-level={level}
      data-open={disclosure.open ? "" : undefined}
      data-dismissed={disclosure.dismissed ? "" : undefined}
      onPointerEnter={disclosure.onPointerEnter}
      onPointerLeave={disclosure.onPointerLeave}
    >
      <button
        type="button"
        ref={trigger}
        className={styles.cmpSpeedFace}
        aria-label={copy.label}
        aria-describedby={footId}
        {...disclosure.handlers}
      >
        <Dial />
      </button>
      {disclosure.showTip ? (
        <GaugeTip id={tipId} level={level} trigger={trigger} dismiss={disclosure.dismiss}>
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
