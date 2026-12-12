"use client";

import { type ReactNode } from "react";
import { useLocale } from "@/lib/i18n";
import {
  formatFirstTokenTime,
  formatTokensPerSecond,
  formatWaitDuration,
  MODEL_SPEED_QUIET_MS,
  type ModelSpeedLevel,
} from "@/lib/model-speed";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import type { ModelSpeedView } from "./useModelSpeed";
import styles from "./ModelSpeed.module.css";

/** After this long without the first answer text, the wait notice says the model is slow. */
export const SLOW_MODEL_WAIT_MS = 10_000;

// The needle points right for a brisk model, up for a moderate one and left for a slow one, so the
// level reads without its colour too.
const NEEDLE_ROTATION: Readonly<Record<ModelSpeedLevel, number>> = {
  fast: 55,
  moderate: 0,
  slow: -55,
};

function SpeedGauge({ level }: { readonly level: ModelSpeedLevel }): ReactNode {
  return (
    <svg
      className={styles.cmpGauge}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2.5 11.5 A5.5 5.5 0 0 1 13.5 11.5" />
      <g
        className={styles.cmpGaugeNeedle}
        style={{ transform: `rotate(${String(NEEDLE_ROTATION[level])}deg)` }}
      >
        <path d="M8 11 L8 5.5" />
      </g>
      <circle cx="8" cy="11" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

const LEVEL_KEYS = {
  fast: "modelSpeed.level.fast",
  moderate: "modelSpeed.level.moderate",
  slow: "modelSpeed.level.slow",
} as const;

function speedDetails(
  view: ModelSpeedView,
  level: ModelSpeedLevel,
  rate: string,
  locale: string,
  t: OptionalWidgetTranslate,
): string {
  const levelLabel = t(LEVEL_KEYS[level]);
  return view.firstTokenMs === undefined
    ? t("modelSpeed.details", { level: levelLabel, rate })
    : t("modelSpeed.detailsWithFirst", {
        level: levelLabel,
        rate,
        firstToken: formatFirstTokenTime(view.firstTokenMs, locale),
      });
}

/**
 * A small pill beside the answer while the model streams: the rolling rate, coloured and shaped by
 * its level, the level's word, and the details (time to the first token too) on hover and as its
 * accessible name. Nothing while the model has not started, no rate can be told yet, or the text has
 * not grown for `MODEL_SPEED_QUIET_MS` (the model runs a tool or thinks, and is not slow).
 */
/** Whether the indicator shows: the model streams, a rate is known and the text grew lately. */
export function modelSpeedShown(view: ModelSpeedView | undefined): view is ModelSpeedView {
  if (view?.phase !== "streaming" || view.tokensPerSecond === undefined) return false;
  return view.lastTextAt !== undefined && view.now - view.lastTextAt <= MODEL_SPEED_QUIET_MS;
}

export function ModelSpeedIndicator({
  view,
}: {
  readonly view: ModelSpeedView | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const locale = useLocale();
  if (!modelSpeedShown(view) || view.tokensPerSecond === undefined || view.level === undefined)
    return null;
  const rate = formatTokensPerSecond(view.tokensPerSecond, locale);
  const details = speedDetails(view, view.level, rate, locale, t);
  return (
    <span
      className={styles.cmpSpeed}
      data-level={view.level}
      data-model-speed
      title={details}
      aria-label={details}
      role="img"
    >
      <SpeedGauge level={view.level} />
      <span aria-hidden="true">
        {t(LEVEL_KEYS[view.level])} · {t("modelSpeed.rate", { rate })}
      </span>
    </span>
  );
}

/**
 * The calm sentence while the model has not answered yet: after `SLOW_MODEL_WAIT_MS` that the model
 * is slow and Keiko waits, and at once while the gateway is overloaded and Keiko keeps trying, each
 * with the time waited so far. The clock is hidden from assistive technology, so a screen reader
 * hears the sentence once, not every second.
 */
export function ModelWaitNotice({
  view,
  retrying,
}: {
  readonly view: ModelSpeedView | undefined;
  readonly retrying: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (view?.phase !== "waiting") return null;
  if (!retrying && view.elapsedMs < SLOW_MODEL_WAIT_MS) return null;
  return (
    <span className={styles.cmpWait} data-model-wait={retrying ? "retrying" : "slow"}>
      <span>{retrying ? t("modelWait.retrying") : t("modelWait.slow")}</span>
      <span className={styles.cmpWaitClock} aria-hidden="true">
        {t("modelWait.elapsed", { elapsed: formatWaitDuration(view.elapsedMs) })}
      </span>
    </span>
  );
}

/**
 * The Chat's waiting row before any text is shown: the model's speed once it produces (one long
 * paragraph is published only at its end), else the calm wait notice. Only a failure before any
 * published text is retried, so while the service is retried the row says so instead of a speed:
 * output the failed attempt produced (reasoning, held-back text) was never shown. Once a retry
 * answers, the step's count goes on from what the failed attempt had produced.
 */
// A step whose measurement has not started yet: nothing produced, no time counted.
const NO_MODEL_OUTPUT: ModelSpeedView = {
  elapsedMs: 0,
  phase: "waiting",
  firstTokenMs: undefined,
  tokensPerSecond: undefined,
  level: undefined,
  lastTextAt: undefined,
  now: 0,
};

export function ChatModelProgressNotice({
  view,
  retrying,
}: {
  readonly view: ModelSpeedView | undefined;
  readonly retrying: boolean;
}): ReactNode {
  if (retrying)
    return <ModelWaitNotice view={{ ...(view ?? NO_MODEL_OUTPUT), phase: "waiting" }} retrying />;
  if (view?.phase === "streaming") return <ModelSpeedIndicator view={view} />;
  return <ModelWaitNotice view={view} retrying={false} />;
}

/** A tool call that has run this long says so on the waiting row, with the time it has taken. */
export const SLOW_TOOL_WAIT_MS = 3_000;

/**
 * The calm sentence while a tool call (an MCP server, a connector) is still answering: the person
 * sees which call Keiko waits for, not a slow model. `view` is measured from the call's start.
 */
export function ToolWaitNotice({
  view,
  tool,
}: {
  readonly view: ModelSpeedView | undefined;
  readonly tool: string;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (view?.phase !== "waiting" || view.elapsedMs < SLOW_TOOL_WAIT_MS) return null;
  return (
    <span className={styles.cmpWait} data-model-wait="tool">
      <span>{t("modelWait.tool", { tool })}</span>
      <span className={styles.cmpWaitClock} aria-hidden="true">
        {t("modelWait.elapsed", { elapsed: formatWaitDuration(view.elapsedMs) })}
      </span>
    </span>
  );
}
