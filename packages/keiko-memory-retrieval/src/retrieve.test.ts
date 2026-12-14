import { describe, expect, it } from "vitest";

import { retrieveMemoryContext } from "./retrieve.js";
import { RetrievalError } from "./errors.js";
import type { MemoryQueryPort, MemoryRetrievalRequest } from "./types.js";
import { buildEdge, buildRecord, memoryId, projectScope, userScope } from "./_support.js";
import type { MemoryRecord, MemoryScope } from "@oscharko-dev/keiko-contracts/memory";

const now = 7 * 86_400_000;

function portReturning(byScopeKey: Record<string, readonly MemoryRecord[]>): {
  readonly port: MemoryQueryPort;
  readonly calledScopes: readonly MemoryScope[];
} {
  const calls: MemoryScope[] = [];
  const port: MemoryQueryPort = {
    listByScope: (scope) => {
      calls.push(scope);
      const key = scopeKey(scope);
      return byScopeKey[key] ?? [];
    },
  };
  return { port, calledScopes: calls };
}

function scopeKey(scope: MemoryScope): string {
  switch (scope.kind) {
    case "user":
      return `user:${scope.userId}`;
    case "workspace":
      return `workspace:${scope.workspaceId}`;
    case "project":
      return `project:${scope.projectId}`;
    case "workflow":
      return `workflow:${scope.workflowDefinitionId}`;
    case "global":
      return "global";
  }
}

function baseRequest(overrides: Partial<MemoryRetrievalRequest> = {}): MemoryRetrievalRequest {
  return { scopes: [userScope()], nowMs: now, ...overrides };
}

describe("retrieveMemoryContext — input validation", () => {
  it("throws RetrievalError('empty-scopes') when scopes is empty", () => {
    const { port } = portReturning({});
    expect(() => retrieveMemoryContext({ scopes: [], nowMs: now }, port)).toThrow(RetrievalError);
  });

  it("throws RetrievalError('invalid-budget') when budgetTokens is negative", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ budgetTokens: -1 }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-budget");
    }
  });

  it("throws RetrievalError('invalid-weight') when a weight is negative", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ recencyWeight: -0.1 }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-weight");
    }
  });

  it("throws RetrievalError('invalid-weight') when a weight is not finite", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ recencyWeight: Number.POSITIVE_INFINITY }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-weight");
    }
  });

  it("throws RetrievalError('invalid-budget') when budgetTokens is not an integer", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ budgetTokens: 1.5 }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-budget");
    }
  });

  it("throws RetrievalError('invalid-budget') when maxIncluded is not finite", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ maxIncluded: Number.NaN }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-budget");
    }
  });

  it("throws RetrievalError('invalid-threshold') when staleConfidenceThreshold is NaN", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ staleConfidenceThreshold: Number.NaN }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-threshold");
    }
  });

  it("throws RetrievalError('invalid-threshold') when staleConfidenceThreshold is out of range", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ staleConfidenceThreshold: 1.1 }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-threshold");
    }
  });

  it("throws RetrievalError('invalid-threshold') when semanticMinScore is out of range", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ semanticMinScore: 1.1 }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-threshold");
    }
  });

  // #2906 KEIKO-0574 — nowMs is required, but exponentialDecay's ageMs<=0 guard is false for
  // NaN so an invalid clock silently produces a NaN decay score. Validate at the boundary.
  it("throws RetrievalError('invalid-clock') when nowMs is NaN", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext({ scopes: [userScope()], nowMs: Number.NaN }, port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-clock");
    }
  });

  it("throws RetrievalError('invalid-clock') when nowMs is +Infinity", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext({ scopes: [userScope()], nowMs: Number.POSITIVE_INFINITY }, port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-clock");
    }
  });

  // #2906 round-3 review — finiteness alone still accepted a negative epoch. With nowMs = -1,
  // every normal positive validUntil reads as "in the future" (re-admitting an already-expired
  // memory) and recency treats every record as future/fresh, instead of failing closed at the
  // same boundary the NaN/+Infinity cases above already guard.
  it("throws RetrievalError('invalid-clock') when nowMs is negative", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext({ scopes: [userScope()], nowMs: -1 }, port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-clock");
    }
  });

  // #2906 KEIKO-0696 — mmrLambda was the only numeric tuning field without validation; NaN
  // silently degraded reorderByMmr to always-pick-first-remaining instead of failing closed.
  it("throws RetrievalError('invalid-threshold') when mmrLambda is NaN", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ mmrLambda: Number.NaN, embeddingById: new Map() }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-threshold");
    }
  });

  it("throws RetrievalError('invalid-threshold') when mmrLambda is out of [0, 1]", () => {
    const { port } = portReturning({});
    try {
      retrieveMemoryContext(baseRequest({ mmrLambda: 1.5 }), port);
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(RetrievalError);
      expect((e as RetrievalError).code).toBe("invalid-threshold");
    }
  });

  it("wraps port failures as RetrievalError('port-failure') with cause preserved", () => {
    const root = new Error("port boom");
    const port: MemoryQueryPort = {
      listByScope: () => {
        throw root;
      },
    };
    try {
      retrieveMemoryContext(baseRequest(), port);
      throw new Error("expected throw");
    } catch (e) {
      const err = e as RetrievalError;
      expect(err.code).toBe("port-failure");
      expect(err.cause).toBe(root);
    }
  });
});

