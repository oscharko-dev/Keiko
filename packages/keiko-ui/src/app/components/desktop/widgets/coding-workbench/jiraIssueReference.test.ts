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
    ).toEqual({ key: "PAY-42", pod: ctx });
    expect(
      jiraIssueSuggestion(
        "https://jira.acme.test/secure/RapidBoard.jspa?selectedIssue=OPS-7",
        [acme, ctx],
        undefined,
      ),
    ).toEqual({ key: "OPS-7", pod: acme });
  });

  it("names the most specific site whatever the catalog order, and leaves a tie to the person", () => {
    const root: PodChoice = {
      id: "pod-root",
      name: "Root",
      ready: true,
      baseUrl: "https://j.test",
    };
    const team: PodChoice = {
      id: "pod-team",
      name: "Team",
      ready: true,
      baseUrl: "https://J.TEST:443/team/",
    };
    const link = "Fix https://j.test/team/browse/APP-12";
    expect(jiraIssueSuggestion(link, [root, team], undefined)?.pod).toBe(team);
    expect(jiraIssueSuggestion(link, [team, root], undefined)?.pod).toBe(team);
    expect(jiraIssueSuggestion("https://j.test/browse/APP-12", [team, root], undefined)?.pod).toBe(
      root,
    );
    // Path segments are case-sensitive: /Team is not the /team context.
    expect(
      jiraIssueSuggestion("https://j.test/Team/browse/APP-12", [team, root], undefined)?.pod,
    ).toBe(root);
    const twin: PodChoice = { ...team, id: "pod-twin", name: "Twin" };
    expect(jiraIssueSuggestion(link, [root, team, twin], undefined)).toBeUndefined();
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

  it("offers nothing for a bare key, which names no site and reads like other words", () => {
    for (const draft of ["Implement PAY-42", "Compare GPT-4 with ES-6", "Store it as UTF-8"]) {
      expect(jiraIssueSuggestion(draft, [acme], undefined)).toBeUndefined();
    }
  });

  it("keeps the person's own Pod choice and ignores drafts without an issue", () => {
    expect(
      jiraIssueSuggestion("https://jira.acme.test/browse/PAY-42", [acme], "pod-acme"),
    ).toBeUndefined();
    expect(jiraIssueSuggestion("Refactor the parser", [acme], undefined)).toBeUndefined();
    expect(jiraIssueSuggestion("pay-42 lower case", [acme], undefined)).toBeUndefined();
    expect(
      jiraIssueSuggestion("https://jira.acme.test/browse/PAY-42", [], undefined),
    ).toBeUndefined();
  });

  it("ignores a Pod with a malformed site", () => {
    const broken: PodChoice = { id: "x", name: "X", ready: true, baseUrl: "not a url" };
    expect(
      jiraIssueSuggestion("https://ctx.test/browse/PAY-1", [broken], undefined),
    ).toBeUndefined();
  });

  it("scans only the start of a long draft", () => {
    const filler = "x ".repeat(3000);
    const link = "https://jira.acme.test/browse/PAY-42";
    expect(jiraIssueSuggestion(`Implement ${link} ${filler}`, [acme], undefined)?.key).toBe(
      "PAY-42",
    );
    expect(jiraIssueSuggestion(`${filler}Implement ${link}`, [acme], undefined)).toBeUndefined();
  });
});
