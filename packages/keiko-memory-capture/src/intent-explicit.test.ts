import { describe, expect, it, vi } from "vitest";

import type {
  MemoryId,
  MemoryProposalId,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@oscharko-dev/keiko-contracts/memory";

import {
  explicitStatementKind,
  forgetsOnlyIfStored,
  isExplicitMemoryStatement,
  isForgettableStatement,
  isMemoryForgetReference,
  isRememberRequest,
  tryExtractCorrection,
  tryExtractForget,
  tryExtractRemember,
  tryExtractUpdate,
} from "./intent-explicit.js";
import type { CaptureContext } from "./types.js";

function ctx(overrides: Partial<CaptureContext> = {}): CaptureContext {
  let memoryCounter = 0;
  let proposalCounter = 0;
  return {
    userId: "u-1" as UserId,
    nowMs: 1_700_000_000_000,
    newMemoryId: (): MemoryId => `m-${String(++memoryCounter)}` as MemoryId,
    newProposalId: (): MemoryProposalId => `p-${String(++proposalCounter)}` as MemoryProposalId,
    ...overrides,
  };
}

describe("tryExtractRemember", () => {
  it.each([
    "Please remember that I prefer tables until November 18, 2026.",
    "Please remember that my preferred format is tables until November 18, 2026.",
    "Merke dir: Ich bevorzuge Tabellen bis zum 18. November 2026.",
    "Bitte merke dir, dass ich Tabellen bis zum 18. November 2026 bevorzuge.",
  ])("carries a current preference's stated local deadline in %s", (statement) => {
    const nowMs = new Date(2026, 10, 17, 12).getTime();
    expect(tryExtractRemember(statement, ctx({ nowMs }))).toMatchObject({
      kind: "candidate",
      proposal: {
        validity: {
          validFrom: nowMs,
          validUntil: new Date(2026, 10, 18, 23, 59, 59, 999).getTime(),
        },
      },
    });
  });

  it("declines a present preference whose explicitly stated end has passed", () => {
    const nowMs = new Date(2026, 10, 17, 12).getTime();
    expect(
      tryExtractRemember(
        "Please remember that I prefer tables until November 12, 2026.",
        ctx({ nowMs }),
      ),
    ).toMatchObject({ kind: "rejected", reason: "expired-preference" });
  });

  it("accepts the German project qualifier with a comma and dass", () => {
    const projectId = "project-one" as ProjectId;
    expect(
      tryExtractRemember(
        "Bitte merke dir für dieses Projekt, dass wir Vitest nutzen.",
        ctx({ projectId }),
        { rememberScopeKind: "user" },
      ),
    ).toMatchObject({
      kind: "candidate",
      proposal: { scope: { kind: "project", projectId }, body: "wir Vitest nutzen." },
    });
  });

  it("keeps an explicitly remembered historical event independently of the date it describes", () => {
    const nowMs = new Date(2026, 10, 17, 12).getTime();
    const result = tryExtractRemember(
      "Remember that I worked on the migration until November 12, 2025.",
      ctx({ nowMs }),
    );
    expect(result?.kind).toBe("candidate");
    if (result?.kind === "candidate")
      expect(result.proposal.validity).toEqual({ validFrom: nowMs });
  });

  it('extracts "remember that X" as a preference proposal at user scope', () => {
    const outcome = tryExtractRemember("remember that I prefer dark mode", ctx());
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.type).toBe("preference");
    expect(outcome.proposal.body).toBe("I prefer dark mode");
    expect(outcome.proposal.scope).toEqual({ kind: "user", userId: "u-1" });
    expect(outcome.proposal.provenance.sourceKind).toBe("explicit-user-instruction");
    expect(outcome.requiresApproval).toBe(false);
  });

  it("scope-infers project when projectId is on context", () => {
    const outcome = tryExtractRemember(
      "remember that the test runner is vitest",
      ctx({ projectId: "p-1" as ProjectId }),
    );
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.scope).toEqual({ kind: "project", projectId: "p-1" });
  });

  it('extracts "remember about this project: X" with project scope', () => {
    const outcome = tryExtractRemember(
      "remember about this project: use pnpm not npm",
      ctx({ projectId: "p-1" as ProjectId }),
    );
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.body).toBe("use pnpm not npm");
    expect(outcome.proposal.scope).toEqual({ kind: "project", projectId: "p-1" });
  });

  // Regression pin (audit KEIKO-0336): the "about this workspace|project" hint used a
  // non-capturing group so tryExtractRemember never inspected which noun matched — scope was
  // decided by implicit context precedence (project > workspace > ...) and a user asking for
  // workspace scope inside a project silently got a project-scoped memory instead. Both nouns
  // must now flow through scopeOrReject's scopeKind override so the stated intent wins.
  it('extracts "remember about this workspace: X" with workspace scope even when projectId is set', () => {
    const outcome = tryExtractRemember(
      "remember about this workspace: use pnpm not npm",
      ctx({ projectId: "p-1" as ProjectId, workspaceId: "w-1" as WorkspaceId }),
    );
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.body).toBe("use pnpm not npm");
    expect(outcome.proposal.scope).toEqual({ kind: "workspace", workspaceId: "w-1" });
  });

  it('"remember about this workspace: X" fails closed when workspaceId is absent from context', () => {
    const outcome = tryExtractRemember(
      "remember about this workspace: use pnpm not npm",
      ctx({ projectId: "p-1" as ProjectId }),
    );
    expect(outcome).toEqual({ kind: "rejected", reason: "scope-not-resolvable" });
  });

  it.each([
    "Please remember about this workspace: keep diagrams local",
    "Merke dir zu diesem Arbeitsbereich: keep diagrams local",
    "Bitte speichere zu diesem Arbeitsbereich, dass keep diagrams local",
    "Bitte merke dir für diesen Arbeitsbereich: keep diagrams local",
  ])("honours the named workspace and the caller's scope constraint in %s", (statement) => {
    const context = ctx({ projectId: "p-1" as ProjectId, workspaceId: "w-1" as WorkspaceId });
    expect(tryExtractRemember(statement, context, { rememberScopeKind: "user" })).toMatchObject({
      kind: "candidate",
      proposal: { scope: { kind: "workspace", workspaceId: "w-1" }, body: "keep diagrams local" },
    });
    const rejected = { kind: "rejected", reason: "scope-not-resolvable" };
    expect(tryExtractRemember(statement, context, { scopeKind: "project" })).toEqual(rejected);
    expect(tryExtractRemember(statement, ctx(), { rememberScopeKind: "user" })).toEqual(rejected);
  });

  it("flips requiresApproval=true when body classifies as confidential", () => {
    const outcome = tryExtractRemember(
      "remember that my IBAN is DE89 3704 0044 0532 0130 00",
      ctx(),
    );
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.provenance.sensitivity).toBe("confidential");
    expect(outcome.requiresApproval).toBe(true);
  });

  it("rejects with credential-shape when body contains a credential", () => {
    const shape = "sk" + "-" + "abcdef0123456789abcdef0123";
    const outcome = tryExtractRemember(`remember that my key is ${shape}`, ctx());
    expect(outcome).toEqual({ kind: "rejected", reason: "credential-shape" });
  });

  it("rejects provider base URLs in remember bodies", () => {
    const outcome = tryExtractRemember(
      "remember that our provider base URL is https://llm.internal.example.com/v1",
      ctx(),
    );
    expect(outcome).toEqual({ kind: "rejected", reason: "provider-base-url" });
  });

  it("returns null for unrelated text", () => {
    expect(tryExtractRemember("what is the weather", ctx())).toBeNull();
  });

  it("regex requires the imperative 'remember' (mutation witness)", () => {
    // If the regex were widened to accept any text, this benign sentence would extract a body.
    expect(tryExtractRemember("I would like dark mode", ctx())).toBeNull();
  });

  it("rejects with scope-not-resolvable when scopeKind=workspace but no workspaceId", () => {
    const outcome = tryExtractRemember("remember that X", ctx(), { scopeKind: "workspace" });
    expect(outcome).toEqual({ kind: "rejected", reason: "scope-not-resolvable" });
  });

  it("extracts German explicit remember intents without translating the body", () => {
    const outcome = tryExtractRemember("Merk dir bitte, dass ich Dark Mode bevorzuge", ctx());
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.body).toBe("ich Dark Mode bevorzuge");
    expect(outcome.proposal.provenance.sourceKind).toBe("explicit-user-instruction");
  });

  it("extracts German speichern/notieren remember variants", () => {
    const saved = tryExtractRemember("Speichere bitte, dass das Projekt Vitest nutzt", ctx());
    const noted = tryExtractRemember("Notiere dass Deployments dienstags stattfinden", ctx());
    expect(saved?.kind).toBe("candidate");
    expect(noted?.kind).toBe("candidate");
    if (saved?.kind === "candidate") {
      expect(saved.proposal.body).toBe("das Projekt Vitest nutzt");
    }
    if (noted?.kind === "candidate") {
      expect(noted.proposal.body).toBe("Deployments dienstags stattfinden");
    }
  });
});