describe("retrieveMemoryContext — AC1 exact preference retrieval", () => {
  it("returns a user-scope preference matched by query text at rank 1", () => {
    const pref = buildRecord({
      id: "pref",
      type: "preference",
      body: "always use vitest for new tests",
      updatedAt: now,
    });
    const { port } = portReturning({ "user:u1": [pref] });
    const result = retrieveMemoryContext(
      baseRequest({ queryText: "vitest tests", budgetTokens: 200 }),
      port,
    );
    expect(result.included[0]?.memoryId).toBe(memoryId("pref"));
    expect(result.contextBlock.text).toMatch(/vitest/);
  });
});

describe("retrieveMemoryContext — AC2 project-scoped decisions", () => {
  it("returns only project-scoped records when scope is project", () => {
    const decision = buildRecord({
      id: "d1",
      scope: projectScope(),
      type: "decision",
      body: "chose pnpm over npm",
      updatedAt: now,
    });
    const { port } = portReturning({ "project:p1": [decision] });
    const result = retrieveMemoryContext(
      { scopes: [projectScope()], nowMs: now, queryText: "pnpm" },
      port,
    );
    expect(result.included).toHaveLength(1);
    expect(result.included[0]?.memoryId).toBe(memoryId("d1"));
  });
});

describe("retrieveMemoryContext — AC3 correction outranks older fact", () => {
  it("places a newer correction above an older semantic-fact on the same topic", () => {
    const oldFact = buildRecord({
      id: "fact",
      type: "semantic-fact",
      body: "user prefers dark mode",
      updatedAt: now - 30 * 86_400_000,
      capturedAt: now - 30 * 86_400_000,
      createdAt: now - 30 * 86_400_000,
    });
    const correction = buildRecord({
      id: "correction",
      type: "correction",
      body: "user prefers dark mode",
      updatedAt: now,
      capturedAt: now,
      createdAt: now,
    });
    const { port } = portReturning({ "user:u1": [oldFact, correction] });
    const result = retrieveMemoryContext(
      baseRequest({ queryText: "dark mode", budgetTokens: 200 }),
      port,
    );
    expect(result.included[0]?.memoryId).toBe(memoryId("correction"));
    expect(result.included[1]?.memoryId).toBe(memoryId("fact"));
  });
});

