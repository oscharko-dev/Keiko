import type { GitHubConnectionFailure } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { I18nTranslate } from "./settings-i18n";

/** One closed message per failure reason, with the facts GitHub reported for it. */
export function githubFailureMessage(t: I18nTranslate, failure: GitHubConnectionFailure): string {
  const message = t(`settings.github.failure.${failure.reason}`);
  if (failure.reason === "missing-permission" && failure.permissions.length > 0) {
    return `${message} ${t("settings.github.permissions.named", { permissions: failure.permissions.join(", ") })}`;
  }
  if (failure.reason === "secondary-rate-limit" && failure.retryAfterSeconds !== undefined)
    return `${message} ${t("settings.github.retrySeconds", { seconds: failure.retryAfterSeconds })}`;
  if (failure.reason === "primary-rate-limit" && failure.resetAt !== undefined)
    return `${message} ${t("settings.github.resetAt", { time: new Date(failure.resetAt * 1000).toLocaleString() })}`;
  return message;
}
