import { chatCutAnswerReason, isChatCutAnswer, chatCutAnswerFingerprint } from "./bff-wire.js";
// Unit tests for the GroundedAnswerContextPackSummary builder (Issue #187 / ADR-0022).
// Each test mutates one field of a known-good fixture so failures point precisely at the
// broken invariant; tests assert structural absence of leak vectors (scopeId, workspaceRoot,
// query text, excerpt content) and the documented `-1` sentinel for workspace-root scope.

import { describe, expect, expectTypeOf, it } from "vitest";
import { isDesktopChatStreamEvent } from "./desktop-chat-stream-wire.js";
import {
  assertNeverFilesTreeEntryKind,
  buildGroundedAnswerContextPackSummary,
  groupConnectedContextOmissions,
  chatConnectedScopeFingerprintInput,
  chatConnectedScopeIdentity,
  canonicalDesktopChatTurnReferenceSeed,
  CHAT_GIT_CHANGE_DESCRIPTION_STATUSES,
  classifyAttachmentMime,
  GIT_CHANGE_BLOCKED_REASONS,
  DEFAULT_GROUNDING_LIMITS,
  DESKTOP_CHAT_SEND_ABORT_CONTRACT,
  DESKTOP_CHAT_STREAM_TERMINAL_EVENT_TYPES,
  GROUNDED_RERANKER_FAILURE_KINDS,
  eventIsDesktopChatStreamTerminal,
  GROUNDING_LIMIT_CEILINGS,
  isExpandableDirectory,
  isGroundedRerankerFailureKind,
  isChatToolBatchProgress,
  isChatToolContextElision,
  isChatToolTurnEnd,
  chatTurnEndAnswerFingerprint,
  CHAT_TOOL_TURN_END_REASONS,
  CHAT_TURN_END_RECEIPTS_MAX,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_MIME_BYTES,
  MAX_CONNECTED_SOURCES,
  MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS,
  MAX_GITHUB_ISSUE_READER_REPOSITORY_PATH_CHARS,
  MAX_LOCAL_KNOWLEDGE_SOURCES,
  normalizeAttachmentMime,
  parseUpdateGitHubIssueReaderAuthorizationWire,
  parseUpdateWindowsRunChoiceWire,
  parseUpdateMemoryAutonomyPolicyWire,
  resolveGroundingLimits,
  UNKNOWN_REPOSITORY_ERROR_CODE,
  type Chat,
  type ConversationMemoryContextEntryWire,
  type ConversationStandingProfileEntryWire,
  type ChatGitChangeScope,
  type ChatLocalKnowledgeScope,
  type GitChangeBlockedReason,
  type DesktopChatSendRequestWire,
  type DesktopChatStreamTerminalEvent,
  type FilesTreeEntry,
  type GroundedAnswer,
  type GroundedAnswerContextPackSummary,
  type GroundedAnswerContextSummary,
  type GroundedRerankerDiagnostics,
  type GroundingLimits,
  type HybridGroundedAnswer,
  type LocalKnowledgeEvidenceCitation,
  DESKTOP_CHAT_MODEL_PROGRESS_MAX,
} from "./bff-wire.js";
import {
  CONTEXT_ENGINEERING_SCHEMA_VERSION,
  CONTEXT_LANE_IDS,
  DEFAULT_CONTEXT_PROFILE,
  type ContextAssemblyDiagnostics,
  type ContextLaneDiagnostics,
} from "./context-engineering.js";
import {
  CANDIDATE_OMISSION_REASONS,
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  DEFAULT_EXPLORATION_BUDGET,
  type CandidateOmissionReason,
  type ConnectedContextPack,
  type ContextCoverageDiagnostics,
  type ExplorationUsage,
  type RetrievalQuery,
  type SelectedScope,
  type SelectedScopeKind,
} from "./connected-context.js";

type Assert<T extends true> = T;
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;

it("serializes delimiter-hostile canonical turn identifiers without collisions", (): void => {
  const seed = canonicalDesktopChatTurnReferenceSeed('chat,]"', 'turn:["one');
  expect(JSON.parse(seed)).toEqual(['chat,]"', 'turn:["one']);
  expect(canonicalDesktopChatTurnReferenceSeed("chat,turn", "id")).not.toBe(
    canonicalDesktopChatTurnReferenceSeed("chat", "turn,id"),
  );
});

it("serializes empty and maximum-length canonical turn identifiers", (): void => {
  expect(canonicalDesktopChatTurnReferenceSeed("", "")).toBe('["",""]');
  expect(canonicalDesktopChatTurnReferenceSeed("c", "t")).toBe('["c","t"]');
  const maximumClientTurnId = "t".repeat(MAX_DESKTOP_CHAT_CLIENT_TURN_ID_CHARS);
  expect(JSON.parse(canonicalDesktopChatTurnReferenceSeed("chat", maximumClientTurnId))).toEqual([
    "chat",
    maximumClientTurnId,
  ]);
});

// Compile-time assertions that the wire request owns these keys. Exported so the linter treats the
// aliases as used while tsc still fails the build if any key is dropped from the contract.
export type DesktopChatSendRequestOwnership = [
  Assert<HasKey<DesktopChatSendRequestWire, "memory">>,
  Assert<HasKey<DesktopChatSendRequestWire, "attachments">>,
  Assert<HasKey<DesktopChatSendRequestWire, "discussionMode">>,
];

const USAGE_FIXTURE: ExplorationUsage = {
  searchCalls: 3,
  filesRead: 5,
  excerptBytes: 12_400,
  modelInputTokens: 1_500,
  modelOutputTokens: 400,
  elapsedMs: 1_800,
  rerankCalls: 0,
};

function emptyOmittedCounts(): Record<CandidateOmissionReason, number> {
  const counts = {} as Record<CandidateOmissionReason, number>;
  for (const reason of CANDIDATE_OMISSION_REASONS) {
    counts[reason] = 0;
  }
  return counts;
}

function coverageDiagnostics(
  overrides: Partial<ContextCoverageDiagnostics> = {},
): ContextCoverageDiagnostics {
  return {
    truncated: true,
    incomplete: true,
    reasons: ["file-cap"],
    filesDiscovered: 101,
    filesAfterPolicy: 100,
    filesScanned: 50,
    filesSkipped: 51,
    ignoredByDiscovery: 1,
    deniedByDiscovery: 0,
    depthPrunedByDiscovery: 0,
    maxFilesPrunedByDiscovery: 0,
    matchesReturned: 12,
    elapsedMs: 250,
    limits: {
      maxFilesScanned: 50,
      maxMatchesReturned: 100,
      elapsedMsMax: 5_000,
    },
    ...overrides,
  };
}

function scope(kind: SelectedScopeKind, relativePaths: readonly string[]): SelectedScope {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    scopeId: "cs-deadbeefcafef00d",
    workspaceRoot: "/home/dev/keiko",
    kind,
    relativePaths,
    conversationId: "chat-1",
    connectedAtMs: 1_700_000_000_000,
  };
}

function query(): RetrievalQuery {
  return {
    kind: "natural-language",
    text: "how does foo work?",
    caseSensitive: false,
    maxResults: 50,
    emittedAtMs: 1_700_000_000_000,
  };
}

function pack(overrides: Partial<ConnectedContextPack> = {}): ConnectedContextPack {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    stableId: "pack-1",
    scope: scope("files", ["src/foo.ts", "src/bar.ts"]),
    query: query(),
    budget: DEFAULT_EXPLORATION_BUDGET,
    usage: USAGE_FIXTURE,
    files: [],
    omitted: [],
    uncertainty: [],
    emittedAtMs: 1_700_000_000_001,
    ledgerRef: undefined,
    ...overrides,
  };
}

it("keeps rendered Memory versions out of browser entry types", () => {
  expectTypeOf<
    Extract<keyof ConversationMemoryContextEntryWire, "version">
  >().toEqualTypeOf<never>();
  expectTypeOf<
    Extract<keyof ConversationStandingProfileEntryWire, "version">
  >().toEqualTypeOf<never>();
});

describe("connected source comparison identity", () => {
  it("preserves the existing Files identity and normalizes root and relative separators", () => {
    const scope = {
      kind: "directory" as const,
      root: "C:\\manuals\\",
      relativePaths: ["\\src\\guide\\"],
      connectedAtMs: 1,
    };
    const identity = chatConnectedScopeIdentity(scope);
    if (identity === null) throw new TypeError("Missing fixture identity");
    expect(identity).toBe('["C:/manuals","directory",["src/guide"]]');
    expect(chatConnectedScopeFingerprintInput(scope)).toBe(
      `keiko-files-scope-reference-v1\u0000${identity}`,
    );
    expect(chatConnectedScopeIdentity({ ...scope, connectedAtMs: 999 })).toBe(identity);
    expect(chatConnectedScopeIdentity({ ...scope, kind: "workspace-root" })).not.toBe(identity);
    expect(chatConnectedScopeIdentity({ ...scope, relativePaths: ["docs"] })).not.toBe(identity);
    expect(chatConnectedScopeIdentity({ ...scope, root: "C:\\other" })).not.toBe(identity);
  });

  it("does not invent a root identity for legacy unresolved scope or absent binding", () => {
    expect(chatConnectedScopeIdentity(null)).toBeNull();
    expect(
      chatConnectedScopeFingerprintInput({
        kind: "workspace-root",
        relativePaths: [],
        connectedAtMs: 1,
      }),
    ).toBeUndefined();
  });
});

