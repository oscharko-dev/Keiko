import { describe, expect, it } from "vitest";
import { mcpToolAction } from "./mcp-servers.js";

import {
  CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS,
  CODING_WORKBENCH_APPROVAL_REVIEW_PATH_MAX_CHARS,
  CODING_WORKBENCH_NATIVE_ACTION_REVIEW_MAX_RESOURCES,
  CODING_WORKBENCH_NATIVE_ACTION_REVIEW_RESOURCE_MAX_CHARS,
  unpairedCodingWorkbenchRuntimeApprovalReviewChannelPayload,
  validateCodingWorkbenchRuntimeApprovalReviewChannelPayload,
} from "./coding-workbench-runtime-approval-review.js";
import { GOVERNED_PATCH_MAX_BYTES } from "./patch-limits.js";

function activeReview(
  overrides: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    session: "active",
    pending: {
      requestId: "permission-42",
      paths: ["src/a.ts"],
      pathsTruncated: false,
      fileCount: 1,
      addedLines: 3,
      deletedLines: 1,
      ...overrides,
    },
  };
}

function errorsFor(value: unknown): readonly string[] {
  const validation = validateCodingWorkbenchRuntimeApprovalReviewChannelPayload(value);
  return validation.ok ? [] : validation.errors;
}

describe("coding workbench runtime approval review channel", () => {
  it("accepts an honest counts-unavailable marker and refuses a non-boolean one", () => {
    expect(errorsFor(activeReview({ countsUnavailable: true }))).toEqual([]);
    expect(errorsFor(activeReview({ countsUnavailable: "yes" }))).toContain(
      "pendingApprovalReview.countsUnavailable must be a boolean",
    );
  });

  it("accepts a bounded, workspace-relative review", () => {
    expect(validateCodingWorkbenchRuntimeApprovalReviewChannelPayload(activeReview()).ok).toBe(
      true,
    );
  });

  it("projects one constant content-free payload for an unpaired caller", () => {
    const payload = unpairedCodingWorkbenchRuntimeApprovalReviewChannelPayload();
    expect(payload).toEqual({ session: "unpaired" });
    expect(validateCodingWorkbenchRuntimeApprovalReviewChannelPayload(payload).ok).toBe(true);
  });

  it("rejects review state carried on an unpaired payload", () => {
    expect(errorsFor({ ...activeReview(), session: "unpaired" })).toContain(
      "approvalReviewChannelPayload.pending must be absent when the session is unpaired",
    );
  });

  it("rejects a non-object, an unknown key and an invalid session", () => {
    expect(errorsFor("nope")).toEqual(["approval review channel payload must be an object"]);
    expect(errorsFor({ session: "active", extra: 1 })).toContain(
      "approvalReviewChannelPayload.extra is not allowed",
    );
    expect(errorsFor({ session: "paired" })).toContain(
      "approvalReviewChannelPayload.session is invalid",
    );
  });

  it.each([
    ["absolute", "/etc/passwd"],
    ["parent escape", "../outside.ts"],
    ["embedded parent escape", "src/../../outside.ts"],
    ["home anchored", "~/secrets.env"],
    ["drive anchored", "C:/Windows/system32"],
    ["backslash", "src\\a.ts"],
    ["current directory segment", "./src/a.ts"],
    ["empty segment", "src//a.ts"],
    ["alternate data stream", "src/a.ts:stream"],
    ["bidi override", "src/visible\u202Espoof.ts"],
    ["zero-width character", "src/visible\u200Bspoof.ts"],
    ["empty", ""],
  ])("rejects a %s path", (_label, path) => {
    expect(errorsFor(activeReview({ paths: [path] }))).toContain(
      "pendingApprovalReview.paths[0] is not a contained relative path",
    );
  });

  it("rejects an empty, oversized, duplicated or over-long path list", () => {
    expect(errorsFor(activeReview({ paths: [] }))).toContain(
      "pendingApprovalReview.paths must be a non-empty array",
    );
    const tooMany = Array.from(
      { length: CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS + 1 },
      (_value, index) => `src/f${String(index)}.ts`,
    );
    expect(errorsFor(activeReview({ paths: tooMany, fileCount: tooMany.length }))).toContain(
      "pendingApprovalReview.paths exceeds the reviewable path cap",
    );
    expect(errorsFor(activeReview({ paths: ["src/a.ts", "src/a.ts"], fileCount: 2 }))).toContain(
      "pendingApprovalReview.paths must be unique",
    );
    const longPath = `src/${"a".repeat(CODING_WORKBENCH_APPROVAL_REVIEW_PATH_MAX_CHARS)}.ts`;
    expect(errorsFor(activeReview({ paths: [longPath] }))).toContain(
      "pendingApprovalReview.paths[0] is not a contained relative path",
    );
  });

  // U-28: the scope a Git stage asked for is optional (an edit changeset has none), bounded like the
  // path list and may be the workspace itself.
  it("accepts an optional requested scope and rejects an unbounded or escaping one", () => {
    expect(errorsFor(activeReview({}))).toEqual([]);
    expect(errorsFor(activeReview({ requested: ["src", "test"] }))).toEqual([]);
    expect(errorsFor(activeReview({ requested: ["."] }))).toEqual([]);
    const tooMany = Array.from(
      { length: CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS + 1 },
      (_value, index) => `dir${String(index)}`,
    );
    expect(errorsFor(activeReview({ requested: tooMany }))).toContain(
      "pendingApprovalReview.requested exceeds the request bound",
    );
    expect(errorsFor(activeReview({ requested: [] }))).toContain(
      "pendingApprovalReview.requested must be a non-empty array",
    );
    expect(errorsFor(activeReview({ requested: ["src", "src"] }))).toContain(
      "pendingApprovalReview.requested must be unique",
    );
    for (const entry of ["../out", "/abs", "a\\b", 3])
      expect(errorsFor(activeReview({ requested: [entry] }))).toContain(
        "pendingApprovalReview.requested[0] is not a contained path",
      );
  });

  it("rejects counts that are negative, fractional or unbounded", () => {
    expect(errorsFor(activeReview({ addedLines: -1 }))).toContain(
      "pendingApprovalReview.addedLines must be a bounded non-negative integer",
    );
    expect(errorsFor(activeReview({ deletedLines: 1.5 }))).toContain(
      "pendingApprovalReview.deletedLines must be a bounded non-negative integer",
    );
    expect(errorsFor(activeReview({ fileCount: Number.MAX_SAFE_INTEGER }))).toContain(
      "pendingApprovalReview.fileCount must be a bounded non-negative integer",
    );
  });

  it("refuses a file count that misstates the blast radius of the carried list", () => {
    expect(errorsFor(activeReview({ fileCount: 9 }))).toContain(
      "pendingApprovalReview.fileCount must match the carried path list",
    );
    expect(
      validateCodingWorkbenchRuntimeApprovalReviewChannelPayload(
        activeReview({ fileCount: 9, pathsTruncated: true }),
      ).ok,
    ).toBe(true);
    expect(errorsFor(activeReview({ fileCount: 0, pathsTruncated: true }))).toContain(
      "pendingApprovalReview.fileCount must match the carried path list",
    );
  });

  it("rejects a missing key, an extra key and a non-boolean truncation flag", () => {
    expect(errorsFor(activeReview({ pathsTruncated: "no" }))).toContain(
      "pendingApprovalReview.pathsTruncated must be a boolean",
    );
    expect(errorsFor(activeReview({ patch: "diff --git a b" }))).toContain(
      "pendingApprovalReview.patch is not allowed",
    );
    expect(errorsFor({ session: "active", pending: { paths: ["src/a.ts"] } })).toContain(
      "pendingApprovalReview.requestId must be a bounded safe identifier",
    );
  });
});

