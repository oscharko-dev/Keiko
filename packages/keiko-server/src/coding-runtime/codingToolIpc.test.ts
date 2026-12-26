import { describe, expect, it } from "vitest";

import { CHANGESET_EDIT_ARGUMENT_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  CODING_TOOL_MAX_BODY_BYTES,
  CODING_TOOL_MAX_REQUEST_BODY_BYTES,
  codingToolRequiredActionClasses,
  declaredCodingToolActionId,
  parseCodingToolRequest,
} from "./codingToolIpc.js";

const changeset = {
  patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new\n",
  files: [{ file: "src/a.ts", expectedContentHash: "a".repeat(64) }],
};

describe("the action id a refused request declares", () => {
  it.each([
    ["{}", undefined],
    ['{"actionId":""}', undefined],
    ['{"actionId":7}', undefined],
    ['["edit-1"]', undefined],
    ["not json", undefined],
    ['{"actionId":"edit-1","unknown":true}', "edit-1"],
  ])("reads %s as %s", (body, expected) => {
    expect(declaredCodingToolActionId(body, 262_144)).toBe(expected);
  });

  it("reads none of a body that is too large", () => {
    expect(declaredCodingToolActionId('{"actionId":"edit-1"}', 8)).toBeUndefined();
  });
});

describe("coding tool IPC exact changesets", () => {
  it("rejects unknown nested changeset keys before an edit reaches a producer", () => {
    const body = JSON.stringify({
      action: "edit",
      actionId: "edit-1",
      idempotencyKey: "edit-key",
      changeset: { ...changeset, untrusted: "SENTINEL_UNKNOWN_KEY" },
    });

    expect(parseCodingToolRequest(body, 262_144)).toBeUndefined();
  });
});

// #3873 follow-up: the replacement form gained `deletions` and `renames`. The provider descriptor
// requires both; this wire boundary accepts their omission (like `selectedFiles`) and bounds each
// path the way it bounds every other governed path, denied segments included.
describe("coding tool IPC replacement changesets with deletions and renames", () => {
  const DIGEST = "a".repeat(64);
  function bound(file: string): { readonly file: string; readonly expectedContentHash: string } {
    return { file, expectedContentHash: DIGEST };
  }
  function parse(changeset: Readonly<Record<string, unknown>>): unknown {
    return parseCodingToolRequest(
      JSON.stringify({ action: "edit", actionId: "edit-1", idempotencyKey: "edit-key", changeset }),
      262_144,
    );
  }
  const rename = { from: "src/a.ts", to: "src/b.ts" };
  const renameOnly = {
    edits: [],
    deletions: [],
    renames: [rename],
    files: [bound("src/a.ts"), bound("src/b.ts")],
    selectedFiles: ["src/a.ts", "src/b.ts"],
  };

  it("admits a rename-only or deletion-only changeset with no edits", () => {
    expect(parse(renameOnly)).toMatchObject({ action: "edit", changeset: renameOnly });
    const deletionOnly = { edits: [], deletions: ["src/a.ts"], files: [bound("src/a.ts")] };
    expect(parse(deletionOnly)).toMatchObject({ action: "edit", changeset: deletionOnly });
  });

  it("accepts the omission of deletions and renames", () => {
    const edits = {
      edits: [{ file: "src/a.ts", oldString: "old", newString: "new" }],
      files: [bound("src/a.ts")],
    };
    expect(parse(edits)).toMatchObject({ action: "edit", changeset: edits });
  });

  it("counts both paths of a rename against the 50-file cap", () => {
    const renames = Array.from({ length: 25 }, (_, index) => ({
      from: `src/${String(index)}.ts`,
      to: `src/${String(index)}.moved.ts`,
    }));
    const files = renames.flatMap(({ from, to }) => [bound(from), bound(to)]);
    expect(files).toHaveLength(50);
    expect(parse({ edits: [], renames, files })).toMatchObject({ action: "edit" });
    expect(
      parse({
        edits: [],
        renames,
        deletions: ["src/extra.ts"],
        files: [...files, bound("src/extra.ts")],
      }),
    ).toBeUndefined();
  });

  it.each([
    ["an unknown rename key", { renames: [{ ...rename, mode: "move" }] }],
    ["a rename without its target", { renames: [{ from: "src/a.ts" }] }],
    ["a non-string rename target", { renames: [{ from: "src/a.ts", to: 7 }] }],
    ["an escaping rename source", { renames: [{ from: "../outside.ts", to: "src/b.ts" }] }],
    ["a denied rename target", { renames: [{ from: "src/a.ts", to: ".git/config" }] }],
    ["a denied deletion", { deletions: [".envrc"] }],
    ["a non-string deletion", { deletions: [1] }],
    ["a non-array deletions member", { deletions: "src/a.ts" }],
    ["a non-array renames member", { renames: rename }],
    ["more than fifty renames", { renames: Array.from({ length: 51 }, () => rename) }],
    ["more than fifty deletions", { deletions: Array.from({ length: 51 }, () => "src/a.ts") }],
  ])("rejects %s before an edit request exists", (_name, members) => {
    expect(parse({ ...renameOnly, ...members })).toBeUndefined();
  });
});