describe("parseUpdateMemoryAutonomyPolicyWire", () => {
  it("accepts a canonical policy update at revision zero", () => {
    expect(
      parseUpdateMemoryAutonomyPolicyWire({
        requestedMode: "supervised-coding",
        expectedRevision: 0,
      }),
    ).toEqual({
      requestedMode: "supervised-coding",
      expectedRevision: 0,
    });
  });

  it("accepts the maximum safe revision", () => {
    expect(
      parseUpdateMemoryAutonomyPolicyWire({
        requestedMode: "supervised-coding",
        expectedRevision: Number.MAX_SAFE_INTEGER,
      }),
    ).toEqual({
      requestedMode: "supervised-coding",
      expectedRevision: Number.MAX_SAFE_INTEGER,
    });
  });

  it.each([
    {},
    undefined,
    null,
    [],
    { requestedMode: "invalid", expectedRevision: 0 },
    { requestedMode: "governed-assist", expectedRevision: -1 },
    { requestedMode: "governed-assist", expectedRevision: 0.5 },
    { requestedMode: "governed-assist", expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects malformed policy update payload %#", (value) => {
    expect(parseUpdateMemoryAutonomyPolicyWire(value)).toBeUndefined();
  });
});

describe("parseUpdateWindowsRunChoiceWire", () => {
  const update = { repositoryPath: "/workspace/keiko", choice: "standalone", expectedRevision: 0 };

  it("accepts both ways and nothing beside them", () => {
    for (const choice of ["sandbox", "standalone"])
      expect(parseUpdateWindowsRunChoiceWire({ ...update, choice })).toEqual({ ...update, choice });
    const shown = { ...update, folder: "identity" };
    expect(parseUpdateWindowsRunChoiceWire(shown)).toEqual(shown);
    for (const invalid of [
      { ...update, choice: "none" },
      { ...update, choice: undefined },
      { ...update, repositoryPath: "" },
      { ...update, repositoryPath: "/a\0/b" },
      { ...update, repositoryPath: "/".padEnd(4097, "a") },
      { ...update, expectedRevision: -1 },
      { ...update, expectedRevision: 1.5 },
      { ...update, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...update, expectedRevision: "0" },
      { ...update, folder: "" },
      { ...update, folder: "x".repeat(129) },
      { ...update, folder: 1 },
      { ...update, offered: true },
      [update],
      null,
      "standalone",
    ])
      expect(parseUpdateWindowsRunChoiceWire(invalid)).toBeUndefined();
  });

  it("accepts the largest path and revision", () => {
    const boundary = {
      repositoryPath: "/".padEnd(4096, "a"),
      choice: "sandbox",
      expectedRevision: Number.MAX_SAFE_INTEGER,
    };
    expect(parseUpdateWindowsRunChoiceWire(boundary)).toEqual(boundary);
  });
});

describe("parseUpdateGitHubIssueReaderAuthorizationWire", () => {
  const update = {
    repositoryPath: "/workspace/keiko",
    authorized: true,
    expectedRevision: 0,
  };

  it("accepts a well-formed grant at revision zero", () => {
    expect(parseUpdateGitHubIssueReaderAuthorizationWire(update)).toEqual(update);
  });

  it("accepts a revocation at the maximum safe revision", () => {
    const revocation = { ...update, authorized: false, expectedRevision: Number.MAX_SAFE_INTEGER };
    expect(parseUpdateGitHubIssueReaderAuthorizationWire(revocation)).toEqual(revocation);
  });

  it("pins both ends of the repository path bound", () => {
    const longest = "/".padEnd(MAX_GITHUB_ISSUE_READER_REPOSITORY_PATH_CHARS, "a");
    expect(
      parseUpdateGitHubIssueReaderAuthorizationWire({ ...update, repositoryPath: longest }),
    ).toEqual({ ...update, repositoryPath: longest });
    expect(
      parseUpdateGitHubIssueReaderAuthorizationWire({ ...update, repositoryPath: `${longest}a` }),
    ).toBeUndefined();
  });

  it("rejects a repository path containing a NUL byte", () => {
    expect(
      parseUpdateGitHubIssueReaderAuthorizationWire({ ...update, repositoryPath: "/a\0/b" }),
    ).toBeUndefined();
  });

  it.each([
    {},
    undefined,
    null,
    [],
    "/workspace/keiko",
    { ...update, extra: true },
    { authorized: true, expectedRevision: 0 },
    { repositoryPath: "/workspace/keiko", expectedRevision: 0 },
    { repositoryPath: "/workspace/keiko", authorized: true },
    { ...update, repositoryPath: "" },
    { ...update, repositoryPath: 7 },
    { ...update, repositoryPath: null },
    { ...update, authorized: "true" },
    { ...update, authorized: 1 },
    { ...update, expectedRevision: "0" },
    { ...update, expectedRevision: -1 },
    { ...update, expectedRevision: 0.5 },
    { ...update, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
  ])("rejects malformed authorization update payload %#", (value) => {
    expect(parseUpdateGitHubIssueReaderAuthorizationWire(value)).toBeUndefined();
  });
});

const RESOURCE_BUDGET_FIXTURE = { ...DEFAULT_EXPLORATION_BUDGET };
delete RESOURCE_BUDGET_FIXTURE.followUpPassesMax;

describe("buildGroundedAnswerContextPackSummary", () => {
  it("produces a complete summary from a 2-file files-scope pack", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 4, 1_812);
    expect(summary.scopeId).toMatch(/^scope-[0-9a-f]{8}$/);
    const expected: GroundedAnswerContextPackSummary = {
      schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
      scopeId: summary.scopeId,
      scopeKind: "files",
      fileCount: 2,
      queryKind: "natural-language",
      usage: USAGE_FIXTURE,
      budget: RESOURCE_BUDGET_FIXTURE,
      citationCount: 4,
      omittedCount: 0,
      omittedCounts: emptyOmittedCounts(),
      uncertaintyCount: 0,
      elapsedMs: 1_812,
    };
    expect(summary).toStrictEqual(expected);
  });

  it("preserves stable UTF-16 hash identities for non-BMP scope ids", () => {
    const summary = buildGroundedAnswerContextPackSummary(
      pack({ scope: { ...scope("files", []), scopeId: "scope-😀" } }),
      0,
      0,
    );

    expect(summary.scopeId).toBe("scope-e3f282a7");
  });

  it("omits rankingSummary when the pack carries no diagnostics", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 0, 0);
    expect("rankingSummary" in summary).toBe(false);
  });

  it("projects path-free coverage diagnostics when the pack carries them", () => {
    const coverage = coverageDiagnostics({ reasons: ["file-cap", "depth-pruned"] });
    const summary = buildGroundedAnswerContextPackSummary(
      pack({
        diagnostics: {
          rankedCandidates: [],
          coverage,
        },
      }),
      0,
      0,
    );

    expect(summary.coverage).toStrictEqual(coverage);
    const serialized = JSON.stringify(summary.coverage);
    expect(serialized).not.toContain("src/");
    expect(serialized).not.toContain("how does foo work");
    expect(serialized).not.toContain("/home/dev/keiko");
  });

  it("derives a path-free ranking aggregate from pack diagnostics", () => {
    const summary = buildGroundedAnswerContextPackSummary(
      pack({
        diagnostics: {
          rankedCandidates: [
            {
              scopePath: "pom.xml",
              bucket: "canonical-metadata",
              score: 109,
              ecosystem: "maven",
              signals: [],
            },
            {
              scopePath: "services/x/pom.xml",
              bucket: "canonical-metadata",
              score: 100,
              ecosystem: "maven",
              signals: [],
            },
            {
              scopePath: "go.mod",
              bucket: "canonical-metadata",
              score: 98,
              ecosystem: "go",
              signals: [],
            },
            {
              scopePath: "README.md",
              bucket: "overview-doc",
              score: 70,
              ecosystem: undefined,
              signals: [],
            },
          ],
        },
      }),
      0,
      0,
    );
    expect(summary.rankingSummary).toStrictEqual({
      bucketCounts: { "canonical-metadata": 3, "overview-doc": 1 },
      ecosystems: [
        { id: "maven", count: 2 },
        { id: "go", count: 1 },
      ],
    });
    // Path-free contract (#187): the aggregate must not carry any file path.
    expect(JSON.stringify(summary.rankingSummary)).not.toContain("pom.xml");
    expect(JSON.stringify(summary.rankingSummary)).not.toContain("README");
  });

  it("breaks an ecosystem count tie by ascending id", () => {
    const summary = buildGroundedAnswerContextPackSummary(
      pack({
        diagnostics: {
          rankedCandidates: [
            {
              scopePath: "package.json",
              bucket: "canonical-metadata",
              score: 50,
              ecosystem: "npm",
              signals: [],
            },
            {
              scopePath: "Cargo.toml",
              bucket: "canonical-metadata",
              score: 50,
              ecosystem: "cargo",
              signals: [],
            },
          ],
        },
      }),
      0,
      0,
    );
    expect(summary.rankingSummary?.ecosystems).toStrictEqual([
      { id: "cargo", count: 1 },
      { id: "npm", count: 1 },
    ]);
  });

  it("maps workspace-root scope to the -1 file-count sentinel", () => {
    const summary = buildGroundedAnswerContextPackSummary(
      pack({ scope: scope("workspace-root", []) }),
      0,
      0,
    );
    expect(summary.fileCount).toBe(-1);
    expect(summary.scopeKind).toBe("workspace-root");
  });

  it("maps directory scope to relativePaths.length (exactly 1)", () => {
    const summary = buildGroundedAnswerContextPackSummary(
      pack({ scope: scope("directory", ["src/lib"]) }),
      0,
      0,
    );
    expect(summary.fileCount).toBe(1);
    expect(summary.scopeKind).toBe("directory");
  });

  it("maps files scope to relativePaths.length (>= 1)", () => {
    const summary = buildGroundedAnswerContextPackSummary(
      pack({ scope: scope("files", ["a.ts", "b.ts", "c.ts"]) }),
      0,
      0,
    );
    expect(summary.fileCount).toBe(3);
  });

  it("surfaces omitted and uncertainty counts from the pack arrays", () => {
    const p = pack({
      omitted: [
        { scopePath: "src/skip.ts", reason: "binary", omittedAtMs: 1 },
        { scopePath: "src/big.ts", reason: "size-exceeded", omittedAtMs: 2 },
      ],
      uncertainty: [{ kind: "no-evidence", claim: "no hits", impactedAtomIds: [], emittedAtMs: 3 }],
    });
    const summary = buildGroundedAnswerContextPackSummary(p, 0, 0);
    expect(summary.omittedCount).toBe(2);
    expect(summary.omittedCounts.binary).toBe(1);
    expect(summary.omittedCounts["size-exceeded"]).toBe(1);
    expect(summary.omittedCounts.generated).toBe(0);
    expect(summary.uncertaintyCount).toBe(1);
  });

  it("initialises every omitted reason count to zero", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 0, 0);
    for (const reason of CANDIDATE_OMISSION_REASONS) {
      expect(summary.omittedCounts[reason]).toBe(0);
    }
  });

  it("preserves source usage identity and projects all public resource limits", () => {
    const p = pack();
    const summary = buildGroundedAnswerContextPackSummary(p, 0, 0);
    expect(summary.usage).toBe(p.usage);
    const { followUpPassesMax, ...resources } = p.budget;
    expect(summary.budget).toStrictEqual(resources);
    expect(summary.budget).not.toHaveProperty("followUpPassesMax");
    expect(p.budget.followUpPassesMax).toBe(followUpPassesMax);
  });

  it("carries elapsedMs and citationCount verbatim from the caller's arguments", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 7, 9_999);
    expect(summary.citationCount).toBe(7);
    expect(summary.elapsedMs).toBe(9_999);
  });

  it("never carries scope.scopeId, workspaceRoot, relativePaths, or query.text on the summary", () => {
    const dangerous = pack({
      scope: {
        ...scope("files", ["src/.env", "src/keys.ts"]),
        scopeId: ["sk", "-scopeidsecret1234567890abcdef"].join(""),
        workspaceRoot: ["/leak/", "sk", "-AAAAAAAAAAAAAAAAAAAA"].join(""),
      },
      query: { ...query(), text: ["ghp", "_thisShouldNotEscape123456789abc"].join("") },
    });
    const summary = buildGroundedAnswerContextPackSummary(dangerous, 0, 0);
    const serialised = JSON.stringify(summary);
    expect(serialised).not.toContain("workspaceRoot");
    expect(serialised).not.toContain("relativePaths");
    expect(serialised).not.toContain("scopeidsecret");
    expect(serialised).not.toContain("src/.env");
    expect(serialised).not.toContain("ghp_");
    expect(serialised).not.toContain("/leak/");
  });

  it("schemaVersion equals CONNECTED_CONTEXT_SCHEMA_VERSION (pin)", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 0, 0);
    expect(summary.schemaVersion).toBe(CONNECTED_CONTEXT_SCHEMA_VERSION);
  });

  it("budget with Infinity caps round-trips unchanged (UI renders '—' downstream)", () => {
    const p = pack({
      budget: { ...DEFAULT_EXPLORATION_BUDGET, searchCallsMax: Number.POSITIVE_INFINITY },
    });
    const summary = buildGroundedAnswerContextPackSummary(p, 0, 0);
    expect(summary.budget.searchCallsMax).toBe(Number.POSITIVE_INFINITY);
  });

  it("structural test: summary JSON is bounded (well below the 1KB review target)", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 4, 1_812);
    expect(JSON.stringify(summary).length).toBeLessThan(1_000);
  });
});

