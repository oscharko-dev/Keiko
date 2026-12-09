import { describe, expect, it } from "vitest";
import { validateChatToolWriteApprovalView } from "./chat-tool-authority.js";
import {
  GITHUB_EVERYDAY_WRITE_OPERATIONS,
  GITHUB_REVIEW_BODY_MAX,
  GITHUB_REVIEW_EVENTS,
  GITHUB_REVIEW_INLINE_MAX,
  GITHUB_RELEASE_ASSETS_PREVIEW_MAX,
  GITHUB_RELEASE_NOTES_PREVIEW_MAX,
  gitHubReleaseAssetsPreview,
  gitHubReleaseNotesPreview,
  isGitHubMutationConfirmation,
  isGitHubReviewBody,
  isGitHubReviewConfirmation,
  isGitHubReviewPublicationChoice,
  type GitHubReviewConfirmation,
  type GitHubReviewInlineComment,
  type GitHubReviewReplyTarget,
} from "./github-connectors.js";

const DIGEST = "b".repeat(64);
const INLINE = {
  path: "src/app/[id]/page.tsx",
  line: 12,
  side: "RIGHT",
  body: "Please describe the new route.",
} as const satisfies GitHubReviewInlineComment;
const REVIEW = {
  repository: "fixture/project",
  repositoryId: 123,
  number: 7,
  head: "a".repeat(40),
  event: "COMMENT",
  body: "The route is ready for review.",
  comments: [],
  digest: DIGEST,
} as const satisfies GitHubReviewConfirmation;
const REPLY = {
  id: 33,
  author: "fixture-reviewer",
  path: INLINE.path,
  line: null,
  excerpt: "Please check this path.",
} as const satisfies GitHubReviewReplyTarget;

const RELEASE_SHOWN = {
  id: 501,
  tag: "v1.2.0",
  target: "main",
  commit: "a".repeat(40),
  tagExists: false,
  title: "Release 1.2.0",
  prerelease: false,
  body: "Notes",
  bodyTruncated: false,
  assets: [{ name: "keiko-1.2.0.tgz", size: 1_048_576 }],
  assetCount: 1,
  becomesLatest: true,
};

