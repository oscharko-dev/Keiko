import { useMemo } from "react";
import { useLocale, type Locale, type MessageValues } from "@/lib/i18n";
import { DEBUGGING_DE_MESSAGES } from "./debugging-i18n.de";
import { DEBUGGING_EN_MESSAGES } from "./debugging-i18n.en";

type DebuggingMessages = Readonly<Record<keyof typeof DEBUGGING_EN_MESSAGES, string>>;

const MESSAGES: Readonly<Record<Locale, DebuggingMessages>> = {
  en: DEBUGGING_EN_MESSAGES,
  de: DEBUGGING_DE_MESSAGES,
};

export type DebuggingTranslate = (
  key: keyof typeof DEBUGGING_EN_MESSAGES,
  values?: MessageValues,
) => string;

function interpolate(template: string, values: MessageValues = {}): string {
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => {
    const value = values[name];
    return value === undefined ? match : String(value);
  });
}

export function debuggingTranslate(locale: Locale): DebuggingTranslate {
  return (key, values) => interpolate(MESSAGES[locale][key], values);
}

export function useDebuggingTranslate(): DebuggingTranslate {
  const locale = useLocale();
  return useMemo(() => debuggingTranslate(locale), [locale]);
}

export function debugSessionStatus(
  t: DebuggingTranslate,
  status:
    "reserved" | "starting" | "running" | "paused" | "stopping" | "stopped" | "failed" | "revoked",
): string {
  const key = {
    reserved: "statusReserved",
    starting: "statusStarting",
    running: "statusRunning",
    paused: "statusPaused",
    stopping: "statusStopping",
    stopped: "statusStopped",
    failed: "statusFailed",
    revoked: "statusRevoked",
  } as const;
  return t(key[status]);
}