describe("desktop chat BFF wire contracts", () => {
  it("accepts every owned SSE event and rejects malformed payloads", () => {
    expect(isDesktopChatStreamEvent({ event: "token", data: { text: "hello" } })).toBe(true);
    expect(
      isDesktopChatStreamEvent({
        event: "done",
        data: { chat: { id: "chat-1" }, messages: [] },
      }),
    ).toBe(true);
    expect(isDesktopChatStreamEvent({ event: "error", data: { code: "X", message: "No" } })).toBe(
      true,
    );
    expect(isDesktopChatStreamEvent({ event: "cancelled", data: {} })).toBe(true);
    expect(isDesktopChatStreamEvent({ event: "done", data: { chat: {}, messages: "no" } })).toBe(
      false,
    );
    expect(isDesktopChatStreamEvent({ event: "token", data: { text: 1 } })).toBe(false);
  });

  // Owner decision 2026-12-12: the model-status notice is a trust boundary like every frame; only
  // its two closed states with no other data pass.
  it("accepts only a well-formed model-status notice", () => {
    for (const state of ["retrying", "recovered"]) {
      expect(isDesktopChatStreamEvent({ event: "model-status", data: { state } })).toBe(true);
    }
    for (const data of [
      null,
      {},
      "retrying",
      { state: "waiting" },
      { state: 1 },
      { state: "retrying", attempt: 2 },
    ]) {
      expect(isDesktopChatStreamEvent({ event: "model-status", data })).toBe(false);
    }
  });

  // Codex review 2026-12-12: model progress is counts only, bounded, and nothing else passes.
  it("accepts only a well-formed, count-only model-progress frame", () => {
    for (const data of [
      { step: 1, chars: 0 },
      { step: 3, chars: 4096 },
      { step: DESKTOP_CHAT_MODEL_PROGRESS_MAX, chars: DESKTOP_CHAT_MODEL_PROGRESS_MAX },
    ])
      expect(isDesktopChatStreamEvent({ event: "model-progress", data })).toBe(true);
    for (const data of [
      null,
      {},
      { step: 0, chars: 1 },
      { step: 1, chars: -1 },
      { step: 1.5, chars: 1 },
      { step: 1, chars: DESKTOP_CHAT_MODEL_PROGRESS_MAX + 1 },
      { step: "1", chars: 1 },
      { step: 1, chars: 1, text: "leak" },
    ])
      expect(isDesktopChatStreamEvent({ event: "model-progress", data })).toBe(false);
  });

  it("pins terminal SSE events as an exhaustive subset", () => {
    const terminal: Record<DesktopChatStreamTerminalEvent["event"], true> = {
      done: true,
      error: true,
      cancelled: true,
    };
    expect(DESKTOP_CHAT_STREAM_TERMINAL_EVENT_TYPES).toEqual(Object.keys(terminal));
    expect(eventIsDesktopChatStreamTerminal("done")).toBe(true);
    expect(eventIsDesktopChatStreamTerminal("token")).toBe(false);
  });

  it("publishes the buffered/streaming abort policy at the wire boundary", () => {
    expect(DESKTOP_CHAT_SEND_ABORT_CONTRACT).toEqual({
      buffered: "client-disconnect-aborts-model-call",
      streaming: "client-disconnect-aborts-model-call",
      streamingTerminalEvent: "cancelled",
    });
  });
});

// ADR-0057 D1 — the additive, path-free contextSummary projection of the context-assembly pass.
function laneDiag(
  laneId: ContextLaneDiagnostics["laneId"],
  includedItems: number,
  compactionReason?: string,
): ContextLaneDiagnostics {
  return {
    laneId,
    estimatedTokens: includedItems * 10,
    includedItems,
    excludedItems: 0,
    budgetPressure: "low",
    ...(compactionReason !== undefined ? { compactionReason } : {}),
  };
}

function assemblyDiagnostics(
  overrides: Partial<ContextAssemblyDiagnostics> = {},
): ContextAssemblyDiagnostics {
  return {
    schemaVersion: CONTEXT_ENGINEERING_SCHEMA_VERSION,
    profile: DEFAULT_CONTEXT_PROFILE,
    totalEstimatedTokens: 34_000,
    budgetPressure: "moderate",
    lanes: [laneDiag("system-contract", 1), laneDiag("repo-evidence", 7)],
    orderedForRecency: true,
    ...overrides,
  };
}

