// @vitest-environment jsdom
import type { AskHumanRequestRecord } from "@oscharko-dev/keiko-ask-human";
import axe from "axe-core";
import { expect, it } from "vitest";
import { renderPageForm } from "./page-markup.js";
import { readPageStyle } from "./page-style.js";

const request: AskHumanRequestRecord = {
  surface: "standalone",
  runId: "test-run",
  requestId: "test-request",
  revision: 1,
  kind: "needs_source",
  question: "What version does the archived note record?",
  why: "Two releases use different labels.",
  reference: "https://example.invalid/<img src=x>",
  createdAt: 0,
  repeatDigest: "fixture-digest",
  correlationId: "fixture-correlation",
  presentation: "shown",
  resumeClaimed: false,
};

it.each([
  { language: "en", theme: "light" },
  { language: "en", theme: "dark" },
  { language: "de", theme: "light" },
  { language: "de", theme: "dark" },
] as const)(
  "keeps the $language $theme answer form labelled and accessible",
  async ({ language, theme }) => {
    const html = renderPageForm({
      language,
      css: readPageStyle(),
      request,
      formToken: "fixture-proof",
    });
    const page = new DOMParser().parseFromString(html, "text/html");
    // Keep axe in the Vitest browser document while testing the production HTML.
    document.documentElement.replaceWith(page.documentElement);
    document.documentElement.dataset.theme = theme;
    expect(document.documentElement.lang).toBe(language);
    expect(document.querySelector("img, a, script")).toBeNull();
    expect(document.querySelectorAll("dd")[1]?.textContent).toBe(request.reference);
    expect(document.querySelector("select")).toBeNull();
    expect(document.querySelector('button[value="answer"]')?.textContent).toBe(
      language === "en" ? "Send information" : "Information senden",
    );
    expect(document.querySelector('button[value="decline"]')?.textContent).toBe(
      language === "en" ? "Refuse" : "Verweigern",
    );
    expect(document.querySelector("form")?.querySelectorAll("button")).toHaveLength(3);
    document.querySelector("details")?.setAttribute("open", "");
    const accessibility = await axe.run(document, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(accessibility.violations).toEqual([]);
  },
);