describe("the GitHub review confirmation shown before publication", () => {
  it.each(GITHUB_REVIEW_EVENTS)("accepts %s with a base and either side of the diff", (event) => {
    expect(
      isGitHubReviewConfirmation({
        ...REVIEW,
        event,
        base: { sha: "c".repeat(40), ref: "dev" },
        comments: [INLINE, { ...INLINE, side: "LEFT" }],
      }),
    ).toBe(true);
  });

  it("accepts a multi-line comment, also across the two sides of the diff", () => {
    const range = { ...INLINE, startLine: 3, startSide: "RIGHT" } as const;
    expect(isGitHubReviewConfirmation({ ...REVIEW, comments: [range] })).toBe(true);
    const across = { ...INLINE, side: "RIGHT", line: 4, startLine: 9, startSide: "LEFT" } as const;
    expect(isGitHubReviewConfirmation({ ...REVIEW, comments: [across, INLINE] })).toBe(true);
  });

  it("accepts a legacy review and both forms of a native reply preview", () => {
    expect(isGitHubReviewConfirmation(REVIEW)).toBe(true);
    expect(isGitHubReviewConfirmation({ ...REVIEW, replyTo: REPLY })).toBe(true);
    const clipped = { ...REPLY, line: 12, excerptTruncated: true, bodyDigest: DIGEST };
    expect(isGitHubReviewConfirmation({ ...REVIEW, replyTo: clipped })).toBe(true);
  });

  it.each([
    ["an extra field", { privateField: true }],
    ["a numeric repository", { repository: 123 }],
    ["an invalid repository slug", { repository: "fixture/project/main" }],
    ["a fractional repository ID", { repositoryId: 12.5 }],
    ["a zero pull request number", { number: 0 }],
    ["a string pull request number", { number: "7" }],
    ["a numeric head", { head: 12 }],
    ["an abbreviated head", { head: "ab12" }],
    ["an invalid verdict", { event: "DISMISS" }],
    ["a non-record base", { base: "dev" }],
    ["a base with an extra field", { base: { sha: REVIEW.head, ref: "dev", extra: true } }],
    ["a numeric base revision", { base: { sha: 123, ref: "dev" } }],
    ["an abbreviated base revision", { base: { sha: "abc", ref: "dev" } }],
    ["an empty base ref", { base: { sha: REVIEW.head, ref: "" } }],
    ["a missing body", { body: undefined }],
    ["a numeric digest", { digest: 123 }],
    ["a malformed digest", { digest: "short" }],
    ["a non-array comment list", { comments: {} }],
    [
      "too many inline comments",
      { comments: Array.from({ length: GITHUB_REVIEW_INLINE_MAX + 1 }, () => INLINE) },
    ],
  ] as const)("rejects %s in the confirmation", (_label, patch) => {
    expect(isGitHubReviewConfirmation({ ...REVIEW, ...patch })).toBe(false);
  });

  it.each([
    ["a non-record comment", "line 12"],
    ["an extra field", { ...INLINE, unexpected: true }],
    ["a blank path", { ...INLINE, path: "" }],
    ["a fractional line", { ...INLINE, line: 1.5 }],
    ["an unknown side", { ...INLINE, side: "CENTRE" }],
    ["an empty comment", { ...INLINE, body: "" }],
    ["a start line without its side", { ...INLINE, startLine: 3 }],
    ["a start side without its line", { ...INLINE, startSide: "RIGHT" }],
    ["a start line that is not before the end", { ...INLINE, startLine: 12, startSide: "RIGHT" }],
    ["a start line after the end", { ...INLINE, startLine: 13, startSide: "RIGHT" }],
    ["a fractional start line", { ...INLINE, startLine: 1.5, startSide: "RIGHT" }],
    ["a zero start line", { ...INLINE, startLine: 0, startSide: "RIGHT" }],
    ["an unknown start side", { ...INLINE, startLine: 3, startSide: "CENTRE" }],
    ["a start line that is explicitly undefined", { ...INLINE, startLine: undefined }],
    ["a range with an extra field", { ...INLINE, startLine: 3, startSide: "RIGHT", extra: 1 }],
  ] as const)("rejects an inline review that contains %s", (_label, comment) => {
    expect(isGitHubReviewConfirmation({ ...REVIEW, comments: [comment] })).toBe(false);
  });

  it.each([
    ["a non-record reply target", 33],
    ["an extra field", { ...REPLY, extra: true }],
    ["a false truncation marker", { ...REPLY, excerptTruncated: false }],
    ["a numeric body digest", { ...REPLY, bodyDigest: 1 }],
    ["a malformed body digest", { ...REPLY, bodyDigest: "short" }],
    ["a non-text excerpt", { ...REPLY, excerpt: 112 }],
    ["an oversized excerpt", { ...REPLY, excerpt: "a".repeat(641) }],
    ["a zero native comment ID", { ...REPLY, id: 0 }],
    ["an empty author", { ...REPLY, author: "" }],
    ["an invalid path", { ...REPLY, path: 12 }],
    ["a zero anchor line", { ...REPLY, line: 0 }],
  ] as const)("rejects a reply confirmation that contains %s", (_label, replyTo) => {
    expect(isGitHubReviewConfirmation({ ...REVIEW, replyTo })).toBe(false);
  });

  it("accepts reply context only for a comment and rejects non-object confirmations", () => {
    expect(isGitHubReviewConfirmation({ ...REVIEW, event: "APPROVE", replyTo: REPLY })).toBe(false);
    expect(isGitHubReviewConfirmation(null)).toBe(false);
    expect(isGitHubReviewConfirmation([REVIEW])).toBe(false);
  });
});

