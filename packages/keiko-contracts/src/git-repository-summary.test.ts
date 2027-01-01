import { describe, expect, it } from "vitest";
import {
  GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION,
  validateGitRemotesResponse,
  validateGitRepositorySummary,
} from "./git-repository-summary.js";

function validSummary(): Record<string, unknown> {
  return {
    schemaVersion: GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION,
    root: "/repo",
    repositoryRoot: "/repo",
    state: "available",
    available: true,
    branch: "main",
    detached: false,
    upstream: { ref: "origin/main", remote: "origin", branch: "main" },
    ahead: 2,
    behind: 1,
    stagedCount: 1,
    unstagedCount: 2,
    untrackedCount: 0,
    conflictedCount: 0,
    clean: false,
    remotes: [{ name: "origin" }],
    lastSync: { lastFetchAtMs: 1700000000000 },
    truncated: false,
  };
}

function validRemotes(): Record<string, unknown> {
  return {
    schemaVersion: GIT_REPOSITORY_SUMMARY_SCHEMA_VERSION,
    root: "/repo",
    repositoryRoot: "/repo",
    state: "available",
    available: true,
    remotes: [
      {
        name: "origin",
        fetchUrl: "https://example.invalid/a.git",
        pushUrl: "https://example.invalid/a.git",
      },
    ],
    truncated: false,
  };
}

describe("validateGitRepositorySummary head state", () => {
  it("accepts a head commit and an operation in progress", () => {
    const summary = {
      ...validSummary(),
      headCommit: "0123456789abcdef0123456789abcdef01234567",
      operationInProgress: "rebase",
    };
    expect(validateGitRepositorySummary(summary)).toEqual({ ok: true });
  });

  it.each([
    ["headCommit", "abc123"],
    ["headCommit", "--upload-pack=x"],
    ["headCommit", 7],
    ["operationInProgress", "bisect"],
    ["operationInProgress", 1],
  ])("rejects %s = %s", (key, value) => {
    const result = validateGitRepositorySummary({ ...validSummary(), [key]: value });
    expect(result.ok).toBe(false);
  });
});

