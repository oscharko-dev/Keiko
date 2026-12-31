"use client";

import { useCallback, useEffect, useReducer } from "react";
import { translate, useLocale, type Locale, type MessageValues } from "./i18n";
import type { MessageKey } from "./i18n-messages.en";
import {
  OPTIONAL_WIDGET_EN_MESSAGES,
  type OptionalWidgetMessageCatalog,
  type OptionalWidgetMessageKey,
} from "./i18n-messages.optional.en";
import { chatSessionErrorPresentation } from "./chat-session-error";
import { reportClientDiagnostic } from "./client-diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";
import { newClientCorrelationId } from "./bff-correlation";

export type WidgetMessageKey = OptionalWidgetMessageKey | MessageKey;

export type OptionalWidgetTranslate = (key: WidgetMessageKey, values?: MessageValues) => string;

const RETRY_DELAY_MS = 5_000;
let germanRetryAt = 0;
let germanCatalog: OptionalWidgetMessageCatalog | undefined;
let germanLoad: Promise<OptionalWidgetMessageCatalog> | undefined;

function catalogFor(locale: Locale): OptionalWidgetMessageCatalog {
  return locale === "de"
    ? (germanCatalog ?? OPTIONAL_WIDGET_EN_MESSAGES)
    : OPTIONAL_WIDGET_EN_MESSAGES;
}

export function loadOptionalWidgetMessages(locale: Locale): Promise<OptionalWidgetMessageCatalog> {
  if (locale === "en") return Promise.resolve(OPTIONAL_WIDGET_EN_MESSAGES);
  if (germanCatalog !== undefined) return Promise.resolve(germanCatalog);
  if (performance.now() < germanRetryAt) return Promise.resolve(OPTIONAL_WIDGET_EN_MESSAGES);
  germanLoad ??= loadGermanCatalog();
  return germanLoad;
}

function loadGermanCatalog(): Promise<OptionalWidgetMessageCatalog> {
  const correlationId = newClientCorrelationId();
  return import("./i18n-messages.optional.de")
    .then((module) => {
      germanCatalog = module.OPTIONAL_WIDGET_DE_MESSAGES;
      return germanCatalog;
    })
    .catch((error: unknown) => {
      germanLoad = undefined;
      germanRetryAt = performance.now() + RETRY_DELAY_MS;
      reportClientDiagnostic("widget-locale-load-failed", {
        kind: "other",
        errorKind: "unavailable",
        correlationId,
        moduleLoadFailure: "widget-locale",
        errorEvidence: clientErrorEvidence(error),
      });
      return OPTIONAL_WIDGET_EN_MESSAGES;
    });
}

/** Restore the product's English-only first-load state for isolated locale tests. */
export function resetLoadedOptionalWidgetMessages(): void {
  germanRetryAt = 0;
  germanCatalog = undefined;
  germanLoad = undefined;
}

export function translateOptionalWidget(
  locale: Locale,
  key: WidgetMessageKey,
  values: MessageValues = {},
): string {
  return translateWithCatalog(catalogFor(locale), locale, key, values);
}

function translateWithCatalog(
  catalog: OptionalWidgetMessageCatalog,
  locale: Locale,
  key: WidgetMessageKey,
  values: MessageValues = {},
): string {
  if (!isOptionalWidgetKey(key)) return translate(locale, key, values);
  return catalog[key].replace(/\{(\w+)\}/gu, (match, name: string) => {
    const value = values[name];
    return value === undefined ? match : String(value);
  });
}

function isOptionalWidgetKey(key: WidgetMessageKey): key is OptionalWidgetMessageKey {
  return Object.hasOwn(OPTIONAL_WIDGET_EN_MESSAGES, key);
}

export function useOptionalWidgetTranslate(): OptionalWidgetTranslate {
  const locale = useLocale();
  const [, refreshCatalog] = useReducer((version: number): number => version + 1, 0);
  const renderedCatalog = catalogFor(locale);
  useEffect(() => {
    let cancelled = false;
    void loadOptionalWidgetMessages(locale).then((loaded) => {
      if (!cancelled && loaded !== renderedCatalog) refreshCatalog();
    });
    return (): void => {
      cancelled = true;
    };
  }, [locale, renderedCatalog]);
  return useCallback(
    (key: WidgetMessageKey, values?: MessageValues): string =>
      translateOptionalWidget(locale, key, values),
    [locale],
  );
}

// The sentence in the person's language with the code of the signal behind it, the form every chat
// error keeps (`format-error.ts`): the code gives the notice its title, its level and its action.
const SESSION_SIGNALS = {
  "draft-attachments-unsaved": ["chat.draft.attachmentsUnsaved", "DRAFT_ATTACHMENTS_UNSAVED"],
  "attachment-cleanup-deferred": ["attachment.cleanupDeferred", "ATTACHMENT_CLEANUP_DEFERRED"],
  "skill-selection-unavailable": ["chat.skills.requestError", "SKILL_SELECTION_UNAVAILABLE"],
  "model-not-ready": ["chat.error.modelNotReady", "MODEL_NOT_READY"],
  "model-check-cooldown": ["chat.error.modelCheckCooldown", "MODEL_CHECK_COOLDOWN"],
  "model-checking": ["chat.error.modelChecking", "MODEL_CHECKING"],
} as const satisfies Readonly<Record<string, readonly [WidgetMessageKey, string]>>;

export function presentChatSessionError(
  error: string | undefined,
  t: OptionalWidgetTranslate,
): string | undefined {
  const presentation = chatSessionErrorPresentation(error);
  if (presentation.kind === "none") return undefined;
  if (presentation.kind === "message") return presentation.message;
  const [key, code] = SESSION_SIGNALS[presentation.kind];
  return `${t(key)} (${code})`;
}
