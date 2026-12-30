"use client";

import { type ReactNode } from "react";
import { formatWaitDuration } from "@/lib/model-speed";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type { ModelSpeedView } from "./useModelSpeed";
import styles from "./ModelSpeed.module.css";

/** After this long without the first answer text, the wait notice says the model is slow. */
const SLOW_MODEL_WAIT_MS = 10_000;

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

// A step whose measurement has not started yet: nothing produced, no time counted.
const NO_MODEL_OUTPUT: ModelSpeedView = {
  elapsedMs: 0,
  phase: "waiting",
  firstTokenMs: undefined,
  tokensPerSecond: undefined,
  level: undefined,
  now: 0,
};

/**
 * The Chat's waiting row before any text is shown: the calm wait notice until the model produces.
 * Its speed then shows on the composer's gauge (owner decision 2026-12-18), also while one long
 * paragraph is still held back. Only a failure before any
 * published text is retried, so while the service is retried the row says so instead of a speed:
 * output the failed attempt produced (reasoning, held-back text) was never shown. Once a retry
 * answers, the step's count goes on from what the failed attempt had produced.
 */
export function ChatModelProgressNotice({
  view,
  retrying,
  searchingAgain,
}: {
  readonly view: ModelSpeedView | undefined;
  readonly retrying: boolean;
  readonly searchingAgain?: boolean | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (retrying)
    return <ModelWaitNotice view={{ ...(view ?? NO_MODEL_OUTPUT), phase: "waiting" }} retrying />;
  if (searchingAgain === true) {
    return (
      <span className={styles.cmpWait} data-model-wait="searching">
        {t("modelWait.searchingAgain")}
      </span>
    );
  }
  if (view?.phase === "streaming") return null;
  return <ModelWaitNotice view={view} retrying={false} />;
}

/** A tool call that has run this long says so on the waiting row, with the time it has taken. */
const SLOW_TOOL_WAIT_MS = 3_000;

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
