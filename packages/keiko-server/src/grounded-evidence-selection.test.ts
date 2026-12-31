import { describe, expect, it } from "vitest";
import type {
  CandidateFile,
  EvidenceAtom,
  OmittedContextEntry,
} from "@oscharko-dev/keiko-contracts";
import {
  CONNECTED_CONTEXT_SCHEMA_VERSION,
  DEFAULT_EXPLORATION_BUDGET,
  validateConnectedContextPack,
} from "@oscharko-dev/keiko-contracts/runtime/connected-context";
import { assembleContextPack, type AssembleInput } from "@oscharko-dev/keiko-workflows";
import { evidenceAtomStableId } from "@oscharko-dev/keiko-workspace";

import {
  certifiedContentPaths,
  pathOnlyEvidencePaths,
  selectGroundedCandidateFiles,
  selectGroundedEvidenceAtoms,
  tracePriority,
} from "./grounded-evidence-selection.js";

import { buildGroundedGatewayMessages } from "./grounded-qa.js";

const NOW = 1_784_653_600_000;

function candidate(scopePath: string, score: number): CandidateFile {
  return { scopePath, score, signals: [], omitted: undefined };
}

function atom(
  scopePath: string,
  score: number,
  startLine: number,
  endLine = startLine,
  suffix = "",
): EvidenceAtom {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    stableId: `atom-${scopePath}-${String(startLine)}-${String(endLine)}-${suffix}`,
    scopePath,
    lineRange: { startLine, endLine },
    score,
    provenance: {
      kind: "lexical-search",
      tool: "repo.searchText",
      queryFingerprint: "query",
    },
    redactionState: "redacted",
    emittedAtMs: NOW,
    ledgerRef: undefined,
  };
}

function pathLevelAtom(scopePath: string, score: number): EvidenceAtom {
  return { ...atom(scopePath, score, 1, 1, "path-level"), lineRange: undefined };
}

function discoveryListing(scopePath: string, queryFingerprint = "query"): EvidenceAtom {
  const listing = pathLevelAtom(scopePath, 1);
  return {
    ...listing,
    provenance: { kind: "file-listing", tool: "repo.findFiles", queryFingerprint },
  };
}

function locatedDefinition(scopePath: string): EvidenceAtom {
  return {
    ...atom(scopePath, 1, 301, 301, "definition"),
    provenance: {
      kind: "lexical-search",
      tool: "repo.symbolFileDiscovery",
      queryFingerprint: "query",
    },
  };
}

function broadCandidates(count = 20): readonly CandidateFile[] {
  return Array.from({ length: count }, (_value, index) =>
    candidate(`src/file-${String(index).padStart(2, "0")}.ts`, 0.5 - index * 0.005),
  );
}

async function assembleSelectedCandidates(
  budget: AssembleInput["budget"],
  initialUsage?: AssembleInput["initialUsage"],
  kept: readonly CandidateFile[] = broadCandidates(),
  evidenceAtoms: readonly EvidenceAtom[] = kept.map((entry) =>
    atom(entry.scopePath, entry.score, 1),
  ),
  protectedContentPaths?: ReadonlySet<string>,
): Promise<Awaited<ReturnType<typeof assembleContextPack>>> {
  const selection = selectGroundedCandidateFiles({
    kept,
    omitted: [],
    scopeKind: "workspace-root",
    filesReadMax: budget.filesReadMax,
    ...(protectedContentPaths === undefined ? {} : { protectedContentPaths }),
    pathOnlyPaths: pathOnlyEvidencePaths(evidenceAtoms),
    nowMs: NOW,
  });
  return assembleContextPack(
    {
      scope: {
        schemaVersion: "1",
        scopeId: "scope",
        workspaceRoot: "/workspace",
        kind: "workspace-root",
        relativePaths: [],
        conversationId: "chat",
        connectedAtMs: NOW,
        explicitConnection: true,
      },
      query: {
        kind: "natural-language",
        text: "describe the modules",
        caseSensitive: false,
        maxResults: 50,
        emittedAtMs: NOW,
      },
      budget,
      atoms: evidenceAtoms,
      ranked: selection.kept,
      omittedFromRanking: selection.omitted,
      excerpts: new Map(kept.map((entry) => [entry.scopePath, `module ${entry.scopePath}`])),
      ...(initialUsage === undefined ? {} : { initialUsage }),
    },
    { nowMs: () => NOW },
  );
}