it("applies the review body limit to Unicode code points", () => {
  expect(isGitHubReviewBody("x".repeat(GITHUB_REVIEW_BODY_MAX))).toBe(true);
  expect(isGitHubReviewBody("🙂".repeat(GITHUB_REVIEW_BODY_MAX))).toBe(true);
  expect(isGitHubReviewBody("🙂" + "x".repeat(GITHUB_REVIEW_BODY_MAX))).toBe(false);
  expect(isGitHubReviewBody("🙂".repeat(GITHUB_REVIEW_BODY_MAX + 1))).toBe(false);
  expect(isGitHubReviewBody("")).toBe(false);
  expect(isGitHubReviewBody(7)).toBe(false);
});

describe("the verdict chosen on a staged GitHub draft", () => {
  const choice = { draftId: "draft_7", digest: DIGEST, event: "APPROVE" };
  it("round-trips an exact draft, digest and verdict", () => {
    expect(isGitHubReviewPublicationChoice(choice)).toBe(true);
  });
  it.each([
    ["a null choice", null],
    ["an array", []],
    ["extra data", { ...choice, extra: true }],
    ["a numeric draft identifier", { ...choice, draftId: 7 }],
    ["a path as the draft identifier", { ...choice, draftId: "outside/path" }],
    ["a numeric digest", { ...choice, digest: 1 }],
    ["a malformed digest", { ...choice, digest: "z".repeat(64) }],
    ["an invalid verdict", { ...choice, event: "DISMISS" }],
  ] as const)("rejects %s as a publication choice", (_label, value) => {
    expect(isGitHubReviewPublicationChoice(value)).toBe(false);
  });
});