describe("coding tool IPC authority effects", () => {
  it("requires workspace-write for both proposing and redeeming a stage operation", () => {
    const base = {
      action: "git",
      operation: "stage",
      actionId: "stage-1",
      paths: ["src/a.ts"],
    } as const;
    expect(
      codingToolRequiredActionClasses({
        ...base,
        idempotencyKey: "stage-propose",
        phase: "propose",
      }),
    ).toEqual(["workspace-write"]);
    expect(
      codingToolRequiredActionClasses({
        ...base,
        idempotencyKey: "stage-execute",
        phase: "execute",
        proposalId: "stage-1",
      }),
    ).toEqual(["workspace-write"]);
  });

  // #3902 AC2: a fetch or pull carries the Git sync owner's own requirement, never a read's.
  it.each(["fetch", "pull"] as const)("requires the Git sync owner's classes for a %s", (op) => {
    expect(
      codingToolRequiredActionClasses({
        action: "git",
        operation: op,
        actionId: op,
        idempotencyKey: op,
      }),
    ).toEqual(["delivery-substrate", "network-egress"]);
  });
});

// #3902 AC2: keiko_git_sync's wire shape -- the operation, an optional redeemed approval, nothing
// the model could use to name a remote, a ref or an argument.
describe("coding tool IPC governed fetch and pull", () => {
  const proof = { approvalId: "call-1", approvalDigest: "d".repeat(64) };

  it.each(["fetch", "pull"] as const)("admits a %s with and without its approval proof", (op) => {
    const request = { action: "git", operation: op, actionId: "call-1", idempotencyKey: "call-1" };
    expect(parseCodingToolRequest(JSON.stringify(request), 262_144)).toEqual(request);
    const approved = { ...request, approvalProof: proof };
    expect(parseCodingToolRequest(JSON.stringify(approved), 262_144)).toEqual(approved);
  });

  it.each([
    ["a remote", { remote: "origin" }],
    ["a refspec", { refspec: "main" }],
    ["the tool's own flag", { pull: true }],
    ["an invalid proof", { approvalProof: { ...proof, approvalDigest: "not-a-digest" } }],
  ])("refuses a fetch or pull carrying %s", (_label, extra) => {
    for (const op of ["fetch", "pull"])
      expect(
        parseCodingToolRequest(
          JSON.stringify({
            action: "git",
            operation: op,
            actionId: "call-1",
            idempotencyKey: "call-1",
            ...extra,
          }),
          262_144,
        ),
      ).toBeUndefined();
  });
});

