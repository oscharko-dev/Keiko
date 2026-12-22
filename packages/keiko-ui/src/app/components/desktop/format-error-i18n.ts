import {
  formatI18nMessage,
  readStoredLocale,
  translate,
  type Locale,
  type MessageValues,
} from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-messages.en";
import { ERROR_TEXT_DE_MESSAGES } from "./format-error-i18n.de";
import { ERROR_TEXT_EN_MESSAGES, type OwnErrorTextKey } from "./format-error-i18n.en";

// The sentences of `format-error.ts`, in both languages. They travel with that module, which the
// Chat loads on demand: in the base catalog they were 2.5 KB (gzip) of every first page load, whose
// size limit is fixed, and a German window showed them in English until its catalog had arrived.

/** A sentence of this catalog, or one of the base catalog that other surfaces use as well. */
export type ErrorTextKey = OwnErrorTextKey | MessageKey;

const ERROR_TEXT_MESSAGES = { en: ERROR_TEXT_EN_MESSAGES, de: ERROR_TEXT_DE_MESSAGES } as const;

function isOwnKey(key: ErrorTextKey): key is OwnErrorTextKey {
  return Object.hasOwn(ERROR_TEXT_EN_MESSAGES, key);
}

export function translateErrorText(
  locale: Locale,
  key: ErrorTextKey,
  values?: MessageValues,
): string {
  if (!isOwnKey(key)) return translate(locale, key, values);
  return formatI18nMessage(ERROR_TEXT_MESSAGES[locale][key], values);
}

/** For `format-error.ts`, which is no component: the locale is resolved here, not by a hook. */
export function errorTextForSelectedLocale(key: ErrorTextKey): string {
  return translateErrorText(readStoredLocale(), key);
}