describe("native action review (#3897)", () => {
  it("accepts a native action with or without contained paths", () => {
    expect(
      errorsFor({
        session: "active",
        pending: {
          requestId: "permission-1",
          nativeAction: { permission: "shell", resources: ["npm test"] },
          paths: [],
          pathsTruncated: false,
          fileCount: 0,
          addedLines: 0,
          deletedLines: 0,
        },
      }),
    ).toEqual([]);
    expect(
      errorsFor({
        session: "active",
        pending: {
          requestId: "permission-2",
          nativeAction: { permission: "edit", resources: ["src/a.ts"] },
          paths: ["src/a.ts"],
          pathsTruncated: false,
          fileCount: 1,
          addedLines: 0,
          deletedLines: 0,
        },
      }),
    ).toEqual([]);
  });

  it("rejects an unbounded, malformed or authority-bearing native action", () => {
    const base = {
      requestId: "permission-1",
      paths: [],
      pathsTruncated: false,
      fileCount: 0,
      addedLines: 0,
      deletedLines: 0,
    };
    for (const nativeAction of [
      "shell",
      { permission: "shell" },
      { permission: "shell", resources: ["x"], extra: 1 },
      { permission: "not a permission", resources: [] },
      { permission: "shell", resources: Array.from({ length: 65 }, () => "x") },
      { permission: "shell", resources: ["x".repeat(2049)] },
      { permission: "shell", resources: [1] },
    ]) {
      expect(errorsFor({ session: "active", pending: { ...base, nativeAction } })).not.toEqual([]);
    }
    expect(
      errorsFor({
        session: "active",
        pending: {
          ...base,
          nativeAction: { permission: "shell", resources: ["npm test"] },
          verifiedCommit: { result: {}, message: "x" },
        },
      }),
    ).not.toEqual([]);
  });
});

