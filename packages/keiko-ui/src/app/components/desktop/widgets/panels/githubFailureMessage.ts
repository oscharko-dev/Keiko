import type { GitHubRepositoryPageFailure } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { Locale } from "@/lib/i18n";
import type { I18nTranslate } from "./settings-i18n";

/** GitHub's reset instant (epoch seconds) in the person's own language and time zone. */
export function formatGitHubResetTime(epochSeconds: number, locale: Locale): string {
  return new Date(epochSeconds * 1000).toLocaleString(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** The retry delay, in the singular for exactly one second. */
function retryDelay(t: I18nTranslate, seconds: number): string {
  return t(seconds === 1 ? "settings.github.retrySecondsOne" : "settings.github.retrySeconds", {
    seconds,
  });
}

/** One closed message per failure reason, with the facts GitHub reported for it. */
export function githubFailureMessage(
  t: I18nTranslate,
  failure: GitHubRepositoryPageFailure,
  locale: Locale,
): string {
  const message = t(`settings.github.failure.${failure.reason}`);
  if (failure.reason === "missing-permission" && failure.permissions.length > 0) {
    return `${message} ${t("settings.github.permissions.named", { permissions: failure.permissions.join(", ") })}`;
  }
  if (failure.reason === "secondary-rate-limit" && failure.retryAfterSeconds !== undefined)
    return `${message} ${retryDelay(t, failure.retryAfterSeconds)}`;
  if (failure.reason === "primary-rate-limit" && failure.resetAt !== undefined)
    return `${message} ${t("settings.github.resetAt", { time: formatGitHubResetTime(failure.resetAt, locale) })}`;
  if (failure.reason === "primary-rate-limit" && failure.retryAfterSeconds !== undefined)
    return `${message} ${retryDelay(t, failure.retryAfterSeconds)}`;
  return message;
}
