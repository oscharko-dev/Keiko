import { createJiraPullLinkSequence, verifyJiraLinkPull } from "./jiraPullLinkSequence.js";
import { expect, it, vi } from "vitest";
import { createGitHubRepositoryScope } from "@oscharko-dev/keiko-connectors/github-provider";
import { planJiraPullLink, jiraPullLinkGuidance, jiraPullLinkCallAllowed } from "./jiraPullLink.js";
const scope = createGitHubRepositoryScope([{ id: 4, owner: "team", name: "app" }], 4, 1);
const target = { repository: "team/app", number: 3 };
const input = {
  text: "Link SYN-2 and https://github.example.invalid/team/app/pull/3 in both directions.",
  jiraBase: "https://jira.example.invalid/context",
  githubBase: "https://github.example.invalid",
  scope,
  target,
  retained: false,
};
it("binds both links to the person's named issue and the selected Pod repository", () => {
  const plan = planJiraPullLink(input);
  if (plan?.kind !== "links") throw new Error("Missing link plan");
  expect(plan.issueUrl).toBe("https://jira.example.invalid/context/browse/SYN-2");
  expect(plan.value.url).toBe("https://github.example.invalid/team/app/pull/3");
  const args = {
    issueIdOrKey: "SYN-2",
    expectedActorKey: "actor",
    expectAbsent: true,
    value: plan.value,
  };
  expect(jiraPullLinkCallAllowed(plan, { name: "jira_upsert_remote_link", arguments: args })).toBe(
    true,
  );
  expect(
    jiraPullLinkCallAllowed(plan, {
      name: "jira_upsert_remote_link",
      arguments: { ...args, issueIdOrKey: "ELSE-1" },
    }),
  ).toBe(false);
  expect(
    jiraPullLinkCallAllowed(plan, {
      name: "jira_upsert_remote_link",
      arguments: { ...args, value: { ...plan.value, url: plan.issueUrl } },
    }),
  ).toBe(false);
  expect(jiraPullLinkGuidance(plan)).toContain("readback");
});
it("withholds the Jira write for unbound or ambiguous targets and after untrusted GitHub content", () => {
  expect(
    planJiraPullLink({ ...input, target: { ...target, repository: "other/repo" } })?.kind,
  ).toBe("outside-scope");
  expect(
    planJiraPullLink({ ...input, text: "Link SYN-2 and SYN-4 with the pull request." })?.kind,
  ).toBe("ambiguous");
  const plan = planJiraPullLink({ ...input, retained: true });
  expect(jiraPullLinkGuidance(plan)).toContain("new Chat");
  expect(jiraPullLinkCallAllowed(plan, { name: "jira_upsert_remote_link", arguments: {} })).toBe(
    false,
  );
  expect(planJiraPullLink({ ...input, text: "Summarize this pull request." })).toBeUndefined();
});
it("admits the exact reciprocal comment with the Pod's default or an explicit repository selector", () => {
  const plan = planJiraPullLink(input);
  if (plan?.kind !== "links") throw new Error("Missing link plan");
  const args = { operation: "github_comment_issue", number: 3, body: plan.issueUrl };
  const allowed = (arguments_: Record<string, unknown>, candidate = plan): boolean =>
    jiraPullLinkCallAllowed(candidate, { name: "github_write", arguments: arguments_ });
  expect(allowed(args)).toBe(true);
  expect(allowed({ ...args, repository: "Team/App" })).toBe(true);
  expect(allowed({ ...args, repository: "other/app" })).toBe(false);
  expect(allowed({ ...args, number: 4 })).toBe(false);
  expect(allowed({ ...args, body: plan.value.url })).toBe(false);
  const nonDefault = planJiraPullLink({
    ...input,
    scope: createGitHubRepositoryScope(
      [
        { id: 4, owner: "team", name: "app" },
        { id: 5, owner: "team", name: "second" },
      ],
      5,
      1,
    ),
  });
  if (nonDefault?.kind !== "links") throw new Error("Missing non-default link plan");
  expect(allowed(args, nonDefault)).toBe(false);
  expect(allowed({ ...args, repository: "team/app" }, nonDefault)).toBe(true);
});

function pullResponse(kind: string): { status: number; body: unknown } {
  if (kind === "missing-pr") return { status: 404, body: {} };
  if (kind === "issue-instead-of-pr") return { status: 200, body: { number: 3 } };
  return {
    status: 200,
    body: { number: 3, id: 27, base: { repo: { id: 4 } }, head: { sha: "a".repeat(40) } },
  };
}
it.each([
  "missing-pr",
  "issue-instead-of-pr",
  "missing-jira",
  "declined-first",
  "wrong-url",
  "unordered",
  "verified",
] as const)(
  "checks native identities and independent Jira readback before publishing either direction (%s)",
  async (kind) => {
    const plan = planJiraPullLink(input);
    if (plan?.kind !== "links") throw new Error("Missing link plan");
    const request = vi.fn(() =>
      Promise.resolve({ kind: "response" as const, headers: new Headers(), ...pullResponse(kind) }),
    );
    const sequence = createJiraPullLinkSequence(plan, (item) => verifyJiraLinkPull(item, request));
    const first = {
      name: "jira_upsert_remote_link",
      arguments: {
        issueIdOrKey: plan.issueKey,
        expectAbsent: true,
        expectedActorKey: "actor",
        value: plan.value,
      },
    };
    const second = {
      name: "github_write",
      arguments: { operation: "github_comment_issue", number: 3, body: plan.issueUrl },
    };
    const observe = (items: unknown[]): void => {
      sequence.observeJiraLinks(plan.issueKey, {
        outcome: "succeeded",
        issueId: "15",
        issueKey: plan.issueKey,
        items,
      });
    };
    if (kind !== "missing-jira") observe([]);
    const jira = vi.fn(),
      github = vi.fn();
    if (kind !== "unordered" && (await sequence.allows(first))) {
      jira();
      sequence.jiraSettled(kind !== "declined-first");
      if (kind !== "declined-first")
        observe([
          {
            reviewSnapshotAvailable: true,
            reviewSnapshot: {
              ...plan.value,
              id: "18",
              ...(kind === "wrong-url" ? { url: "https://other.invalid" } : {}),
            },
          },
        ]);
    }
    if (await sequence.allows(second)) github();
    expect(jira).toHaveBeenCalledTimes(
      Number(["verified", "wrong-url", "declined-first"].includes(kind)),
    );
    expect(github).toHaveBeenCalledTimes(Number(kind === "verified"));
  },
);