describe("GitHub write approval receipts in Chat", () => {
  const approval = {
    kind: "mcp-chat-write",
    approvalId: "approval-1",
    chatId: "chat-1",
    invocationId: "action-1",
    configurationDigest: DIGEST,
    actionDigest: DIGEST,
    requestedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_600_000,
    state: "pending",
  };

  it.each([
    ["github.submit-review", REVIEW],
    ["github.reply-to-review-comment", { ...REVIEW, replyTo: REPLY }],
  ] as const)("requires the exact confirmation on %s", (operation, githubReview) => {
    expect(validateChatToolWriteApprovalView({ ...approval, operation, githubReview }).ok).toBe(
      true,
    );
    expect(validateChatToolWriteApprovalView({ ...approval, operation }).ok).toBe(false);
  });

  const target = { repository: "fixture/project", repositoryId: 7 };
  const merge = {
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    baseRef: "dev",
    number: 9,
    strategy: "squash",
  };
  const RERUN = { workflow: "CI", event: "pull_request", attempt: 2, head: "a".repeat(40) };
  it.each([
    [{ ...RERUN }, true],
    [{ ...RERUN, workflow: "" }, false],
    [{ ...RERUN, workflow: "x".repeat(201) }, false],
    [{ ...RERUN, workflow: "line\nbreak" }, false],
    [{ ...RERUN, workflow: "CI\u202E" }, false],
    [{ ...RERUN, workflow: "C\u2066I\u2069" }, false],
    [{ ...RERUN, workflow: "C\u200BI" }, false],
    [{ ...RERUN, workflow: "C\u00ADI" }, false],
    [{ ...RERUN, event: "Push" }, false],
    [{ ...RERUN, attempt: 0 }, false],
    [{ ...RERUN, head: "abc" }, false],
    [{ ...RERUN, extra: 1 }, false],
    [undefined, false],
  ])("validates the re-run preview %j as %s", (rerun, valid) => {
    const githubMutation = {
      ...target,
      operation: "github.rerun-failed-jobs",
      ...(rerun === undefined ? {} : { rerun }),
    };
    const view = { ...approval, operation: "github.rerun-failed-jobs", githubMutation };
    expect(validateChatToolWriteApprovalView(view).ok).toBe(valid);
  });
  it.each(GITHUB_EVERYDAY_WRITE_OPERATIONS)("binds approval and preview to %s", (operation) => {
    const merging = operation === "github.merge-pull-request";
    const githubMutation = {
      ...target,
      operation,
      ...(merging ? { merge } : {}),
      ...(operation === "github.publish-release"
        ? { release: { ...RELEASE_SHOWN, id: 5, tag: "v1.0.0" } }
        : {}),
      ...(operation === "github.delete-branch"
        ? { branchDeletion: { headSha: "a".repeat(40), openPullCount: 0 } }
        : {}),
      ...(operation === "github.rerun-failed-jobs" ? { rerun: RERUN } : {}),
    };
    const view = { ...approval, operation, githubMutation };
    expect(validateChatToolWriteApprovalView(view).ok).toBe(true);
    expect(
      validateChatToolWriteApprovalView({ ...view, state: "revoked", revokedBeforeClaim: true }).ok,
    ).toBe(true);
    expect(validateChatToolWriteApprovalView({ ...view, revokedBeforeClaim: true }).ok).toBe(false);
    expect(validateChatToolWriteApprovalView({ ...approval, operation }).ok).toBe(false);
    expect(
      validateChatToolWriteApprovalView({ ...view, operation: "github.submit-review" }).ok,
    ).toBe(false);
    expect(validateChatToolWriteApprovalView({ ...view, operation: "github.write" }).ok).toBe(
      false,
    );
    const wrongOperation = merging ? "github.delete-branch" : "github.merge-pull-request";
    expect(validateChatToolWriteApprovalView({ ...view, operation: wrongOperation }).ok).toBe(
      false,
    );
    expect(
      validateChatToolWriteApprovalView({
        ...view,
        githubMutation: { ...target, operation, ...(merging ? {} : { merge }) },
      }).ok,
    ).toBe(false);
  });

  it.each([
    null,
    {},
    { headSha: merge.headSha, openPullCount: -1 },
    { headSha: merge.headSha, openPullCount: 0.1 },
    { headSha: merge.headSha, openPullCount: "1" },
    { headSha: merge.headSha, openPullCount: Number.MAX_SAFE_INTEGER + 1 },
    { headSha: "X".repeat(40), openPullCount: 0 },
    { headSha: merge.headSha, openPullCount: 0, privateIds: [] },
  ])("rejects a malformed public branch-deletion preview", (branchDeletion) => {
    expect(
      isGitHubMutationConfirmation({
        ...target,
        operation: "github.delete-branch",
        branchDeletion,
      }),
    ).toBe(false);
  });

  it("accepts a draft release preview that says its notes were generated, and nothing else", () => {
    const draft = { ...target, operation: "github.create-release" };
    expect(isGitHubMutationConfirmation(draft)).toBe(true);
    expect(isGitHubMutationConfirmation({ ...draft, notesGenerated: true })).toBe(true);
    expect(isGitHubMutationConfirmation({ ...draft, notesGenerated: false })).toBe(false);
    expect(isGitHubMutationConfirmation({ ...draft, notesGenerated: "yes" })).toBe(false);
    expect(isGitHubMutationConfirmation({ ...draft, notesGenerated: true, extra: 1 })).toBe(false);
  });

  it("rejects a missing native mutation preview", () => {
    expect(isGitHubMutationConfirmation(undefined)).toBe(false);
  });

  it("rejects the generic GitHub dispatcher and an unknown GitHub preview", () => {
    expect(validateChatToolWriteApprovalView({ ...approval, operation: "github.write" }).ok).toBe(
      false,
    );
    expect(
      validateChatToolWriteApprovalView({
        ...approval,
        operation: "github.unknown",
        githubMutation: { ...target, operation: "github.unknown" },
      }).ok,
    ).toBe(false);
  });

  it("admits a pre-claim withdrawal receipt only on a revoked GitHub action", () => {
    const view = { ...approval, operation: "github.submit-review", githubReview: REVIEW };
    const revoked = { ...view, state: "revoked", revokedBeforeClaim: true };
    expect(validateChatToolWriteApprovalView(revoked)).toEqual({ ok: true, value: revoked });
    expect(validateChatToolWriteApprovalView({ ...revoked, state: "claimed" }).ok).toBe(false);
    expect(validateChatToolWriteApprovalView({ ...revoked, revokedBeforeClaim: false }).ok).toBe(
      false,
    );
    expect(validateChatToolWriteApprovalView({ ...revoked, operation: "configured_tool" }).ok).toBe(
      false,
    );
  });
});

