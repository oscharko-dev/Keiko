import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages, type Locale } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { GitHubTokenGuidance } from "./GitHubTokenGuidance";

async function show(locale: Locale, baseUrl: string): Promise<ReturnType<typeof render>> {
  await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
  localStorage.setItem(I18N_STORAGE_KEY, locale);
  return render(
    <I18nProvider>
      <GitHubTokenGuidance baseUrl={baseUrl} />
    </I18nProvider>,
  );
}

afterEach(() => {
  localStorage.removeItem(I18N_STORAGE_KEY);
});

const COPY = {
  en: {
    summary: "Which token do I create?",
    link: "Create a token on GitHub",
    pullWrite: /Pull requests: Read and write/u,
    contentsWrite: /Contents: Read and write/u,
  },
  de: {
    summary: "Welches Token muss ich erstellen?",
    link: "Token auf GitHub erstellen",
    pullWrite: /Pull requests: Read and write/u,
    contentsWrite: /Contents: Read and write/u,
  },
} as const;

describe.each(["en", "de"] as const)("GitHub token guidance in %s", (locale) => {
  const copy = COPY[locale];

  it("names the permissions and links the creation page of the entered address", async () => {
    const { container } = await show(locale, "https://acme.ghe.com");
    expect(screen.getByText(copy.summary)).toBeVisible();
    expect(container.querySelector("details > section")).toHaveAttribute("data-tone", "hint");
    expect(screen.getByText(copy.pullWrite)).toBeInTheDocument();
    expect(screen.getByText(copy.contentsWrite)).toBeInTheDocument();
    const link = screen.getByRole("link", { name: copy.link, hidden: true });
    expect(link).toHaveAttribute(
      "href",
      "https://acme.ghe.com/settings/personal-access-tokens/new",
    );
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("offers no link for an address that is not a plain HTTPS address", async () => {
    await show(locale, "http://github.com");
    expect(screen.queryByRole("link", { hidden: true })).toBeNull();
    expect(screen.getByText(copy.pullWrite)).toBeInTheDocument();
  });
});