// #3907: keiko_git_branch's wire shape -- one bounded name and an optional redeemed approval.
describe("coding tool IPC governed task branch", () => {
  const proof = { approvalId: "call-1", approvalDigest: "d".repeat(64) };
  const request = {
    action: "git",
    operation: "branch",
    branchName: "feature/x",
    actionId: "call-1",
    idempotencyKey: "call-1",
  };

  it("admits a branch name with and without its approval proof", () => {
    expect(parseCodingToolRequest(JSON.stringify(request), 262_144)).toEqual(request);
    const approved = { ...request, approvalProof: proof };
    expect(parseCodingToolRequest(JSON.stringify(approved), 262_144)).toEqual(approved);
  });

  it("requires the local ref write the Git kernel's branch-create requires, nothing more", () => {
    expect(codingToolRequiredActionClasses(request as never)).toEqual(["workspace-write"]);
  });

  it("leaves the decision on a bad name to the Git service by bounding it only", () => {
    // These are names Keiko refuses with a closed reason the model can read; they must reach it.
    for (const branchName of ["-D", "a b", "x..y", "main", "a".repeat(255)])
      expect(
        parseCodingToolRequest(JSON.stringify({ ...request, branchName }), 262_144),
      ).toMatchObject({ operation: "branch", branchName });
  });

  it.each([
    ["no name", { branchName: undefined }],
    ["an empty name", { branchName: "" }],
    ["an oversized name", { branchName: "a".repeat(256) }],
    ["a non-string name", { branchName: ["feature/x"] }],
    ["the tool's own argument name", { branchName: undefined, name: "feature/x" }],
    ["a start point", { startPoint: "HEAD~3" }],
    ["a base branch", { baseBranch: "main" }],
    ["a force flag", { force: true }],
    ["an invalid proof", { approvalProof: { ...proof, approvalDigest: "not-a-digest" } }],
  ])("refuses a branch request carrying %s", (_label, extra) => {
    expect(
      parseCodingToolRequest(JSON.stringify({ ...request, ...extra }), 262_144),
    ).toBeUndefined();
  });
});

describe("coding tool IPC read windows (#2473)", () => {
  const read = {
    action: "read",
    actionId: "read-1",
    idempotencyKey: "read-key",
    relativePath: "src/a.ts",
  };

  it("admits a windowless read and bounded optional window parameters unchanged", () => {
    expect(parseCodingToolRequest(JSON.stringify(read), 262_144)).toEqual(read);
    const windowed = { ...read, startLine: 120, maxLines: 200 };
    expect(parseCodingToolRequest(JSON.stringify(windowed), 262_144)).toEqual(windowed);
  });

  it.each([
    ["a Windows drive-qualified path", { relativePath: "C:/Users/evil.txt" }],
    ["an NTFS alternate-data-stream path", { relativePath: "note.txt:ads" }],
    ["a zero startLine", { startLine: 0 }],
    ["a negative startLine", { startLine: -3 }],
    ["a fractional startLine", { startLine: 1.5 }],
    ["a string startLine", { startLine: "2" }],
    ["an oversized startLine", { startLine: 1_000_001 }],
    ["a zero maxLines", { maxLines: 0 }],
    ["an oversized maxLines", { maxLines: 5_001 }],
    ["a null maxLines", { maxLines: null }],
    ["an unknown window key", { endLine: 9 }],
  ])("rejects %s instead of silently widening the read", (_name, extra) => {
    expect(parseCodingToolRequest(JSON.stringify({ ...read, ...extra }), 262_144)).toBeUndefined();
  });
});