describe("the exact change of a native edit", () => {
  const change = (overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => ({
    path: "src/a.ts",
    status: "modified",
    patch: "@@ -1 +1 @@\n-a\n+b\n",
    ...overrides,
  });
  const review = (changes: unknown, action: Readonly<Record<string, unknown>> = {}): unknown => ({
    session: "active",
    pending: {
      requestId: "permission-7",
      nativeAction: { permission: "edit", resources: ["src/a.ts"], changes, ...action },
      paths: ["src/a.ts"],
      pathsTruncated: false,
      fileCount: 1,
      addedLines: 1,
      deletedLines: 1,
    },
  });
  const CHANGES_ERROR = "nativeAction.changes must be the bounded change of an edit of its own";

  it.each([
    ["an edited file", [change()]],
    ["a moved file without a changed line", [change({ previousPath: "src/b.ts", patch: "" })]],
    ["a masked text", [change({ status: "added", masked: true })]],
    ["the most files one ask can name", Array.from({ length: 64 }, () => change())],
  ])("accepts %s", (_name, changes) => {
    expect(errorsFor(review(changes))).toEqual([]);
  });

  it.each([
    ["no file", []],
    ["something that is not a list", change()],
    ["more files than one ask can name", Array.from({ length: 65 }, () => change())],
    ["an unknown field", [change({ body: "x" })]],
    ["an unknown kind", [change({ status: "renamed" })]],
    ["an empty name", [change({ path: "" })]],
    ["a reordered name", [change({ previousPath: "a\u202eb" })]],
    ["a missing text", [change({ patch: undefined })]],
    ["a file header", [change({ patch: "--- /home/person/a.ts\n@@ -1 +1 @@\n" })]],
    ["a hidden character", [change({ patch: "@@ -1 +1 @@\n+a\u200b\n" })]],
    ["a mask that is not a mark", [change({ masked: false })]],
    [
      "more text than two governed patches",
      [change({ patch: `@@ ${"x".repeat(2 * GOVERNED_PATCH_MAX_BYTES)}` })],
    ],
  ])("refuses %s", (_name, changes) => {
    expect(errorsFor(review(changes))).toContain(CHANGES_ERROR);
  });

  it.each([
    ["a GitHub thread", { githubThread: { repository: "a/b", number: 1, threadId: "T" } }],
    ["a GitHub review", { githubReview: {} }],
    ["a Jira write", { jira: {} }],
  ])("refuses a change beside %s", (_name, other) => {
    expect(errorsFor(review([change()], other))).toContain(CHANGES_ERROR);
  });
});

describe("native action review boundaries (#3897)", () => {
  const NATIVE_RESOURCES_ERROR = "nativeAction.resources must be a bounded array of display text";
  const NATIVE_PERMISSION_ERROR = "nativeAction.permission must be a bounded safe identifier";

  /** A pending review for a non-edit native action: no contained paths, no changeset counts. */
  function nativeReview(
    nativeAction: unknown,
    overrides: Readonly<Record<string, unknown>> = {},
  ): Readonly<Record<string, unknown>> {
    return activeReview({
      nativeAction,
      paths: [],
      fileCount: 0,
      addedLines: 0,
      deletedLines: 0,
      ...overrides,
    });
  }

  function shellAction(
    overrides: Readonly<Record<string, unknown>> = {},
  ): Readonly<Record<string, unknown>> {
    return { permission: "shell", resources: ["npm test"], ...overrides };
  }

  it("accepts a command review with no contained paths, which a plain edit review forbids", () => {
    expect(errorsFor(nativeReview(shellAction()))).toEqual([]);
    expect(errorsFor(activeReview({ paths: [], fileCount: 0 }))).toContain(
      "pendingApprovalReview.paths must be a non-empty array",
    );
  });

  it("accepts an action that names no resource", () => {
    expect(errorsFor(nativeReview(shellAction({ resources: [] })))).toEqual([]);
  });

  it("accepts an edit ask that carries its contained paths beside the action", () => {
    const review = nativeReview(
      { permission: "edit", resources: ["src/a.ts", "src/b.ts"] },
      { paths: ["src/a.ts", "src/b.ts"], fileCount: 2, addedLines: 4, deletedLines: 2 },
    );
    expect(errorsFor(review)).toEqual([]);
  });

  it("accepts a truncated path list whose declared file count exceeds what it carries", () => {
    const review = nativeReview(
      { permission: "edit", resources: ["src/a.ts"] },
      { paths: ["src/a.ts"], pathsTruncated: true, fileCount: 7 },
    );
    expect(errorsFor(review)).toEqual([]);
  });

  it("still checks the shared counts and truncation flag of a native review", () => {
    expect(errorsFor(nativeReview(shellAction(), { fileCount: 3 }))).toContain(
      "pendingApprovalReview.fileCount must match the carried path list",
    );
    expect(errorsFor(nativeReview(shellAction(), { pathsTruncated: "no" }))).toContain(
      "pendingApprovalReview.pathsTruncated must be a boolean",
    );
    expect(errorsFor(nativeReview(shellAction(), { addedLines: -1 }))).toContain(
      "pendingApprovalReview.addedLines must be a bounded non-negative integer",
    );
  });

  it.each([
    ["a string", "shell"],
    ["null", null],
    ["an array", ["shell", ["npm test"]]],
    ["a number", 1],
  ])("rejects a native action that is %s", (_label, nativeAction) => {
    expect(errorsFor(nativeReview(nativeAction))).toEqual(["nativeAction must be an object"]);
  });

  it("names an unknown key of the native action", () => {
    expect(errorsFor(nativeReview(shellAction({ command: "rm -rf /" })))).toContain(
      "nativeAction.command is not allowed",
    );
  });

  // #4612: a thread resolution the GitHub Pod previewed is shown as named facts, never as
  // "Native action" with raw resources; the facts are exact and never ride beside another write.
  it("accepts an exact GitHub thread alone and refuses malformed facts or pairings", () => {
    const GITHUB_THREAD_ERROR =
      "nativeAction.githubThread must be one exact GitHub thread of its own";
    const thread = {
      permission: "keiko-github_github_resolve-thread",
      resources: ["github.resolve-thread", "octo-org/service#7", "PRRT_kwDOA1"],
    };
    const githubThread = { repository: "octo-org/service", number: 7, threadId: "PRRT_kwDOA1" };
    expect(errorsFor(nativeReview({ ...thread, githubThread }))).toEqual([]);
    expect(
      errorsFor(
        nativeReview({ ...thread, githubThread: { ...githubThread, number: 2_147_483_647 } }),
      ),
    ).toEqual([]);
    // #4659: what lets the person recognise the thread, each field at its bound.
    const described = {
      ...githubThread,
      path: "a".repeat(1_024),
      line: null,
      author: "a".repeat(128),
      excerpt: "a".repeat(640),
      excerptTruncated: true,
    };
    expect(errorsFor(nativeReview({ ...thread, githubThread: described }))).toEqual([]);
    expect(
      errorsFor(nativeReview({ ...thread, githubThread: { ...githubThread, line: 12 } })),
    ).toEqual([]);
    const malformed: readonly unknown[] = [
      "resolve-thread",
      null,
      [],
      { ...githubThread, extra: true },
      { repository: "octo-org/service", number: 7 },
      { ...githubThread, repository: "octo-org" },
      { ...githubThread, repository: "octo-org/service.git" },
      { ...githubThread, repository: "https://github.com/octo-org/service" },
      { ...githubThread, number: 0 },
      { ...githubThread, number: 1.5 },
      { ...githubThread, number: 2_147_483_648 },
      { ...githubThread, number: "7" },
      { ...githubThread, threadId: "" },
      { ...githubThread, threadId: "PRRT kwDOA1" },
      { ...githubThread, threadId: "a".repeat(257) },
      { ...githubThread, path: "" },
      { ...githubThread, path: "a".repeat(1_025) },
      { ...githubThread, path: "src/\u202Ea.ts" },
      { ...githubThread, line: 0 },
      { ...githubThread, line: "12" },
      { ...githubThread, author: "" },
      { ...githubThread, author: "a".repeat(129) },
      { ...githubThread, author: "fixture\u200Breviewer" },
      { ...githubThread, excerpt: "a".repeat(641) },
      { ...githubThread, excerpt: "Fix\u202Eexe" },
      { ...githubThread, excerpt: "Shortened", excerptTruncated: false },
      { ...githubThread, excerptTruncated: true },
    ];
    for (const value of malformed) {
      expect(errorsFor(nativeReview({ ...thread, githubThread: value }))).toContain(
        GITHUB_THREAD_ERROR,
      );
    }
    const jira = {
      tool: "jira.create",
      input: {},
      names: { projects: [], issueTypes: [], fields: [] },
    };
    expect(errorsFor(nativeReview({ ...thread, githubThread, jira }))).toContain(
      GITHUB_THREAD_ERROR,
    );
    expect(errorsFor(nativeReview({ ...thread, githubThread, githubReview: {} }))).toContain(
      GITHUB_THREAD_ERROR,
    );
  });

  it("accepts a permission of 64 characters and rejects one of 65", () => {
    const atLimit = `p${"a".repeat(63)}`;
    expect(errorsFor(nativeReview(shellAction({ permission: atLimit })))).toEqual([]);
    expect(errorsFor(nativeReview(shellAction({ permission: `${atLimit}a` })))).toEqual([
      NATIVE_PERMISSION_ERROR,
    ]);
  });

  it("keeps the complete bounded MCP tool identity in the private action review", () => {
    const permission = mcpToolAction("s".repeat(64), "t".repeat(128));
    expect(errorsFor(nativeReview(shellAction({ permission })))).toEqual([]);
    expect(errorsFor(nativeReview(shellAction({ permission: `${permission}x` })))).toEqual([
      NATIVE_PERMISSION_ERROR,
    ]);
    expect(errorsFor(nativeReview(shellAction({ permission: `${"s".repeat(65)}_tool` })))).toEqual([
      NATIVE_PERMISSION_ERROR,
    ]);
  });

  it.each([
    ["absent", undefined],
    ["a number", 1],
    ["empty", ""],
    ["starting with a separator", "-shell"],
    ["containing a space", "not a permission"],
    ["containing a slash", "tool/shell"],
    ["containing markup", "<b>shell</b>"],
  ])("rejects a permission that is %s", (_label, permission) => {
    expect(errorsFor(nativeReview(shellAction({ permission })))).toEqual([NATIVE_PERMISSION_ERROR]);
  });

  it("accepts the maximum number of resources and rejects one more", () => {
    const resources = (count: number): string[] =>
      Array.from({ length: count }, (_unused, index) => `src/f${String(index)}.ts`);
    const max = CODING_WORKBENCH_NATIVE_ACTION_REVIEW_MAX_RESOURCES;
    expect(errorsFor(nativeReview(shellAction({ resources: resources(max) })))).toEqual([]);
    expect(errorsFor(nativeReview(shellAction({ resources: resources(max + 1) })))).toEqual([
      NATIVE_RESOURCES_ERROR,
    ]);
  });

  it("accepts a resource of the maximum length, and an empty one, and rejects one more character", () => {
    const max = CODING_WORKBENCH_NATIVE_ACTION_REVIEW_RESOURCE_MAX_CHARS;
    expect(errorsFor(nativeReview(shellAction({ resources: ["x".repeat(max), ""] })))).toEqual([]);
    expect(errorsFor(nativeReview(shellAction({ resources: ["x".repeat(max + 1)] })))).toEqual([
      NATIVE_RESOURCES_ERROR,
    ]);
  });

  it("keeps a multi-line command reviewable but refuses text that can spoof the display", () => {
    expect(
      errorsFor(nativeReview(shellAction({ resources: ["npm test\n\tnpm run lint"] }))),
    ).toEqual([]);
    for (const spoof of [
      "rm\u202E -rf",
      "ok\u200Bnot",
      "nul\0byte",
      "bell\u0007",
      "line\u2028sep",
    ]) {
      expect(errorsFor(nativeReview(shellAction({ resources: ["npm test", spoof] })))).toEqual([
        NATIVE_RESOURCES_ERROR,
      ]);
    }
  });

  it.each([
    ["absent", undefined],
    ["null", null],
    ["a string", "npm test"],
    ["an object", { 0: "npm test" }],
    ["an array holding a number", ["npm test", 1]],
    ["an array holding null", [null]],
    ["an array holding an object", [{ command: "npm test" }]],
  ])("rejects resources that are %s", (_label, resources) => {
    expect(errorsFor(nativeReview(shellAction({ resources })))).toEqual([NATIVE_RESOURCES_ERROR]);
  });

  it.each([
    ["a delivery review", { draftDelivery: {} }],
    ["a verified commit", { verifiedCommit: { result: {}, message: "x" } }],
  ])("refuses a native action that also carries %s", (_label, authority) => {
    expect(errorsFor(nativeReview(shellAction(), authority))).toContain(
      "a native action review cannot carry delivery or commit authority",
    );
  });

  it("routes a review without a native action but with a delivery draft to delivery validation", () => {
    const errors = errorsFor(activeReview({ draftDelivery: {} }));
    expect(errors).toContain("draftDelivery must match the exact pending proposal");
    expect(errors).toContain("delivery review must not claim workspace edit counts");
    expect(errors).not.toContain(
      "a native action review cannot carry delivery or commit authority",
    );
  });

  it("rejects a native review whose path list is missing or not an array", () => {
    const { paths: _dropped, ...withoutPaths } = (
      nativeReview(shellAction()) as { readonly pending: Record<string, unknown> }
    ).pending;
    expect(errorsFor({ session: "active", pending: withoutPaths })).toContain(
      "pendingApprovalReview.paths must be an array",
    );
    expect(errorsFor(nativeReview(shellAction(), { paths: "src/a.ts" }))).toContain(
      "pendingApprovalReview.paths must be an array",
    );
    expect(errorsFor(nativeReview(shellAction(), { paths: null }))).toContain(
      "pendingApprovalReview.paths must be an array",
    );
  });

  it("holds the contained paths of a native review to the shared path rules", () => {
    const invalid = nativeReview(
      { permission: "edit", resources: ["../outside.ts"] },
      { paths: ["../outside.ts"], fileCount: 1 },
    );
    expect(errorsFor(invalid)).toContain(
      "pendingApprovalReview.paths[0] is not a contained relative path",
    );
    const duplicated = nativeReview(shellAction(), {
      paths: ["src/a.ts", "src/a.ts"],
      fileCount: 2,
    });
    expect(errorsFor(duplicated)).toContain("pendingApprovalReview.paths must be unique");
    const tooMany = Array.from(
      { length: CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS + 1 },
      (_value, index) => `src/f${String(index)}.ts`,
    );
    expect(
      errorsFor(nativeReview(shellAction(), { paths: tooMany, fileCount: tooMany.length })),
    ).toContain("pendingApprovalReview.paths exceeds the reviewable path cap");
  });

  // #4359: a Jira write of the run's Pod rides the native review as the call and the names Jira
  // gave its ids, bounded; anything else on the review stays refused.
  describe("a Jira write on the native action review", () => {
    const jira = {
      tool: "jira.create",
      input: { projectId: "10002", fields: { summary: "A" } },
      names: { projects: [["10002", "Anforderungen (REQ)"]], issueTypes: [], fields: [] },
    };
    const pending = (nativeAction: unknown): Record<string, unknown> => ({
      session: "active",
      pending: {
        requestId: "permission-42",
        paths: [],
        pathsTruncated: false,
        fileCount: 0,
        addedLines: 0,
        deletedLines: 0,
        nativeAction,
      },
    });
    const action = (extra: unknown): unknown => ({
      permission: mcpToolAction("jira", "jira.create"),
      resources: ["*"],
      jira: extra,
    });

    it("accepts the call with its names", () => {
      expect(errorsFor(pending(action(jira)))).toEqual([]);
    });

    it.each([
      ["an unknown key", { ...jira, extra: true }],
      ["an input that is not an object", { ...jira, input: "x" }],
      ["an input beyond its bound", { ...jira, input: { text: "x".repeat(20_000) } }],
      ["names that are not pairs", { ...jira, names: { ...jira.names, projects: [["only-id"]] } }],
      [
        "too many names",
        {
          ...jira,
          names: { ...jira.names, projects: Array.from({ length: 65 }, () => ["i", "n"]) },
        },
      ],
      ["a missing names object", { tool: "jira.create", input: {} }],
    ])("refuses %s", (_label, bad) => {
      expect(errorsFor(pending(action(bad)))).not.toEqual([]);
    });
  });
});

describe("verification preview review (ADR-0124 D6)", () => {
  const review = (verificationPreview: unknown, extra: Record<string, unknown> = {}): unknown =>
    activeReview({ paths: [], fileCount: 0, verificationPreview, ...extra });

  it.each([
    ["commands", { status: "commands", commands: ["mvn -B test"], truncated: false }],
    ["a targeted-test deferral", { status: "deferred", reason: "targeted-test" }],
    ["a package-selection deferral", { status: "deferred", reason: "package-selection" }],
    ["a host-setup deferral", { status: "deferred", reason: "host-setup" }],
    ["an unavailable lookup", { status: "unavailable", reason: "preview-failed" }],
  ])("accepts %s", (_label, preview) => {
    expect(errorsFor(review(preview))).toEqual([]);
  });

  it.each([
    ["an empty command list", { status: "commands", commands: [], truncated: false }],
    [
      "too many commands",
      {
        status: "commands",
        commands: Array.from({ length: 9 }, () => "npm test"),
        truncated: true,
      },
    ],
    [
      "an over-long command",
      { status: "commands", commands: ["x".repeat(1_025)], truncated: true },
    ],
    ["an unknown deferral", { status: "deferred", reason: "other" }],
    ["an unknown status", { status: "later" }],
    ["an inherited status name", { status: "constructor" }],
    ["an extra key", { status: "deferred", reason: "targeted-test", command: "rm" }],
  ])("refuses %s", (_label, preview) => {
    expect(errorsFor(review(preview))).not.toEqual([]);
  });

  it("refuses a preview that also names paths", () => {
    expect(
      errorsFor(
        activeReview({
          verificationPreview: { status: "deferred", reason: "targeted-test" },
        }),
      ),
    ).not.toEqual([]);
  });
});

describe("commit review renames", () => {
  const verifiedCommit = {
    result: { proposalId: "permission-42" },
    message: "fix: rename",
  };
  const withRename = (renames: unknown): Readonly<Record<string, unknown>> =>
    activeReview({ renames, verifiedCommit });

  it("carries the old and the new path as separate, individually bounded fields", () => {
    const long = (letter: string): string => `${letter.repeat(300)}.js`;
    const review = withRename([{ path: "src/a.ts", from: long("o") }]);
    expect(errorsFor(review).filter((error) => error.includes("renames"))).toEqual([]);
    const tooLong = withRename([{ path: "src/a.ts", from: "o".repeat(513) }]);
    expect(errorsFor(tooLong)).toContain("pendingApprovalReview.renames[0] is invalid");
  });

  it.each([
    ["a path that is not listed", [{ path: "src/other.ts", from: "src/old.ts" }]],
    ["an escaping origin", [{ path: "src/a.ts", from: "../old.ts" }]],
    ["an extra key", [{ path: "src/a.ts", from: "src/old.ts", extra: true }]],
    [
      "a repeated path",
      [
        { path: "src/a.ts", from: "x" },
        { path: "src/a.ts", from: "y" },
      ],
    ],
  ])("refuses %s", (_name, renames) => {
    expect(
      errorsFor(withRename(renames)).filter((error) => error.includes("renames[")).length,
    ).toBeGreaterThan(0);
  });

  it("refuses renames on a review that is not a commit review", () => {
    expect(
      errorsFor(activeReview({ renames: [{ path: "src/a.ts", from: "src/old.ts" }] })),
    ).toContain("pendingApprovalReview.renames belongs to a commit review and must be an array");
  });
});
