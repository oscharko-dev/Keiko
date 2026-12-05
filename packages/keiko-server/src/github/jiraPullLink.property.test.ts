import { expect, it } from "vitest";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import {
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  propertySettings,
  scalingRatio,
} from "../../../../tests/support/property-testing.js";
import { planJiraPullLink } from "./jiraPullLink.js";
const scope = createGitHubRepositoryScope([{ id: 1, owner: "team", name: "first" }], 1, 1);
const base = {
  jiraBase: "https://jira.example.invalid",
  githubBase: "https://github.example.invalid",
  scope,
  retained: false,
};
it("plans a reciprocal link only for one in-scope pull and one Jira key", async () => {
  const name = "reciprocal links bind a single Jira issue and GitHub pull";
  let exact = 0,
    refused = 0;
  await checkProperty({
    name,
    generate: (r) => ({
      number: r.integer(1, 10_000),
      issue: r.integer(1, 10_000),
      verb: r.pick(["Link", "Connect", "Verknüpfe", "Verbinde"]),
    }),
    property: ({ number, issue, verb }) => {
      const key = `TASK-${String(issue)}`;
      const target = { number, repository: "team/first" };
      const text = `${verb} ${key} and ${base.githubBase}/team/first/pull/${String(number)}`;
      const plan = planJiraPullLink({ ...base, text, target });
      expect(plan).toMatchObject({
        kind: "links",
        issueUrl: `${base.jiraBase}/browse/${key}`,
        number,
        repositoryId: 1,
        value: { url: `${base.githubBase}/team/first/pull/${String(number)}` },
      });
      exact++;
      expect(
        planJiraPullLink({ ...base, text, target: { ...target, repository: "other/second" } })
          ?.kind,
      ).toBe("outside-scope");
      refused++;
      expect(
        planJiraPullLink({ ...base, text: `${text} and TASK-${String(issue + 1)}`, target })?.kind,
      ).toBe("ambiguous");
      refused++;
      expect(
        planJiraPullLink({
          ...base,
          text: `${text} and PR #${String(number + 1)}`,
          target: { ...target, numbers: [number + 1] },
        })?.kind,
      ).toBe("ambiguous");
      refused++;
      expect(
        planJiraPullLink({
          ...base,
          text: `${text} and PR #${String(number)} in other/second`,
          target: { ...target, others: ["other/second"] },
        })?.kind,
      ).toBe("ambiguous");
      refused++;
    },
  });
  const runs = propertySettings({ name }).runs;
  expect(exact).toBe(runs);
  expect(refused).toBe(4 * runs);
});
it("scales linearly when scanning a message for reciprocal link targets", () => {
  const scaling = measureScaling({
    size: 1024,
    maximumSize: 65_536,
    build: (n) => `Link ${"TEST-123 ".repeat(n)} to this PR`,
    run: (text) =>
      planJiraPullLink({ ...base, text, target: { number: 1, repository: "team/first" } }),
  });
  expect(scaling.measurable).toBe(true);
  expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
});