describe("coding tool IPC repository discovery", () => {
  const discover = {
    action: "discover",
    actionId: "discover-1",
    idempotencyKey: "discover-key",
    query: "safeActivity",
    maxResults: 20,
  };

  it("admits only an exact bounded discovery request", () => {
    expect(parseCodingToolRequest(JSON.stringify(discover), 262_144)).toEqual(discover);
    expect(
      parseCodingToolRequest(
        JSON.stringify({ ...discover, query: "ä".repeat(128), maxResults: 100 }),
        262_144,
      ),
    ).toEqual({ ...discover, query: "ä".repeat(128), maxResults: 100 });
    for (const invalid of [
      { query: "" },
      { query: "ä".repeat(129) },
      { maxResults: 0 },
      { maxResults: -1 },
      { maxResults: 1.5 },
      { maxResults: "20" },
    ]) {
      expect(
        parseCodingToolRequest(JSON.stringify({ ...discover, ...invalid }), 262_144),
      ).toBeUndefined();
    }
    expect(
      parseCodingToolRequest(JSON.stringify({ ...discover, maxResults: 101 }), 262_144),
    ).toBeUndefined();
    expect(
      parseCodingToolRequest(JSON.stringify({ ...discover, workspaceRoot: "/private" }), 262_144),
    ).toBeUndefined();
  });

  it.each([
    { mode: "keywords", directory: "packages/ui" },
    { mode: "glob", directory: "packages/ui", query: "packages/**/use*.tsx" },
    { mode: "directory", directory: "", query: "*" },
    { directory: "packages/ui" },
  ])("admits a contained optional discovery scope: %j", (scope) => {
    const request = { ...discover, ...scope };
    expect(parseCodingToolRequest(JSON.stringify(request), 262_144)).toEqual(request);
  });

  it.each([
    { mode: null },
    { mode: "unsupported" },
    { directory: null },
    { directory: "../outside" },
    { directory: "/outside" },
    { directory: "packages\\ui" },
    { mode: "glob", query: "../*.ts" },
    { mode: "glob", query: "x\n*.ts" },
    { mode: "glob", query: "*".repeat(201) },
    { mode: "directory", query: "target" },
    { deadlineAtMs: 1 },
    { applyGitignore: false },
  ])("refuses unsupported or widened discovery scope: %j", (scope) => {
    expect(
      parseCodingToolRequest(JSON.stringify({ ...discover, ...scope }), 262_144),
    ).toBeUndefined();
  });
});

describe("coding tool IPC repository search (#3386 H1)", () => {
  const search = {
    action: "search",
    actionId: "search-1",
    idempotencyKey: "search-key",
    repositoryRequest: {
      kind: "search",
      mode: "literal",
      query: "parseConfig",
      caseSensitive: false,
      includeGlobs: [],
      excludeGlobs: [],
      maxResults: 50,
    },
  };
  const read = {
    action: "search",
    actionId: "search-2",
    idempotencyKey: "search-key-2",
    repositoryRequest: {
      kind: "read",
      path: "src/a.ts",
      startLine: 1,
      endLine: 10,
      maxBytes: 4096,
    },
  };

  it("admits an exact search request and an exact ranged-read handoff, never restating the contract's limits", () => {
    expect(parseCodingToolRequest(JSON.stringify(search), 262_144)).toEqual(search);
    expect(parseCodingToolRequest(JSON.stringify(read), 262_144)).toEqual(read);
  });

  it("rejects a query beyond the contract's own bound instead of a locally restated one", () => {
    const oversized = {
      ...search,
      repositoryRequest: { ...search.repositoryRequest, query: "q".repeat(201) },
    };
    expect(parseCodingToolRequest(JSON.stringify(oversized), 262_144)).toBeUndefined();
  });

  it.each([
    ["an unknown envelope key", { workspaceRoot: "/private" }],
    ["a missing repositoryRequest", { repositoryRequest: undefined }],
    [
      "an unknown nested repository-request key",
      { repositoryRequest: { ...search.repositoryRequest, untrusted: "x" } },
    ],
    [
      "a non-relative read path",
      { repositoryRequest: { ...read.repositoryRequest, path: "/etc/passwd" } },
    ],
    [
      "an oversized maxResults beyond the contract's returned-hits limit",
      { repositoryRequest: { ...search.repositoryRequest, maxResults: 51 } },
    ],
  ])("rejects %s before a search request exists", (_name, extra) => {
    expect(
      parseCodingToolRequest(JSON.stringify({ ...search, ...extra }), 262_144),
    ).toBeUndefined();
  });
});

