import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import { expect, it, vi } from "vitest";
import {
  createGitHubReadProvider,
  createGitHubChatProvider,
  createGitHubRepositoryScope,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  isEverydayGitHubRead,
  recordEverydayGitHubRead,
  recordEverydayGitHubWrite,
  recordGitHubReviewAudit,
} from "./githubEverydayActivity.js";

const PROOFS = {
  "github.branches": (line: string) => expectActivityLogProof("github.branches.body-free", line),
  "github.check-failures": (line: string) =>
    expectActivityLogProof("github.check-failures.body-free", line),
  "github.create-release": (line: string) =>
    expectActivityLogProof("github.create-release.body-free", line),
  "github.publish-release": (line: string) =>
    expectActivityLogProof("github.publish-release.body-free", line),
  "github.pull-request-template": (line: string) =>
    expectActivityLogProof("github.pull-request-template.body-free", line),
  "github.release": (line: string) => expectActivityLogProof("github.release.body-free", line),
  "github.releases": (line: string) => expectActivityLogProof("github.releases.body-free", line),
  "github.release-by-tag": (line: string) =>
    expectActivityLogProof("github.release-by-tag.body-free", line),
  "github.release-assets": (line: string) =>
    expectActivityLogProof("github.release-assets.body-free", line),
  "github.release-notes": (line: string) =>
    expectActivityLogProof("github.release-notes.body-free", line),
  "github.comment-issue": (line: string) =>
    expectActivityLogProof("github.comment-issue.body-free", line),
  "github.commits": (line: string) => expectActivityLogProof("github.commits.body-free", line),
  "github.create-branch": (line: string) =>
    expectActivityLogProof("github.create-branch.body-free", line),
  "github.create-issue": (line: string) =>
    expectActivityLogProof("github.create-issue.body-free", line),
  "github.create-pull-request": (line: string) =>
    expectActivityLogProof("github.create-pull-request.body-free", line),
  "github.delete-branch": (line: string) =>
    expectActivityLogProof("github.delete-branch.body-free", line),
  "github.issue": (line: string) => expectActivityLogProof("github.issue.body-free", line),
  "github.mark-ready": (line: string) =>
    expectActivityLogProof("github.mark-ready.body-free", line),
  "github.merge-pull-request": (line: string) =>
    expectActivityLogProof("github.merge-pull-request.body-free", line),
  "github.remove-reviewers": (line: string) =>
    expectActivityLogProof("github.remove-reviewers.body-free", line),
  "github.reopen-thread": (line: string) =>
    expectActivityLogProof("github.reopen-thread.body-free", line),
  "github.request-reviewers": (line: string) =>
    expectActivityLogProof("github.request-reviewers.body-free", line),
  "github.rerun-failed-jobs": (line: string) =>
    expectActivityLogProof("github.rerun-failed-jobs.body-free", line),
  "github.resolve-thread": (line: string) =>
    expectActivityLogProof("github.resolve-thread.body-free", line),
  "github.search-code": (line: string) =>
    expectActivityLogProof("github.search-code.body-free", line),
  "github.search-issues": (line: string) =>
    expectActivityLogProof("github.search-issues.body-free", line),
  "github.search-pulls": (line: string) =>
    expectActivityLogProof("github.search-pulls.body-free", line),
  "github.update-issue": (line: string) =>
    expectActivityLogProof("github.update-issue.body-free", line),
  "github.update-pull-request": (line: string) =>
    expectActivityLogProof("github.update-pull-request.body-free", line),
} as const;
const context = {
  correlationId: "synthetic-github-op",
  invocationId: "synthetic-github-op",
  signal: new AbortController().signal,
  beforeEffect: (): boolean => true,
};
it.each(Object.entries(PROOFS))(
  "persists one body-free failure for %s",
  async (operation, prove): Promise<void> => {
    const emitted: object[] = [];
    const log = {
      write: (event: object): void => {
        emitted.push(event);
      },
    };
    const request = vi.fn();
    const everydayWrite = vi.fn();
    const provider = createGitHubReadProvider({
      binding: () => ({
        accountId: 7,
        endpoints: {
          deployment: "github-com",
          webUrl: "https://github.com",
          restUrl: "https://api.github.com",
          graphqlUrl: "https://api.github.com/graphql",
        },
        scope: createGitHubRepositoryScope(
          [{ id: 17, owner: "fixture", name: "repository" }],
          17,
          1,
        ),
      }),
      maxTextBytes: () => 4096,
      request,
      everydayWrite,
      activity: {
        recordWrite: (id, tool, outcome, reason): void => {
          recordEverydayGitHubWrite(log, id, tool, outcome, reason);
        },
        recordRead: (id, tool, result) => {
          if (isEverydayGitHubRead(tool)) recordEverydayGitHubRead(log, id, tool, result);
        },
      },
    });
    const reader = provider.tools().find(({ name }) => name === operation);
    const writer = createGitHubChatProvider(provider)
      .tools()
      .find(({ name }) => name === "github.write");
    const tool = reader ?? writer;
    if (!tool) throw new Error("Missing registered GitHub operation");
    await tool.execute(
      { ...(reader ? {} : { operation }), invalid: "sensitive synthetic payload" },
      context,
    );
    expect(request).not.toHaveBeenCalled();
    expect(everydayWrite).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(1);
    const event = emitted[0];
    if (!event) throw new Error("Missing operation event");
    const line = formatActivityLogProofLine(event);
    expect(prove(line)).toMatchObject({
      op: operation,
      correlationId: context.correlationId,
      outcome: "refused",
      reason: "invalid-arguments",
      errorKind: "invalid-request",
    });
    expect(line).not.toContain("sensitive synthetic payload");
  },
);

