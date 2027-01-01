"use client";

import { useMemo } from "react";
import { useLocale, type Locale, type MessageValues } from "@/lib/i18n";
import { VOICE_DE_MESSAGES } from "./voice-i18n.de";
import { VOICE_EN_MESSAGES } from "./voice-i18n.en";

type VoiceMessageKey = keyof typeof VOICE_EN_MESSAGES;
export type I18nTranslate = (key: VoiceMessageKey, values?: MessageValues) => string;
type VoiceMessageCatalog = Readonly<Record<VoiceMessageKey, string>>;

function catalogFor(locale: Locale): VoiceMessageCatalog {
  return locale === "de" ? VOICE_DE_MESSAGES : VOICE_EN_MESSAGES;
}

function interpolate(template: string, values: MessageValues = {}): string {
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => {
    const value = values[name];
    return value === undefined ? match : String(value);
  });
}

export function useVoiceTranslate(): I18nTranslate {
  const locale = useLocale();
  return useMemo<I18nTranslate>(() => {
    const catalog = catalogFor(locale);
    return (key, values) => interpolate(catalog[key] ?? VOICE_EN_MESSAGES[key], values);
  }, [locale]);
}