describe("coding tool IPC auxiliary requests", () => {
  it("admits only model-safe skill fields", () => {
    const body = {
      action: "skill",
      actionId: "skill-1",
      idempotencyKey: "skill-key",
      skillId: "skl_repo-structure-summary@1",
    };
    expect(parseCodingToolRequest(JSON.stringify(body), 262_144)).toEqual(body);
    expect(
      parseCodingToolRequest(JSON.stringify({ ...body, invocation: "explicit" }), 262_144),
    ).toBeUndefined();
  });

  it("#3417: admits a skill discovery that carries nothing but its identity", () => {
    const body = {
      action: "skill-discover",
      actionId: "discover-1",
      idempotencyKey: "discover-key",
    };
    const parsed = parseCodingToolRequest(JSON.stringify(body), 262_144);
    expect(parsed).toEqual(body);
    if (parsed === undefined) throw new Error("expected a discovery request");
    expect(codingToolRequiredActionClasses(parsed)).toEqual(["workspace-read"]);
    for (const extra of [
      { skillId: "skl_repo-structure-summary@1" },
      { category: "repository-analysis" },
      { catalogDigest: "a".repeat(64) },
    ]) {
      expect(
        parseCodingToolRequest(JSON.stringify({ ...body, ...extra }), 262_144),
      ).toBeUndefined();
    }
  });

  // PR #3452 review: a discovery request's identity is held to the bounds every action's is
  // (requestIdentity): present, non-empty, and at most 512 UTF-8 bytes.
  it("#3417: bounds a discovery request's identity like every action's", () => {
    const body = {
      action: "skill-discover",
      actionId: "discover-1",
      idempotencyKey: "discover-key",
    };
    const parse = (value: Readonly<Record<string, unknown>>): unknown =>
      parseCodingToolRequest(JSON.stringify(value), 262_144);
    for (const field of ["actionId", "idempotencyKey"] as const) {
      const without = Object.fromEntries(Object.entries(body).filter(([key]) => key !== field));
      expect(parse(without)).toBeUndefined();
      for (const rejected of ["", "a".repeat(513), `${"é".repeat(256)}a`]) {
        expect(parse({ ...body, [field]: rejected })).toBeUndefined();
      }
      for (const accepted of ["a".repeat(512), "é".repeat(256)]) {
        expect(parse({ ...body, [field]: accepted })).toEqual({ ...body, [field]: accepted });
      }
    }
  });

  it("clamps child input and rejects model-supplied authority", () => {
    const body = {
      action: "child-agent",
      actionId: "child-1",
      idempotencyKey: "child-key",
      objective: "Inspect repository structure",
      maxToolCalls: 4,
    };
    expect(parseCodingToolRequest(JSON.stringify(body), 262_144)).toEqual(body);
    expect(
      parseCodingToolRequest(JSON.stringify({ ...body, childRunId: "chr_model" }), 262_144),
    ).toBeUndefined();
    expect(
      parseCodingToolRequest(JSON.stringify({ ...body, maxToolCalls: 33 }), 262_144),
    ).toBeUndefined();
  });
});