describe("GitHub connector approval targets", () => {
  const change = { repositoryId: 7, operation: "github.update-issue" };
  it.each([
    "a/.",
    "a/..",
    "a/repo.git",
    "a/name.GIT",
    "a/b/c",
    "bad owner/repo",
    "a/space here",
    "a/über",
    "a/" + "x".repeat(101),
    "x".repeat(64) + "/repo",
  ])("rejects %s on both review and mutation confirmations", (repository) => {
    expect(isGitHubReviewConfirmation({ ...REVIEW, repository })).toBe(false);
    expect(isGitHubMutationConfirmation({ ...change, repository })).toBe(false);
  });

  it.each(["enterprise_user/repo", "org/.github", "org/repo.ext"])(
    "preserves the valid connector target %s",
    (repository) => {
      expect(isGitHubReviewConfirmation({ ...REVIEW, repository })).toBe(true);
      expect(isGitHubMutationConfirmation({ ...change, repository })).toBe(true);
    },
  );

  const merge = {
    number: 7,
    baseRef: "dev",
    baseSha: DIGEST.slice(0, 40),
    headSha: "a".repeat(40),
    strategy: "merge-commit",
  };
  it.each([
    ["empty head", { headSha: "" }],
    ["short head", { headSha: "a".repeat(39) }],
    ["long head", { headSha: "a".repeat(41) }],
    ["uppercase head", { headSha: "A".repeat(40) }],
    ["uppercase base", { baseSha: "B".repeat(40) }],
    ["strategy", { strategy: "fast-forward" }],
    ["extra field", { extra: true }],
    ["empty ref", { baseRef: "" }],
    ["oversize ref", { baseRef: "x".repeat(1025) }],
    ["control", { baseRef: "de\nv" }],
    ["traversal", { baseRef: "../dev" }],
    ["option", { baseRef: "-dev" }],
    ["symbolic HEAD", { baseRef: "HEAD" }],
    ["full ref", { baseRef: "refs/heads/dev" }],
  ])("rejects an invalid merge %s", (_label, patch) => {
    expect(
      isGitHubMutationConfirmation({
        ...change,
        operation: "github.merge-pull-request",
        repository: "fixture/project",
        merge: { ...merge, ...patch },
      }),
    ).toBe(false);
  });

  it.each([-1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1, "7"])(
    "rejects repository ID %s",
    (repositoryId) => {
      expect(
        isGitHubMutationConfirmation({ ...change, repository: "fixture/project", repositoryId }),
      ).toBe(false);
    },
  );
});