describe("buildGroundedAnswerContextPackSummary contextSummary (ADR-0057 D1)", () => {
  it("3-arg call omits contextSummary and deep-equals the prior output", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 4, 1_812);
    expect("contextSummary" in summary).toBe(false);
    const expected: GroundedAnswerContextPackSummary = {
      schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
      scopeId: summary.scopeId,
      scopeKind: "files",
      fileCount: 2,
      queryKind: "natural-language",
      usage: USAGE_FIXTURE,
      budget: RESOURCE_BUDGET_FIXTURE,
      citationCount: 4,
      omittedCount: 0,
      omittedCounts: emptyOmittedCounts(),
      uncertaintyCount: 0,
      elapsedMs: 1_812,
    };
    expect(summary).toStrictEqual(expected);
  });

  it("4-arg call carries budgetPressure and totalEstimatedTokens", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 4, 1_812, assemblyDiagnostics());
    expect(summary.contextSummary).toBeDefined();
    expect(summary.contextSummary?.totalEstimatedTokens).toBe(34_000);
    expect(summary.contextSummary?.budgetPressure).toBe("moderate");
  });

  it("laneCounts has all 8 ContextLaneId keys and counts equal lane includedItems", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 0, 0, assemblyDiagnostics());
    const laneCounts = summary.contextSummary?.laneCounts;
    expect(laneCounts).toBeDefined();
    expect(Object.keys(laneCounts ?? {}).sort()).toStrictEqual([...CONTEXT_LANE_IDS].sort());
    expect(laneCounts?.["system-contract"]).toBe(1);
    expect(laneCounts?.["repo-evidence"]).toBe(7);
    expect(laneCounts?.["working-memory"]).toBe(0);
  });

  it("compactionActive is true when a lane carries compactionReason, false otherwise", () => {
    const without = buildGroundedAnswerContextPackSummary(pack(), 0, 0, assemblyDiagnostics());
    expect(without.contextSummary?.compactionActive).toBe(false);
    const withCompaction = buildGroundedAnswerContextPackSummary(
      pack(),
      0,
      0,
      assemblyDiagnostics({
        lanes: [laneDiag("history-summary", 3, "lane-evicted-then-summarized")],
      }),
    );
    expect(withCompaction.contextSummary?.compactionActive).toBe(true);
  });

  it("does not label source eviction as conversation compaction", () => {
    const summary = buildGroundedAnswerContextPackSummary(
      pack(),
      0,
      0,
      assemblyDiagnostics({
        lanes: [laneDiag("repo-evidence", 7, "drop-lowest-score")],
      }),
    );
    expect(summary.contextSummary?.compactionActive).toBe(false);
  });

  it("structural path-free: contextSummary JSON contains no '/' and no fixture scopePath", () => {
    const dangerous = pack({
      scope: { ...scope("files", ["src/secret/path.ts"]), scopeId: "cs-leakid-0000" },
    });
    const summary = buildGroundedAnswerContextPackSummary(dangerous, 0, 0, assemblyDiagnostics());
    const contextSummary = summary.contextSummary;
    expect(contextSummary).toBeDefined();
    const serialised = JSON.stringify(contextSummary);
    expect(serialised).not.toContain("/");
    expect(serialised).not.toContain("src/secret/path.ts");
    expect(serialised).not.toContain("cs-leakid");
  });

  it("structural path-free (type-level): every contextSummary value is a number or fixed enum", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 0, 0, assemblyDiagnostics());
    const contextSummary: GroundedAnswerContextSummary | undefined = summary.contextSummary;
    expect(contextSummary).toBeDefined();
    if (contextSummary === undefined) {
      return;
    }
    expect(typeof contextSummary.totalEstimatedTokens).toBe("number");
    expect(typeof contextSummary.compactionActive).toBe("boolean");
    expect(["low", "moderate", "high", "exceeded"]).toContain(contextSummary.budgetPressure);
    for (const count of Object.values(contextSummary.laneCounts)) {
      expect(typeof count).toBe("number");
    }
  });

  it("is deterministic: equal inputs produce a deep-equal contextSummary", () => {
    const a = buildGroundedAnswerContextPackSummary(pack(), 4, 1_812, assemblyDiagnostics());
    const b = buildGroundedAnswerContextPackSummary(pack(), 4, 1_812, assemblyDiagnostics());
    expect(a.contextSummary).toStrictEqual(b.contextSummary);
  });
});

// Epic #189 — the plural local-knowledge source list mirrors the #532 connected-source list.
describe("local-knowledge multi-source contract (#189)", () => {
  it("bounds the connector source list at the same cap as the connected source list", () => {
    expect(MAX_LOCAL_KNOWLEDGE_SOURCES).toBe(16);
    expect(MAX_LOCAL_KNOWLEDGE_SOURCES).toBe(MAX_CONNECTED_SOURCES);
  });

  it("derives the effective connector list via the documented reader rule (plural supersedes)", () => {
    const readerRule = (chat: Chat): readonly Chat["localKnowledgeScope"][] =>
      chat.localKnowledgeScopes ?? (chat.localKnowledgeScope ? [chat.localKnowledgeScope] : []);
    const base = {
      id: "c1",
      projectPath: "/p",
      title: "t",
      selectedModel: "m",
      branchLabel: undefined,
      status: undefined,
      connectedScope: undefined,
      createdAt: 1,
      updatedAt: 1,
    } as const;
    const single = {
      kind: "capsule",
      capsuleId: "cap-a",
      connectedAtMs: 1,
    } as ChatLocalKnowledgeScope;
    const list: readonly ChatLocalKnowledgeScope[] = [
      single,
      { kind: "capsule-set", capsuleSetId: "set-b", connectedAtMs: 2 } as ChatLocalKnowledgeScope,
    ];
    // Plural present → it wins.
    expect(
      readerRule({ ...base, localKnowledgeScopes: list, localKnowledgeScope: single }),
    ).toEqual(list);
    // Plural absent, singular present → 1-element list.
    expect(readerRule({ ...base, localKnowledgeScope: single })).toEqual([single]);
    // Neither → empty list.
    expect(readerRule({ ...base, localKnowledgeScope: undefined })).toEqual([]);
  });

  it("admits a source-tagged connector citation and the hybrid grounded answer member", () => {
    const citation: LocalKnowledgeEvidenceCitation = {
      stableId: "s1",
      marker: "[1]",
      label: "doc.md",
      score: 0.9,
      lineage: {
        capsuleId: "cap-a" as LocalKnowledgeEvidenceCitation["lineage"]["capsuleId"],
        sourceId: "src-a" as LocalKnowledgeEvidenceCitation["lineage"]["sourceId"],
        documentId: "doc-a" as LocalKnowledgeEvidenceCitation["lineage"]["documentId"],
        chunkId: "chunk-a" as LocalKnowledgeEvidenceCitation["lineage"]["chunkId"],
      },
      source: "Capsule A",
      htmlManual: {
        sourceKind: "html-manual-http",
        pageTitle: "Device Handbook",
        safePageId: "doc-a",
        sectionPath: ["Troubleshooting", "Timeouts"],
        anchorId: "timeouts",
        parsedUnitId: "unit-a",
        targetSummary: {
          originSummary: "https://manual.internal",
          pathSummary: "/…",
        },
        open: {
          state: "available",
          target: "keiko-html-manual-citation:cap-a.src-a.doc-a.chunk-a.timeouts",
        },
      },
    };
    const hybrid: HybridGroundedAnswer = {
      groundingKind: "hybrid",
      userMessageId: "u1",
      assistantMessageId: "a1",
      content: "answer",
      citations: [],
      knowledgeCitations: [citation],
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 5,
      contextPack: {
        kind: "hybrid",
        folderSourceCount: 1,
        connectorSourceCount: 2,
        folder: buildGroundedAnswerContextPackSummary(pack(), 0, 0),
        knowledge: {
          kind: "local-knowledge",
          scopeKind: "capsule-set",
          scopeId: "scope-1",
          scopeLabel: "Set B",
          capsuleCount: 2,
          sourceCount: 2,
          citationCount: 1,
          referenceBudget: 8,
          referencesUsed: 1,
          reranker: {
            status: "applied",
            candidateCount: 100,
            documentCount: 100,
            keptCount: 8,
            latencyMs: 12,
          },
        },
        reranker: {
          status: "applied",
          candidateCount: 100,
          documentCount: 100,
          keptCount: 8,
        },
      },
    };
    const answer: GroundedAnswer = hybrid;
    expect(answer.groundingKind).toBe("hybrid");
    expect(citation.source).toBe("Capsule A");
    expect(citation.htmlManual?.open.state).toBe("available");
    expect(hybrid.contextPack.reranker?.status).toBe("applied");
  });
});

// Issue #3400 (epic #3384) — the THIRD, sibling Git-change Chat scope list (contract corrections
// 2, 3 and 6). No legacy single-source field: this scope kind was never overloaded onto an
// earlier shape, unlike connectedScope/localKnowledgeScope.
describe("git-change Chat scope contract (#3400)", () => {
  function gitChangeScope(patch: Partial<ChatGitChangeScope> = {}): ChatGitChangeScope {
    return {
      kind: "git-change",
      relationshipId: "rel-1",
      remoteDigest: "d".repeat(64),
      comparisonLabel: "main...feature/x",
      baseRef: "main",
      headRef: "feature/x",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      mergeBaseSha: "c".repeat(40),
      snapshotDigest: "e".repeat(64),
      fileCount: 3,
      totalFiles: 3,
      omittedFiles: 0,
      truncatedFiles: 0,
      descriptionStatus: "current",
      connectedAtMs: 10,
      ...patch,
    };
  }

  it("pins the frozen 6-member description-status vocabulary (contract correction 3)", () => {
    expect([...CHAT_GIT_CHANGE_DESCRIPTION_STATUSES]).toEqual([
      "current",
      "stale",
      "partial",
      "fallback",
      "blocked",
      "failed",
    ]);
  });

  it("is addressable as a third, sibling list on Chat and UpdateChatPatch", () => {
    const base = {
      id: "c1",
      projectPath: "/p",
      title: "t",
      selectedModel: "m",
      branchLabel: undefined,
      status: undefined,
      connectedScope: undefined,
      localKnowledgeScope: undefined,
      createdAt: 1,
      updatedAt: 1,
    } as const;
    const scope = gitChangeScope();
    const chat: Chat = { ...base, gitChangeScopes: [scope] };
    expect(chat.gitChangeScopes).toEqual([scope]);
    expect(chat.connectedScopes).toBeUndefined();
    expect(chat.localKnowledgeScopes).toBeUndefined();

    const patch: import("./bff-wire.js").UpdateChatPatch = { gitChangeScopes: [scope] };
    expect(patch.gitChangeScopes).toEqual([scope]);
    const cleared: import("./bff-wire.js").UpdateChatPatch = { gitChangeScopes: null };
    expect(cleared.gitChangeScopes).toBeNull();
  });

  it("carries the remoteDigest identity, never repositoryId (contract correction 6)", () => {
    const scope = gitChangeScope({ remoteDigest: "f".repeat(64) });
    expect(scope.remoteDigest).toBe("f".repeat(64));
    expect(Object.hasOwn(scope, "repositoryId")).toBe(false);
  });

  it("every description status is a valid ChatGitChangeDescriptionStatus", () => {
    for (const status of CHAT_GIT_CHANGE_DESCRIPTION_STATUSES) {
      const scope = gitChangeScope({ descriptionStatus: status });
      expect(scope.descriptionStatus).toBe(status);
    }
  });

  // F30 (epic #3384 final audit): the blocked-reason vocabulary is owned once here
  // (keiko-contracts) rather than hand-restated in both the browser client and the server
  // route; this pin is the single source both importers are checked against.
  it("pins the GitChangeBlockedReason vocabulary (F30)", () => {
    expect([...GIT_CHANGE_BLOCKED_REASONS]).toEqual([
      "detached-head",
      "unborn-head",
      "missing-ref",
      "identical-refs",
      "no-pull-request",
      "ambiguous-pull-request",
      "reader-unauthorized",
      "remote-unresolved",
      "repository-unavailable",
      "snapshot-unavailable",
      "snapshot-failed",
      "chat-project-unavailable",
    ]);
  });

  it("every blocked reason is a valid GitChangeBlockedReason", () => {
    for (const reason of GIT_CHANGE_BLOCKED_REASONS) {
      const typed: GitChangeBlockedReason = reason;
      expect(GIT_CHANGE_BLOCKED_REASONS as readonly string[]).toContain(typed);
    }
  });
});