describe("coding tool IPC approval proofs", () => {
  const proof = { approvalId: "call-1", approvalDigest: "b".repeat(64) };

  it.each([
    { action: "command", commandId: "typecheck" },
    { action: "verification", verifierId: "typecheck" },
    // 3941816393: a "git ci" observation and a generic "connector" read redeem a Workbench-issued
    // approval through the exact same wire shape as command/verification.
    { action: "git", operation: "ci" },
    { action: "connector", scope: "issue-tracker.write" },
  ] as const)("admits an exact $action proof and preserves its action binding", (action) => {
    const request = {
      ...action,
      actionId: "call-1",
      idempotencyKey: "call-1",
      approvalProof: proof,
    };
    expect(parseCodingToolRequest(JSON.stringify(request), 262_144)).toEqual(request);
  });

  it("rejects an invalid proof on a git ci observation before the request exists", () => {
    expect(
      parseCodingToolRequest(
        JSON.stringify({
          action: "git",
          operation: "ci",
          actionId: "call-1",
          idempotencyKey: "call-1",
          approvalProof: { ...proof, approvalDigest: "not-a-digest" },
        }),
        262_144,
      ),
    ).toBeUndefined();
  });

  it("rejects an invalid proof on a connector request before the request exists", () => {
    expect(
      parseCodingToolRequest(
        JSON.stringify({
          action: "connector",
          scope: "issue-tracker.write",
          actionId: "call-1",
          idempotencyKey: "call-1",
          approvalProof: { ...proof, approvalId: "" },
        }),
        262_144,
      ),
    ).toBeUndefined();
  });

  it("still admits an egress request with no approvalProof field defined", () => {
    // #3941816393: egress deliberately never gained an approvalProof (only connector did) --
    // pinned so a future shared refactor of simpleNamedRequest cannot silently widen it.
    const request = {
      action: "egress",
      target: "https://example.test",
      actionId: "e-1",
      idempotencyKey: "e-1",
    };
    expect(parseCodingToolRequest(JSON.stringify(request), 262_144)).toEqual(request);
    expect(
      parseCodingToolRequest(JSON.stringify({ ...request, approvalProof: proof }), 262_144),
    ).toBeUndefined();
  });

  it.each([
    ["an unknown proof key", { ...proof, authority: "model-supplied" }],
    ["an empty approval id", { ...proof, approvalId: "" }],
    ["a malformed digest", { ...proof, approvalDigest: "not-a-digest" }],
  ])("rejects %s", (_label, approvalProof) => {
    expect(
      parseCodingToolRequest(
        JSON.stringify({
          action: "verification",
          actionId: "call-1",
          idempotencyKey: "call-1",
          verifierId: "typecheck",
          approvalProof,
        }),
        262_144,
      ),
    ).toBeUndefined();
  });
});

describe("coding tool IPC targeted verification", () => {
  const request = {
    action: "verification" as const,
    actionId: "targeted-1",
    idempotencyKey: "targeted-1",
    verifierId: "targeted-test",
  };

  it("carries one bounded contained target into the governed verification request", () => {
    expect(
      parseCodingToolRequest(
        JSON.stringify({ ...request, targetPath: "src/math.test.ts" }),
        262_144,
      ),
    ).toEqual({ ...request, targetPath: "src/math.test.ts" });
  });

  it.each([undefined, "", "/tmp/x.test.ts", "../x.test.ts", ".env", "secrets/.env"])(
    "rejects missing, escaping, absolute, or sensitive target %s",
    (targetPath) => {
      expect(
        parseCodingToolRequest(JSON.stringify({ ...request, targetPath }), 262_144),
      ).toBeUndefined();
    },
  );

  it("rejects a targetPath on a non-targeted verifier", () => {
    expect(
      parseCodingToolRequest(
        JSON.stringify({ ...request, verifierId: "test", targetPath: "src/math.test.ts" }),
        262_144,
      ),
    ).toBeUndefined();
  });

  it("normalizes the provider wire's empty targetPath for an ordinary verifier", () => {
    expect(
      parseCodingToolRequest(
        JSON.stringify({ ...request, verifierId: "test", targetPath: "" }),
        262_144,
      ),
    ).toEqual({ ...request, verifierId: "test" });
  });

  describe("packageDir", () => {
    const ordinary = { ...request, verifierId: "test" };

    it("carries one contained package folder on any verifier", () => {
      expect(
        parseCodingToolRequest(
          JSON.stringify({ ...ordinary, targetPath: "", packageDir: "web/src/app" }),
          262_144,
        ),
      ).toEqual({ ...ordinary, packageDir: "web/src/app" });
      expect(
        parseCodingToolRequest(
          JSON.stringify({
            ...request,
            targetPath: "web/app/a.test.ts",
            packageDir: "web/app",
          }),
          262_144,
        ),
      ).toEqual({ ...request, targetPath: "web/app/a.test.ts", packageDir: "web/app" });
    });

    it("reads the provider wire's empty sentinel and an absent field as no package folder", () => {
      expect(
        parseCodingToolRequest(JSON.stringify({ ...ordinary, packageDir: "" }), 262_144),
      ).toEqual(ordinary);
      expect(parseCodingToolRequest(JSON.stringify(ordinary), 262_144)).toEqual(ordinary);
    });

    it.each(["/tmp/app", "../app", "a/../../b", ".env", "secrets/.env", 7, null])(
      "rejects the escaping, absolute, sensitive or mistyped package folder %j",
      (packageDir) => {
        expect(
          parseCodingToolRequest(JSON.stringify({ ...ordinary, packageDir }), 262_144),
        ).toBeUndefined();
      },
    );
  });
});

