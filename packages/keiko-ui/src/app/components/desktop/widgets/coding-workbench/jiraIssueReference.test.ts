import { describe, expect, it } from "vitest";
import type { PodChoice } from "../../useJiraPodChoices";
import { jiraIssueSuggestion as suggestFromCatalog } from "./jiraIssueReference";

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

function jiraIssueSuggestion(
  draft: string,
  pods: Parameters<typeof suggestFromCatalog>[1]["pods"],
  boundPodId: string | undefined,
): ReturnType<typeof suggestFromCatalog> {
  return suggestFromCatalog(draft, { pods, loading: false, failed: false }, boundPodId);
}

describe("jiraIssueSuggestion", () => {
  it.each([
    { loading: true, failed: false },
    { loading: false, failed: true },
  ])("offers no choice from unconfirmed Jira rows", (state) => {
    expect(
      suggestFromCatalog("Fix Jira APP-12", { pods: [acme], ...state }, undefined),
    ).toBeUndefined();
  });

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

  it.each([
    ["Please investigate https://ctx.test/jira/browse/PAY-42.", "PAY-42", ctx],
    ["See (https://ctx.test/jira/browse/PAY-42!), then report back.", "PAY-42", ctx],
    ["See “https://ctx.test/jira/browse/PAY-42…” for the details.", "PAY-42", ctx],
    ["Siehe „https://ctx.test/jira/browse/PAY-42“ für Details.", "PAY-42", ctx],
    ["Siehe ‚https://ctx.test/jira/browse/PAY-42‘ für Details.", "PAY-42", ctx],
    ["Siehe »https://ctx.test/jira/browse/PAY-42« für Details.", "PAY-42", ctx],
    ["Siehe ›https://ctx.test/jira/browse/PAY-42‹ für Details.", "PAY-42", ctx],
    [
      "Link https://jira.acme.test/secure/RapidBoard.jspa?selectedIssue=OPS-7, please.",
      "OPS-7",
      acme,
    ],
  ])("recognizes the issue link in %s", (draft, key, pod) => {
    expect(jiraIssueSuggestion(draft, [acme, ctx], undefined)).toEqual({ key, pod });
  });

  it.each([
    "https://jira.acme.test/browse/APP-12.more.",
    "https://jira.acme.test/browse/APP-12%2E.",
    "https://jira.acme.test/secure/RapidBoard.jspa?selectedIssue=APP-12%2E.",
    "https://jira.acme.test/browse/APP-0.",
    "https://jira.acme.test.other.test/browse/APP-12.",
  ])("keeps the exact issue key and site checks for %s", (draft) => {
    expect(jiraIssueSuggestion(draft, [acme], undefined)).toBeUndefined();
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

  it("identifies the site across the whole catalog before it asks whether the Pod is ready", () => {
    const root: PodChoice = {
      id: "pod-root",
      name: "Root",
      ready: true,
      baseUrl: "https://j.test",
    };
    const team: PodChoice = {
      id: "pod-team",
      name: "Team",
      ready: false,
      baseUrl: "https://j.test/team",
    };
    // The nested site is the link's, even while its Pod is unavailable: no other site stands in.
    for (const pods of [
      [root, team],
      [team, root],
    ])
      expect(
        jiraIssueSuggestion("https://j.test/team/browse/APP-12", pods, undefined),
      ).toBeUndefined();
    expect(
      jiraIssueSuggestion(
        "https://j.test/team/browse/APP-12",
        [root, { ...team, ready: true }],
        undefined,
      )?.pod.id,
    ).toBe("pod-team");
  });

  it("offers the only Jira Pod for a key the draft calls a Jira issue", () => {
    for (const draft of ["Fix Jira APP-12", "fix jira issue APP-12 today", "JIRA  OPS-7"])
      expect(jiraIssueSuggestion(draft, [acme], undefined)?.pod).toBe(acme);
    expect(jiraIssueSuggestion("Fix Jira APP-12", [acme], undefined)?.key).toBe("APP-12");
    // Several sites: the key names none of them. An unavailable only Pod is not offered.
    expect(jiraIssueSuggestion("Fix Jira APP-12", [acme, ctx], undefined)).toBeUndefined();
    expect(jiraIssueSuggestion("Fix Jira APP-12", [offline], undefined)).toBeUndefined();
    // "Jira" must name the key itself, and a link to an unknown site is not overridden by a key.
    expect(jiraIssueSuggestion("Jira config uses APP-12", [acme], undefined)).toBeUndefined();
    expect(
      jiraIssueSuggestion("Jira APP-12 https://other.test/browse/APP-12", [acme], undefined),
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

  it("uses the original token boundary for a URL ending at the scan limit", () => {
    const link = "https://ctx.test/jira/browse/PAY-42.";
    const text = " ".repeat(4096 - link.length) + link;
    expect(jiraIssueSuggestion(text + "more.", [ctx], undefined)).toBeUndefined();
    expect(jiraIssueSuggestion(text + " for details.", [ctx], undefined)).toEqual({
      key: "PAY-42",
      pod: ctx,
    });
  });

  it("requires the whole key when an explicit Jira phrase reaches the scan limit", () => {
    const issue = "Jira APP-12";
    const text = " ".repeat(4096 - issue.length) + issue;
    expect(jiraIssueSuggestion(text + "more.", [acme], undefined)).toBeUndefined();
    expect(jiraIssueSuggestion(text + " for details.", [acme], undefined)).toEqual({
      key: "APP-12",
      pod: acme,
    });
  });
});
