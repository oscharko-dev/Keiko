import { expect, it } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import { explicitPull } from "./chatTurn.js";
import type { ResolvedGitHubPod } from "./podRuntime.js";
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
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing GitHub target");
const pod = {
  binding: { endpoints },
  pod: {
    repositories: [
      { id: 1, owner: "team", name: "first" },
      { id: 2, owner: "other", name: "second" },
    ],
  },
} as unknown as ResolvedGitHubPod;
const base = {
  jiraBase: "https://jira.example.invalid",
  githubBase: endpoints.webUrl,
  scope,
  retained: false,
};
function planFromMessage(text: string): ReturnType<typeof planJiraPullLink> {
  return planJiraPullLink({ ...base, text, target: explicitPull(text, pod) });
}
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
      const text = `${verb} ${key} and ${base.githubBase}/team/first/pull/${String(number)}`;
      const plan = planFromMessage(text);
      expect(plan).toMatchObject({
        kind: "links",
        issueUrl: `${base.jiraBase}/browse/${key}`,
        number,
        repositoryId: 1,
        value: { url: `${base.githubBase}/team/first/pull/${String(number)}` },
      });
      exact++;
      expect(planFromMessage(text.replace("/team/first/", "/other/second/"))?.kind).toBe(
        "outside-scope",
      );
      expect(planFromMessage(text + " and TASK-" + String(issue + 1))?.kind).toBe("ambiguous");
      expect(planFromMessage(text + " and PR #" + String(number + 1))?.kind).toBe("ambiguous");
      expect(planFromMessage(text + " and PR #" + String(number) + " in other/second")?.kind).toBe(
        "ambiguous",
      );
      refused += 4;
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