// ─── GroundingLimits contract ────────────────────────────────────────────────────
describe("GroundingLimits defaults and back-compat constants", () => {
  it("DEFAULT_GROUNDING_LIMITS.maxConnectedSources is 16", () => {
    expect(DEFAULT_GROUNDING_LIMITS.maxConnectedSources).toBe(16);
  });

  it("DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources is 16", () => {
    expect(DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources).toBe(16);
  });

  it("DEFAULT_GROUNDING_LIMITS.maxPromptReferences is 16", () => {
    expect(DEFAULT_GROUNDING_LIMITS.maxPromptReferences).toBe(16);
  });

  it("DEFAULT_GROUNDING_LIMITS.maxExcerptChars holds the longest stored passage", () => {
    expect(DEFAULT_GROUNDING_LIMITS.maxExcerptChars).toBe(12_288);
  });

  it("DEFAULT_GROUNDING_LIMITS.referenceBudget is 10", () => {
    expect(DEFAULT_GROUNDING_LIMITS.referenceBudget).toBe(10);
  });

  it("DEFAULT_GROUNDING_LIMITS.hybridMaxCandidates is 100", () => {
    expect(DEFAULT_GROUNDING_LIMITS.hybridMaxCandidates).toBe(100);
  });

  it("DEFAULT_GROUNDING_LIMITS.hybridMaxExcerptBytes is 524288", () => {
    expect(DEFAULT_GROUNDING_LIMITS.hybridMaxExcerptBytes).toBe(524_288);
  });

  it("DEFAULT_GROUNDING_LIMITS.maxRerankCandidates is 64, clamped at 100", () => {
    expect(DEFAULT_GROUNDING_LIMITS.maxRerankCandidates).toBe(64);
    expect(resolveGroundingLimits({ maxRerankCandidates: 500 }).maxRerankCandidates).toBe(100);
    expect(resolveGroundingLimits({ maxRerankCandidates: 0 }).maxRerankCandidates).toBe(64);
  });

  it("back-compat MAX_CONNECTED_SOURCES equals DEFAULT_GROUNDING_LIMITS.maxConnectedSources", () => {
    expect(MAX_CONNECTED_SOURCES).toBe(DEFAULT_GROUNDING_LIMITS.maxConnectedSources);
  });

  it("back-compat MAX_LOCAL_KNOWLEDGE_SOURCES equals DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources", () => {
    expect(MAX_LOCAL_KNOWLEDGE_SOURCES).toBe(DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources);
  });

  it("back-compat assertion: MAX_LOCAL_KNOWLEDGE_SOURCES === MAX_CONNECTED_SOURCES (existing test contract)", () => {
    expect(MAX_LOCAL_KNOWLEDGE_SOURCES).toBe(MAX_CONNECTED_SOURCES);
  });
});

describe("resolveGroundingLimits", () => {
  it("returns defaults when called with no argument", () => {
    expect(resolveGroundingLimits()).toStrictEqual(DEFAULT_GROUNDING_LIMITS);
  });

  it("returns defaults when called with an empty partial", () => {
    expect(resolveGroundingLimits({})).toStrictEqual(DEFAULT_GROUNDING_LIMITS);
  });

  it("fills each supplied positive-integer field from the partial", () => {
    const result = resolveGroundingLimits({ maxConnectedSources: 4, referenceBudget: 5 });
    expect(result.maxConnectedSources).toBe(4);
    expect(result.referenceBudget).toBe(5);
    // remaining fields fall back to defaults
    expect(result.maxLocalKnowledgeSources).toBe(DEFAULT_GROUNDING_LIMITS.maxLocalKnowledgeSources);
    expect(result.maxPromptReferences).toBe(DEFAULT_GROUNDING_LIMITS.maxPromptReferences);
  });

  it("clamps an over-ceiling value to the ceiling (does NOT reject)", () => {
    const result = resolveGroundingLimits({ maxConnectedSources: 9999 });
    expect(result.maxConnectedSources).toBe(GROUNDING_LIMIT_CEILINGS.maxConnectedSources);
  });

  it("falls back to the default for a non-positive value (0)", () => {
    const result = resolveGroundingLimits({ maxConnectedSources: 0 });
    expect(result.maxConnectedSources).toBe(DEFAULT_GROUNDING_LIMITS.maxConnectedSources);
  });

  it("falls back to the default for a non-integer value (1.5)", () => {
    const result = resolveGroundingLimits({ maxConnectedSources: 1.5 });
    expect(result.maxConnectedSources).toBe(DEFAULT_GROUNDING_LIMITS.maxConnectedSources);
  });

  it("falls back to the default for a negative value (-1)", () => {
    const result = resolveGroundingLimits({ maxConnectedSources: -1 });
    expect(result.maxConnectedSources).toBe(DEFAULT_GROUNDING_LIMITS.maxConnectedSources);
  });

  it("all fields equal the defaults when every partial field is exactly the default value", () => {
    const result = resolveGroundingLimits({ ...DEFAULT_GROUNDING_LIMITS });
    expect(result).toStrictEqual(DEFAULT_GROUNDING_LIMITS);
  });

  it("result satisfies the GroundingLimits shape (all fields present and positive)", () => {
    const result = resolveGroundingLimits();
    for (const key of Object.keys(DEFAULT_GROUNDING_LIMITS) as (keyof GroundingLimits)[]) {
      expect(typeof result[key]).toBe("number");
      expect(result[key]).toBeGreaterThan(0);
    }
  });
});

describe("GroundedRerankerDiagnostics", () => {
  it("keeps failure kinds as a closed, browser-safe enum", () => {
    expect(GROUNDED_RERANKER_FAILURE_KINDS).toEqual([
      "not-configured",
      "policy-denied",
      "wrong-header",
      "rate-limited",
      "unsupported-model",
      "timeout",
      "cancelled",
      "transport",
      "proxy-unreachable",
      "proxy-auth-required",
      "proxy-egress-failed",
      "proxy-blocked-by-policy",
      "tls-ca-failure",
      "invalid-response",
    ]);
    expect(isGroundedRerankerFailureKind("timeout")).toBe(true);
  });

  it("rejects raw provider, endpoint, path, query, and credential-shaped failure text", () => {
    const unsafe = [
      "https://reranker.example/v1",
      "/Users/alice/private/pod.md",
      "Question: payroll policy",
      "sk-rerank-secret-1234567890",
      "provider said quota exceeded for endpoint https://example.invalid",
    ];
    for (const value of unsafe) {
      expect(isGroundedRerankerFailureKind(value)).toBe(false);
    }
  });

  it("represents no-op, local-only, provider, denied, unavailable, and invalid states", () => {
    const diagnostics: readonly GroundedRerankerDiagnostics[] = [
      {
        status: "disabled",
        mode: "none",
        failureKind: "not-configured",
        candidateCount: 3,
        documentCount: 0,
        keptCount: 3,
      },
      {
        status: "denied",
        mode: "local-only",
        failureKind: "policy-denied",
        candidateCount: 3,
        documentCount: 0,
        keptCount: 3,
      },
      {
        status: "applied",
        mode: "provider-backed",
        candidateCount: 3,
        documentCount: 3,
        keptCount: 2,
      },
      {
        status: "unavailable",
        mode: "provider-backed",
        failureKind: "timeout",
        candidateCount: 3,
        documentCount: 3,
        keptCount: 3,
      },
      {
        status: "invalid-response",
        mode: "provider-backed",
        failureKind: "invalid-response",
        candidateCount: 3,
        documentCount: 3,
        keptCount: 3,
      },
    ];

    expect(diagnostics.map((entry) => entry.status)).toEqual([
      "disabled",
      "denied",
      "applied",
      "unavailable",
      "invalid-response",
    ]);
  });
});

