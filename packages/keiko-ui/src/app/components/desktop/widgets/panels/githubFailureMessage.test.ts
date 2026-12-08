import { describe, expect, it } from "vitest";
import { formatGitHubResetTime, githubFailureMessage } from "./githubFailureMessage";
import type { I18nTranslate } from "./settings-i18n";

// Echo the key and its values, so the test sees which facts reached the message.
const t: I18nTranslate = (key, values) =>
  values === undefined ? key : `${key} ${JSON.stringify(values)}`;

describe("githubFailureMessage", () => {
  it("names the permissions GitHub said were missing", () => {
    expect(
      githubFailureMessage(t, {
        status: "failed",
        reason: "missing-permission",
        permissions: ["contents", "checks"],
      }),
    ).toContain('"permissions":"contents, checks"');
  });

  it("adds the reset time in the person's locale for the primary limit", () => {
    const message = githubFailureMessage(
      t,
      { status: "failed", reason: "primary-rate-limit", resetAt: 1_900_000_000 },
      "de",
    );
    expect(message).toContain(JSON.stringify(formatGitHubResetTime(1_900_000_000, "de")));
  });

  it("falls back to the retry delay when the primary limit gave no reset time", () => {
    expect(
      githubFailureMessage(t, {
        status: "failed",
        reason: "primary-rate-limit",
        retryAfterSeconds: 30,
      }),
    ).toContain('"seconds":30');
  });

  it("adds the retry delay for the secondary limit and nothing for other reasons", () => {
    expect(
      githubFailureMessage(t, {
        status: "failed",
        reason: "secondary-rate-limit",
        retryAfterSeconds: 12,
      }),
    ).toContain('"seconds":12');
    expect(githubFailureMessage(t, { status: "failed", reason: "github-unavailable" })).toBe(
      "settings.github.failure.github-unavailable",
    );
  });
});