describe("retrieveMemoryContext — AC4 stale suppression", () => {
  it.each([
    [-1, 0],
    [0, 1],
  ] as const)("applies the validity start at offset %i", (offset, expected) => {
    const record = buildRecord({ id: "scheduled", validFrom: now, status: "accepted" });
    const { port } = portReturning({ "user:u1": [record] });
    const result = retrieveMemoryContext(
      baseRequest({ nowMs: now + offset, budgetTokens: 200 }),
      port,
    );
    expect(result.included).toHaveLength(expected);
  });

  it("omits archived/forgotten/expired/low-confidence with reason suppressed-by-status", () => {
    const fresh = buildRecord({ id: "ok", updatedAt: now });
    const archived = buildRecord({ id: "arch", status: "archived" });
    const forgotten = buildRecord({ id: "forg", status: "forgotten" });
    const expired = buildRecord({ id: "exp", validFrom: 0, validUntil: now - 1 });
    const lowConf = buildRecord({ id: "low", confidence: 0.2 });
    const { port } = portReturning({
      "user:u1": [fresh, archived, forgotten, expired, lowConf],
    });
    const result = retrieveMemoryContext(baseRequest({ budgetTokens: 500 }), port);
    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("ok")]);
    const omittedIds = result.omitted.map((o) => o.memoryId);
    expect(omittedIds).toContain(memoryId("arch"));
    expect(omittedIds).toContain(memoryId("forg"));
    expect(omittedIds).toContain(memoryId("exp"));
    expect(omittedIds).toContain(memoryId("low"));
    for (const o of result.omitted) {
      expect(o.reason).toBe("suppressed-by-status");
      expect(o.suppressionDetail).toBeDefined();
    }
  });

  it("omits proposed memories from retrieval results", () => {
    const accepted = buildRecord({ id: "accepted", body: "formatter is biome", updatedAt: now });
    const proposed = buildRecord({
      id: "proposed",
      status: "proposed",
      body: "formatter unique-token-xyz is biome",
      updatedAt: now,
    });
    const { port } = portReturning({ "user:u1": [accepted, proposed] });
    const result = retrieveMemoryContext(
      baseRequest({ queryText: "Which formatter should I use?", budgetTokens: 500 }),
      port,
    );
    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("accepted")]);
    expect(result.contextBlock.text).not.toContain("unique-token-xyz");
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("proposed"),
      reason: "suppressed-by-status",
      suppressionDetail: "proposed",
    });
  });

  it("omits superseded memories by default", () => {
    const accepted = buildRecord({ id: "accepted", body: "formatter is biome", updatedAt: now });
    const superseded = buildRecord({
      id: "superseded",
      status: "superseded",
      body: "formatter unique-token-superseded is prettier",
      updatedAt: now,
    });
    const { port } = portReturning({ "user:u1": [accepted, superseded] });
    const result = retrieveMemoryContext(baseRequest({ budgetTokens: 500 }), port);

    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("accepted")]);
    expect(result.contextBlock.text).not.toContain("unique-token-superseded");
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("superseded"),
      reason: "suppressed-by-status",
      suppressionDetail: "superseded",
    });
  });

  it("includes superseded memories only when explicitly requested", () => {
    const superseded = buildRecord({
      id: "superseded",
      status: "superseded",
      body: "formatter is prettier",
      updatedAt: now,
    });
    const { port } = portReturning({ "user:u1": [superseded] });
    const result = retrieveMemoryContext(
      baseRequest({ includeSuperseded: true, budgetTokens: 500 }),
      port,
    );

    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("superseded")]);
    expect(result.omitted).toEqual([]);
  });

  it("keeps accepted corrections visible under the original memory type filter", () => {
    const oldPreference = buildRecord({
      id: "old-pref",
      type: "preference",
      status: "superseded",
      body: "package manager is yarn",
      updatedAt: now - 10,
    });
    const correctedPreference = buildRecord({
      id: "corrected-pref",
      type: "preference",
      sourceKind: "accepted-correction",
      body: "package manager is npm ci",
      updatedAt: now,
    });
    const { port } = portReturning({ "user:u1": [oldPreference, correctedPreference] });
    const result = retrieveMemoryContext(
      baseRequest({ types: ["preference"], queryText: "package manager", budgetTokens: 500 }),
      port,
    );

    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("corrected-pref")]);
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("old-pref"),
      reason: "suppressed-by-status",
      suppressionDetail: "superseded",
    });
  });

  it("reads expired rows in their own window for explainable omissions", () => {
    const optionsSeen: unknown[] = [];
    const expired = buildRecord({ id: "exp", validFrom: 0, validUntil: now - 1 });
    const port: MemoryQueryPort = {
      listByScope: (_scope, options) => {
        optionsSeen.push(options);
        return [expired];
      },
    };
    const result = retrieveMemoryContext(baseRequest({ budgetTokens: 500 }), port);
    // Validity is decided before the bound: one window of records valid at the request's clock,
    // and one of expired records read only to omit them with their reason (#4698 review).
    const shared = {
      includeForgotten: true,
      includeArchived: true,
      includeSuperseded: false,
      nowMs: now,
      maxResults: 500,
    };
    expect(optionsSeen).toEqual([
      { ...shared, includeExpired: false },
      { ...shared, expiredOnly: true },
    ]);
    expect(result.included).toEqual([]);
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("exp"),
      reason: "suppressed-by-status",
      suppressionDetail: "expired",
    });
  });
});

