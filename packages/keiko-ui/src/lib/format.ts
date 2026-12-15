/**
 * Pure presenters for bytes, durations, costClass badges, and token totals.
 * No side effects. No DOM access. No imports from src/.
 */

import type { CostClass, RunStatus, VerificationStatus } from "./types";

const decimalFormatters = new Map<string, Intl.NumberFormat>();

function decimalFormatter(locale: string | undefined, digits: 0 | 1): Intl.NumberFormat {
  const resolvedLocale = locale ?? "en";
  const key = `${resolvedLocale}:${digits}`;
  let formatter = decimalFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(resolvedLocale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    decimalFormatters.set(key, formatter);
  }
  return formatter;
}

// ---------------------------------------------------------------------------
// Bytes → human-readable
// ---------------------------------------------------------------------------

function formatByteMagnitude(value: number, locale: string | undefined): string {
  return decimalFormatter(locale, 1).format(value);
}

export function formatBytes(bytes: number, locale?: string): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes.toString()} B`;
  if (bytes < 1024 * 1024) return `${formatByteMagnitude(bytes / 1024, locale)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${formatByteMagnitude(bytes / (1024 * 1024), locale)} MB`;
  }
  return `${formatByteMagnitude(bytes / (1024 * 1024 * 1024), locale)} GB`;
}

// The digit count for formatBytesPrecise: whole bytes carry no decimals, everything
// above that carries two decimals below magnitude 10 and one at or above.
function formatPreciseMagnitude(size: number, idx: number): string {
  if (idx === 0) return size.toFixed(0);
  if (size >= 10) return size.toFixed(1);
  return size.toFixed(2);
}

// A higher-precision byte presenter: two decimals below magnitude 10, one at or
// above. Used by the file preview / files widget size chips (GEN-DUP-SEMANTIC-001)
// where the extra precision distinguishes near-equal small files.
export function formatBytesPrecise(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let size = bytes;
  let idx = 0;
  while (size >= 1024 && idx < units.length - 1) {
    size /= 1024;
    idx += 1;
  }
  const value = formatPreciseMagnitude(size, idx);
  return `${value} ${units[idx]}`;
}

// ---------------------------------------------------------------------------
// Milliseconds → human-readable
// ---------------------------------------------------------------------------

function formatInteger(value: number, locale: string | undefined): string {
  return decimalFormatter(locale, 0).format(value);
}

export function formatMs(ms: number, locale?: string): string {
  const milliseconds = Math.round(ms);
  if (milliseconds < 1000) return `${formatInteger(milliseconds, locale)} ms`;
  // Select the unit after rounding to the displayed precision so seconds never render as 60.0.
  const roundedSeconds = Math.round(ms / 100) / 10;
  if (roundedSeconds < 60) return `${decimalFormatter(locale, 1).format(roundedSeconds)} s`;
  const minutes = Math.floor(roundedSeconds / 60);
  const seconds = Math.floor(roundedSeconds % 60);
  return `${formatInteger(minutes, locale)}m ${formatInteger(seconds, locale)}s`;
}

// Compact whole-second duration presenter (GEN-DUP-SEMANTIC-005): rounds to whole
// seconds, renders "Xs" under a minute and zero-padded "Xm YYs" at or above one.
// Distinct from formatMs (which keeps sub-second/decimal precision) — do not merge.
export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds.toString()}s`;
  return `${minutes.toString()}m ${seconds.toString().padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------
// costClass badge label
// ---------------------------------------------------------------------------

export function costClassLabel(costClass: CostClass | "unknown"): string {
  switch (costClass) {
    case "low":
      return "Low cost";
    case "medium":
      return "Medium cost";
    case "high":
      return "High cost";
    case "unknown":
      return "Unknown cost";
  }
}

// ---------------------------------------------------------------------------
// Run status label (shared by ReviewWidget + AgentRunWidget — uiux-fix F018 C259)
// ---------------------------------------------------------------------------

export function runStatusLabel(status: RunStatus): string {
  const map: Record<RunStatus, string> = {
    running: "Running",
    completed: "Completed",
    "dry-run": "Dry run",
    rejected: "Rejected",
    cancelled: "Cancelled",
    failed: "Failed",
    "fix-applied": "Fix applied",
    "fix-proposed": "Fix proposed",
    "investigation-only": "Investigation only",
  };
  return map[status] ?? status;
}

// ---------------------------------------------------------------------------
// Verification status label
// ---------------------------------------------------------------------------

export function verificationStatusLabel(status: VerificationStatus): string {
  switch (status) {
    case "passed":
      return "Passed";
    case "failed":
      return "Failed";
    case "skipped":
      return "Skipped";
    case "denied":
      return "Denied";
    case "timed-out":
      return "Timed out";
    case "cancelled":
      return "Cancelled";
    case "resource-exceeded":
      return "Resource exceeded";
  }
}

// ---------------------------------------------------------------------------
// Token counts
// ---------------------------------------------------------------------------

export function formatTokens(n: number): string {
  if (n < 1000) return n.toString();
  return `${(n / 1000).toFixed(1)}k`;
}

// ---------------------------------------------------------------------------
// Dates, times and counts, always in the language the person chose in Keiko
// (`useLocale()`), never the browser's own: a German Keiko under an English browser writes
// German dates. Every display formatter takes that locale; there is no fallback.
// Accepts epoch-ms numbers (from the audit layer) or ISO strings.
// ---------------------------------------------------------------------------

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

// One formatter per locale and shape: building an Intl formatter is costly and some lists format
// once per row per render (GEN-PERF-PANEL-001).
function dateTimeFormatter(
  locale: string,
  shape: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale}:${shape}`;
  let formatter = dateTimeFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, options);
    dateTimeFormatters.set(key, formatter);
  }
  return formatter;
}