describe("tryExtractForget", () => {
  it("rejects with ambiguous-forget when resolver returns >1 match", () => {
    const outcome = tryExtractForget("forget about the test runner", ctx(), {
      resolver: () => ["m-1" as MemoryId, "m-2" as MemoryId],
    });
    expect(outcome).toEqual({ kind: "rejected", reason: "ambiguous-forget" });
  });

  it("emits forget operation with userAcknowledgedDestructive=true on single match", () => {
    const outcome = tryExtractForget("forget about dark mode preference", ctx(), {
      resolver: () => ["m-7" as MemoryId],
    });
    expect(outcome?.kind).toBe("forget");
    if (outcome?.kind !== "forget") return;
    expect(outcome.operation.memoryId).toBe("m-7");
    expect(outcome.operation.reason).toBe("explicit-user-request");
    expect(outcome.operation.reason).not.toContain("dark mode");
    expect(outcome.operation.userAcknowledgedDestructive).toBe(true);
    expect(outcome.requiresConfirmation).toBe(false);
  });

  it("asks about a named fact nothing matches, because a clear request is never ignored", () => {
    const outcome = tryExtractForget("forget about nothing", ctx(), { resolver: () => [] });
    expect(outcome).toEqual({ kind: "rejected", reason: "ambiguous-forget" });
  });

  it("returns null when no resolver supplied (cannot identify a target)", () => {
    expect(tryExtractForget("forget about X", ctx())).toBeNull();
  });

  it("returns null for non-forget text (mutation witness on regex)", () => {
    expect(tryExtractForget("remember about X", ctx(), { resolver: () => [] })).toBeNull();
  });

  it.each([
    "Vergiss den Bericht. Oder besser nicht.",
    "Bitte vergiss den Bericht nicht mehr.",
    "Please forget the report. Actually, don't.",
    "Please forget the report. Actually, don't forget it.",
    "Please forget the report. Actually, do not.",
    "Please forget the report. Actually, don't forget the report.",
    "Please forget the report. Actually, please don't forget it.",
    "Vergiss den Bericht und sag Bescheid – nein, vergiss ihn bitte nicht.",
    "Please forget the report. On second thought, do not forget that.",
    "Bitte vergiss den Bericht. Doch lieber nicht.",
  ])("honours an explicit withdrawal before resolving a memory in %s", (text) => {
    const resolver = vi.fn(() => ["memory-report" as MemoryId]);
    expect(tryExtractForget(text, ctx(), { resolver })).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each(["Vergiss den Bericht. Danke.", "Vergiss, dass ich den Bericht nicht mehr nutze."])(
    "still resolves a clear forget in %s",
    (text) => {
      expect(
        tryExtractForget(text, ctx(), { resolver: () => ["memory-report" as MemoryId] })?.kind,
      ).toBe("forget");
    },
  );

  it("extracts German forget intents", () => {
    const outcome = tryExtractForget("Vergiss bitte die Dark-Mode-Präferenz", ctx(), {
      resolver: (target) => (target.includes("Dark-Mode") ? ["m-9" as MemoryId] : []),
    });
    expect(outcome?.kind).toBe("forget");
    if (outcome?.kind !== "forget") return;
    expect(outcome.operation.memoryId).toBe("m-9");
    expect(outcome.operation.reason).toBe("explicit-user-request");
    expect(outcome.requiresConfirmation).toBe(false);
  });

  // Regression: see the matching note on tryExtractRemember above. For forget specifically the
  // consequence is worse than a merely-inert candidate: a fuzzy/substring resolver invoked with
  // the swallowed keyword text ("about", "bitte") as the target can plausibly match some
  // unrelated real memory and produce a live `forget` operation with requiresConfirmation:true.
  // The resolver spy proves the fix rejects before ever calling the resolver, not just that it
  // happens to return null.
  it("never calls the resolver with swallowed keyword text when no real target follows", () => {
    const resolver = vi.fn((target: string) => (target.length > 0 ? ["m-wrong" as MemoryId] : []));
    expect(tryExtractForget("forget about   ", ctx(), { resolver })).toBeNull();
    expect(tryExtractForget("vergiss bitte   ", ctx(), { resolver })).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe("tryExtractUpdate", () => {
  it("emits update operation with bodyPatch on single resolver match", () => {
    const outcome = tryExtractUpdate("update memory about test runner to be vitest", ctx(), {
      resolver: () => ["m-3" as MemoryId],
    });
    expect(outcome?.kind).toBe("update");
    if (outcome?.kind !== "update") return;
    expect(outcome.operation.memoryId).toBe("m-3");
    expect(outcome.operation.bodyPatch).toBe("vitest");
  });

  it("rejects with ambiguous-update on multi-match", () => {
    const outcome = tryExtractUpdate("update memory about runner with vitest", ctx(), {
      resolver: () => ["m-1" as MemoryId, "m-2" as MemoryId],
    });
    expect(outcome).toEqual({ kind: "rejected", reason: "ambiguous-update" });
  });

  it("rejects on credential-shape in the new value", () => {
    const shape = "AKIA" + "ABCDEFGHIJKLMNOP";
    const outcome = tryExtractUpdate(`update memory about my key to be ${shape}`, ctx(), {
      resolver: () => ["m-1" as MemoryId],
    });
    expect(outcome).toEqual({ kind: "rejected", reason: "credential-shape" });
  });

  it("returns null when no resolver supplied", () => {
    expect(tryExtractUpdate("update memory about X with Y", ctx())).toBeNull();
  });

  it("returns null for non-update text", () => {
    expect(tryExtractUpdate("remember that X", ctx(), { resolver: () => [] })).toBeNull();
  });

  it("extracts German update intents", () => {
    const outcome = tryExtractUpdate(
      "Aktualisiere die Erinnerung zum Test Runner auf vitest",
      ctx(),
      { resolver: () => ["m-4" as MemoryId] },
    );
    expect(outcome?.kind).toBe("update");
    if (outcome?.kind !== "update") return;
    expect(outcome.operation.memoryId).toBe("m-4");
    expect(outcome.operation.bodyPatch).toBe("vitest");
  });
});

describe("tryExtractCorrection", () => {
  it("extracts an 'actually, X' correction", () => {
    const outcome = tryExtractCorrection("actually, it's vitest not jest", ctx());
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.type).toBe("correction");
    expect(outcome.proposal.body).toBe("it's vitest not jest");
    expect(outcome.proposal.provenance.sourceKind).toBe("accepted-correction");
  });

  it("extracts a 'correction: X' label", () => {
    const outcome = tryExtractCorrection("correction: the file is at src/index.ts", ctx());
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.body).toBe("the file is at src/index.ts");
  });

  it("extracts a 'that's wrong, X is Y' shape into 'X is Y'", () => {
    const outcome = tryExtractCorrection("that's wrong, the runner is vitest", ctx());
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.body).toBe("the runner is vitest");
  });

  it("returns null for non-correction text", () => {
    expect(tryExtractCorrection("remember dark mode", ctx())).toBeNull();
  });

  it("rejects credential-shape inside correction body", () => {
    const shape = "AKIA" + "ABCDEFGHIJKLMNOP";
    expect(tryExtractCorrection(`actually, ${shape}`, ctx())).toEqual({
      kind: "rejected",
      reason: "credential-shape",
    });
  });

  it("rejects raw log excerpts inside correction bodies", () => {
    expect(
      tryExtractCorrection(
        "actually, ERROR 2026-06-08T06:00:00Z worker failed at module X with stack trace line 1 at foo() line 2 at bar()",
        ctx(),
      ),
    ).toEqual({
      kind: "rejected",
      reason: "raw-log-content",
    });
  });

  it("extracts German correction labels and wrong-shapes", () => {
    const labeled = tryExtractCorrection("Korrektur: der Runner ist vitest", ctx());
    expect(labeled?.kind).toBe("candidate");
    if (labeled?.kind === "candidate") {
      expect(labeled.proposal.body).toBe("der Runner ist vitest");
    }

    const wrong = tryExtractCorrection("Das stimmt nicht, der Runner ist vitest", ctx());
    expect(wrong?.kind).toBe("candidate");
    if (wrong?.kind === "candidate") {
      expect(wrong.proposal.body).toBe("der Runner ist vitest");
    }
  });

  // Regression for a Gitar review finding on this exact PR: splitting THATS_WRONG_BODY_RE's
  // combined EN/DE verb alternation into two separately-tried regexes must still pick whichever
  // verb appears LEFTMOST overall (matching the original single regex's lazy-subject-group
  // behavior), not always prefer the EN pattern regardless of position. This body has an earlier
  // German verb ("ist") and a later, unrelated English word ("is") inside the value — the correct
  // split point is at "ist", not "is".
  it("picks the leftmost verb across EN/DE when both appear in a wrong-shape body", () => {
    const outcome = tryExtractCorrection(
      "that's wrong, the region ist berlin not paris and everything is fine",
      ctx(),
    );
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind === "candidate") {
      expect(outcome.proposal.body).toBe("the region ist berlin not paris and everything is fine");
    }
  });
});

// ─── Regex performance (SonarCloud S8786 regression) ─────────────────────────
// All extractor regexes end (or, for update/correction, also begin) a capture group with an
// unbounded quantifier immediately followed by another unbounded quantifier over an overlapping
// character class (`.+?` then `\s*$`, or `.+?` then `\s+`). That overlap forces the engine to
// re-scan the remaining input at every position the lazy group could stop at, which is
// quadratic on an adversarial "single token, huge whitespace run" input. A 20_000-character
// adversarial body would have taken the old `(.+?)\s*$`-style patterns on the order of seconds
// (verified empirically before the fix: ~35ms at 8k chars and growing ~4x per doubling, i.e.
// O(n^2)); the fixed patterns resolve the same input in low single-digit milliseconds because
// `\S`/`\s` are disjoint character classes with no ambiguous split to backtrack over.
const PERFORMANCE_BUDGET_MS = 300;

describe("regex performance (SonarCloud S8786 regression)", () => {
  it("tryExtractRemember resolves a large single-token whitespace-run body quickly", () => {
    const adversarialBody = `x${" ".repeat(20_000)}y`;
    const start = Date.now();
    const outcome = tryExtractRemember(`remember that ${adversarialBody}`, ctx());
    expect(Date.now() - start).toBeLessThan(PERFORMANCE_BUDGET_MS);
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind !== "candidate") return;
    expect(outcome.proposal.body).toBe(adversarialBody);
  });

  it("tryExtractForget resolves a large single-token whitespace-run target quickly", () => {
    const adversarialTarget = `x${" ".repeat(20_000)}y`;
    const start = Date.now();
    const outcome = tryExtractForget(`forget about ${adversarialTarget}`, ctx(), {
      resolver: () => ["m-1" as MemoryId],
    });
    expect(Date.now() - start).toBeLessThan(PERFORMANCE_BUDGET_MS);
    expect(outcome?.kind).toBe("forget");
  });

  it("tryExtractUpdate rejects a large whitespace-run target with no separator quickly", () => {
    // No "to be"/"with"/"auf"/"mit"/"zu"/":" ever appears, so the old pattern had to fully
    // explore the adjacent \s+ vs .+? split at every position in the whitespace run before
    // concluding there is no match.
    const adversarialTarget = `a${" ".repeat(20_000)}`;
    const start = Date.now();
    const outcome = tryExtractUpdate(`update memory about ${adversarialTarget}`, ctx(), {
      resolver: () => ["m-1" as MemoryId],
    });
    expect(Date.now() - start).toBeLessThan(PERFORMANCE_BUDGET_MS);
    expect(outcome).toBeNull();
  });

  it("tryExtractCorrection rejects a large whitespace-run 'that's wrong' body with no verb quickly", () => {
    // No "is"/"are"/"should be"/"ist"/"sind"/"sollte sein" ever appears.
    const adversarialSubject = `a${" ".repeat(20_000)}`;
    const start = Date.now();
    const outcome = tryExtractCorrection(`that's wrong, ${adversarialSubject}`, ctx());
    expect(Date.now() - start).toBeLessThan(PERFORMANCE_BUDGET_MS);
    expect(outcome).toBeNull();
  });

  // Behaviour-equivalence note: the old `(.+?)\s*$`-shaped patterns had an accidental quirk where
  // a body consisting of *only* whitespace (e.g. "remember  ") would backtrack into capturing a
  // single space character as the body, because `.` and `\s` overlap. The fixed `\S`-anchored
  // patterns require at least one non-whitespace character, so a whitespace-only body correctly
  // falls through to "not this intent" (null) instead of producing a degenerate single-space
  // memory candidate. This is intentional: it was never a designed input, and the file's own
  // contract (see the top-of-file comment) is that ambiguous matches return null.
  it("treats a whitespace-only body as no match rather than capturing a stray space", () => {
    expect(tryExtractRemember("remember  ", ctx())).toBeNull();
  });

  // Regression: a second-pass fix bounded the trailing capture as `(\S(?:.*\S)?)` chained
  // directly onto the prefix alternation. Because the inner keyword clauses ("that", "bitte",
  // "dass", "about this project:", …) are themselves optional, the engine could backtrack one of
  // them out of the prefix whenever doing so was the only way to still satisfy the mandatory
  // `\s+` separator before the capture — and then the keyword's own text got captured as the
  // body/target. This is strictly worse than the single-space quirk documented above: instead of
  // a body that (almost) never resolves to anything, it produces a real word that a fuzzy/
  // substring resolver can plausibly match to an unrelated memory. Each case here reproduces the
  // exact adversarial shape (keyword clause followed by nothing but trailing whitespace) and must
  // return null / no match, not the swallowed keyword.
  it("treats prefix keyword text followed only by whitespace as no body, not as the body itself", () => {
    expect(tryExtractRemember("remember that   ", ctx())).toBeNull();
    expect(tryExtractRemember("merke dir bitte, dass \t", ctx())).toBeNull();
    expect(
      tryExtractRemember(
        "remember about this project:    ",
        ctx({ projectId: "p-1" as ProjectId }),
      ),
    ).toBeNull();
  });
});

describe("explicit German forget and remember statements (#4211)", () => {
  const captured = (): { targets: string[]; resolver: (target: string) => readonly MemoryId[] } => {
    const targets: string[] = [];
    return {
      targets,
      resolver: (target): readonly MemoryId[] => {
        targets.push(target);
        return ["m-1" as MemoryId];
      },
    };
  };

  it.each([
    "Bitte vergiss das nicht.",
    "Bitte vergiss nie, dass ich Tabellen mag.",
    "Bitte vergiss den Bericht nicht!",
    "Bitte vergiss meine Formatvorliebe nicht. Danke.",
    "Bitte vergiss den Bericht nicht, vielen Dank.",
    "Bitte vergiss den Bericht nicht – das ist mir wichtig.",
    "Bitte vergiss den Bericht nicht: Ich brauche ihn.",
    "Bitte vergiss meine Aussage, dass ich im Team arbeite, nicht. Danke.",
    "Bitte vergiss doch nicht meine Formatvorliebe.",
    "Bitte vergiss bloß nicht, dass ich Tabellen mag.",
    "Bitte vergiss auf gar keinen Fall den Bericht.",
    "Bitte vergiss den Bericht auf keinen Fall, vielen Dank.",
    "Please don't forget that.",
    "Please forget not the report.",
    "Please forget it.",
    "Please forget the old API and use the new one.",
    "She said: Please forget my address.",
    "Vergiss nicht, den Bericht zu schicken",
    "Vergiss bitte nicht den Bericht",
    "vergiss es nicht",
    "Forget not the report",
    "Vergiss nie, dass ich Tabellen mag",
    "Vergiss mich nicht",
    "Vergiss den Bericht nicht.",
    "Vergiss es",
    "Vergiss es bitte!",
    "Forget it",
    "Vergisst du manchmal Dinge?",
    "Vergiss du den Bericht?",
    "Lösche die Datei config.yml",
    "Lösche den Cache",
    "Vergiss den alten API-Pfad, nimm den neuen.",
    "Vergiss den Bericht, schreib den neuen.",
    "Forget the old API, use the new one.",
    "Vergiss die erste Version und nimm die zweite.",
    "Forget my address, then write me a poem",
    "Vergiss den Bericht, und nimm Notizen",
    "Vergiss die Notiz, dann nimm die andere",
    "Forget the old API, and use the new one",
    "Vergiss die alte Nummer und dann nimm die neue",
    "Vergiss meine Adresse, nehmen wir die neue",
    "Forget the report and look at the new one",
  ])("does not treat %j as a forget", (text) => {
    const { targets, resolver } = captured();
    expect(tryExtractForget(text, ctx(), { resolver })).toBeNull();
    expect(targets).toEqual([]);
  });

  it.each([
    ["Bitte vergiss meine Formatvorliebe.", "meine Formatvorliebe"],
    ["Please forget my formatting preference.", "my formatting preference"],
    ["Bitte vergiss, dass ich Tabellen mag.", "ich Tabellen mag"],
    [
      "Bitte vergiss, dass ich Tabellen mag, aber Layouts nicht. Danke.",
      "ich Tabellen mag, aber Layouts nicht",
    ],
    ["Please forget that I use tables.", "I use tables"],
    ["Please forget that I don't use tables. Thanks.", "I don't use tables"],
    ["Vergiss, dass ich Tabellen mag", "ich Tabellen mag"],
    ["Vergiss bitte, dass ich Tabellen mag.", "ich Tabellen mag"],
    ["Forget that I like tables.", "I like tables"],
    ["Vergiss, dass ich Tabellen nicht mag", "ich Tabellen nicht mag"],
    ["Lösche bitte die Erinnerung an den Bericht", "den Bericht"],
    ["Vergiss, dass ich Tabellen mag. Zeig mir jetzt eine Zahl.", "ich Tabellen mag"],
    ["Vergiss das. Und zeig mir Tabellen", "das"],
    ["Vergiss den Bericht und die Notizen", "den Bericht und die Notizen"],
    [
      "Vergiss meine Vorliebe für Tabellen, die ist veraltet",
      "meine Vorliebe für Tabellen, die ist veraltet",
    ],
    ["Vergiss, dass ich Tabellen mag und gern lese", "ich Tabellen mag und gern lese"],
    ["Forget my address and phone", "my address and phone"],
    [
      "Vergiss meine Telefonnummer und sag bitte nicht, dass ich sie gespeichert hatte.",
      "meine Telefonnummer",
    ],
    ["Please forget the report. Actually, don't publish it.", "the report"],
    ["Please forget the report. Actually, don't forget my umbrella.", "the report"],
    ["Forget my address, phone and email", "my address, phone and email"],
    ["Vergiss meine Adresse und alles andere", "meine Adresse und alles andere"],
    ["Vergiss meine Adresse, ich bin umgezogen", "meine Adresse, ich bin umgezogen"],
    ["Vergiss meine Adresse, danke dir", "meine Adresse, danke dir"],
    ["Forget my address, go ahead", "my address, go ahead"],
    ["Forget my address, look, I moved", "my address, look, I moved"],
  ])("takes the fact out of %j", (text, target) => {
    const { targets, resolver } = captured();
    expect(tryExtractForget(text, ctx(), { resolver })?.kind).toBe("forget");
    expect(targets).toEqual([target]);
  });

  it.each([
    ["Vergiss das.", "das"],
    ["vergiss das", "das"],
    ["Vergiss das bitte!", "das"],
    ["Forget that.", "that"],
    ["Das stimmt nicht mehr.", "das"],
    ["That is no longer true.", "that"],
  ])("hands the reference in %j to the resolver", (text, target) => {
    const { targets, resolver } = captured();
    expect(tryExtractForget(text, ctx(), { resolver })?.kind).toBe("forget");
    expect(targets).toEqual([target]);
  });

  it("recognizes a bare reference and nothing longer", () => {
    expect(isMemoryForgetReference("das")).toBe(true);
    expect(isMemoryForgetReference("That")).toBe(true);
    expect(isMemoryForgetReference("das mit den Tabellen")).toBe(false);
  });

  it("hands an unresolved reference to the caller instead of ignoring it", () => {
    const outcome = tryExtractForget("Vergiss das.", ctx(), { resolver: () => [] });
    expect(outcome).toEqual({ kind: "rejected", reason: "forget-reference-unresolved" });
  });

  it("prefers the forget resolver over the shared one", () => {
    const outcome = tryExtractForget("Vergiss das.", ctx(), {
      resolver: () => [],
      forgetResolver: () => ["m-9" as MemoryId],
    });
    expect(outcome?.kind === "forget" && outcome.operation.memoryId).toBe("m-9");
  });

  it.each([
    ["Merke dir bitte: Ich bevorzuge Tabellen", "Ich bevorzuge Tabellen"],
    ["Merke dir: Ich bevorzuge Tabellen.", "Ich bevorzuge Tabellen."],
    ["Bitte merke dir, dass ich Tabellen bevorzuge", "ich Tabellen bevorzuge"],
    ["Remember: I prefer tables", "I prefer tables"],
    [
      "Merke dir bitte: Ich bevorzuge Tabellen. Erkläre mir jetzt bitte Rekursion.",
      "Ich bevorzuge Tabellen.",
    ],
    ["Merke dir: Ich nutze z. B. Tabellen. Was ist Rekursion?", "Ich nutze z. B. Tabellen."],
    ["Merke dir: Ich bevorzuge Tabellen\nWas ist Rekursion?", "Ich bevorzuge Tabellen"],
    ["Merke dir: Ich mag es. Zeig mir eine Zahl.", "Ich mag es."],
    ["Merke dir: Ich bin 42! Zeig mir eine Zahl.", "Ich bin 42!"],
    [
      "Merke dir: Ich nutze Tabellen vs. Listen. Zeig mir eine Zahl.",
      "Ich nutze Tabellen vs. Listen.",
    ],
    ["Merke dir: Ich nutze z.B. Tabellen. Zeig mir eine Zahl.", "Ich nutze z.B. Tabellen."],
    ["Merke dir: Ich nutze e.g. Tabellen. Zeig mir eine Zahl.", "Ich nutze e.g. Tabellen."],
    ["Merke dir: Ich nutze Node.js. Zeig mir eine Zahl.", "Ich nutze Node.js."],
    ["Merke dir: Ich bin am 3. Mai geboren. Zeig mir eine Zahl.", "Ich bin am 3. Mai geboren."],
  ])("stores only the stated fact of %j", (text, body) => {
    const outcome = tryExtractRemember(text, ctx());
    expect(outcome?.kind === "candidate" && outcome.proposal.body).toBe(body);
  });
});

describe("what is not a remember statement (#4211)", () => {
  it.each([
    "Speichere die Datei unter foo.txt",
    "Speichere das in meinem Notizbuch",
    "Notiere die Zahlen 1 bis 10",
    "Merke dir bitte nicht, dass ich Tabellen mag",
    "Merke dir nicht, dass ich Tabellen mag",
    "Remember when we talked about the report?",
    "Remember what I said",
    "Merke dir das?",
  ])("leaves %j alone", (text) => {
    expect(tryExtractRemember(text, ctx())).toBeNull();
  });

  it.each([
    ["Speichere: Ich bevorzuge Tabellen", "Ich bevorzuge Tabellen"],
    ["Notiere dir: Deployments sind dienstags", "Deployments sind dienstags"],
    ["Merke dir: Ich bevorzuge Tabellen. Was steht heute an?", "Ich bevorzuge Tabellen."],
  ])("still reads %j", (text, body) => {
    const outcome = tryExtractRemember(text, ctx(), { scopeKind: "user" });
    expect(outcome?.kind).toBe("candidate");
    if (outcome?.kind === "candidate") expect(outcome.proposal.body).toBe(body);
  });

  it("keeps the learner off a statement that declines to be remembered", () => {
    expect(isExplicitMemoryStatement("Merke dir nicht, dass ich Tabellen mag")).toBe(true);
    expect(isExplicitMemoryStatement("Speichere die Datei unter foo.txt")).toBe(false);
    expect(isExplicitMemoryStatement("Vergiss es")).toBe(false);
  });

  it.each([
    "Merke dir: mein Passwort ist hunter2hunter2",
    "Remember: the password is hunter2",
    "Merke dir: Passwort: hunter2",
    "Merke dir: Kennwort = hunter2",
    "Merke dir: Passphrase: hunter2",
  ])("refuses a credential in plain words in %j", (text) => {
    expect(tryExtractRemember(text, ctx(), { scopeKind: "user" })).toEqual({
      kind: "rejected",
      reason: "credential-shape",
    });
  });

  it("does not leave a tombstone for a question or a pasted document", () => {
    expect(isForgettableStatement("Ich mag Tabellen.")).toBe(true);
    expect(isForgettableStatement("Wie zeigst du mir Zahlen?")).toBe(false);
    expect(isForgettableStatement("x".repeat(4097))).toBe(false);
    expect(isForgettableStatement("Vergiss das.")).toBe(false);
  });
});

describe("a forget whose next clause starts with a word ending in an astral letter", () => {
  it("keeps the astral letter as part of the word", () => {
    expect(explicitStatementKind("Vergiss den Bericht, nimm𠀀 den Entwurf")).toBe("forget");
  });

  it("still reads, as a control, a task after the named thing", () => {
    expect(explicitStatementKind("Vergiss den Bericht, nimm den Entwurf")).toBeNull();
    expect(explicitStatementKind("Vergiss den Bericht, und dann nimm den Entwurf")).toBeNull();
  });
});

describe("a forget of how to answer, followed by what to answer", () => {
  const stored = (): MemoryId[] => ["m-stored" as MemoryId];
  const nothingStored = (): MemoryId[] => [];

  // The thing is named with an article and the sentence asks for an answer: it may be a manner of
  // answering or a stored fact. It acts on a memory it names, and with nothing stored it is an
  // ordinary request, never a question about which memory was meant.
  const answerRequests = [
    "Forget the formatting, just give me the answer",
    "Forget the formatting and summarize the text",
    "Vergiss die Höflichkeit, sag es direkt",
    "Vergiss die Einleitung, bitte gib mir nur das Ergebnis",
    "Forget the address I gave you, show me what else you have stored",
    "Vergiss die Telefonnummer, sag Bescheid wenn weg",
    "Forget the address, then tell me what you remember",
    "Forget the old address and tell me the new one",
    "Forget the fact that I use Python, just answer the question",
    "Forget the formatting; give me the answer",
    "Forget the formatting - give me the answer",
    "Vergiss die Einleitung – gib mir das Ergebnis",
    "Vergiss die Einleitung—sag es direkt",
    "Forget the formatting，just give me the answer",
  ];

  it.each(answerRequests)("asks nothing when %j names nothing stored", (text) => {
    expect(explicitStatementKind(text)).toBe("forget");
    expect(tryExtractForget(text, ctx(), { resolver: nothingStored })).toBeNull();
  });

  it.each(answerRequests)("forgets the memory %j names", (text) => {
    expect(tryExtractForget(text, ctx(), { resolver: stored })?.kind).toBe("forget");
  });

  it.each([
    ["Forget the formatting, just give me the answer", "the formatting"],
    ["Forget the address I gave you, show me what else you have stored", "the address I gave you"],
    ["Vergiss die Höflichkeit und sag mir die Antwort", "die Höflichkeit"],
    ["Forget the old address and tell me the new one", "the old address"],
    ["Forget the address, the phone, and tell me what you have", "the address, the phone"],
    ["Forget the address and phone, then tell me", "the address and phone"],
    ["Vergiss die Notiz, dann gib mir die andere", "die Notiz"],
  ])("looks up %j by its name alone", (text, named) => {
    const looked: string[] = [];
    const resolver = (target: string): MemoryId[] => {
      looked.push(target);
      return [];
    };
    tryExtractForget(text, ctx(), { resolver });
    expect(looked).toEqual([named]);
  });

  it.each(answerRequests)("asks which memory when %j names several", (text) => {
    const several = (): MemoryId[] => ["m-1" as MemoryId, "m-2" as MemoryId];
    expect(tryExtractForget(text, ctx(), { resolver: several })).toMatchObject({
      kind: "rejected",
      reason: "ambiguous-forget",
    });
  });

  it.each([
    "Forget my phone number, thanks",
    "Forget my phone number and tell me when it is gone",
    "Vergiss meine Adresse, ich bin umgezogen",
    "Vergiss meine Adresse und sag mir Bescheid",
    "Vergiss einfach meine Telefonnummer und sag mir Bescheid, wenn sie weg ist",
  ])("asks about the person's own fact in %j even when nothing matches it", (text) => {
    expect(explicitStatementKind(text)).toBe("forget");
    expect(tryExtractForget(text, ctx(), { resolver: nothingStored })).toMatchObject({
      kind: "rejected",
      reason: "ambiguous-forget",
    });
  });

  it.each([
    ["Forget my phone number and tell me when it is gone", "my phone number"],
    ["Vergiss meine Adresse und sag mir Bescheid", "meine Adresse"],
    [
      "Vergiss einfach meine Telefonnummer und sag mir Bescheid, wenn sie weg ist",
      "meine Telefonnummer",
    ],
    ["Vergiss meine Adresse; zeig mir den Rest", "meine Adresse"],
    ["Vergiss einfach meine Telefonnummer", "meine Telefonnummer"],
    ["Vergiss nur die Formatierung, gib mir das Ergebnis", "die Formatierung"],
    ["Vergiss die Meinung, sag mir die Fakten", "die Meinung"],
    // A possessive alone names no fact of its own, so the sentence is looked up as said.
    ["Forget my, tell me", "my, tell me"],
  ])("looks up %j by %j", (text, lookup) => {
    const looked: string[] = [];
    const resolver = (target: string): MemoryId[] => {
      looked.push(target);
      return [];
    };
    tryExtractForget(text, ctx(), { resolver });
    expect(looked).toEqual([lookup]);
  });

  it.each([
    "Vergiss einfach das",
    "Forget just that",
    "Vergiss einfach das, sag mir Bescheid",
    "Forget that, tell me the rest",
    "Forget just this; give me the answer",
  ])("takes back what was just said in %j", (text) => {
    const looked: string[] = [];
    const resolver = (target: string): MemoryId[] => {
      looked.push(target);
      return [];
    };
    expect(forgetsOnlyIfStored(text)).toBe(false);
    expect(tryExtractForget(text, ctx(), { resolver })).toMatchObject({
      kind: "rejected",
      reason: "forget-reference-unresolved",
    });
    expect(looked).toHaveLength(1);
    expect(isMemoryForgetReference(looked[0] ?? "")).toBe(true);
  });

  it.each([
    ["Forget that I use Python, just answer the question", "I use Python"],
    ["Forget the address: Take Street 5", "the address: Take Street 5"],
    ["Vergiss meine Adresse: Schickgasse 5", "meine Adresse: Schickgasse 5"],
  ])("keeps %j a forget of what it states", (text, lookup) => {
    const looked: string[] = [];
    const resolver = (target: string): MemoryId[] => {
      looked.push(target);
      return [];
    };
    expect(forgetsOnlyIfStored(text)).toBe(false);
    expect(tryExtractForget(text, ctx(), { resolver })).toMatchObject({
      kind: "rejected",
      reason: "ambiguous-forget",
    });
    expect(looked.map((target) => target.startsWith(lookup))).toEqual([true]);
  });

  it.each(["Forget my own, tell me", "Vergiss meine eigene, sag mir"])(
    "looks up %j as said, since its name names nothing",
    (text) => {
      const looked: string[] = [];
      const resolver = (target: string): MemoryId[] => {
        looked.push(target);
        return [];
      };
      tryExtractForget(text, ctx(), { resolver });
      expect(looked).toEqual([text.replace(/^(?:Forget|Vergiss) /u, "")]);
    },
  );

  it("strips a long run of softening words in one pass", () => {
    const looked: string[] = [];
    const text = `Vergiss ${"einfach ".repeat(50_000)}meine Adresse`;
    const started = performance.now();
    tryExtractForget(text, ctx(), {
      resolver: (target) => {
        looked.push(target);
        return [];
      },
    });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(looked).toEqual(["meine Adresse"]);
  });

  it.each(["Forget the, tell me", "Vergiss die, sag mir"])(
    "reads %j, which names nothing, as no forget",
    (text) => {
      const looked: string[] = [];
      const resolver = (target: string): MemoryId[] => {
        looked.push(target);
        return ["m-stored" as MemoryId];
      };
      expect(explicitStatementKind(text)).toBeNull();
      expect(tryExtractForget(text, ctx(), { resolver })).toBeNull();
      expect(looked).toEqual([]);
    },
  );

  it.each(["Vergiss das, sag mir wie es weitergeht", "Vergiss das und sag mir Bescheid"])(
    "takes back what was just said in %j, like a bare reference",
    (text) => {
      expect(forgetsOnlyIfStored(text)).toBe(false);
      expect(tryExtractForget(text, ctx(), { resolver: nothingStored })).toMatchObject({
        kind: "rejected",
        reason: "forget-reference-unresolved",
      });
    },
  );

  it("says which forgets act only on a memory they name", () => {
    for (const text of answerRequests) expect(forgetsOnlyIfStored(text)).toBe(true);
    for (const text of [
      "Forget my phone number and tell me when it is gone",
      "Vergiss den Bericht, nimm den Entwurf",
      "Vergiss das",
      "Forget the address",
      "What is the weather?",
    ]) {
      expect(forgetsOnlyIfStored(text)).toBe(false);
    }
  });

  it("still falls back to the last statement for a bare reference", () => {
    expect(tryExtractForget("Vergiss das", ctx(), { resolver: nothingStored })).toMatchObject({
      kind: "rejected",
      reason: "forget-reference-unresolved",
    });
  });

  it("still reads a task verb after the person's own fact", () => {
    expect(explicitStatementKind("Vergiss meinen Entwurf, nimm den Bericht")).toBeNull();
    expect(explicitStatementKind("Vergiss einfach den Bericht, nimm den Entwurf")).toBeNull();
    expect(explicitStatementKind("Vergiss meinen Entwurf; nimm den Bericht")).toBeNull();
    expect(explicitStatementKind("Vergiss den Entwurf – nimm den Bericht")).toBeNull();
  });

  it("reads a hyphen inside a word as part of the name", () => {
    const looked: string[] = [];
    const resolver = (target: string): MemoryId[] => {
      looked.push(target);
      return [];
    };
    expect(explicitStatementKind("Forget the e-mail address")).toBe("forget");
    expect(forgetsOnlyIfStored("Forget the e-mail address")).toBe(false);
    expect(
      tryExtractForget("Forget the e-mail - tell me the rest", ctx(), { resolver }),
    ).toBeNull();
    expect(looked).toEqual(["the e-mail"]);
  });
});

describe("a forget followed by a long glued run of marks", () => {
  it("stays linear: the words after each comma are read only a short way", () => {
    const text = `Vergiss den Bericht, ${",".repeat(100_000)}`;
    const started = performance.now();
    expect(explicitStatementKind(text)).toBe("forget");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("reads a task verb with marks glued after it up to 64 characters", () => {
    // "nimm" and 60 commas are 64 characters: still the verb. With 61 the word is read no further.
    const withMarks = (count: number): string =>
      `Vergiss den Bericht, nimm${",".repeat(count)} den Entwurf`;
    expect(explicitStatementKind(withMarks(60))).toBeNull();
    expect(explicitStatementKind(withMarks(61))).toBe("forget");
  });
});

describe("a statement whose word holds many periods", () => {
  it.each(["x.", "1.", "z.B."])("stays linear on a long glued run of %s", (piece) => {
    const run = piece.repeat(Math.ceil(100_000 / piece.length));
    const started = performance.now();
    expect(explicitStatementKind(`Vergiss den Bericht${run}`)).toBe("forget");
    expect(explicitStatementKind(`Merke dir, dass ${run}`)).toBe("remember");
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("isRememberRequest", () => {
  it("accepts exactly the remember statements the extractor turns into a proposal", () => {
    const texts = [
      "Merke dir: Mein Lieblingsprojekt heißt Nordlicht.",
      "remember that I prefer tables for numbers",
      "Remember when we fixed the build?",
      "Merke dir nicht, dass ich Tabellen mag.",
      "Remember how to run this?",
      "Merke dir ",
      "What is the capital of France?",
      "Vergiss, dass ich Tabellen mag.",
    ];
    const accepted = texts.filter((text) => isRememberRequest(text));
    expect(accepted).toEqual([
      "Merke dir: Mein Lieblingsprojekt heißt Nordlicht.",
      "remember that I prefer tables for numbers",
    ]);
    for (const text of texts) {
      expect(isRememberRequest(text)).toBe(tryExtractRemember(text, ctx()) !== null);
    }
  });
});