describe("retrieveMemoryContext — expired rows read as fields only", () => {
  // #4698 review: expired rows are only omitted, so a port that offers their fields alone never
  // opens their bodies; a row whose body could not be read never fails a healthy recall.
  it("omits expired rows from their fields and never reads their bodies", () => {
    const live = buildRecord({
      id: "live",
      type: "preference",
      body: "prefer vitest for unit tests",
    });
    const expiredOnlyReads: unknown[] = [];
    const port: MemoryQueryPort = {
      listByScope: (_scope, options) => {
        if (options?.expiredOnly === true) {
          expiredOnlyReads.push(options);
          throw new Error("an expired row's body cannot be read");
        }
        return [live];
      },
      listExpiredByScope: () => [
        {
          id: memoryId("exp"),
          type: "preference",
          status: "accepted",
          validity: { validFrom: 0, validUntil: now - 1 },
        },
        {
          id: memoryId("old"),
          type: "preference",
          status: "superseded",
          validity: { validFrom: 0, validUntil: now - 1 },
        },
        {
          id: memoryId("fact"),
          type: "correction",
          status: "accepted",
          validity: { validFrom: 0, validUntil: now - 1 },
        },
      ],
    };
    const result = retrieveMemoryContext(
      baseRequest({ queryText: "vitest unit tests", budgetTokens: 500, types: ["preference"] }),
      port,
    );
    expect(expiredOnlyReads).toEqual([]);
    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("live")]);
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("exp"),
      reason: "suppressed-by-status",
      suppressionDetail: "expired",
    });
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("old"),
      reason: "suppressed-by-status",
      suppressionDetail: "superseded",
    });
    expect(result.omitted).toContainEqual({ memoryId: memoryId("fact"), reason: "type-filtered" });
  });
});

describe("retrieveMemoryContext — no-memory short-circuit", () => {
  it("does not fetch any scopes when maxIncluded is 0", () => {
    const { port, calledScopes } = portReturning({
      "user:u1": [buildRecord({ id: "pref", body: "prefer vitest" })],
    });
    const result = retrieveMemoryContext(baseRequest({ maxIncluded: 0, budgetTokens: 200 }), port);
    expect(calledScopes).toEqual([]);
    expect(result.included).toEqual([]);
    expect(result.contextBlock.text).toBe("");
    expect(result.budget).toEqual({ tokens: 200, used: 0 });
  });

  it("does not fetch any scopes when budgetTokens is 0", () => {
    const { port, calledScopes } = portReturning({
      "user:u1": [buildRecord({ id: "pref", body: "prefer vitest" })],
    });
    const result = retrieveMemoryContext(baseRequest({ budgetTokens: 0 }), port);
    expect(calledScopes).toEqual([]);
    expect(result.included).toEqual([]);
    expect(result.contextBlock.text).toBe("");
    expect(result.budget).toEqual({ tokens: 0, used: 0 });
  });
});

describe("retrieveMemoryContext — AC5 budget pressure", () => {
  it("under low budget, surfaces budget-exceeded omissions", () => {
    const records = Array.from({ length: 30 }, (_, i) =>
      buildRecord({
        id: `m${String(i)}`,
        body: "alpha beta gamma delta epsilon zeta eta theta iota kappa",
        updatedAt: now - i,
      }),
    );
    const { port } = portReturning({ "user:u1": records });
    const result = retrieveMemoryContext(baseRequest({ budgetTokens: 20, maxIncluded: 12 }), port);
    expect(result.budget.used).toBeLessThanOrEqual(20);
    const overflowOmissions = result.omitted.filter((o) => o.reason === "budget-exceeded");
    expect(overflowOmissions.length).toBeGreaterThan(0);
  });
});

