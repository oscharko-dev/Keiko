import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ERROR_TEXT_DE_MESSAGES } from "@/app/components/desktop/format-error-i18n.de";
import { DE_MESSAGES } from "./i18n-messages.de";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "./i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "./i18n-messages.optional.en";

// Every German message source: the core catalog, the optional widget catalog and every other
// German catalog module of the UI (for example the Knowledge Pod page).
function germanCatalogFiles(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...germanCatalogFiles(path));
    else if (/(?:^|[.-])de\.tsx?$/u.test(entry.name) && !/\.test\./u.test(entry.name))
      found.push(path);
  }
  return found;
}

describe("Jira Pod terminology (#4353)", () => {
  it("scans every German catalog and finds none that spells the Pod name with a hyphen", () => {
    const files = germanCatalogFiles(join(__dirname, ".."));
    expect(files.length).toBeGreaterThanOrEqual(3);
    const hyphenated = files.filter((file) => /Jira-Pods?\b/u.test(readFileSync(file, "utf8")));
    expect(hyphenated.map((file) => file.slice(file.indexOf("src/")))).toEqual([]);
  });
  it("addresses the reader informally, like the neighbouring German messages (#4353)", () => {
    const keys = [
      "chat.jira.outcome.failure.auth",
      "chat.jira.outcome.failure.authUnverified",
      "atlassianConnectors.result.reason.auth-unverified",
      "atlassianConnectors.sync.reason.auth-unverified",
      "atlassianConnectors.verify.auth-failed.copy",
      "atlassianConnectors.verify.auth-unverified.copy",
      "atlassianConnectors.verify.unsupported-version.copy",
      "atlassianConnectors.verify.tls-failed.copy",
      "atlassianConnectors.live.compatibilityMissing",
    ] as const;
    for (const key of keys) {
      expect(OPTIONAL_WIDGET_DE_MESSAGES[key], key).not.toMatch(/\b(?:Sie|Ihnen|Ihr\w*)\b/u);
    }
    // The Jira authentication refusal of the chat's error texts reads the same way.
    const texts = Object.entries(ERROR_TEXT_DE_MESSAGES)
      .filter(([key]) => key.startsWith("chat.error.jiraAuthentication."))
      .map(([, text]) => text);
    expect(texts).toHaveLength(4);
    for (const text of texts) expect(text).not.toMatch(/\b(?:Sie|Ihnen|Ihr\w*)\b/u);
    expect(texts.join(" ")).toContain(
      `Öffne das Fenster ${DE_MESSAGES["window.type.localKnowledge.title"]}`,
    );
  });
  it("names the 10.3.0 floor and the remedy in the unsupported-release Pod dialog copy, in English and German (#4353 AC3)", () => {
    const key = "atlassianConnectors.verify.unsupported-version.copy";
    const english = OPTIONAL_WIDGET_EN_MESSAGES[key];
    const german = OPTIONAL_WIDGET_DE_MESSAGES[key];
    expect(english).toContain("Jira Data Center 10.3.0 or later");
    expect(english).toContain(
      "Upgrade Jira to 10.3.0 or later, or enter the address of a supported instance",
    );
    expect(german).toContain("Jira Data Center ab Version 10.3.0");
    expect(german).toContain("Aktualisiere Jira auf 10.3.0 oder neuer");
    expect(german).toContain("gib die Adresse einer unterstützten Instanz ein");
  });
  it("gives every closed auth-unverified message in both languages and none of them names a host or identity", () => {
    for (const catalog of [OPTIONAL_WIDGET_EN_MESSAGES, OPTIONAL_WIDGET_DE_MESSAGES]) {
      for (const key of [
        "chat.jira.outcome.failure.authUnverified",
        "atlassianConnectors.result.reason.auth-unverified",
        "atlassianConnectors.sync.reason.auth-unverified",
      ] as const) {
        const text = catalog[key];
        expect(text.length).toBeGreaterThan(20);
        expect(text).not.toMatch(/https?:|@|\{/u);
      }
    }
  });
});
