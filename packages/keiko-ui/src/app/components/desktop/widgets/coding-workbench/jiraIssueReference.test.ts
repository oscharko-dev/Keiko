import { describe, expect, it } from "vitest";
import type { PodChoice } from "../../useJiraPodChoices";
import { jiraIssueSuggestion } from "./jiraIssueReference";

const acme: PodChoice = {
  id: "pod-acme",
  name: "Acme",
  ready: true,
  baseUrl: "https://jira.acme.test/",
};
const ctx: PodChoice = {
  id: "pod-ctx",
  name: "Ctx",
  ready: true,
  baseUrl: "https://ctx.test/jira",
};
const offline: PodChoice = {
  id: "pod-off",
  name: "Off",
  ready: false,
  baseUrl: "https://off.test",
};

describe("jiraIssueSuggestion", () => {
  it("names the Pod whose site a pasted issue link belongs to", () => {
    expect(
      jiraIssueSuggestion("Fix https://ctx.test/jira/browse/PAY-42 please", [acme, ctx], undefined),
    ).toEqual({ key: "PAY-42", pod: ctx, fromLink: true });
    expect(
      jiraIssueSuggestion(
        "https://jira.acme.test/secure/RapidBoard.jspa?selectedIssue=OPS-7",
        [acme, ctx],
        undefined,
      ),
    ).toEqual({ key: "OPS-7", pod: acme, fromLink: true });
  });

  it("offers nothing for a link to a site no ready Pod reads", () => {
    expect(
      jiraIssueSuggestion("https://other.test/browse/PAY-42", [acme, ctx], undefined),
    ).toBeUndefined();
    expect(
      jiraIssueSuggestion("https://off.test/browse/PAY-42", [offline], undefined),
    ).toBeUndefined();
    // A site that only starts with the Pod's site is another site.
    expect(
      jiraIssueSuggestion("https://ctx.test/jira-old/browse/PAY-42", [ctx], undefined),
    ).toBeUndefined();
  });

  it("matches a bare key only while exactly one Pod is ready", () => {
    expect(jiraIssueSuggestion("Implement PAY-42", [acme, offline], undefined)).toEqual({
      key: "PAY-42",
      pod: acme,
      fromLink: false,
    });
    expect(jiraIssueSuggestion("Implement PAY-42", [acme, ctx], undefined)).toBeUndefined();
  });

  it("does not read standards or encodings as issue keys", () => {
    expect(
      jiraIssueSuggestion("Store it as UTF-8 with SHA-256", [acme], undefined),
    ).toBeUndefined();
    expect(jiraIssueSuggestion("UTF-8 for PAY-9", [acme], undefined)?.key).toBe("PAY-9");
  });

  it("keeps the person's own Pod choice and ignores drafts without an issue", () => {
    expect(jiraIssueSuggestion("Implement PAY-42", [acme], "pod-acme")).toBeUndefined();
    expect(jiraIssueSuggestion("Refactor the parser", [acme], undefined)).toBeUndefined();
    expect(jiraIssueSuggestion("pay-42 lower case", [acme], undefined)).toBeUndefined();
    expect(jiraIssueSuggestion("Implement PAY-42", [], undefined)).toBeUndefined();
  });

  it("ignores a Pod with a malformed site", () => {
    const broken: PodChoice = { id: "x", name: "X", ready: true, baseUrl: "not a url" };
    expect(
      jiraIssueSuggestion("https://ctx.test/browse/PAY-1", [broken], undefined),
    ).toBeUndefined();
  });

  it("scans only the start of a long draft", () => {
    const filler = "x ".repeat(3000);
    expect(jiraIssueSuggestion(`Implement PAY-42 ${filler}`, [acme], undefined)?.key).toBe(
      "PAY-42",
    );
    expect(jiraIssueSuggestion(`${filler}Implement PAY-42`, [acme], undefined)).toBeUndefined();
  });
});