describe("retrieveMemoryContext — AC6 cross-scope isolation", () => {
  it("never queries a scope not present in request.scopes", () => {
    const userRecord = buildRecord({ id: "u", scope: userScope() });
    const projectRecord = buildRecord({ id: "p", scope: projectScope() });
    const { port, calledScopes } = portReturning({
      "user:u1": [userRecord],
      "project:p1": [projectRecord],
    });
    const result = retrieveMemoryContext({ scopes: [userScope()], nowMs: now }, port);
    // Each scope is read in two windows (valid, expired); every read stays on the authorised scope.
    expect(calledScopes).toHaveLength(2);
    expect(calledScopes.every((scope) => scopeKey(scope) === "user:u1")).toBe(true);
    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("u")]);
    expect(result.included.map((i) => i.memoryId)).not.toContain(memoryId("p"));
  });
});

describe("retrieveMemoryContext — AC7 no-memory result", () => {
  it("returns a clean empty result when the port has nothing", () => {
    const { port } = portReturning({});
    const result = retrieveMemoryContext(baseRequest(), port);
    expect(result.included).toEqual([]);
    expect(result.omitted).toEqual([]);
    expect(result.contextBlock.text).toBe("");
    expect(result.contextBlock.memories).toEqual([]);
    expect(result.budget.used).toBe(0);
    expect(result.request.scopes).toHaveLength(1);
  });
});

