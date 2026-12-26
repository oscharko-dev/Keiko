import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { binaryNdcgAtK } from "@oscharko-dev/keiko-contracts/runtime/eval-metrics";
import {
  evaluateQualityBudget,
  evaluateCase,
  INCIDENT_RETRIEVAL_CASES,
  runIncidentRegressionProbes,
  INCIDENT_RETRIEVAL_FILES,
  INCIDENT_TEST_PATH,
  WORKSPACE_QUALITY_CASES,
  recallAtK,
  reciprocalRank,
  runLocalKnowledgeQualityCheck,
  runLocalKnowledgeRegressionProbes,
  runRetrievalQualityCheck,
  uniquePathsInOrder,
} from "../check-retrieval-quality.mjs";

function budgetFile() {
  const dir = mkdtempSync(join(tmpdir(), "keiko-retrieval-quality-test-"));
  const path = join(dir, "budget.json");
  writeFileSync(
    path,
    JSON.stringify({
      minTop1Rate: 0,
      minRecallAtK: 0,
      minMrr: 0,
      minNdcgAtK: 0,
      minLineHitRate: 0,
      maxGeneratedLeakCount: 0,
    }),
  );
  return { dir, path };
}

function scorecard(fixtureId, dimensions, retrievalModeCounts = {}) {
  return {
    fixtureId,
    runId: `eval-${fixtureId}`,
    dimensions: {
      recall: 1,
      precision: 1,
      meanReciprocalRank: 1,
      ndcg: 1,
      sourceIsolation: 1,
      citationQuality: 1,
      noEvidenceAccuracy: 1,
      contextBudgetFit: 1,
      latencyMs: 1,
      ...dimensions,
    },
    outcomes: {
      queryCount: 1,
      referenceCount: 1,
      noEvidenceCount: 0,
      expectedNoEvidenceCount: 0,
      noEvidenceReasonCounts: {},
      retrievalModeCounts,
    },
    passed: Object.values(dimensions).every((value) => value >= 1),
  };
}