// A value that is no date shows as it came when it is text, and as nothing otherwise: a missing
// timestamp from an older record must never break the whole list it sits in.
function formattedOr(value: number | string, format: (date: Date) => string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === "string" ? value : "";
  return format(date);
}

/** "Mar 3, 2026, 09:41" / "3. März 2026, 09:41"; a value that is no date is returned as it is. */
export function formatDate(value: number | string, locale: string): string {
  return formattedOr(value, (date) =>
    dateTimeFormatter(locale, "date-time", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date),
  );
}

/** The medium date and short time style: "Mar 3, 2026, 9:41 AM" / "03.03.2026, 09:41". */
export function formatMediumDateTime(value: number | string, locale: string): string {
  return formattedOr(value, (date) =>
    dateTimeFormatter(locale, "medium-short", { dateStyle: "medium", timeStyle: "short" }).format(
      date,
    ),
  );
}

/** A day and time without the year, for lists: "Mar 03, 09:41 AM" / "03. März, 09:41". */
export function formatShortDateTime(value: number | string, locale: string): string {
  return formattedOr(value, (date) =>
    dateTimeFormatter(locale, "day-time", {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(date),
  );
}

/** Hours and minutes: "9:41 AM" / "09:41"; `seconds` adds the seconds. */
export function formatClockTime(value: number | string, locale: string, seconds = false): string {
  return formattedOr(value, (date) =>
    dateTimeFormatter(locale, seconds ? "time-seconds" : "time", {
      hour: "2-digit",
      minute: "2-digit",
      ...(seconds ? { second: "2-digit" as const } : {}),
    }).format(date),
  );
}

/** A count with the grouping of the person's language: "1,234" / "1.234". */
export function formatCount(value: number, locale: string): string {
  return value.toLocaleString(locale);
}

/**
 * A date in the language the person chose in Keiko, never the browser's own: "Mar 3, 2026" or
 * "3. März 2026". Returns undefined for a value that is no date.
 */
export function formatCalendarDate(value: number, locale: string): string | undefined {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
}

/** Date and time in the language the person chose in Keiko. Undefined for a value that is no date. */
export function formatCalendarDateTime(value: number, locale: string): string | undefined {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Convert an epoch-ms/ISO value to an ISO-8601 string, or `undefined` when it does not resolve to
 * a valid date. Unlike `toLocaleString` (formatDate) and manual UTC getters (toDateString) above —
 * neither of which throws on an Invalid Date — `Date#toISOString` throws `RangeError: Invalid time
 * value`. F3/F4: an unvalidated persisted/wire timestamp (a connector's `createdAt`, an indexing
 * job's `startedAt`/`finishedAt`) fed straight into `.toISOString()` crashed the render with no
 * error boundary above either route. Any render path that needs an ISO string from such a value
 * must go through this guard instead of calling `.toISOString()` directly.
 */
export function toSafeIsoString(value: number | string): string | undefined {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Derive the UTC YYYY-MM-DD string from an epoch-ms timestamp or ISO string.
 * Used by the evidence date filter to compare against the date-input value.
 * UTC is used because the audit layer stores epoch-ms without a timezone offset
 * and the date-input value produced by the browser is always a plain date string
 * in the user's local timezone — but the BFF timestamps are UTC-based epoch-ms.
 * Using UTC methods keeps the comparison consistent regardless of runtime timezone.
 */
export function toDateString(value: number | string): string {
  try {
    const d = new Date(value);
    const yyyy = d.getUTCFullYear().toString();
    const mm = (d.getUTCMonth() + 1).toString().padStart(2, "0");
    const dd = d.getUTCDate().toString().padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Outcome badge
// ---------------------------------------------------------------------------
// Note: the former costClassClasses/verificationStatusClasses/outcomeClasses
// exports returned Tailwind utility strings, but Tailwind was removed from
// keiko-ui (see postcss.config.mjs) — they were unused, latent-unstyled traps
// and were deleted (uiux-fix F018 C152).

export function outcomeLabel(outcome: string): string {
  switch (outcome) {
    case "fix-applied":
      return "Fix applied";
    case "fix-proposed":
      return "Fix proposed (dry-run)";
    case "investigation-only":
      return "Investigation only";
    case "limit-exceeded":
      return "Limit exceeded";
    case "dry-run":
      return "Dry-run";
    default:
      return outcome.charAt(0).toUpperCase() + outcome.slice(1);
  }
}