describe("selectGroundedCandidateFiles", () => {
  it("uses the strongest score after priority reordering for both selection and omission reasons", () => {
    const promoted = candidate("promoted.ts", 0.2);
    const strongest = candidate("strongest.ts", 1);
    const noise = candidate("noise.ts", 0.3);
    const result = selectGroundedCandidateFiles({
      kept: [promoted, strongest, noise],
      omitted: [],
      scopeKind: "workspace-root",
      filesReadMax: null,
      protectedContentPaths: new Set([promoted.scopePath]),
      nowMs: NOW,
    });
    expect(result.kept).toEqual([promoted, strongest]);
    expect(result.omitted).toEqual([
      { scopePath: noise.scopePath, reason: "low-relevance", omittedAtMs: NOW },
    ]);
  });

  it("gives certified actual content capacity before an incidental path-only candidate", async () => {
    const content = atom("fact.txt", 0.1, 1);
    const evidence = [discoveryListing("path-only.txt"), content];
    const protectedPaths = certifiedContentPaths(evidence, [
      { stableId: content.stableId, queryFingerprint: content.provenance.queryFingerprint },
    ]);
    const { pack } = await assembleSelectedCandidates(
      { ...DEFAULT_EXPLORATION_BUDGET, filesReadMax: 1 },
      undefined,
      [candidate("path-only.txt", 0.8), candidate("fact.txt", 0.1)],
      evidence,
      protectedPaths,
    );
    expect(pack.files.map((entry) => entry.scopePath)).toEqual(["fact.txt"]);
    expect(pack.usage.filesRead).toBe(1);
    expect(pack.omitted).toContainEqual({
      scopePath: "path-only.txt",
      reason: "budget-exhausted",
      omittedAtMs: NOW,
    });
    expect(validateConnectedContextPack(pack)).toEqual({ ok: true });
  });

  it("orders complete omission details by shared code-unit order rather than host locale", () => {
    const result = selectGroundedCandidateFiles({
      kept: [candidate("z.ts", 1), candidate("ä.ts", 1), candidate("Z.ts", 1)],
      omitted: [{ scopePath: "中.ts", reason: "ignored", omittedAtMs: NOW }],
      scopeKind: "files",
      filesReadMax: 0,
      nowMs: NOW,
    });
    expect(result.omitted.map((entry) => entry.scopePath)).toEqual([
      "Z.ts",
      "z.ts",
      "ä.ts",
      "中.ts",
    ]);
    expect(result.omitted.map((entry) => entry.reason)).toEqual([
      "budget-exhausted",
      "budget-exhausted",
      "budget-exhausted",
      "ignored",
    ]);
  });

  it("retains the complete certified fact before path-only context under the actual byte budget", async () => {
    const content = atom("fact.txt", 0.1, 1);
    const evidence = [discoveryListing("path-only.txt"), content];
    const protectedPaths = certifiedContentPaths(evidence, [
      { stableId: content.stableId, queryFingerprint: content.provenance.queryFingerprint },
    ]);
    const bytes = new TextEncoder().encode("module fact.txt").byteLength;
    const { pack } = await assembleSelectedCandidates(
      { ...DEFAULT_EXPLORATION_BUDGET, excerptBytesMax: bytes },
      undefined,
      [candidate("path-only.txt", 0.8), candidate("fact.txt", 0.1)],
      evidence,
      protectedPaths,
    );
    expect(pack.files.map((entry) => entry.scopePath)).toEqual(["fact.txt"]);
    expect(pack.files[0]?.excerpts[0]?.content).toBe("module fact.txt");
    expect(pack.usage.excerptBytes).toBe(bytes);
    expect(
      pack.omitted.some(
        (entry) => entry.scopePath === "path-only.txt" && entry.reason === "budget-exhausted",
      ),
    ).toBe(true);
    expect(validateConnectedContextPack(pack)).toEqual({ ok: true });
  });

  it("requires the certified producer identity and actual query fingerprint", () => {
    const exact = atom("exact.txt", 0.1, 1);
    const otherQuery = {
      ...atom("other.txt", 0.1, 1),
      stableId: exact.stableId,
      provenance: { ...exact.provenance, queryFingerprint: "other-query" },
    };
    expect([
      ...certifiedContentPaths(
        [exact, otherQuery, discoveryListing("listing.txt")],
        [
          {
            stableId: exact.stableId,
            queryFingerprint: exact.provenance.queryFingerprint,
          },
        ],
      ),
    ]).toEqual(["exact.txt"]);
  });

  it("retains certified content matches below incidental path scores without promoting unrelated files", () => {
    const kept = [
      candidate("row-256.txt", 0.8),
      candidate("fact.txt", 0.1),
      candidate("noise.txt", 0.09),
    ];
    const selected = selectGroundedCandidateFiles({
      kept,
      omitted: [],
      scopeKind: "workspace-root",
      filesReadMax: null,
      protectedContentPaths: new Set(["fact.txt"]),
      pathOnlyPaths: pathOnlyEvidencePaths([
        discoveryListing("row-256.txt"),
        atom("fact.txt", 0.1, 1),
      ]),
      nowMs: NOW,
    });
    expect(selected.kept.map((file) => file.scopePath)).toEqual(["fact.txt", "row-256.txt"]);
    expect(selected.omitted).toEqual([
      { scopePath: "noise.txt", reason: "low-relevance", omittedAtMs: NOW },
    ]);
    const finite = selectGroundedCandidateFiles({
      kept,
      omitted: [],
      scopeKind: "workspace-root",
      filesReadMax: 1,
      protectedContentPaths: new Set(["fact.txt"]),
      pathOnlyPaths: pathOnlyEvidencePaths([
        discoveryListing("row-256.txt"),
        atom("fact.txt", 0.1, 1),
      ]),
      nowMs: NOW,
    });
    expect(finite.kept.map((file) => file.scopePath)).toEqual(["fact.txt"]);
    expect(finite.omitted).toContainEqual({
      scopePath: "row-256.txt",
      reason: "budget-exhausted",
      omittedAtMs: NOW,
    });
  });

  it("preserves producer-marked explicit priorities before certified content and score filtering", () => {
    const target = candidate("requested-definition.ts", 0.1);
    const content = candidate("incidental-content.ts", 0.8);
    const result = selectGroundedCandidateFiles({
      kept: [target, content],
      omitted: [],
      scopeKind: "workspace-root",
      filesReadMax: 1,
      priorityPaths: new Set([target.scopePath]),
      protectedContentPaths: new Set([content.scopePath]),
      nowMs: NOW,
    });
    expect(result.kept).toEqual([target]);
    expect(result.omitted).toEqual([
      { scopePath: content.scopePath, reason: "budget-exhausted", omittedAtMs: NOW },
    ]);
  });

  it("preserves explicit Files selection order even when later files have certified content", () => {
    const manual = candidate("manual.ts", 0.1);
    const content = candidate("content.ts", 1);
    const result = selectGroundedCandidateFiles({
      kept: [manual, content],
      omitted: [],
      scopeKind: "files",
      filesReadMax: 1,
      protectedContentPaths: new Set([content.scopePath]),
      nowMs: NOW,
    });
    expect(result.kept).toEqual([manual]);
    expect(result.omitted).toEqual([
      { scopePath: content.scopePath, reason: "budget-exhausted", omittedAtMs: NOW },
    ]);
  });

  it("preserves real semantic evidence ahead of certified README content and only demotes pure listings", async () => {
    const readme = atom("README.md", 0.8, 1);
    const semantic: EvidenceAtom = {
      ...atom("implementation.ts", 0.98, 1),
      provenance: {
        kind: "model-rerank",
        tool: "repo.semanticSearch:fixture",
        queryFingerprint: "query",
      },
    };
    const evidence = [semantic, readme, discoveryListing("listing.txt")];
    const protectedPaths = certifiedContentPaths(evidence, [
      { stableId: readme.stableId, queryFingerprint: readme.provenance.queryFingerprint },
    ]);
    const { pack } = await assembleSelectedCandidates(
      { ...DEFAULT_EXPLORATION_BUDGET, filesReadMax: 1 },
      undefined,
      [
        candidate("implementation.ts", 0.98),
        candidate("README.md", 0.8),
        candidate("listing.txt", 0.7),
      ],
      evidence,
      protectedPaths,
    );
    expect([...pathOnlyEvidencePaths(evidence)]).toEqual(["listing.txt"]);
    expect(pack.files.map((entry) => entry.scopePath)).toEqual(["implementation.ts"]);
    expect(pack.files[0]?.excerpts[0]?.atom.provenance.kind).toBe("model-rerank");
    expect(validateConnectedContextPack(pack)).toEqual({ ok: true });
  });

  it("returns an empty selection for empty input and for a zero file budget", () => {
    const empty = selectGroundedCandidateFiles({
      kept: [],
      omitted: [],
      scopeKind: "workspace-root",
      filesReadMax: 32,
      nowMs: NOW,
    });
    const exhausted = selectGroundedCandidateFiles({
      kept: [candidate("src/target.ts", 1)],
      omitted: [],
      scopeKind: "workspace-root",
      filesReadMax: 0,
      nowMs: NOW,
    });

    expect(empty).toEqual({ kept: [], omitted: [] });
    expect(exhausted).toEqual({
      kept: [],
      omitted: [{ scopePath: "src/target.ts", reason: "budget-exhausted", omittedAtMs: NOW }],
    });
  });

  it("keeps the strong implementation and test pair for an exact-symbol-shaped ranking", () => {
    const result = selectGroundedCandidateFiles({
      kept: [
        candidate("scripts/dev-runner.test.mjs", 0.95),
        candidate("scripts/dev-runner.mjs", 0.88),
        candidate("src/readiness.ts", 0.41),
        candidate("src/unrelated.ts", 0.3),
      ],
      omitted: [],
      scopeKind: "workspace-root",
      filesReadMax: 32,
      nowMs: NOW,
    });

    expect(result.kept.map((entry) => entry.scopePath)).toEqual([
      "scripts/dev-runner.test.mjs",
      "scripts/dev-runner.mjs",
    ]);
    expect(result.omitted).toEqual([
      { scopePath: "src/readiness.ts", reason: "low-relevance", omittedAtMs: NOW },
      { scopePath: "src/unrelated.ts", reason: "low-relevance", omittedAtMs: NOW },
    ] satisfies readonly OmittedContextEntry[]);
  });

  it.each(["workspace-root", "directory"] as const)(
    "uses the accepted read budget beyond twelve relevant %s candidates",
    (scopeKind) => {
      const kept = broadCandidates();
      const result = selectGroundedCandidateFiles({
        kept,
        omitted: [],
        scopeKind,
        filesReadMax: 32,
        nowMs: NOW,
      });
      expect(result.kept).toEqual(kept);
      expect(result.omitted).toEqual([]);
    },
  );

  it("reports a real accepted read limit while preserving existing relevance order", () => {
    const kept = broadCandidates(40);
    const result = selectGroundedCandidateFiles({
      kept,
      omitted: [],
      scopeKind: "workspace-root",
      filesReadMax: 16,
      nowMs: NOW,
    });
    expect(result.kept).toEqual(kept.slice(0, 16));
    expect(result.omitted.filter((entry) => entry.reason === "budget-exhausted")).toHaveLength(24);
  });

  it("assembles all relevant files beyond twelve when actual read and byte budgets fit", async () => {
    const { pack } = await assembleSelectedCandidates(DEFAULT_EXPLORATION_BUDGET);
    expect(pack.files).toHaveLength(20);
    expect(pack.usage.filesRead).toBe(20);
    expect(pack.usage.excerptBytes).toBeLessThan(DEFAULT_EXPLORATION_BUDGET.excerptBytesMax);
    expect(pack.omitted).toEqual([]);
    expect(validateConnectedContextPack(pack)).toEqual({ ok: true });
  });

  it("retains the actual excerpt byte bound after broader candidate selection", async () => {
    const { pack } = await assembleSelectedCandidates({
      ...DEFAULT_EXPLORATION_BUDGET,
      excerptBytesMax: 100,
    });
    expect(pack.files.length).toBeGreaterThan(0);
    expect(pack.files.length).toBeLessThan(20);
    expect(pack.usage.excerptBytes).toBeLessThanOrEqual(100);
    expect(pack.omitted.some((entry) => entry.reason === "budget-exhausted")).toBe(true);
    expect(pack.uncertainty.some((entry) => entry.kind === "budget-clipped")).toBe(true);
    expect(validateConnectedContextPack(pack)).toEqual({ ok: true });
  });

  it("keeps budget-omitted candidate bodies out of the actual Gateway prompt", async () => {
    const { pack } = await assembleSelectedCandidates({
      ...DEFAULT_EXPLORATION_BUDGET,
      excerptBytesMax: 100,
    });
    const messages = buildGroundedGatewayMessages("describe the modules", pack, (value) => value);
    const prompt = messages.map((message) => message.content).join("\n");
    expect(prompt).toContain("module src/file-00.ts");
    expect(prompt).not.toContain("module src/file-04.ts");
    expect(prompt).not.toContain("module src/file-19.ts");
  });

  it("preserves the remaining read quota when earlier stages consumed accepted reads", async () => {
    const { pack } = await assembleSelectedCandidates(
      { ...DEFAULT_EXPLORATION_BUDGET, filesReadMax: 4 },
      {
        searchCalls: 1,
        filesRead: 3,
        excerptBytes: 0,
        modelInputTokens: 0,
        modelOutputTokens: 0,
        elapsedMs: 0,
        rerankCalls: 0,
      },
    );
    expect(pack.files).toHaveLength(1);
    expect(pack.usage.filesRead).toBe(4);
    expect(pack.uncertainty.some((entry) => entry.kind === "budget-clipped")).toBe(true);
    expect(validateConnectedContextPack(pack)).toEqual({ ok: true });
  });

  it("does not relative-score-filter files the user selected explicitly", () => {
    const result = selectGroundedCandidateFiles({
      kept: [candidate("a.ts", 0.9), candidate("b.ts", 0.2), candidate("c.ts", 0.18)],
      omitted: [],
      scopeKind: "files",
      filesReadMax: 3,
      nowMs: NOW,
    });

    expect(result.kept.map((entry) => entry.scopePath)).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(result.omitted).toEqual([]);
  });
});

