import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { DiagnosticReadinessNotice } from "./DiagnosticReadinessNotice";

afterEach(() => {
  window.localStorage.removeItem("keiko.locale");
});

describe("the diagnostic readiness notice", () => {
  it.each([
    {
      locale: "en",
      message: "Error reports may currently be incomplete.",
      action: "Create error report",
    },
    {
      locale: "de",
      message: "Fehlerberichte können derzeit unvollständig sein.",
      action: "Fehlerbericht erstellen",
    },
  ])(
    "presents limited diagnostic evidence as information in $locale",
    async ({ locale, message, action }) => {
      window.localStorage.setItem("keiko.locale", locale);
      render(
        <I18nProvider>
          <DiagnosticReadinessNotice
            health={{
              state: "loaded",
              health: {
                status: "ok",
                version: "1.10.0",
                diagnostics: {
                  readiness: "degraded",
                  reasons: ["level-silent"],
                  writer: "production-file",
                  lostEvents: 0,
                },
              },
            }}
          />
        </I18nProvider>,
      );

      const words = await screen.findByText(message);
      const notice = words.closest('[data-tone="info"]');
      expect(notice).toHaveAttribute("data-in-notice-row");
      expect(notice).not.toHaveClass("source-limit-alert");
      expect(words.closest("output")).toBeInTheDocument();
      expect(notice).toContainElement(screen.getByRole("button", { name: action }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );
});
