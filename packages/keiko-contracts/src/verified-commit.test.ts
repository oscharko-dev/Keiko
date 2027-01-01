import { validateCodingWorkbenchRuntimeApprovalReviewChannelPayload } from "./coding-workbench-runtime-approval-review.js";
import { describe, expect, it } from "vitest";
import { isVerifiedCommitResult, type VerifiedCommitResult } from "./verified-commit.js";
import { GIT_COMMIT_MESSAGE_VIOLATION_CODES } from "./git-commit-policy.js";
import {
  GIT_CHANGE_SNAPSHOT_DEFAULT_LIMITS,
  GIT_CHANGE_SNAPSHOT_SCHEMA_VERSION,
  summarizeGitChangeSnapshotCompleteness,
  validateGitChangeSnapshotResult,
  type GitChangeSnapshot,
  type GitChangeSnapshotEntry,
} from "./git-change-snapshot.js";

const receipt: VerifiedCommitResult = {
  schemaVersion: "1",
  proposalId: "commit-1",
  runId: "run-1",
  envelopeDigest: "a".repeat(64),
  runtimeAuthorityDigest: "b".repeat(64),
  workspaceDigest: "c".repeat(64),
  repositoryDigest: "d".repeat(64),
  baseSha: "1".repeat(40),
  parentSha: "2".repeat(40),
  stagedTreeDigest: "e".repeat(64),
  verificationEvidenceId: "verification-1",
  messageDigest: "f".repeat(64),
  status: "approval-required",
  reason: "approval-required",
  recordedAt: "2026-09-04T10:00:00.000Z",
};

describe("closed verified commit receipt", () => {
  it.each(["verification-running", "verification-unconfirmed", "verification-unreadable"])(
    "allows %s only on a blocked attempt",
    (reason) => {
      expect(isVerifiedCommitResult({ ...receipt, status: "blocked", reason })).toBe(true);
      expect(isVerifiedCommitResult({ ...receipt, status: "failed", reason })).toBe(false);
    },
  );
  it("accepts exact body-free receipts and binds successful results to the approved tree", () => {
    expect(isVerifiedCommitResult(receipt)).toBe(true);
    const success = {
      ...receipt,
      status: "succeeded",
      reason: "completed",
      headSha: "3".repeat(40),
      committedTreeDigest: receipt.stagedTreeDigest,
    };
    expect(isVerifiedCommitResult(success)).toBe(true);
    expect(isVerifiedCommitResult({ ...success, committedTreeDigest: "0".repeat(64) })).toBe(false);
  });
  it.each([
    "approvalToken",
    "approval",
    "command",
    "args",
    "env",
    "path",
    "message",
    "output",
    "diff",
    "secret",
  ])("rejects the hostile %s field even when nested", (field) => {
    expect(isVerifiedCommitResult({ ...receipt, [field]: { body: "private fixture" } })).toBe(
      false,
    );
    expect(
      isVerifiedCommitResult({ ...receipt, messageDigest: { [field]: "private fixture" } }),
    ).toBe(false);
  });
  it.each([
    { status: "failed", reason: "approval-required" },
    { status: "blocked", reason: "completed" },
    { status: "drift", reason: "execution-uncertain" },
    { status: "recovery-required", reason: "message-policy" },
    { status: "verification-failed", reason: "candidate-drift" },
    { recordedAt: "2026-02-30T10:00:00.000Z" },
    { headSha: "3".repeat(40) },
    { issueBindingDigest: "https://private.invalid" },
    { parentSha: "HEAD" },
  ])("rejects a contradictory or malformed receipt %j", (change) => {
    expect(isVerifiedCommitResult({ ...receipt, ...change })).toBe(false);
  });
  it("takes the package of a red check only beside that check, in a bounded name", () => {
    const held = {
      ...receipt,
      status: "verification-failed",
      reason: "earlier-check-failed",
      failedChecks: ["test"],
    };
    const named = (failedCheckPackages: unknown): boolean =>
      isVerifiedCommitResult({ ...held, failedCheckPackages });
    expect(named([{ kind: "test", packageDir: "packages/web" }])).toBe(true);
    expect(named([{ kind: "test", packageDir: "a".repeat(120) }])).toBe(true);
    for (const wrong of [
      [],
      [{ kind: "lint", packageDir: "." }],
      [{ kind: "test", packageDir: "" }],
      [{ kind: "test", packageDir: "a\nb" }],
      [{ kind: "test", packageDir: "a\u2028b" }],
      [{ kind: "test", packageDir: "a\u2029b" }],
      [{ kind: "test", packageDir: "a".repeat(121) }],
      [{ kind: "test", packageDir: ".", extra: 1 }],
    ])
      expect(named(wrong)).toBe(false);
    expect(
      isVerifiedCommitResult({
        ...receipt,
        failedCheckPackages: [{ kind: "test", packageDir: "." }],
      }),
    ).toBe(false);
  });

  it("names the red checks on the one reason that holds a commit on them, and only there", () => {
    const held = {
      ...receipt,
      status: "verification-failed",
      reason: "earlier-check-failed",
      failedChecks: ["test"],
    };
    expect(isVerifiedCommitResult(held)).toBe(true);
    for (const failedChecks of [undefined, [], ["test", "test"], ["invented"]])
      expect(isVerifiedCommitResult({ ...held, failedChecks })).toBe(false);
    expect(isVerifiedCommitResult({ ...held, reason: "verification-failed" })).toBe(false);
    expect(isVerifiedCommitResult({ ...held, status: "blocked" })).toBe(false);
  });
});