describe("classifyAttachmentMime (GEN-DUP-SEMANTIC-013 / -014)", () => {
  it("classifies image/* as image but denies SVG", () => {
    expect(classifyAttachmentMime("image/png")).toBe("image");
    expect(classifyAttachmentMime("image/jpeg")).toBe("image");
    expect(classifyAttachmentMime("image/svg+xml")).toBe("unsupported");
    expect(classifyAttachmentMime("image/svg")).toBe("unsupported");
    expect(classifyAttachmentMime("IMAGE/SVG+XML; charset=UTF-8")).toBe("unsupported");
    expect(classifyAttachmentMime("Image/Svg; profile=hostile")).toBe("unsupported");
  });

  it("normalizes safe base MIME types and rejects malformed media types", () => {
    expect(normalizeAttachmentMime(" IMAGE/PNG ; charset=binary ")).toBe("image/png");
    expect(normalizeAttachmentMime("image/svg+xml")).toBeUndefined();
    expect(classifyAttachmentMime("IMAGE/PNG; charset=binary")).toBe("image");
    expect(classifyAttachmentMime("image/webp; profile=safe")).toBe("image");
    expect(classifyAttachmentMime("image/avif; codecs=av01")).toBe("image");
    expect(classifyAttachmentMime("image/x-icon")).toBe("image");
    expect(classifyAttachmentMime("image/vnd.microsoft.icon")).toBe("image");
    expect(normalizeAttachmentMime("image/vnd.example~preview")).toBe("image/vnd.example~preview");
    expect(normalizeAttachmentMime("image/webp; codecs=vp8#preview")).toBe("image/webp");
    expect(normalizeAttachmentMime("Application/PDF; version=1.7")).toBe("application/pdf");
    expect(classifyAttachmentMime("image/png,text/html")).toBe("unsupported");
    expect(classifyAttachmentMime("image/png\r\ntext/html")).toBe("unsupported");
  });

  it("refuses URI delimiters and reserved token characters in the normalized base MIME", () => {
    const unsafeTokenCharacters = [
      ":",
      "?",
      "#",
      "[",
      "]",
      "@",
      "!",
      "$",
      "&",
      "'",
      "(",
      ")",
      "*",
      "+",
      ",",
      "=",
      "%",
      "\\",
      "`",
      "^",
      "|",
    ];
    for (const character of unsafeTokenCharacters) {
      expect(normalizeAttachmentMime(`image/p${character}ng`)).toBeUndefined();
    }
    expect(normalizeAttachmentMime("image/p/ng")).toBeUndefined();
  });

  it("bounds the canonical ASCII base MIME at 255 bytes", () => {
    const prefix = "image/";
    const boundary = `${prefix}${"a".repeat(MAX_ATTACHMENT_MIME_BYTES - prefix.length)}`;
    const oversized = `${boundary}a`;

    expect(Buffer.byteLength(boundary, "ascii")).toBe(255);
    expect(normalizeAttachmentMime(boundary)).toBe(boundary);
    expect(classifyAttachmentMime(boundary)).toBe("image");
    expect(normalizeAttachmentMime(oversized)).toBeUndefined();
    expect(classifyAttachmentMime(oversized)).toBe("unsupported");
  });

  it("classifies text/* and the document literal superset as document", () => {
    expect(classifyAttachmentMime("text/markdown")).toBe("document");
    expect(classifyAttachmentMime("text/plain")).toBe("document");
    expect(classifyAttachmentMime("application/pdf")).toBe("document");
    expect(classifyAttachmentMime("application/xml")).toBe("document");
    expect(classifyAttachmentMime("application/typescript")).toBe("document");
    expect(classifyAttachmentMime("application/json")).toBe("document");
    expect(classifyAttachmentMime("Application/PDF; version=1.7")).toBe("document");
  });

  // Owner decision 2026-11-29: every format is accepted; a file of any well-formed type is a
  // document whose text reaches the model, and only SVG and a malformed type stay refused.
  it("classifies any other well-formed type as a document, a malformed one as unsupported", () => {
    for (const mime of [
      "application/octet-stream",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/zip",
      "audio/mpeg",
    ]) {
      expect(classifyAttachmentMime(mime)).toBe("document");
    }
    for (const mime of ["", "application", "a/b/c", "not a type", "image/svg+xml"]) {
      expect(classifyAttachmentMime(mime)).toBe("unsupported");
    }
  });

  it("pins the per-attachment ceiling at 8 MiB", () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(8_388_608);
  });
});

// #2906 review (comment 3863185718) / PR #3289 review (comment 3865167775): FilesTreeEntry used to
// be one shape with independently optional sizeBytes/modifiedAt, so a "directory" entry carrying
// real stat metadata -- exactly what a symlink-to-directory entry did before the server-side fix
// -- type-checked even though it was never a value the contract actually meant to allow. A first
// discriminated-union pass (two variants: "directory" vs "file" | "symlink") pinned that, but still
// carried a separate `symlink: boolean` field that could disagree with `kind`, and let a "file"
// entry carry `symlinkTargetKind`. It is now THREE full variants with `kind` as the sole
// discriminant -- no `symlink` field on any variant, `symlinkTargetKind` on "symlink" only -- so
// this suite pins every combination the type must reject alongside the ones it must accept.
describe("FilesTreeEntry (KEIKO-0633 follow-up, #2906 review, PR #3289 review)", () => {
  it("rejects a directory-kind entry that claims real stat metadata", () => {
    // @ts-expect-error — sizeBytes/modifiedAt must be `undefined` (or omitted) on a "directory"
    // entry; a real directory is never stat'd per entry, so the type no longer permits a number.
    const hostile: FilesTreeEntry = {
      name: "src",
      path: "src",
      kind: "directory",
      sizeBytes: 42,
      modifiedAt: 1_700_000_000_000,
      extension: null,
      readable: true,
    };
    // The runtime shape is exactly what was written -- the compile-time rejection above is the
    // proof this suite exists to pin; @ts-expect-error only suppresses the type ERROR, not
    // construction of the (still hostile-shaped) value.
    expect(hostile.sizeBytes).toBe(42);
  });

  it("requires sizeBytes and modifiedAt on a file-kind entry", () => {
    // @ts-expect-error — sizeBytes/modifiedAt are REQUIRED on the "file" variant; a file entry is
    // always lstat'd, so the type no longer permits omitting them.
    const incomplete: FilesTreeEntry = {
      name: "app.ts",
      path: "src/app.ts",
      kind: "file",
      extension: "ts",
      readable: true,
    };
    expect(incomplete.kind).toBe("file");
  });

  it("carries symlinkTargetKind on a symlink whose target resolved to a directory", () => {
    const entry: FilesTreeEntry = {
      name: "link",
      path: "link",
      kind: "symlink",
      sizeBytes: 96,
      modifiedAt: 1_700_000_000_000,
      extension: null,
      readable: true,
      symlinkTargetKind: "directory",
    };
    expect(entry.kind).toBe("symlink");
    expect(entry.symlinkTargetKind).toBe("directory");
    // Metadata-bearing even though it BEHAVES like a directory -- unlike a real "directory" entry,
    // whose sizeBytes/modifiedAt the type above pins as unavailable.
    expect(entry.sizeBytes).toBe(96);
  });

  // PR #3289 review (comment 3865167775): the two-variant shape still accepted every one of these
  // three contradictions -- `kind` and `symlink` disagreeing in either direction, and a "file"
  // entry carrying `symlinkTargetKind`. There is no `symlink` field left on ANY variant (kind alone
  // is the discriminant), so all three are now excess-property errors.
  it("rejects a directory-kind entry claiming a symlink field", () => {
    const hostile: FilesTreeEntry = {
      name: "src",
      path: "src",
      kind: "directory",
      extension: null,
      readable: true,
      // @ts-expect-error — the "directory" variant has no `symlink` field at all; `kind` alone
      // says whether an entry is a symlink. (Excess-property errors anchor to the offending
      // property's own line, not the object literal's opening line — unlike the missing/wrong-type
      // cases above.)
      symlink: true,
    };
    expect(hostile.kind).toBe("directory");
  });

  it("rejects a symlink-kind entry claiming a symlink field", () => {
    const hostile: FilesTreeEntry = {
      name: "link",
      path: "link",
      kind: "symlink",
      sizeBytes: 1,
      modifiedAt: 1,
      extension: null,
      readable: true,
      symlinkTargetKind: "file",
      // @ts-expect-error — the "symlink" variant has no `symlink` field either; it would always be
      // `true` and is redundant with `kind`, so the type does not carry it.
      symlink: false,
    };
    expect(hostile.kind).toBe("symlink");
  });

  it("rejects a file-kind entry claiming symlinkTargetKind", () => {
    const hostile: FilesTreeEntry = {
      name: "app.ts",
      path: "src/app.ts",
      kind: "file",
      sizeBytes: 1,
      modifiedAt: 1,
      extension: "ts",
      readable: true,
      // @ts-expect-error — symlinkTargetKind belongs only to the "symlink" variant; a "file" entry
      // (by definition not a symlink) cannot carry it.
      symlinkTargetKind: "directory",
    };
    expect(hostile.kind).toBe("file");
  });

  // Compile-time exhaustiveness pin: if a fourth FilesTreeEntry variant is ever added without
  // updating this switch, the `default` branch's call to assertNeverFilesTreeEntryKind fails to
  // compile (its parameter type is `never`, and the un-narrowed remainder would no longer be).
  it("exhausts every FilesTreeEntry variant through its kind discriminant", () => {
    function describeKind(entry: FilesTreeEntry): string {
      switch (entry.kind) {
        case "directory":
          return "directory";
        case "file":
          return "file";
        case "symlink":
          return entry.symlinkTargetKind;
        default:
          return assertNeverFilesTreeEntryKind(entry);
      }
    }
    expect(
      describeKind({
        name: "src",
        path: "src",
        kind: "directory",
        extension: null,
        readable: true,
      }),
    ).toBe("directory");
  });
});