it("marks a write refused for another GitHub with a closed marker and no host", () => {
  const write = vi.fn<(event: object) => void>();
  recordEverydayGitHubWrite(
    { write },
    context.correlationId,
    "github.rerun-failed-jobs",
    "refused",
    "repository-outside-scope",
    true,
  );
  const event = write.mock.calls[0]?.[0];
  if (!event) throw new Error("Missing GitHub mutation event");
  const line = formatActivityLogProofLine(event);
  expect(JSON.parse(line)).toMatchObject({
    op: "github.rerun-failed-jobs",
    correlationId: context.correlationId,
    outcome: "refused",
    reason: "repository-outside-scope",
    otherGitHub: true,
  });
  expect(line).not.toMatch(/ghe\.com|github\.com/u);
});

it("marks an uncertain mutation as unknown using closed evidence", () => {
  const write = vi.fn<(event: object) => void>();
  recordEverydayGitHubWrite(
    { write },
    context.correlationId,
    "github.create-issue",
    "uncertain",
    "outcome-unknown",
  );
  const event = write.mock.calls[0]?.[0];
  if (!event) throw new Error("Missing GitHub mutation event");
  expect(JSON.parse(formatActivityLogProofLine(event))).toMatchObject({
    op: "github.create-issue",
    outcome: "uncertain",
    completeness: "unknown",
    errorKind: "unknown",
  });
});

it("persists the mismatch count without file or repository identities", () => {
  const write = vi.fn<(event: object) => void>();
  recordEverydayGitHubRead({ write }, context.correlationId, "github.search-code", {
    outcome: "refused",
    reason: "repository-unavailable",
    scopeMismatchCount: 2,
    hiddenContentCount: 0,
    trimmed: false,
  });
  const event = write.mock.calls[0]?.[0];
  if (!event) throw new Error("Missing GitHub search event");
  expect(JSON.parse(formatActivityLogProofLine(event))).toMatchObject({
    op: "github.search-code",
    outcome: "refused",
    scopeMismatchCount: 2,
  });
});