/**
 * Where the shipped OpenCode runtime's edit containment actually lives.
 *
 * `decideSupervisedFileEdit` (supervisedCodingPolicy) also performs a realpath containment check,
 * but it is reached only from `supervisedCodingRuntimeEvent`, which requires a permission ask in
 * `supervised-coding` mode — and the generated child source asks for EDIT permission only when its
 * captured mode is `governed-assist` (opencodeRuntimeAdapter's explicit mode/action branch). For
 * the bundled OpenCode child that branch therefore never runs. The containment the edit
 * path really depends on is (1) THIS parse boundary and (2) the `keiko-tools` contained writer's
 * `assertContained` / `assertNoSymlink` / realpath-parent checks at the effect edge.
 *
 * These cases pin layer (1) explicitly. Note the deliberate scope: the changeset file predicate
 * (`isContainedAgentPath`) is NARROWER than the read path's `normalizedRelativePath` in this
 * same module — it does not reject `~`-anchored, UNC, colon-bearing or empty-segment paths,
 * which the read path does. Those shapes are contained at layer (2) instead, so this pin asserts
 * only what layer (1) genuinely guarantees; asserting more here would be a fixture that lies about
 * the code. If layer (1) is ever narrowed, the edit path is left standing on layer (2) alone.
 */
describe("coding tool IPC edit containment is the live workspace-escape gate", () => {
  function editBody(file: string): string {
    return JSON.stringify({
      action: "edit",
      actionId: "edit-1",
      idempotencyKey: "edit-key",
      changeset: {
        patch: "--- a/x\n+++ b/x\n@@\n-old\n+new\n",
        files: [{ file, expectedContentHash: "a".repeat(64) }],
      },
    });
  }

  it("admits a contained relative changeset file", () => {
    expect(parseCodingToolRequest(editBody("src/a.ts"), 262_144)).toMatchObject({
      action: "edit",
    });
  });

  it.each([
    ["a POSIX absolute path", "/etc/passwd"],
    ["a parent escape", "../outside.ts"],
    ["an embedded parent escape", "src/../../outside.ts"],
    ["a backslash-separated parent escape", "..\\outside.ts"],
    ["a Windows drive-qualified path", "C:/Windows/system32/drivers/etc/hosts"],
    ["a NUL-bearing path", "src/a.ts\u0000.png"],
    ["an empty path", ""],
  ])("rejects %s before an edit request exists", (_name, file) => {
    expect(parseCodingToolRequest(editBody(file), 262_144)).toBeUndefined();
  });
});

