import { useId, type ReactNode } from "react";
import {
  CLIENT_WINDOW_HELP_PAUSES,
  type ClientWindowHelpPause,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { useLocale } from "@/lib/i18n";
import type { OptionalWidgetMessageKey } from "@/lib/i18n-messages.optional.en";
import type { OptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { ANSWER_PAUSE_MS, type AnswerPause } from "./answerPause";
import styles from "./GuideOrb.module.css";

const PAUSE_KEYS = {
  short: "help.orb.answerPause.short",
  normal: "help.orb.answerPause.normal",
  long: "help.orb.answerPause.long",
} as const satisfies Record<ClientWindowHelpPause, OptionalWidgetMessageKey>;

/** How long Keiko waits before he answers, and the bar that shows the pause running. */
export function AnswerPauseChoice({
  t,
  answerPause,
}: {
  readonly t: OptionalWidgetTranslate;
  readonly answerPause: AnswerPause;
}): ReactNode {
  const { pause, choose, pausing } = answerPause;
  const group = useId();
  const seconds = new Intl.NumberFormat(useLocale());
  const label = t("help.orb.answerPause");
  return (
    <div className={styles.cmpPause}>
      <fieldset className={styles.cmpPauseChoice} aria-label={label}>
        <span aria-hidden="true">{label}</span>
        {CLIENT_WINDOW_HELP_PAUSES.map((option) => (
          <label key={option} className={styles.cmpPauseOption}>
            <input
              type="radio"
              className="sr-only"
              name={group}
              checked={option === pause}
              onChange={() => {
                choose(option);
              }}
            />
            <span>
              {t(PAUSE_KEYS[option], { seconds: seconds.format(ANSWER_PAUSE_MS[option] / 1_000) })}
            </span>
          </label>
        ))}
      </fieldset>
      <div className={styles.cmpPauseTrack} data-pausing={pausing} aria-hidden="true">
        <span style={{ animationDuration: `${String(ANSWER_PAUSE_MS[pause])}ms` }} />
      </div>
    </div>
  );
}