it.each([
  "confirmation-declined",
  "confirmation-declined-earlier",
  "page-limit",
  "removal-preview-sensitive",
  "merge-blocked",
  "run-in-progress",
  "run-not-current",
  "approval-expired",
  "repository-outside-scope",
  "turn-capacity",
])("keeps %s in the support timeline as an ordinary decision", (reason) => {
  const write = vi.fn<(event: object) => void>();
  recordEverydayGitHubWrite(
    { write },
    context.correlationId,
    "github.merge-pull-request",
    "refused",
    reason,
  );
  const event = write.mock.calls[0]?.[0];
  if (!event) throw new Error("Missing GitHub decision");
  const line = formatActivityLogProofLine(event);
  expect(JSON.parse(line)).toMatchObject({ level: "info", reason, outcome: "refused" });
  expect(JSON.parse(line)).not.toHaveProperty("errorKind");
  const result = analyzeLogText(line);
  expect(result.timelines[0]?.errorKinds).toEqual([]);
});
it.each([
  ["unreachable", "unavailable"],
  ["tls-untrusted", "unsafe-target"],
  ["invalid-or-expired-token", "permission-denied"],
  ["repository-unavailable", "unavailable"],
  ["github-target-not-found", "unavailable"],
  ["unexpected-provider-text", "internal"],
])("classifies the technical failure %s without propagating provider text", (reason, kind) => {
  const write = vi.fn<(event: object) => void>();
  recordEverydayGitHubWrite(
    { write },
    context.correlationId,
    "github.create-issue",
    "refused",
    reason,
  );
  const event = write.mock.calls[0]?.[0];
  if (!event) throw new Error("Missing GitHub failure");
  const line = formatActivityLogProofLine(event);
  expect(JSON.parse(line)).toMatchObject({ level: "warn", errorKind: kind });
  expect(line).not.toContain("unexpected-provider-text");
});
it("preserves successful outcomes and their closed projection facts", () => {
  const write = vi.fn<(event: object) => void>();
  recordEverydayGitHubWrite({ write }, context.correlationId, "github.create-issue", "completed");
  recordEverydayGitHubRead({ write }, context.correlationId, "github.search-code", {
    outcome: "completed",
    hiddenContentCount: 2,
    trimmed: true,
  });
  const persisted = write.mock.calls.map(
    ([event]) => JSON.parse(formatActivityLogProofLine(event)) as Record<string, unknown>,
  );
  expect(persisted).toMatchObject([
    { level: "info", outcome: "completed" },
    { level: "info", outcome: "completed", hiddenContentCount: 2, trimmed: true },
  ]);
  expect(persisted.every((row) => row.errorKind === undefined)).toBe(true);
});

it("persists body-free counts of a review audit, completed and refused", () => {
  const emitted: object[] = [];
  const log = {
    write: (event: object): void => {
      emitted.push(event);
    },
  };
  const counts = { pulls: 3, reviews: 5, follows: 2, lacks: 1, none: 2, templates: 4 };
  recordGitHubReviewAudit(log, "audit-correlation", {
    outcome: "completed",
    truncated: false,
    ...counts,
  });
  recordGitHubReviewAudit(log, "audit-correlation", {
    outcome: "refused",
    reason: "repository-outside-scope",
    truncated: false,
    pulls: 0,
    reviews: 0,
    follows: 0,
    lacks: 0,
    none: 0,
    templates: 0,
  });
  const window = {
    windowed: true as const,
    merged: 3,
    approved: 1,
    changesRequested: 1,
    noApproval: 1,
    unverified: 0,
    reviewers: 2,
    reviewsIncomplete: 1,
    reviewerUnknown: 1,
    outsideDecisions: 1,
    complete: false,
  };
  recordGitHubReviewAudit(log, "audit-correlation", {
    outcome: "completed",
    truncated: true,
    ...counts,
    ...window,
  });
  const [done, refused, windowed] = emitted.map((event) =>
    expectActivityLogProof("github.review-audit.body-free", formatActivityLogProofLine(event)),
  );
  expect(done).toMatchObject({
    op: "github.review-audit",
    correlationId: "audit-correlation",
    outcome: "completed",
    ...counts,
    truncated: false,
  });
  expect(refused).toMatchObject({
    outcome: "refused",
    reason: "repository-outside-scope",
    pulls: 0,
  });
  // A windowed audit logs its counts so far and never a login or a pull request number.
  expect(windowed).toMatchObject({ ...window, ...counts, truncated: true });
  expect(JSON.stringify(windowed)).not.toMatch(/login|number/u);
});
