import { afterEach, describe, expect, it } from "vitest";
import { verificationVerdictText } from "@oscharko-dev/keiko-contracts/runtime/verification";
import type { VerificationStatus } from "@oscharko-dev/keiko-contracts";
import type { Locale } from "./i18n";
import {
  loadOptionalWidgetMessages,
  resetLoadedOptionalWidgetMessages,
  translateOptionalWidget,
} from "./optional-widget-i18n";
import { verificationVerdictLabel } from "./verification-verdict";

function label(locale: Locale, overallStatus: string, notRun: number): string {
  return verificationVerdictLabel(
    (key, values) => translateOptionalWidget(locale, key, values),
    overallStatus,
    notRun,
  );
}

const STATUSES: readonly VerificationStatus[] = [
  "passed",
  "failed",
  "skipped",
  "denied",
  "timed-out",
  "cancelled",
  "resource-exceeded",
];

describe("verificationVerdictLabel", () => {
  afterEach(resetLoadedOptionalWidgetMessages);

  // A run reads "passed" only when every check ran, so that status never comes with one not run.
  it.each(
    STATUSES.flatMap((status) =>
      (status === "passed" ? [0] : [0, 1, 3]).map((n) => [status, n] as const),
    ),
  )("says in English what the command line says (%s, %i not run)", (overallStatus, notRun) => {
    expect(label("en", overallStatus, notRun)).toBe(verificationVerdictText({ overallStatus }));
  });

  it("speaks German", async () => {
    await loadOptionalWidgetMessages("de");
    expect(label("de", "passed", 0)).toBe("bestanden");
    expect(label("de", "passed", 2)).toBe("bestanden, 2 Prüfungen liefen nicht");
    expect(label("de", "denied", 0)).toBe("nicht geprüft (nicht zugelassen)");
  });

  it("shows a status it does not know as it is", () => {
    expect(label("en", "paused", 1)).toBe("paused");
  });
});