describe("retrieveMemoryContext — type filter + explainability + determinism", () => {
  it("omits records whose type is not in request.types with reason type-filtered", () => {
    const fact = buildRecord({ id: "f", type: "semantic-fact" });
    const decision = buildRecord({ id: "d", type: "decision" });
    const { port } = portReturning({ "user:u1": [fact, decision] });
    const result = retrieveMemoryContext(baseRequest({ types: ["decision"] }), port);
    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("d")]);
    expect(result.omitted.map((o) => o.memoryId)).toEqual([memoryId("f")]);
    expect(result.omitted[0]?.reason).toBe("type-filtered");
  });

  it("every included carries inclusionReason and every omitted carries a reason", () => {
    const ok = buildRecord({ id: "ok", updatedAt: now });
    const bad = buildRecord({ id: "bad", status: "archived" });
    const { port } = portReturning({ "user:u1": [ok, bad] });
    const result = retrieveMemoryContext(baseRequest(), port);
    for (const i of result.included) expect(i.inclusionReason.length).toBeGreaterThan(0);
    for (const o of result.omitted) expect(o.reason.length).toBeGreaterThan(0);
  });

  it("is deterministic: same request + port responses -> byte-equal output", () => {
    const a = buildRecord({ id: "a", body: "alpha", updatedAt: now });
    const b = buildRecord({ id: "b", body: "beta", updatedAt: now });
    const { port: p1 } = portReturning({ "user:u1": [a, b] });
    const { port: p2 } = portReturning({ "user:u1": [a, b] });
    const r1 = retrieveMemoryContext(baseRequest({ queryText: "alpha" }), p1);
    const r2 = retrieveMemoryContext(baseRequest({ queryText: "alpha" }), p2);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
  });

  it("dedupes by memoryId across multiple scopes that return the same record", () => {
    const m = buildRecord({ id: "shared", scope: userScope() });
    const { port } = portReturning({
      "user:u1": [m],
      "project:p1": [m],
    });
    const result = retrieveMemoryContext(
      { scopes: [userScope(), projectScope()], nowMs: now },
      port,
    );
    expect(result.included.filter((i) => i.memoryId === memoryId("shared"))).toHaveLength(1);
  });

  it("omits accepted memories with zero lexical and semantic relevance when a query is present", () => {
    const formatter = buildRecord({
      id: "formatter",
      body: "the formatter is biome",
      updatedAt: now,
      confidence: 0.95,
    });
    const schedule = buildRecord({
      id: "schedule",
      body: "deploys happen on Tuesdays",
      updatedAt: now,
      confidence: 0.95,
    });
    const { port } = portReturning({ "user:u1": [formatter, schedule] });
    const result = retrieveMemoryContext(
      baseRequest({ queryText: "Which formatter should I use?", budgetTokens: 500 }),
      port,
    );
    expect(result.included.map((i) => i.memoryId)).toEqual([memoryId("formatter")]);
    expect(result.contextBlock.text).not.toContain("deploys happen on Tuesdays");
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("schedule"),
      reason: "below-threshold",
    });
  });

  // The relevance floor enumerates the three QUERY-DERIVED subscores (relevance/semantic/graph) to
  // decide an entry is untouched by this turn. The ranker computes `pinned` and `correction`
  // independently of query overlap — that is their entire purpose — so a floor that ignores them
  // drops the two highest-authority signals on any turn whose wording happens not to overlap them,
  // and chat-handlers.ts sets queryText to the raw user message on EVERY turn.
  it("keeps pinned and correction memories under the relevance floor while still omitting ordinary ones", () => {
    const pinned = buildRecord({
      id: "pinned",
      body: "deploys happen on Tuesdays",
      type: "episodic",
      pinned: true,
      updatedAt: now,
      confidence: 0.95,
    });
    const correction = buildRecord({
      id: "correction",
      body: "invoices live in the legacy archive",
      sourceKind: "accepted-correction",
      updatedAt: now,
      confidence: 0.95,
    });
    const ordinary = buildRecord({
      id: "ordinary",
      body: "the office plants are watered weekly",
      updatedAt: now,
      confidence: 0.95,
    });
    const { port } = portReturning({ "user:u1": [pinned, correction, ordinary] });
    const result = retrieveMemoryContext(
      baseRequest({ queryText: "Which formatter should I use?", budgetTokens: 500 }),
      port,
    );
    expect(result.included.map((i) => i.memoryId)).toEqual(
      expect.arrayContaining([memoryId("pinned"), memoryId("correction")]),
    );
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("ordinary"),
      reason: "below-threshold",
    });
    expect(result.omitted.map((o) => o.memoryId)).not.toContain(memoryId("pinned"));
    expect(result.omitted.map((o) => o.memoryId)).not.toContain(memoryId("correction"));
  });

  it("treats semantic scores below the configured floor as absent", () => {
    const semanticOnly = buildRecord({
      id: "semantic-low",
      body: "stores invoices in a legacy archive",
      updatedAt: now,
      confidence: 0.95,
    });
    const { port } = portReturning({ "user:u1": [semanticOnly] });
    const result = retrieveMemoryContext(
      baseRequest({
        queryText: "completely unrelated query",
        semanticById: new Map([[memoryId("semantic-low"), 0.2]]),
        semanticMinScore: 0.3,
        budgetTokens: 500,
      }),
      port,
    );
    expect(result.included).toEqual([]);
    expect(result.omitted).toContainEqual({
      memoryId: memoryId("semantic-low"),
      reason: "below-threshold",
    });
  });

  it("uses incoming graph edges when computing graph proximity", () => {
    const anchor = buildRecord({ id: "anchor", pinned: true, updatedAt: now });
    const linked = buildRecord({ id: "linked", updatedAt: now - 1 });
    const port: MemoryQueryPort = {
      listByScope: () => [anchor, linked],
      listIncomingEdges: (id) =>
        id === memoryId("linked") ? [buildEdge({ from: "anchor", to: "linked" })] : [],
    };

    const result = retrieveMemoryContext(baseRequest({ budgetTokens: 500 }), port);

    const linkedEntry = result.included.find((entry) => entry.memoryId === memoryId("linked"));
    expect(linkedEntry?.subscores.graph).toBeGreaterThan(0);
  });

  it("prefers the batched edge port over per-memory edge calls", () => {
    const anchor = buildRecord({ id: "anchor", pinned: true, updatedAt: now });
    const linked = buildRecord({ id: "linked", updatedAt: now - 1 });
    let batchCalls = 0;
    let singleCalls = 0;
    const port: MemoryQueryPort = {
      listByScope: () => [anchor, linked],
      listEdgesForMemories: (ids) => {
        batchCalls += 1;
        expect(ids).toEqual([memoryId("anchor"), memoryId("linked")]);
        return new Map([[memoryId("linked"), [buildEdge({ from: "anchor", to: "linked" })]]]);
      },
      listOutgoingEdges: () => {
        singleCalls += 1;
        return [];
      },
      listIncomingEdges: () => {
        singleCalls += 1;
        return [];
      },
    };

    const result = retrieveMemoryContext(baseRequest({ budgetTokens: 500 }), port);

    expect(batchCalls).toBe(1);
    expect(singleCalls).toBe(0);
    const linkedEntry = result.included.find((entry) => entry.memoryId === memoryId("linked"));
    expect(linkedEntry?.subscores.graph).toBeGreaterThan(0);
  });
});