describe("coding tool IPC CI observation (#3388)", () => {
  function ciBody(extra: Record<string, unknown>): string {
    return JSON.stringify({
      action: "git",
      operation: "ci",
      actionId: "ci-1",
      idempotencyKey: "ci-key",
      ...extra,
    });
  }

  it("admits a CI request with no forceFresh", () => {
    expect(parseCodingToolRequest(ciBody({}), 262_144)).toEqual({
      action: "git",
      operation: "ci",
      actionId: "ci-1",
      idempotencyKey: "ci-key",
    });
  });

  it.each([
    ["forceFresh true", true],
    ["forceFresh false", false],
  ])("admits an explicit %s", (_name, forceFresh) => {
    expect(parseCodingToolRequest(ciBody({ forceFresh }), 262_144)).toEqual({
      action: "git",
      operation: "ci",
      actionId: "ci-1",
      idempotencyKey: "ci-key",
      forceFresh,
    });
  });

  it("admits forceFresh alongside an approvalProof (3941816393)", () => {
    const proof = { approvalId: "ci-1", approvalDigest: "b".repeat(64) };
    expect(
      parseCodingToolRequest(ciBody({ forceFresh: true, approvalProof: proof }), 262_144),
    ).toEqual({
      action: "git",
      operation: "ci",
      actionId: "ci-1",
      idempotencyKey: "ci-key",
      forceFresh: true,
      approvalProof: proof,
    });
  });

  it.each([
    ["a non-boolean forceFresh", { forceFresh: "true" }],
    ["an unexpected extra key alongside forceFresh", { forceFresh: true, extra: "SENTINEL" }],
    ["an unexpected extra key with no forceFresh", { extra: "SENTINEL" }],
  ])("rejects %s before a CI observation request exists", (_name, extra) => {
    expect(parseCodingToolRequest(ciBody(extra), 262_144)).toBeUndefined();
  });
});

// Owner decision 2026-10-28: a replacement edit string is bounded by the changeset cap, not 64 KiB,
// and the request that carries it by the changeset-edit argument ceiling, not 256 KiB. The
// response bound (tool_output) is a different direction and stays what it was.
describe("coding tool IPC replacement edit size", () => {
  const DIGEST = "a".repeat(64);
  function editBody(oldString: string, newString: string): string {
    return JSON.stringify({
      action: "edit",
      actionId: "edit-1",
      idempotencyKey: "edit-key",
      changeset: {
        edits: [{ file: "src/a.ts", oldString, newString, replaceAll: false }],
        files: [{ file: "src/a.ts", expectedContentHash: DIGEST }],
      },
    });
  }

  it("bounds the request by the changeset-edit argument ceiling and the response as before", () => {
    expect(CODING_TOOL_MAX_REQUEST_BODY_BYTES).toBe(
      CHANGESET_EDIT_ARGUMENT_LIMITS.maxArgumentBytes,
    );
    expect(CODING_TOOL_MAX_BODY_BYTES).toBe(262_144);
  });

  it("admits a replacement far above 64 KiB and above the old 256 KiB body bound", () => {
    const big = "n".repeat(CODING_TOOL_MAX_BODY_BYTES + 1);
    const body = editBody("", big);
    expect(Buffer.byteLength(body)).toBeGreaterThan(CODING_TOOL_MAX_BODY_BYTES);
    expect(parseCodingToolRequest(body, CODING_TOOL_MAX_REQUEST_BODY_BYTES)).toMatchObject({
      action: "edit",
    });
  });

  it("admits a string of exactly the changeset cap and refuses one byte more", () => {
    const cap = "c".repeat(CHANGESET_EDIT_ARGUMENT_LIMITS.maxStringBytes);
    expect(
      parseCodingToolRequest(editBody("", cap), CODING_TOOL_MAX_REQUEST_BODY_BYTES),
    ).toMatchObject({ action: "edit" });
    expect(
      parseCodingToolRequest(editBody("", `${cap}c`), CODING_TOOL_MAX_REQUEST_BODY_BYTES),
    ).toBeUndefined();
    // Multi-byte text counts UTF-8 bytes, not characters.
    const wide = "é".repeat(CHANGESET_EDIT_ARGUMENT_LIMITS.maxStringBytes / 2 + 1);
    expect(
      parseCodingToolRequest(editBody("", wide), CODING_TOOL_MAX_REQUEST_BODY_BYTES),
    ).toBeUndefined();
  });

  it("refuses a body over the request bound, and keeps a small bound when the caller asks for one", () => {
    expect(parseCodingToolRequest(editBody("", "x".repeat(2_048)), 1_024)).toBeUndefined();
    const body = editBody("", "x");
    expect(parseCodingToolRequest(body, Buffer.byteLength(body) - 1)).toBeUndefined();
    expect(parseCodingToolRequest(body, Buffer.byteLength(body))).toMatchObject({ action: "edit" });
  });
});