describe("check-retrieval-quality helpers", () => {
  it("deduplicates paths while preserving first-seen order", () => {
    expect(uniquePathsInOrder(["b.ts", "a.ts", "b.ts", "c.ts", "a.ts"])).toEqual([
      "b.ts",
      "a.ts",
      "c.ts",
    ]);
  });

  it("computes reciprocal rank for the first relevant path", () => {
    expect(reciprocalRank(["a.ts", "b.ts", "c.ts"], ["c.ts"])).toBeCloseTo(1 / 3, 6);
    expect(reciprocalRank(["a.ts", "b.ts"], ["missing.ts"])).toBe(0);
  });

  it("computes recall@k over a binary relevant set", () => {
    expect(recallAtK(["a.ts", "b.ts", "c.ts"], ["b.ts", "d.ts"], 2)).toBe(0.5);
    expect(recallAtK(["a.ts"], [], 5)).toBe(1);
  });

  it("computes nDCG@k with ideal ordering normalized to 1", () => {
    // The gate script used to wrap `binaryNdcgAtK` in a local `ndcgAtK` name; the wrapper was a
    // dead abstraction that also tripped the retrieval-metrics single-owner scan, so it now calls
    // the canonical helper from `@oscharko-dev/keiko-contracts` directly.
    expect(binaryNdcgAtK(["a.ts", "b.ts"], ["a.ts", "b.ts"], 2)).toBe(1);
    expect(binaryNdcgAtK(["x.ts", "a.ts"], ["a.ts"], 2)).toBeCloseTo(1 / Math.log2(3), 6);
  });

  it("reports every failed budget dimension", () => {
    const result = evaluateQualityBudget(
      {
        top1Rate: 0.9,
        recallAtK: 1,
        mrr: 0.9,
        ndcgAtK: 1,
        lineHitRate: 1,
        generatedLeakCount: 1,
        failedCases: ["case-a"],
      },
      {
        minTop1Rate: 1,
        minRecallAtK: 1,
        minMrr: 1,
        minNdcgAtK: 1,
        minLineHitRate: 1,
        maxGeneratedLeakCount: 0,
      },
    );
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual(["top1Rate", "mrr", "generatedLeakCount", "caseFailures"]);
  });

  it("fails closed for non-finite floors, ceilings, and observations", () => {
    const summary = {
      top1Rate: Number.POSITIVE_INFINITY,
      recallAtK: 1,
      mrr: 1,
      ndcgAtK: 1,
      lineHitRate: 1,
      generatedLeakCount: Number.NaN,
      failedCases: [],
    };
    const budget = {
      minTop1Rate: 1,
      minRecallAtK: 1,
      minMrr: 1,
      minNdcgAtK: 1,
      minLineHitRate: 1,
      maxGeneratedLeakCount: Number.POSITIVE_INFINITY,
    };
    expect(evaluateQualityBudget(summary, budget)).toEqual({
      ok: false,
      failures: ["top1Rate", "generatedLeakCount"],
    });
  });

  it("reports failing Local Knowledge retrieval scorecards", async () => {
    const logs = [];
    const result = await runLocalKnowledgeQualityCheck(
      (line) => logs.push(line),
      [{ id: "fixture-a" }],
      () => Promise.resolve(scorecard("fixture-a", { recall: 0 })),
    );

    expect(result.ok).toBe(false);
    expect(result.summary.failedFixtureIds).toEqual(["fixture-a"]);
    expect(logs.some((line) => line.includes("local-knowledge-retrieval-quality failure"))).toBe(
      true,
    );
  });

  it("reports mode-specific Local Knowledge comparison rows from the retrieval gate", async () => {
    const logs = [];
    const fixtures = [
      { id: "exact-technical" },
      { id: "semantic-paraphrase" },
      { id: "mixed-strategy" },
    ];
    // `mixed-strategy` maps to the "fused" row, which requires at least one query where both
    // the lexical and dense lanes contributed ("hybrid" diagnostics mode) — see comparison.ts's
    // fusion-evidence gate. Without it a perfect-recall scorecard alone would not be enough to
    // prove fusion actually happened, matching what production reports for this fixture.
    const retrievalModeCountsFor = (fixtureId) =>
      fixtureId === "mixed-strategy" ? { hybrid: 1 } : {};
    const result = await runLocalKnowledgeQualityCheck(
      (line) => logs.push(line),
      fixtures,
      (fixture) => Promise.resolve(scorecard(fixture.id, {}, retrievalModeCountsFor(fixture.id))),
    );

    expect(result.ok).toBe(true);
    expect(logs).toContain(
      "local-knowledge-retrieval-comparison report: # Local Knowledge Retrieval Mode Comparison",
    );
    expect(logs.some((line) => line.includes("| lexical | exact-technical |"))).toBe(true);
    expect(logs.some((line) => line.includes("| vector | semantic-paraphrase |"))).toBe(true);
    expect(logs.some((line) => line.includes("| fused | mixed-strategy |"))).toBe(true);
  });

  it("fails the fused comparison row when no query shows genuine hybrid fusion", async () => {
    const logs = [];
    const fixtures = [{ id: "mixed-strategy" }];
    const result = await runLocalKnowledgeQualityCheck(
      (line) => logs.push(line),
      fixtures,
      (fixture) => Promise.resolve(scorecard(fixture.id, {}, { "dense-only": 1 })),
    );

    expect(result.ok).toBe(false);
    expect(
      logs.some((line) => line.includes("local-knowledge-retrieval-comparison failure: fused:")),
    ).toBe(true);
    expect(logs.some((line) => line.includes("hybrid-queries=0"))).toBe(true);
  });

  it("fails the aggregate gate when the Local Knowledge branch regresses", async () => {
    const { dir, path } = budgetFile();
    const failures = [];
    try {
      await runRetrievalQualityCheck({
        budgetPath: path,
        workspaceCases: [],
        log: () => undefined,
        fail: (message) => failures.push(message),
        localKnowledgeQualityCheck: () =>
          Promise.resolve({
            ok: false,
            summary: { failedFixtureIds: ["fixture-a"] },
            scorecards: [],
          }),
        regressionProbes: () => Promise.resolve({ ok: true, tautological: [], probed: 1 }),
        workspaceRegressionProbes: healthyIncidentProbes,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(failures).toEqual(["local knowledge quality failed: fixture-a"]);
  });
});

// The real incident probes search every fixture for seconds. The gate itself runs them all, and a
// test of its own below runs real ones; a test of another branch must not wait for them.
function healthyIncidentProbes() {
  return Promise.resolve({ ok: true, tautological: [], probed: 1 });
}

function probeFixture(id) {
  return {
    id,
    description: "regression probe sample",
    capsules: [
      {
        id: "cap-probe",
        displayName: "Probe",
        answerGroundingPolicy: "best-effort",
        embeddingModelIdentity: { provider: "eval", modelId: "m", vectorDimensions: 16 },
        sources: [
          {
            id: "src-probe",
            documents: [
              {
                id: "doc-probe",
                safeDisplayName: "probe.md",
                parsedUnits: [],
                chunks: [
                  { id: "c-gold", text: "gold" },
                  { id: "c-decoy", text: "decoy" },
                ],
              },
            ],
          },
        ],
      },
    ],
    queries: [
      {
        id: "q-probe",
        text: "probe",
        scope: { kind: "capsule", capsuleId: "cap-probe" },
        expectedChunkIds: ["c-gold"],
        topK: 1,
      },
    ],
  };
}

describe("check-retrieval-quality regression probes", () => {
  it("passes when genuinely bad outputs drop below the pass floors without changing goldens", async () => {
    const logs = [];
    const fixture = probeFixture("exact-technical");
    const result = await runLocalKnowledgeRegressionProbes(
      (line) => logs.push(line),
      [fixture],
      (received) => {
        expect(received).toBe(fixture);
        expect(received.queries[0].expectedChunkIds).toEqual(["c-gold"]);
        return Promise.resolve(scorecard("exact-technical", { recall: 0, ndcg: 0 }));
      },
      ["exact-technical"],
    );

    expect(result).toEqual({ ok: true, tautological: [], probed: 1, unresolved: [], skipped: [] });
    expect(logs.some((line) => line.includes("observed=below-floors"))).toBe(true);
  });

  it("flags a tautological gate when a regressed probe still clears the floors", async () => {
    const result = await runLocalKnowledgeRegressionProbes(
      () => undefined,
      [probeFixture("semantic-paraphrase")],
      () => Promise.resolve(scorecard("semantic-paraphrase", {})),
      ["semantic-paraphrase"],
    );

    expect(result.ok).toBe(false);
    expect(result.tautological).toEqual(["semantic-paraphrase"]);
  });

  it("reports probed=0 when no probe fixtures match the registry", async () => {
    const result = await runLocalKnowledgeRegressionProbes(
      () => undefined,
      [probeFixture("unrelated-fixture")],
      () => Promise.reject(new Error("runner must not be called")),
      ["exact-technical"],
    );

    expect(result).toEqual({
      ok: false,
      tautological: [],
      probed: 0,
      unresolved: ["exact-technical"],
      skipped: [],
    });
  });

  it("fails closed when a registered probe id does not resolve to any fixture (AUDIT-E1858-OPT-001)", async () => {
    const logs = [];
    const result = await runLocalKnowledgeRegressionProbes(
      (line) => logs.push(line),
      [probeFixture("exact-technical")],
      () => Promise.resolve(scorecard("exact-technical", { recall: 0, ndcg: 0 })),
      ["exact-technical", "typo-id-that-does-not-exist"],
    );

    expect(result).toEqual({
      ok: false,
      tautological: [],
      probed: 1,
      unresolved: ["typo-id-that-does-not-exist"],
      skipped: [],
    });
    expect(logs.some((line) => line.includes("unresolved probe fixture ids"))).toBe(true);
  });

  it("fails the aggregate gate when the regression probes are tautological", async () => {
    const { dir, path } = budgetFile();
    const failures = [];
    try {
      await runRetrievalQualityCheck({
        budgetPath: path,
        workspaceCases: [],
        log: () => undefined,
        fail: (message) => failures.push(message),
        localKnowledgeQualityCheck: () =>
          Promise.resolve({ ok: true, summary: { failedFixtureIds: [] }, scorecards: [] }),
        regressionProbes: () =>
          Promise.resolve({ ok: false, tautological: ["exact-technical"], probed: 1 }),
        workspaceRegressionProbes: healthyIncidentProbes,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(failures).toEqual([
      "local knowledge regression probes were tautological: exact-technical",
    ]);
  });
});

describe("incident retrieval fixture schema (#3882)", () => {
  it("contains every required incident family with the known assertion on line 26", () => {
    const prefixes = new Set(
      INCIDENT_RETRIEVAL_CASES.map((fixture) => fixture.id.replace(/-(?:de|en)$/u, "")),
    );
    expect([...prefixes]).toEqual([
      "explicit-relative-path",
      "bare-basename-collision",
      "vitest-stack-trace-node-modules",
      "path-only-in-previous-assistant-answer",
      "conversational-orientation-follow-up",
      "floor-outlier-explicit-file",
      "generated-and-node-modules-ignored",
    ]);
    expect(INCIDENT_RETRIEVAL_FILES[INCIDENT_TEST_PATH].split("\n")[25]).toContain("toBe(true)");
    expect(Object.keys(INCIDENT_RETRIEVAL_FILES)).toContain(
      "node_modules/@vitest/runner/dist/chunk-hooks.js",
    );
  });

  it("preserves the historical lexical behavior when history is absent or empty", async () => {
    const fixture = WORKSPACE_QUALITY_CASES[0];
    const original = await evaluateCase(fixture);
    expect(await evaluateCase({ ...fixture, history: [] })).toEqual(original);
  });

  it("detects omitted addressed evidence and generated leakage without changing goldens", async () => {
    const fixtures = INCIDENT_RETRIEVAL_CASES.filter(
      (entry) =>
        entry.id === "explicit-relative-path-en" ||
        entry.id === "generated-and-node-modules-ignored",
    );
    const result = await runIncidentRegressionProbes(() => undefined, fixtures);
    expect(result).toEqual({ ok: true, tautological: [], probed: 2, unresolved: [], skipped: [] });
    expect(fixtures[0].relevantPaths).toHaveLength(1);
  });

  it("keeps the generated-file exclusion as a reachable healthy control", async () => {
    const fixture = INCIDENT_RETRIEVAL_CASES.find(
      (entry) => entry.id === "generated-and-node-modules-ignored",
    );
    const result = await evaluateCase(fixture);
    expect(result.generatedLeakCount).toBe(0);
    expect(result.topHit).toBe(true);
    expect(result.lineHit).toBe(true);
  });
});