describe("selectGroundedEvidenceAtoms", () => {
  it("leads a score tie with the named frame but keeps stronger hits ahead", () => {
    const path = "src/handler.ts";
    const header = atom(path, 0.8, 1, 15);
    const stronger = atom(path, 0.9, 20);
    const frame: EvidenceAtom = {
      ...atom(path, 0.8, 73),
      provenance: { ...header.provenance, kind: "file-listing", tool: "repo.selectedFile" },
    };
    for (const atoms of [
      [header, frame, stronger],
      [stronger, frame, header],
    ]) {
      expect(selectGroundedEvidenceAtoms(atoms, new Set([path]), "scope")).toEqual([
        stronger,
        frame,
        header,
      ]);
    }
  });

  it("orders equal scores the same in every chat over the same files", () => {
    const orders = Array.from({ length: 6 }, (_, chat) => {
      const scopeId = `cs-${String(chat)}`;
      const withChatId = (entry: EvidenceAtom): EvidenceAtom => ({
        ...entry,
        stableId: evidenceAtomStableId({
          scopeId,
          scopePath: entry.scopePath,
          lineRange: entry.lineRange,
          edge: undefined,
          provenanceKind: entry.provenance.kind,
          provenanceTool: entry.provenance.tool,
          queryFingerprint: entry.provenance.queryFingerprint,
        }),
      });
      const equal = Array.from({ length: 8 }, (_unused, index) =>
        atom("src/a.ts", 0.5, index * 10 + 1, index * 10 + 5),
      );
      const sameRange = equal.map((entry) => ({
        ...entry,
        provenance: { ...entry.provenance, tool: "repo.semanticSearch" },
      }));
      return selectGroundedEvidenceAtoms(
        [...equal, ...sameRange].map(withChatId),
        new Set(["src/a.ts"]),
        scopeId,
      ).map((entry) => [entry.lineRange?.startLine, entry.provenance.tool]);
    });

    expect(orders[0]).toHaveLength(8);
    expect(orders.every((order) => JSON.stringify(order) === JSON.stringify(orders[0]))).toBe(true);
  });

  it("substitutes the located definition for its same-query generic discovery header", () => {
    const definition = locatedDefinition("src/target.ts");
    const selected = selectGroundedEvidenceAtoms(
      [discoveryListing("src/target.ts"), definition],
      new Set(["src/target.ts"]),
      "scope",
      true,
    );
    expect(selected).toEqual([definition]);
  });

  it("keeps generic discovery headers for ordinary overview selection", () => {
    const listing = discoveryListing("src/target.ts");
    const selected = selectGroundedEvidenceAtoms(
      [listing, locatedDefinition("src/target.ts")],
      new Set(["src/target.ts"]),
      "scope",
    );
    expect(selected).toContainEqual(listing);
  });

  it("keeps same-path listing evidence from an independent query", () => {
    const listing = discoveryListing("src/target.ts", "independent-query");
    const selected = selectGroundedEvidenceAtoms(
      [listing, locatedDefinition("src/target.ts")],
      new Set(["src/target.ts"]),
      "scope",
      true,
    );
    expect(selected).toContainEqual(listing);
  });

  it("preserves actual ranged lexical evidence and headers without a located definition", () => {
    const lexical = atom("src/target.ts", 0.9, 1, 4, "actual-match");
    const otherListing = discoveryListing("src/other.ts");
    const selected = selectGroundedEvidenceAtoms(
      [
        discoveryListing("src/target.ts"),
        locatedDefinition("src/target.ts"),
        lexical,
        otherListing,
      ],
      new Set(["src/target.ts", "src/other.ts"]),
      "scope",
      true,
    );
    expect(selected).toContainEqual(lexical);
    expect(selected).toContainEqual(otherListing);
    expect(selected.filter((entry) => entry.lineRange === undefined)).toHaveLength(1);
  });

  it("keeps file-level symbol discovery without a located line at ordinary priority", () => {
    const listing = pathLevelAtom("src/target.ts", 1);
    expect(
      tracePriority({
        ...listing,
        provenance: { ...listing.provenance, tool: "repo.symbolFileDiscovery" },
      }),
    ).toBe(0);
  });
  it("deduplicates equal ranges and retains context-rich windows beside top scores", () => {
    const atoms = [
      atom("src/target.ts", 0.95, 40, 40, "best"),
      atom("src/target.ts", 0.2, 1, 80, "context"),
      atom("src/target.ts", 0.7, 40, 40, "duplicate"),
      ...Array.from({ length: 16 }, (_value, index) =>
        atom("src/target.ts", 0.8 - index * 0.01, 100 + index, 100 + index, String(index)),
      ),
      pathLevelAtom("src/target.ts", 0.01),
      atom("src/decoy.ts", 1, 1),
    ];

    const selected = selectGroundedEvidenceAtoms(atoms, new Set(["src/target.ts"]), "scope");

    expect(selected).toHaveLength(19);
    expect(selected.some((entry) => entry.lineRange?.startLine === 1)).toBe(true);
    expect(selected.filter((entry) => entry.lineRange?.startLine === 40)).toHaveLength(1);
    expect(selected.some((entry) => entry.lineRange === undefined)).toBe(true);
    expect(selected.some((entry) => entry.scopePath === "src/decoy.ts")).toBe(false);
  });

  it.each([
    ["structural", "discovered-symbol-definition"],
    ["lexical-search", "repo.symbolFileDiscovery"],
  ] as const)(
    "retains the %s definition alongside all admitted higher-score ranges",
    (kind, tool) => {
      const definition = {
        ...atom("src/target.ts", 0.1, 400, 426, "definition"),
        provenance: {
          kind,
          tool,
          queryFingerprint: "query",
        },
      };
      const atoms = [
        definition,
        atom("src/target.ts", 0.2, 1, 100, "context-a"),
        atom("src/target.ts", 0.2, 150, 250, "context-b"),
        ...Array.from({ length: 20 }, (_value, index) =>
          atom("src/target.ts", 20 - index, 300 + index, 300 + index, `decoy-${String(index)}`),
        ),
      ];

      const selected = selectGroundedEvidenceAtoms(atoms, new Set(["src/target.ts"]), "scope");

      expect(selected).toHaveLength(23);
      expect(selected.some((entry) => entry.provenance.tool === tool)).toBe(true);
    },
  );

  it("keeps structural trace evidence when it shares a range with a higher raw score", () => {
    const lexical = atom("src/target.ts", 50, 40, 45, "lexical");
    const definition = {
      ...atom("src/target.ts", 0.1, 40, 45, "definition"),
      provenance: {
        kind: "structural" as const,
        tool: "discovered-symbol-definition",
        queryFingerprint: "query",
      },
    };

    const selected = selectGroundedEvidenceAtoms(
      [lexical, definition],
      new Set(["src/target.ts"]),
      "scope",
    );

    expect(selected).toHaveLength(1);
    expect(selected[0]?.provenance.tool).toBe("discovered-symbol-definition");
  });

  it("retains the semantic warning when an identical range has a stronger literal hit", () => {
    const literal = atom("src/a.ts", 1, 23);
    const related: EvidenceAtom = {
      ...atom("src/a.ts", 0.5, 23, 23, "related"),
      provenance: { ...literal.provenance, kind: "semantic-search", tool: "repo.semanticSearch" },
    };
    const selected = selectGroundedEvidenceAtoms(
      [related, literal],
      new Set(["src/a.ts"]),
      "scope",
    );
    expect(selected).toEqual([
      { ...literal, provenance: { ...literal.provenance, includesSemanticContext: true } },
    ]);
  });

  it("preserves the exact line range returned by semantic retrieval", () => {
    const semantic = {
      ...atom("src/target.ts", 0.9, 42, 42, "semantic"),
      provenance: {
        kind: "model-rerank" as const,
        tool: "repo.semanticSearch:configured-repo-semantic-search",
        queryFingerprint: "query",
      },
    };

    const selected = selectGroundedEvidenceAtoms([semantic], new Set(["src/target.ts"]), "scope");

    expect(selected[0]?.lineRange).toEqual({ startLine: 42, endLine: 42 });
  });

  it("preserves the exact source line for lexical evidence instead of citing context lines", () => {
    const lexical = atom("src/target.ts", 0.9, 42, 42, "lexical");

    const selected = selectGroundedEvidenceAtoms([lexical], new Set(["src/target.ts"]), "scope");

    expect(selected[0]?.lineRange).toEqual({ startLine: 42, endLine: 42 });
  });
});