// #2906 review (comment 3865167721): the one predicate the server and the UI both import to
// decide whether a tree entry behaves like a navigable directory, so FilesWidget's
// expansion/navigation/context-menu/drag-drop gating can never drift from what the walk allows.
describe("isExpandableDirectory (#2906 review)", () => {
  it("is true for a real directory entry", () => {
    expect(
      isExpandableDirectory({
        name: "src",
        path: "src",
        kind: "directory",
        extension: null,
        readable: true,
      }),
    ).toBe(true);
  });

  it("is true for a symlink whose target resolved to a directory", () => {
    expect(
      isExpandableDirectory({
        name: "link",
        path: "link",
        kind: "symlink",
        sizeBytes: 0,
        modifiedAt: 1,
        extension: null,
        readable: true,
        symlinkTargetKind: "directory",
      }),
    ).toBe(true);
  });

  it("is false for a symlink whose target resolved to a file", () => {
    expect(
      isExpandableDirectory({
        name: "link",
        path: "link",
        kind: "symlink",
        sizeBytes: 0,
        modifiedAt: 1,
        extension: null,
        readable: true,
        symlinkTargetKind: "file",
      }),
    ).toBe(false);
  });

  it("is false for a symlink whose target could not be resolved", () => {
    expect(
      isExpandableDirectory({
        name: "link",
        path: "link",
        kind: "symlink",
        sizeBytes: 0,
        modifiedAt: 1,
        extension: null,
        readable: true,
        symlinkTargetKind: "unknown",
      }),
    ).toBe(false);
  });

  it("is false for a plain file entry", () => {
    expect(
      isExpandableDirectory({
        name: "app.ts",
        path: "src/app.ts",
        kind: "file",
        sizeBytes: 0,
        modifiedAt: 1,
        extension: "ts",
        readable: true,
      }),
    ).toBe(false);
  });
});

describe("UNKNOWN_REPOSITORY_ERROR_CODE", () => {
  // Two routes emit and two Coding Workbench surfaces read this exact wire code; changing it is a
  // wire change for every producer and consumer at once (PR #3452 review).
  it("is the BFF wire code for a repository the workspace has not opened", () => {
    expect(UNKNOWN_REPOSITORY_ERROR_CODE).toBe("UNKNOWN_REPOSITORY");
  });
});

describe("grounded wire resource budget", () => {
  it.each([0, 1] as const)(
    "omits internal follow-up admission while retaining every resource limit (passes=%s)",
    (passes) => {
      const input = { ...pack(), budget: { ...pack().budget, followUpPassesMax: passes } };
      const { followUpPassesMax, ...resources } = input.budget;
      expect(followUpPassesMax).toBe(passes);
      const summary = buildGroundedAnswerContextPackSummary(input, 0, 0);
      expect(summary.budget).not.toHaveProperty("followUpPassesMax");
      expect(summary.budget).toStrictEqual(resources);
      expect(input.budget.followUpPassesMax).toBe(passes);
    },
  );
});

describe("retrieval diagnostics projection", () => {
  it("projects canonical reranker and selection confidence without inventing defaults", () => {
    const reranker: GroundedRerankerDiagnostics = {
      status: "applied",
      mode: "local-only",
      candidateCount: 9,
      documentCount: 3,
      keptCount: 2,
    };
    const baseline = buildGroundedAnswerContextPackSummary(pack(), 2, 3);
    expect(baseline).not.toHaveProperty("reranker");
    expect(baseline).not.toHaveProperty("selectionConfidence");
    const actual = buildGroundedAnswerContextPackSummary(pack(), 2, 3, undefined, {
      reranker,
      selectionConfidence: "low",
    });
    expect(actual).toMatchObject({ reranker, selectionConfidence: "low" });
  });
  it("preserves old summary shape and projects prompt-reaching counts and canonical dispositions", () => {
    const diagnostics = {
      filesInPrompt: 1,
      semanticProviderDisposition: "suppressed" as const,
      scopeContextState: "overflow" as const,
    };
    const baseline = buildGroundedAnswerContextPackSummary(pack(), 2, 3);
    expect(baseline).not.toHaveProperty("filesInPrompt");
    const actual = buildGroundedAnswerContextPackSummary(pack(), 2, 3, undefined, diagnostics);
    expect(actual).toMatchObject(diagnostics);
    expect(actual.usage.filesRead).toBe(USAGE_FIXTURE.filesRead);
    expect(
      Object.keys(actual)
        .filter((key) => !Object.hasOwn(baseline, key))
        .sort(),
    ).toEqual(["filesInPrompt", "scopeContextState", "semanticProviderDisposition"]);
  });
});

describe("connected-context omission groups", () => {
  it("separates ranking exclusions from eligibility exclusions without changing counts", () => {
    const counts = {
      ...emptyOmittedCounts(),
      "low-relevance": 2,
      "near-duplicate": 3,
      "budget-exhausted": 4,
      ignored: 5,
      binary: 6,
      "tool-unavailable": 7,
      "outside-scope": 8,
    };
    expect(groupConnectedContextOmissions(counts)).toEqual({ ranking: 9, eligibility: 26 });
    expect(counts["budget-exhausted"]).toBe(4);
  });
  it("projects only named path-free diagnostic fields", () => {
    const summary = buildGroundedAnswerContextPackSummary(pack(), 0, 0, undefined, {
      filesInPrompt: 0,
      scopePath: "private/canary",
    } as { filesInPrompt: number });
    expect(summary.filesInPrompt).toBe(0);
    expect(JSON.stringify(summary)).not.toContain("private/canary");
  });
});

it("admits only the public Jira read-consent SSE projection", () => {
  const grant = {
    kind: "jira-chat-read",
    grantId: "grant-1",
    chatId: "chat-1",
    podId: "pod-1",
    bindingGeneration: 1,
    authenticationGeneration: 1,
    state: "pending",
    disclosureVersion: "jira-chat-read-v1",
    requestedAt: 1000,
    expiresAt: 2000,
  };
  const frame = { event: "tool-read-consent", data: { messageId: "message-1", grant } };
  expect(isDesktopChatStreamEvent(frame)).toBe(true);
  expect.soft(isDesktopChatStreamEvent({ ...frame, authorityId: "private" })).toBe(false);
  expect
    .soft(isDesktopChatStreamEvent({ ...frame, data: { ...frame.data, actorDigest: "private" } }))
    .toBe(false);
  expect(
    isDesktopChatStreamEvent({
      ...frame,
      data: { ...frame.data, grant: { ...grant, actorDigest: "private" } },
    }),
  ).toBe(false);
  expect(
    isDesktopChatStreamEvent({
      ...frame,
      data: { ...frame.data, grant: { ...grant, disclosureVersion: "unknown" } },
    }),
  ).toBe(false);
  expect(
    isDesktopChatStreamEvent({
      ...frame,
      data: { ...frame.data, grant: { ...grant, expiresAt: 500 } },
    }),
  ).toBe(false);
});

it("admits closed write-approval SSE frames and rejects private or mismatched projections", () => {
  const approval = {
    kind: "jira-chat-write",
    approvalId: "approval-1",
    chatId: "chat-1",
    podId: "d5f5681e-ce98-4c3c-b27e-51d707c9d018",
    bindingGeneration: 1,
    authenticationGeneration: 1,
    invocationId: "invocation-1",
    operation: "jira.comment",
    actionDigest: "a".repeat(64),
    requestedAt: 1000,
    expiresAt: 2000,
    state: "pending",
  };
  const call = {
    id: "call-1",
    name: "jira_comment",
    arguments: { issueKey: "SYN-1", body: "text" },
  };
  const data = { messageId: "message-1", call, approval };
  for (const state of ["pending", "approved", "claimed", "rejected", "expired", "revoked"])
    expect(
      isDesktopChatStreamEvent({
        event: "tool-write-approval",
        data: { ...data, approval: { ...approval, state } },
      }),
    ).toBe(true);
  for (const frame of [
    { event: "tool-write-approval", data, credential: "private" },
    { event: "tool-write-approval", data: { ...data, claimId: "private" } },
    {
      event: "tool-write-approval",
      data: { ...data, approval: { ...approval, actorDigest: "b".repeat(64) } },
    },
    {
      event: "tool-write-approval",
      data: { ...data, approval: { ...approval, state: "succeeded" } },
    },
    { event: "tool-write-approval", data: { ...data, call: { ...call, name: "jira_edit" } } },
    { event: "tool-write-approval", data: { ...data, call: { ...call, authRef: "private" } } },
    {
      event: "tool-write-approval",
      data: { ...data, call: { ...call, arguments: { toJSON: (): undefined => undefined } } },
    },
    {
      event: "tool-write-approval",
      data: { ...data, call: { ...call, arguments: { body: "x".repeat(262144) } } },
    },
  ])
    expect(isDesktopChatStreamEvent(frame)).toBe(false);
});

it.each([
  ["github_write", "github.create-pull-request", true],
  ["github_write", "github_create_pull_request", true],
  ["github_write", "github.update-pull-request", false],
  ["github_create_pull_request", "github.create-pull-request", false],
])(
  "validates the concrete GitHub approval on its compact tool call",
  (name, requested, accepted) => {
    const operation = "github.create-pull-request";
    const call = { id: "call-1", name, arguments: { operation: requested } };
    const approval = {
      kind: "mcp-chat-write",
      approvalId: "approval-1",
      chatId: "chat-1",
      configurationDigest: "a".repeat(64),
      invocationId: "invocation-1",
      operation,
      actionDigest: "b".repeat(64),
      requestedAt: 1000,
      expiresAt: 2000,
      state: "pending",
      githubMutation: { operation, repository: "fixture/selected", repositoryId: 7 },
    };
    expect(
      isDesktopChatStreamEvent({
        event: "tool-write-approval",
        data: { call, approval, messageId: "message-1" },
      }),
    ).toBe(accepted);
  },
);

it("refuses a write-call argument accessor without propagating its private exception", () => {
  const call = { id: "call-1", name: "jira_comment" };
  Object.defineProperty(call, "arguments", {
    enumerable: true,
    get: (): never => {
      throw new TypeError("private-argument-canary");
    },
  });
  expect(
    isDesktopChatStreamEvent({
      event: "tool-write-approval",
      data: {
        messageId: "message-1",
        call,
        approval: {},
      },
    }),
  ).toBe(false);
});