describe("message-policy violation codes on a blocked receipt (#3390)", () => {
  const blocked = {
    ...receipt,
    status: "blocked",
    reason: "message-policy",
    violations: ["missing-conventional-prefix", "subject-too-long"],
  };
  it("accepts a closed, non-empty violation-code list", () => {
    expect(isVerifiedCommitResult(blocked)).toBe(true);
    expect(
      isVerifiedCommitResult({
        ...receipt,
        status: "blocked",
        reason: "message-policy",
        violations: ["empty-subject"],
      }),
    ).toBe(true);
  });
  it.each([
    { violations: [] }, // never zero: even "empty-subject" alone short-circuits to one code
    {
      violations: Array.from(
        { length: GIT_COMMIT_MESSAGE_VIOLATION_CODES.length + 1 },
        () => "missing-conventional-prefix",
      ),
    }, // exceeds the closed vocabulary size, whatever it is
    { violations: ["not-a-real-code"] },
    { violations: ["empty-subject", "not-a-real-code"] },
  ])("rejects a malformed violation list $violations", ({ violations }) => {
    expect(isVerifiedCommitResult({ ...blocked, violations })).toBe(false);
  });
  it("rejects violations on any reason other than message-policy", () => {
    expect(isVerifiedCommitResult({ ...receipt, violations: ["empty-subject"] })).toBe(false);
    expect(
      isVerifiedCommitResult({
        ...receipt,
        status: "blocked",
        reason: "issue-directive",
        violations: ["empty-subject"],
      }),
    ).toBe(false);
  });
  it("still accepts a message-policy block without violations (boolean-only messageAllowed)", () => {
    expect(
      isVerifiedCommitResult({ ...receipt, status: "blocked", reason: "message-policy" }),
    ).toBe(true);
  });
});

describe("transient verified commit review", () => {
  const review = {
    session: "active",
    pending: {
      requestId: receipt.proposalId,
      paths: ["code.ts"],
      pathsTruncated: false,
      fileCount: 1,
      addedLines: 1,
      deletedLines: 1,
      verifiedCommit: { result: receipt, message: "feat: reviewed candidate" },
    },
  };
  it("accepts the exact pending review and rejects a mismatched proposal", () => {
    expect(validateCodingWorkbenchRuntimeApprovalReviewChannelPayload(review).ok).toBe(true);
    expect(
      validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({
        ...review,
        pending: { ...review.pending, requestId: "other-proposal" },
      }).ok,
    ).toBe(false);
  });
  it.each(["", " ", "x".repeat(8193), "feat: bad\0message", "feat: bad\u202Emessage"])(
    "rejects unsafe or incomplete reviewed message %j",
    (message) => {
      expect(
        validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({
          ...review,
          pending: {
            ...review.pending,
            verifiedCommit: { ...review.pending.verifiedCommit, message },
          },
        }).ok,
      ).toBe(false);
    },
  );
  it.each([
    "src/größe.js",
    "dir with spaces/项目 alpha/f (1) & g.js",
    'dir/say "hi".js',
    "dir/with\ttab.js",
    "dir/line\nbreak.js",
    "dir/back\\slash.js",
    "dir/time 10:30.js",
    "~$report.docx",
    "docs/~$report.docx",
    "C:notes",
  ])("accepts the repository-spelled path %j", (path) => {
    expect(
      validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({
        ...review,
        pending: { ...review.pending, paths: [path] },
      }).ok,
    ).toBe(true);
  });
  it.each([
    "/etc/passwd",
    "../outside.js",
    "dir/../../outside.js",
    "dir\\..\\outside.js",
    "\\\\server\\share\\f.js",
    "\\\\?\\C:\\f.js",
    "..\\outside.js",
    "~/secrets.env",
    "~",
    "C:/Windows/system32",
    "C:\\Windows",
    "/abs",
    "a\0b",
    "dir//f.js",
    "./f.js",
    "dir/f\0.js",
    "dir/visible\u202Espoof.js",
    "dir/visible\u200Bspoof.js",
    "",
  ])("still rejects the escaping repository path %j", (path) => {
    expect(
      validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({
        ...review,
        pending: { ...review.pending, paths: [path] },
      }).ok,
    ).toBe(false);
  });
  it("keeps approval tokens out of both nested receipts and the transient review", () => {
    for (const verifiedCommit of [
      { ...review.pending.verifiedCommit, approvalToken: "private fixture" },
      {
        ...review.pending.verifiedCommit,
        result: { ...receipt, output: { secret: "private fixture" } },
      },
    ]) {
      expect(
        validateCodingWorkbenchRuntimeApprovalReviewChannelPayload({
          ...review,
          pending: { ...review.pending, verifiedCommit },
        }).ok,
      ).toBe(false);
    }
  });
});

