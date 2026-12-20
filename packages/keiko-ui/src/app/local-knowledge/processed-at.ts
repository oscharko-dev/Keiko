// When a pod was last processed, as the pod page's state line says it: "processed today, 17:12",
// "processed yesterday, 09:05" or "processed on 12.12., 17:12". Pure: the clock and the locale come
// in, so the line is the same in every test run and time zone the caller sets.

import type { I18nTranslate } from "./local-knowledge-i18n";

const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(epochMs: number): number {
  const day = new Date(epochMs);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

export function processedAtText(
  finishedAt: number,
  now: number,
  locale: string,
  t: I18nTranslate,
): string {
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(
    finishedAt,
  );
  const today = startOfDay(now);
  if (finishedAt >= today) return t("localKnowledge.pod.meta.processedToday", { time });
  if (finishedAt >= startOfDay(today - DAY_MS / 2)) {
    return t("localKnowledge.pod.meta.processedYesterday", { time });
  }
  const date = new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit" }).format(
    finishedAt,
  );
  return t("localKnowledge.pod.meta.processedOn", { date, time });
}