describe("release confirmations", () => {
  const publish = {
    operation: "github.publish-release",
    repository: "owner/repo",
    repositoryId: 4,
    release: RELEASE_SHOWN,
  };

  it("admits a publication only with the exact draft it shows", () => {
    expect(isGitHubMutationConfirmation(publish)).toBe(true);
    const { release: _release, ...bare } = publish;
    expect(isGitHubMutationConfirmation(bare)).toBe(false);
    const { title: _title, ...untitled } = RELEASE_SHOWN;
    for (const release of [
      { ...RELEASE_SHOWN, id: 0 },
      { ...RELEASE_SHOWN, tag: "refs/x" },
      { ...RELEASE_SHOWN, commit: "main" },
      { ...RELEASE_SHOWN, tagExists: "no" },
      { ...RELEASE_SHOWN, prerelease: 1 },
      { ...RELEASE_SHOWN, body: "x".repeat(GITHUB_RELEASE_NOTES_PREVIEW_MAX + 1) },
      { ...RELEASE_SHOWN, bodyTruncated: undefined },
      { ...RELEASE_SHOWN, extra: true },
      untitled,
      { ...RELEASE_SHOWN, assetCount: 2 },
      { ...RELEASE_SHOWN, assetCount: -1, assets: [] },
      { ...RELEASE_SHOWN, assets: [{ name: "", size: 1 }] },
      { ...RELEASE_SHOWN, assets: [{ name: "a", size: -1 }] },
      { ...RELEASE_SHOWN, assets: [{ name: "a", size: 1, id: 9 }] },
      { ...RELEASE_SHOWN, assets: [{ name: "a".repeat(256), size: 1 }] },
      { ...RELEASE_SHOWN, becomesLatest: false },
      { ...RELEASE_SHOWN, prerelease: true },
    ])
      expect(isGitHubMutationConfirmation({ ...publish, release })).toBe(false);
    expect(
      isGitHubMutationConfirmation({
        ...publish,
        release: { ...RELEASE_SHOWN, title: "", body: "" },
      }),
    ).toBe(true);
  });

  it("names the files a publication makes downloadable and counts the ones it does not name", () => {
    expect(
      isGitHubMutationConfirmation({
        ...publish,
        release: { ...RELEASE_SHOWN, prerelease: true, becomesLatest: false },
      }),
    ).toBe(true);
    const none = gitHubReleaseAssetsPreview([]);
    expect(none).toEqual({ assets: [], assetCount: 0 });
    expect(
      isGitHubMutationConfirmation({ ...publish, release: { ...RELEASE_SHOWN, ...none } }),
    ).toBe(true);
    const files = Array.from({ length: GITHUB_RELEASE_ASSETS_PREVIEW_MAX + 3 }, (_, index) => ({
      id: index + 1,
      name: `file-${String(index)}.zip`,
      size: index,
      digest: null,
    }));
    const many = gitHubReleaseAssetsPreview(files);
    expect(many.assetCount).toBe(GITHUB_RELEASE_ASSETS_PREVIEW_MAX + 3);
    expect(many.assets).toEqual(
      files.slice(0, GITHUB_RELEASE_ASSETS_PREVIEW_MAX).map(({ name, size }) => ({ name, size })),
    );
    expect(
      isGitHubMutationConfirmation({ ...publish, release: { ...RELEASE_SHOWN, ...many } }),
    ).toBe(true);
    const overfull = { ...many, assets: [...many.assets, { name: "one-more.zip", size: 1 }] };
    expect(
      isGitHubMutationConfirmation({ ...publish, release: { ...RELEASE_SHOWN, ...overfull } }),
    ).toBe(false);
  });

  it("shows long notes cut at the bound, never inside a character", () => {
    const long = "x".repeat(GITHUB_RELEASE_NOTES_PREVIEW_MAX - 1) + "\u{1F600}" + "tail";
    const shown = gitHubReleaseNotesPreview(long);
    expect(shown.bodyTruncated).toBe(true);
    expect(shown.body).toBe("x".repeat(GITHUB_RELEASE_NOTES_PREVIEW_MAX - 1));
    const whole = "x".repeat(GITHUB_RELEASE_NOTES_PREVIEW_MAX - 2) + "\u{1F600}";
    expect(gitHubReleaseNotesPreview(whole + "tail")).toEqual({ body: whole, bodyTruncated: true });
    const exact = "y".repeat(GITHUB_RELEASE_NOTES_PREVIEW_MAX);
    expect(gitHubReleaseNotesPreview(exact)).toEqual({ body: exact, bodyTruncated: false });
    expect(gitHubReleaseNotesPreview(exact + "z")).toEqual({ body: exact, bodyTruncated: true });
  });

  it("admits no release preview on another operation", () => {
    expect(isGitHubMutationConfirmation({ ...publish, operation: "github.create-release" })).toBe(
      false,
    );
    const { release: _release, ...bare } = publish;
    expect(isGitHubMutationConfirmation({ ...bare, operation: "github.create-release" })).toBe(
      true,
    );
  });
});