// #3386 AC11: the interactive runtime diff (this file's VerifiedCommitResult) and #3397's
// immutable merge-base-to-head PR snapshot (GitChangeSnapshot) are two distinct contracts with
// disjoint closed-key validators — this proves neither is ever accepted where the other belongs.
// The snapshot fixture below derives its `completeness` field from the snapshot module's own
// production builder (`summarizeGitChangeSnapshotCompleteness`) rather than hand-copying the
// count/kind bookkeeping it owns; the snapshot validator does not itself recompute a digest (any
// 64-hex value is accepted, per that module's own test fixtures), so `snapshotDigest`/`evidenceId`
// need only be digest-shaped, not cryptographically derived.
describe("#3386 AC11 — a PR snapshot never satisfies a commit-review validator or vice versa", () => {
  const snapshotEntry: GitChangeSnapshotEntry = {
    kind: "modify",
    evidenceId: "9".repeat(64),
    pathDigest: "8".repeat(64),
    oldMode: "100644",
    newMode: "100644",
    oldObjectId: "1".repeat(40),
    newObjectId: "2".repeat(40),
    additions: 1,
    deletions: 1,
    omittedHunks: 0,
    truncated: false,
    hunks: [
      {
        hunkDigest: "7".repeat(64),
        oldStart: 1,
        oldCount: 2,
        newStart: 1,
        newCount: 2,
        additions: 1,
        deletions: 1,
      },
    ],
  };
  const gitChangeSnapshot: GitChangeSnapshot = {
    schemaVersion: GIT_CHANGE_SNAPSHOT_SCHEMA_VERSION,
    repositoryId: "repo-test",
    baseRef: "main",
    baseSha: "3".repeat(40),
    headRef: "issue/test",
    headSha: "4".repeat(40),
    mergeBaseSha: "3".repeat(40),
    capturedAt: "2026-09-04T10:00:00.000Z",
    expiresAt: "2026-09-04T10:15:00.000Z",
    outcome: "complete",
    limits: GIT_CHANGE_SNAPSHOT_DEFAULT_LIMITS,
    completeness: summarizeGitChangeSnapshotCompleteness({
      entries: [snapshotEntry],
      totalFiles: 1,
      bytes: 128,
    }),
    entries: [snapshotEntry],
    localDivergence: { stagedCount: 0, unstagedCount: 0, untrackedCount: 0, conflictedCount: 0 },
    snapshotDigest: "6".repeat(64),
  };

  it("is itself a well-formed GitChangeSnapshot (the fixture's own precondition)", () => {
    expect(validateGitChangeSnapshotResult(gitChangeSnapshot)).toMatchObject({ ok: true });
  });

  it("rejects a well-formed GitChangeSnapshot as a VerifiedCommitResult", () => {
    expect(isVerifiedCommitResult(gitChangeSnapshot)).toBe(false);
  });

  it("rejects a well-formed VerifiedCommitResult as a GitChangeSnapshotResult", () => {
    expect(validateGitChangeSnapshotResult(receipt)).toMatchObject({ ok: false });
  });
});
