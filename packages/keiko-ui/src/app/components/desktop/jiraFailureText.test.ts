import { describe, expect, it } from "vitest";
import { CHAT_PATH_ERROR_CODES } from "@oscharko-dev/keiko-contracts/bff-wire";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import { JIRA_FAILURE_CODES, JIRA_FAILURE_KEYS, jiraFailureKey } from "./jiraFailureText";

const CATALOGS = {
  en: OPTIONAL_WIDGET_EN_MESSAGES as Readonly<Record<string, string>>,
  de: OPTIONAL_WIDGET_DE_MESSAGES as Readonly<Record<string, string>>,
} as const;

// #4355: a Jira card's failure sentence is chosen by the closed code the server answered.
describe("the Jira card failure sentences", () => {
  it("has an English and a German sentence for every kind, and German is not English", () => {
    for (const key of Object.values(JIRA_FAILURE_KEYS)) {
      const en = CATALOGS.en[key];
      const de = CATALOGS.de[key];
      expect(en, key).toBeTruthy();
      expect(de, key).toBeTruthy();
      expect(de, key).not.toBe(en);
    }
  });

  it("only maps codes the Chat path can reach, so a renamed code cannot silently lose its text", () => {
    const vocabulary: readonly string[] = CHAT_PATH_ERROR_CODES;
    for (const code of JIRA_FAILURE_CODES) expect(vocabulary, code).toContain(code);
  });

  it("chooses the sentence by code and keeps the card's own sentence for any other code", () => {
    // A staged draft that is gone is prepared again; reloading the chat cannot bring it back.
    expect(jiraFailureKey("JIRA_DRAFT_UNAVAILABLE", "chat.jira.writeApproval.failed")).toBe(
      "chat.jira.draft.unavailable",
    );
    expect(jiraFailureKey("VALIDATION_FAILED", "chat.jira.draft.unavailable")).toBe(
      "chat.jira.failure.invalid",
    );
    expect(jiraFailureKey("PAYLOAD_TOO_LARGE", "chat.jira.draft.unavailable")).toBe(
      "chat.jira.failure.tooLarge",
    );
    expect(jiraFailureKey("ATLASSIAN_CONNECTORS_UNAVAILABLE", "chat.jira.draft.unavailable")).toBe(
      "chat.jira.failure.connection",
    );
    expect(jiraFailureKey("JIRA_AUTHENTICATION_FAILED", "chat.jira.draft.unavailable")).toBe(
      "chat.jira.failure.authentication",
    );
    // An unsupported release is not fixed by verifying the connection: its own sentence says so.
    expect(jiraFailureKey("JIRA_POD_UNSUPPORTED_VERSION", "chat.jira.draft.unavailable")).toBe(
      "chat.jira.failure.unsupportedVersion",
    );
    // An inherited member name is not a code the card knows.
    for (const inherited of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf"])
      expect(jiraFailureKey(inherited, "chat.jira.draft.unavailable")).toBe(
        "chat.jira.draft.unavailable",
      );
    expect(jiraFailureKey("NEW_CODE", "chat.jira.draft.unavailable")).toBe(
      "chat.jira.draft.unavailable",
    );
    expect(jiraFailureKey(undefined, "chat.jira.draft.unavailable")).toBe(
      "chat.jira.draft.unavailable",
    );
  });
});