describe("validateGitRepositorySummary", () => {
  it("accepts a fully populated summary", () => {
    expect(validateGitRepositorySummary(validSummary())).toEqual({ ok: true });
  });

  it("accepts a summary with optional fields omitted (no upstream, no lastSync)", () => {
    const input = validSummary();
    delete input.upstream;
    delete input.lastSync;
    delete input.repositoryRoot;
    delete input.branch;
    expect(validateGitRepositorySummary(input)).toEqual({ ok: true });
  });

  it("rejects a non-object", () => {
    const result = validateGitRepositorySummary("nope");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("response must be an object");
  });

  it("rejects an invalid schemaVersion", () => {
    const result = validateGitRepositorySummary({ ...validSummary(), schemaVersion: "2" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("schemaVersion invalid");
  });

  it("rejects an invalid state", () => {
    const result = validateGitRepositorySummary({ ...validSummary(), state: "bogus" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("state invalid");
  });

  it.each(["available", "detached", "clean", "truncated"] as const)(
    "rejects a non-boolean %s",
    (key) => {
      const result = validateGitRepositorySummary({ ...validSummary(), [key]: "yes" });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reasons).toContain(`${key} must be a boolean`);
    },
  );

  it.each([
    "ahead",
    "behind",
    "stagedCount",
    "unstagedCount",
    "untrackedCount",
    "conflictedCount",
  ] as const)("rejects a negative %s", (key) => {
    const result = validateGitRepositorySummary({ ...validSummary(), [key]: -1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain(`${key} must be a non-negative integer`);
  });

  it.each([
    "ahead",
    "behind",
    "stagedCount",
    "unstagedCount",
    "untrackedCount",
    "conflictedCount",
  ] as const)("rejects a non-integer %s", (key) => {
    const result = validateGitRepositorySummary({ ...validSummary(), [key]: 1.5 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain(`${key} must be a non-negative integer`);
  });

  it("rejects a non-string root", () => {
    const result = validateGitRepositorySummary({ ...validSummary(), root: 42 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("root must be a string");
  });

  it("rejects a non-array remotes", () => {
    const result = validateGitRepositorySummary({ ...validSummary(), remotes: {} });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("remotes must be an array");
  });

  it("rejects a remote with a non-string name", () => {
    const result = validateGitRepositorySummary({ ...validSummary(), remotes: [{ name: 5 }] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("remotes[0].name must be a string");
  });

  it("rejects remote URL fields in the compact summary", () => {
    const result = validateGitRepositorySummary({
      ...validSummary(),
      remotes: [{ name: "origin", fetchUrl: "https://example.invalid/repo.git" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reasons).toContain("remotes[0].fetchUrl is not allowed in summary");
    }
  });

  it("rejects a GitHub repository in the compact summary", () => {
    const github = { webUrl: "https://git.example.test", ownerAndRepo: "acme/app" };
    const remotes = [{ name: "origin", github }];
    expect(validateGitRepositorySummary({ ...validSummary(), remotes })).toMatchObject({
      ok: false,
      reasons: ["remotes[0].github is not allowed in summary"],
    });
  });

  it("rejects remote push URL fields in the compact summary", () => {
    const result = validateGitRepositorySummary({
      ...validSummary(),
      remotes: [{ name: "origin", pushUrl: "https://example.invalid/repo.git" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reasons).toContain("remotes[0].pushUrl is not allowed in summary");
    }
  });

  it("rejects a non-object remote entry", () => {
    const result = validateGitRepositorySummary({ ...validSummary(), remotes: ["origin"] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("remotes[0] must be an object");
  });
});

// KEIKO-0310: reason, message, repositoryRoot, branch, upstream, and lastSync are all declared on
// GitRepositorySummary but none were validated when present.
describe("validateGitRepositorySummary optional fields (KEIKO-0310)", () => {
  it("accepts every declared unavailable reason with a bounded message", () => {
    for (const reason of [
      "not-a-repository",
      "unsafe-repository",
      "git-error",
      "timeout",
    ] as const) {
      const input = validSummary();
      delete input.upstream;
      delete input.lastSync;
      expect(
        validateGitRepositorySummary({
          ...input,
          available: false,
          reason,
          message: "Git summary is unavailable for this folder.",
        }),
      ).toEqual({ ok: true });
    }
  });

  it("rejects a reason outside the closed union", () => {
    const result = validateGitRepositorySummary({
      ...validSummary(),
      reason: "not-a-known-reason",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("reason invalid");
  });

  it("rejects a non-string / over-cap message", () => {
    expect(validateGitRepositorySummary({ ...validSummary(), message: 7 }).ok).toBe(false);
    expect(validateGitRepositorySummary({ ...validSummary(), message: "x".repeat(1_025) }).ok).toBe(
      false,
    );
  });

  it("rejects a non-string repositoryRoot and a non-string branch", () => {
    expect(validateGitRepositorySummary({ ...validSummary(), repositoryRoot: 7 }).ok).toBe(false);
    expect(validateGitRepositorySummary({ ...validSummary(), branch: 7 }).ok).toBe(false);
  });

  it("rejects a malformed upstream", () => {
    expect(validateGitRepositorySummary({ ...validSummary(), upstream: { ref: 7 } }).ok).toBe(
      false,
    );
    expect(
      validateGitRepositorySummary({
        ...validSummary(),
        // remote without branch: the producer's parseUpstreamRef always sets both together.
        upstream: { ref: "origin/main", remote: "origin" },
      }).ok,
    ).toBe(false);
    expect(validateGitRepositorySummary({ ...validSummary(), upstream: "origin/main" }).ok).toBe(
      false,
    );
  });

  it("accepts an upstream with only ref (no remote/branch split available)", () => {
    expect(
      validateGitRepositorySummary({
        ...validSummary(),
        upstream: { ref: "origin/main" },
      }),
    ).toEqual({ ok: true });
  });

  it("rejects a malformed lastSync", () => {
    expect(
      validateGitRepositorySummary({ ...validSummary(), lastSync: { lastFetchAtMs: -1 } }).ok,
    ).toBe(false);
    expect(
      validateGitRepositorySummary({ ...validSummary(), lastSync: { lastFetchAtMs: "x" } }).ok,
    ).toBe(false);
    expect(validateGitRepositorySummary({ ...validSummary(), lastSync: "never" }).ok).toBe(false);
  });

  it("accepts a lastSync with no lastFetchAtMs", () => {
    expect(validateGitRepositorySummary({ ...validSummary(), lastSync: {} })).toEqual({ ok: true });
  });
});

describe("validateGitRemotesResponse", () => {
  it("accepts a valid remotes response", () => {
    expect(validateGitRemotesResponse(validRemotes())).toEqual({ ok: true });
  });

  it("rejects an invalid schemaVersion", () => {
    const result = validateGitRemotesResponse({ ...validRemotes(), schemaVersion: "9" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("schemaVersion invalid");
  });

  it("rejects an invalid state", () => {
    const result = validateGitRemotesResponse({ ...validRemotes(), state: "bogus" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("state invalid");
  });

  it("rejects a non-boolean available", () => {
    const result = validateGitRemotesResponse({ ...validRemotes(), available: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("available must be a boolean");
  });

  it("rejects a non-boolean truncated", () => {
    const result = validateGitRemotesResponse({ ...validRemotes(), truncated: "no" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("truncated must be a boolean");
  });

  it("rejects a malformed remote entry", () => {
    const result = validateGitRemotesResponse({ ...validRemotes(), remotes: [{ name: 1 }] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("remotes[0].name must be a string");
  });

  it.each(["https://github.com", "https://git.example.test:8443/github"])(
    "accepts the GitHub repository a remote belongs to on %s",
    (webUrl) => {
      const github = { webUrl, ownerAndRepo: "acme/app" };
      const result = validateGitRemotesResponse({
        ...validRemotes(),
        remotes: [{ name: "origin", github }],
      });
      expect(result.ok).toBe(true);
    },
  );

  it.each([
    ["a plain-text address", { webUrl: "http://git.example.test", ownerAndRepo: "acme/app" }],
    ["credentials", { webUrl: "https://user:pw@git.example.test", ownerAndRepo: "acme/app" }],
    ["a trailing slash", { webUrl: "https://git.example.test/", ownerAndRepo: "acme/app" }],
    ["a repository that is a path", { webUrl: "https://github.com", ownerAndRepo: "../app" }],
    ["a string", "acme/app"],
  ])("refuses a GitHub repository with %s", (_case, github) => {
    const result = validateGitRemotesResponse({
      ...validRemotes(),
      remotes: [{ name: "origin", github }],
    });
    expect(result.ok).toBe(false);
  });

  it("rejects a remote with a non-string fetchUrl when present", () => {
    const result = validateGitRemotesResponse({
      ...validRemotes(),
      remotes: [{ name: "origin", fetchUrl: 1 }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reasons).toContain("remotes[0].fetchUrl must be a string when present");
    }
  });

  it("rejects a remote with a non-string pushUrl when present", () => {
    const result = validateGitRemotesResponse({
      ...validRemotes(),
      remotes: [{ name: "origin", pushUrl: 1 }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reasons).toContain("remotes[0].pushUrl must be a string when present");
    }
  });

  it("rejects a non-object remote entry", () => {
    const result = validateGitRemotesResponse({ ...validRemotes(), remotes: ["origin"] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("remotes[0] must be an object");
  });

  // KEIKO-0904: a remote URL carrying userinfo (username or password) or exceeding the shared
  // length cap must not cross this wire — the summary path already rejects URLs entirely, and the
  // detailed path (allowUrls=true) is where the redaction discipline is enforced.
  it("rejects a fetchUrl/pushUrl carrying embedded credentials (KEIKO-0904)", () => {
    const withUser = validateGitRemotesResponse({
      ...validRemotes(),
      remotes: [{ name: "origin", fetchUrl: "https://user:token@example.invalid/a.git" }],
    });
    expect(withUser.ok).toBe(false);
    if (!withUser.ok) {
      expect(withUser.reasons).toContain("remotes[0].fetchUrl is not a redaction-safe URL");
    }
    const withPushCredential = validateGitRemotesResponse({
      ...validRemotes(),
      remotes: [
        {
          name: "origin",
          fetchUrl: "https://example.invalid/a.git",
          pushUrl: "https://:token@example.invalid/a.git",
        },
      ],
    });
    expect(withPushCredential.ok).toBe(false);
    if (!withPushCredential.ok) {
      expect(withPushCredential.reasons).toContain(
        "remotes[0].pushUrl is not a redaction-safe URL",
      );
    }
  });

  it("rejects an unparseable or empty remote URL (KEIKO-0904)", () => {
    const empty = validateGitRemotesResponse({
      ...validRemotes(),
      remotes: [{ name: "origin", fetchUrl: "" }],
    });
    expect(empty.ok).toBe(false);
    const notAUrl = validateGitRemotesResponse({
      ...validRemotes(),
      remotes: [{ name: "origin", fetchUrl: "not a url with spaces" }],
    });
    expect(notAUrl.ok).toBe(false);
  });

  // KEIKO-0904: `git remote -v` emits two canonical no-secret shapes that `new URL()` either
  // cannot parse or treats as credentialed; both must be accepted.
  it("accepts the scp-like SSH remote form (KEIKO-0904)", () => {
    for (const remote of [
      "git@github.com:oscharko-dev/Keiko.git",
      "user@gitlab.internal:group/subgroup/repo.git",
    ]) {
      const result = validateGitRemotesResponse({
        ...validRemotes(),
        remotes: [{ name: "origin", fetchUrl: remote }],
      });
      expect(result).toEqual({ ok: true });
    }
  });

  it("accepts an ssh:// remote whose user is the well-known service account (KEIKO-0904)", () => {
    for (const remote of [
      "ssh://git@github.com/oscharko-dev/Keiko.git",
      "ssh://git@ssh.dev.azure.com:22/org/proj/_git/repo",
    ]) {
      const result = validateGitRemotesResponse({
        ...validRemotes(),
        remotes: [{ name: "origin", fetchUrl: remote }],
      });
      expect(result).toEqual({ ok: true });
    }
  });

  it("still rejects a non-service-user URL with an explicit password (KEIKO-0904)", () => {
    const result = validateGitRemotesResponse({
      ...validRemotes(),
      remotes: [{ name: "origin", fetchUrl: "ssh://someuser:token@host.example/repo" }],
    });
    expect(result.ok).toBe(false);
  });

  it("accepts every declared unavailable reason (KEIKO-0310)", () => {
    for (const reason of [
      "not-a-repository",
      "unsafe-repository",
      "git-error",
      "timeout",
    ] as const) {
      expect(
        validateGitRemotesResponse({ ...validRemotes(), available: false, remotes: [], reason }),
      ).toEqual({ ok: true });
    }
  });

  it("rejects a reason outside the closed union (KEIKO-0310)", () => {
    const result = validateGitRemotesResponse({
      ...validRemotes(),
      reason: "not-a-known-reason",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons).toContain("reason invalid");
  });

  it("rejects a non-string repositoryRoot (KEIKO-0310)", () => {
    const result = validateGitRemotesResponse({ ...validRemotes(), repositoryRoot: 7 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reasons).toContain("repositoryRoot must be a string when present");
    }
  });
});