it("admits MCP consent and write cards without accepting mixed identities or private data", () => {
  const grant = {
    kind: "mcp-chat-read",
    grantId: "grant-1",
    chatId: "chat-1",
    configurationDigest: "a".repeat(64),
    state: "pending",
    disclosureVersion: "mcp-chat-read-v1",
    requestedAt: 1000,
    expiresAt: 2000,
  };
  const read = (value: unknown): boolean =>
    isDesktopChatStreamEvent({
      event: "tool-read-consent",
      data: { messageId: "message-1", grant: value },
    });
  expect(read(grant)).toBe(true);
  for (const patch of [
    { podId: "pod-1" },
    { actorDigest: "f".repeat(64) },
    { configurationDigest: "bad" },
    { disclosureVersion: "jira-chat-read-v1" },
    { kind: "jira-chat-read" },
  ])
    expect(read({ ...grant, ...patch })).toBe(false);
  expect(read(Object.create(grant))).toBe(false);
  const approval = {
    kind: "mcp-chat-write",
    approvalId: "approval-1",
    chatId: "chat-1",
    configurationDigest: "a".repeat(64),
    invocationId: "invocation-1",
    operation: "mcp_fixture_write_123",
    actionDigest: "b".repeat(64),
    requestedAt: 1000,
    expiresAt: 2000,
    state: "pending",
  };
  const call = { id: "call-1", name: approval.operation, arguments: { text: "Synthetic" } };
  const write = (value: unknown): boolean =>
    isDesktopChatStreamEvent({
      event: "tool-write-approval",
      data: { messageId: "message-1", call, approval: value },
    });
  expect(write(approval)).toBe(true);
  for (const patch of [
    { podId: "pod-1" },
    { actorDigest: "f".repeat(64) },
    { configurationDigest: "bad" },
    { operation: "mcp_different_tool" },
    { kind: "jira-chat-write" },
  ])
    expect(write({ ...approval, ...patch })).toBe(false);
});

it("admits a running tool call as it starts and settles, and nothing else on that event", () => {
  const call = { id: "call-1", name: "jira_search", arguments: { jql: "project = SYN" } };
  const exchange = { call };
  const frame = (data: unknown): unknown => ({ event: "tool-exchange", data });
  for (const valid of [
    exchange,
    { call, result: { status: "completed" } },
    { call, mutationOutcome: "unknown" },
  ])
    expect(isDesktopChatStreamEvent(frame({ messageId: "message-1", exchange: valid }))).toBe(true);
  for (const hostile of [
    frame({ exchange }),
    frame({ messageId: "bad id", exchange }),
    frame({ messageId: "message-1" }),
    frame({ messageId: "message-1", exchange, credential: "private" }),
    frame({ messageId: "message-1", exchange: { ...exchange, approval: {} } }),
    frame({ messageId: "message-1", exchange: { call: { ...call, id: 1 } } }),
    frame({ messageId: "message-1", exchange: { call, result: "completed" } }),
    frame({ messageId: "message-1", exchange: { call, mutationOutcome: 1 } }),
  ])
    expect(isDesktopChatStreamEvent(hostile)).toBe(false);
});

it("admits counted batch progress on the draft batch exchange only, and nothing malformed", () => {
  const progress = {
    phase: "drafting",
    draftedCount: 4,
    plannedCount: 10,
    coveredRequirementCount: 8,
    requirementCount: 30,
    failedCount: 1,
  };
  const frame = (name: string, batchProgress: unknown): unknown => ({
    event: "tool-exchange",
    data: {
      messageId: "message-1",
      exchange: { call: { id: "call-1", name, arguments: {} }, batchProgress },
    },
  });
  expect(isChatToolBatchProgress(progress)).toBe(true);
  expect(isDesktopChatStreamEvent(frame("jira_draft_batch", progress))).toBe(true);
  expect(isDesktopChatStreamEvent(frame("jira_search", progress))).toBe(false);
  expect(isDesktopChatStreamEvent(frame("jira_draft", progress))).toBe(false);
  for (const hostile of [
    { ...progress, phase: "finished" },
    { ...progress, draftedCount: -1 },
    { ...progress, draftedCount: 1.5 },
    { ...progress, plannedCount: 5001 },
    { ...progress, draftedCount: 10, failedCount: 1 },
    { ...progress, coveredRequirementCount: 31 },
    { ...progress, extra: "text" },
    { phase: "drafting" },
    [],
    null,
  ]) {
    expect(isChatToolBatchProgress(hostile)).toBe(false);
    expect(isDesktopChatStreamEvent(frame("jira_draft_batch", hostile))).toBe(false);
  }
});

describe("the turn ending record (#4355)", () => {
  const end = {
    reason: "deadline",
    answer: chatTurnEndAnswerFingerprint("This request was not finished."),
    completed: [{ tool: "jira_create", key: "REQ-1" }],
    unconfirmed: [{ tool: "jira_draft", item: 2, state: "uncertain" }],
    unsettled: [{ tool: "jira_transition" }],
    notDone: [],
    moreCount: 0,
    readCount: 3,
    refusedCount: 1,
  };

  it("accepts every closed reason and nothing else", () => {
    for (const reason of CHAT_TOOL_TURN_END_REASONS) {
      expect(isChatToolTurnEnd({ ...end, reason })).toBe(true);
    }
    expect(CHAT_TOOL_TURN_END_REASONS).toHaveLength(9);
    expect(isChatToolTurnEnd({ ...end, reason: "Jira is down" })).toBe(false);
    expect(isChatToolTurnEnd({ ...end, reason: undefined })).toBe(false);
  });

  it.each([
    ["an unknown field", { ...end, extra: true }],
    ["a missing field", { ...end, notDone: undefined }],
    ["a receipt with free text", { ...end, completed: [{ tool: "jira_create", note: "x" }] }],
    ["an empty tool name", { ...end, completed: [{ tool: "" }] }],
    ["an unknown item state", { ...end, notDone: [{ tool: "jira_draft", state: "done" }] }],
    ["a zero item position", { ...end, notDone: [{ tool: "jira_draft", item: 0 }] }],
    ["a negative count", { ...end, readCount: -1 }],
    ["a fractional count", { ...end, refusedCount: 0.5 }],
    ["a list that is not an array", { ...end, unsettled: "jira_transition" }],
    ["an over-long key", { ...end, completed: [{ tool: "t", key: "K".repeat(601) }] }],
    [
      "a list beyond the bound",
      {
        ...end,
        completed: Array.from({ length: CHAT_TURN_END_RECEIPTS_MAX + 1 }, () => ({ tool: "t" })),
      },
    ],
    ["a missing answer fingerprint", { ...end, answer: undefined }],
    ["an answer fingerprint of another shape", { ...end, answer: "not a fingerprint" }],
    ["an array", [end]],
    ["null", null],
  ])("refuses %s", (_name, value) => {
    expect(isChatToolTurnEnd(value)).toBe(false);
  });
});

describe("the answer fingerprint of a turn ending (#4355)", () => {
  it("binds a record to the exact text it was built with", () => {
    const text = "This request was not finished: this turn reached its time limit.";
    expect(chatTurnEndAnswerFingerprint(text)).toBe(chatTurnEndAnswerFingerprint(text));
    expect(chatTurnEndAnswerFingerprint(text)).toMatch(/^\d+:[0-9a-f]{8}$/u);
    for (const other of [`${text} `, text.replace("time", "tame"), "", "Here is the real answer."])
      expect(chatTurnEndAnswerFingerprint(other)).not.toBe(chatTurnEndAnswerFingerprint(text));
  });
});

// Owner decision 2026-11-24: a turn whose older tool results reached the model only as a summary
// says so. The stored record is one closed count, so a malformed one is dropped, never shown.
describe("isChatToolContextElision", () => {
  it("accepts exactly one positive safe-integer count", () => {
    expect(isChatToolContextElision({ elidedResultCount: 1 })).toBe(true);
    expect(isChatToolContextElision({ elidedResultCount: 4_096 })).toBe(true);
  });

  it("rejects an empty, malformed or widened record", () => {
    for (const value of [
      undefined,
      null,
      [],
      "3",
      {},
      { elidedResultCount: 0 },
      { elidedResultCount: -1 },
      { elidedResultCount: 1.5 },
      { elidedResultCount: Number.MAX_SAFE_INTEGER + 1 },
      { elidedResultCount: "2" },
      { elidedResultCount: 2, note: "older results" },
    ]) {
      expect(isChatToolContextElision(value)).toBe(false);
    }
  });
});

describe("cut answer records (#4885)", () => {
  const record = { reason: "length", answer: chatTurnEndAnswerFingerprint("part") } as const;

  it("accepts only the closed reason, a fingerprint and no other key", () => {
    expect(isChatCutAnswer(record)).toBe(true);
    for (const bad of [
      null,
      "length",
      { ...record, reason: "stop" },
      { ...record, answer: "part" },
      { ...record, text: "part" },
    ])
      expect(isChatCutAnswer(bad)).toBe(false);
  });

  it("reads the reason for the exact text only, as the store keeps it", () => {
    // A cut can split an emoji; the store keeps the lone half as U+FFFD.
    expect(chatCutAnswerFingerprint("part \uD83D")).toBe(chatCutAnswerFingerprint("part \uFFFD"));
    expect(chatCutAnswerFingerprint("part \u{1F600}")).not.toBe(
      chatCutAnswerFingerprint("part \uFFFD"),
    );
    expect(chatCutAnswerReason([record], "part")).toBe("length");
    expect(chatCutAnswerReason([record], "part.")).toBeUndefined();
    expect(chatCutAnswerReason(undefined, "part")).toBeUndefined();
  });
});
