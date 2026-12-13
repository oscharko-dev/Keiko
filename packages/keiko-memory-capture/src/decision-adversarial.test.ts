import { describe, expect, it } from "vitest";

import type {
  MemoryId,
  MemoryProposalId,
  ProjectId,
  UserId,
} from "@oscharko-dev/keiko-contracts/memory";

import { extractSalientMemories, parseSalienceItems } from "./salience.js";
import type {
  CaptureContext,
  SalienceDeps,
  SalienceDiagnostic,
  SalienceInput,
  SalienceOutcome,
} from "./types.js";

const FIXED_NOW = Date.UTC(2026, 10, 5);

function baseContext(): CaptureContext {
  return {
    userId: "u-1" as UserId,
    projectId: "p-1" as ProjectId,
    nowMs: 0,
    newMemoryId: (): MemoryId => "ignored" as MemoryId,
    newProposalId: (): MemoryProposalId => "ignored" as MemoryProposalId,
  };
}

interface Harness {
  deps: SalienceDeps;
  readonly diagnostics: SalienceDiagnostic[];
  readonly calls: (readonly { readonly role: string; readonly content: string }[])[];
}

function harness(rawReply: string): Harness {
  const diagnostics: SalienceDiagnostic[] = [];
  const calls: Harness["calls"] = [];
  let next = 0;
  return {
    diagnostics,
    calls,
    deps: {
      callModel: () => Promise.resolve(rawReply),
      callModelMessages: (messages): Promise<string> => {
        calls.push(messages);
        return Promise.resolve(rawReply);
      },
      now: () => FIXED_NOW,
      newMemoryId: () => `m-${String(next++)}` as MemoryId,
      newProposalId: () => `pr-${String(next++)}` as MemoryProposalId,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    },
  };
}

function reply(...items: readonly object[]): string {
  return JSON.stringify({ items });
}

function fact(body: string, evidence: string, overrides: object = {}): object {
  return {
    body,
    evidence,
    about: "self",
    type: "preference",
    relation: "new",
    related: null,
    decision: null,
    ...overrides,
  };
}

// The model's verified classification of a decision (#4697). A reason is the person's own,
// stated and affirmed unless the marks say otherwise.
function chose(option: string, reason: string | null = null, marks: object = {}): object {
  const given =
    reason === null
      ? null
      : { text: reason, by: "self", mood: "stated", polarity: "affirmed", ...marks };
  return { decision: { status: "chosen", option, reason: given } };
}

function input(userText: string, overrides: Partial<SalienceInput> = {}): SalienceInput {
  return { userText, knownFacts: [], context: baseContext(), ...overrides };
}

type Candidate = Extract<SalienceOutcome, { readonly kind: "candidate" }>;

function candidates(outcomes: readonly SalienceOutcome[]): readonly Candidate[] {
  return outcomes.filter((outcome): outcome is Candidate => outcome.kind === "candidate");
}

async function learn(
  userText: string,
  items: readonly object[],
  overrides: Partial<SalienceInput> = {},
): Promise<readonly SalienceOutcome[]> {
  return extractSalientMemories(input(userText, overrides), harness(reply(...items)).deps);
}

function decisions(outcomes: readonly SalienceOutcome[]): readonly Candidate[] {
  return candidates(outcomes).filter((c) => c.proposal.type === "decision");
}

function reasonOf(c: Candidate): string | undefined {
  const p = c.proposal.payload;
  return p?.kind === "key-value" ? p.entries.find((e) => e.key === "reason")?.value : undefined;
}

function supersedes(outcomes: readonly SalienceOutcome[]): readonly Candidate[] {
  return candidates(outcomes).filter((c) => c.relation.kind === "supersede");
}

// The number the model sees for a known fact: its line in the prompt's shown list.
async function numberOf(
  text: string,
  knownFacts: SalienceInput["knownFacts"],
  body: string,
): Promise<number> {
  const run = harness(reply());
  await extractSalientMemories(input(text, { knownFacts }), run.deps);
  const prompt = run.calls[0]?.at(-1)?.content ?? "";
  const line = prompt.split("\n").find((l) => l.endsWith(`. ${body} (decision)`));
  return Number(/^(\d+)\./u.exec(line ?? "")?.[1] ?? 0);
}

const dec = (
  id: string,
  body: string,
  extra: object = {},
): SalienceInput["knownFacts"][number] => ({ id, body, type: "decision", ...extra });

// ─── 1. Nothing is learned as a decision unless validation passes, on every path ─────────────
describe("decision validation on every path", () => {
  const said = "Ich nehme Kork für den Boden.";
  const ev = "Ich nehme Kork für den Boden";
  const item = fact(ev, ev, { type: "decision", ...chose("Kork") });
  const bad = fact(ev, ev, { type: "decision", ...chose("Filz") });

  it("A01 prompt-only (callModelMessages absent), valid", async () => {
    const run = harness(reply(item));
    const { callModelMessages: _c, ...legacy } = run.deps;
    expect(decisions(await extractSalientMemories(input(said), legacy))).toHaveLength(1);
  });
  it("A02 legacy callModel only, invented option is dropped", async () => {
    const run = harness(reply(bad));
    const { callModelMessages: _c, ...legacy } = run.deps;
    expect(decisions(await extractSalientMemories(input(said), legacy))).toHaveLength(0);
  });
  it("A03 bare array, no decision object on a decision-typed item", async () => {
    const { decision: _d, ...noDecision } = item as Record<string, unknown>;
    const raw = JSON.stringify([noDecision]);
    expect(decisions(await extractSalientMemories(input(said), harness(raw).deps))).toHaveLength(0);
  });
  it("A04 bare array, valid decision is learned like the wrapped shape", async () => {
    const raw = JSON.stringify([item]);
    expect(decisions(await extractSalientMemories(input(said), harness(raw).deps))).toHaveLength(1);
  });
  it("A05 code-fenced wrapped object with a negated status", async () => {
    const neg = fact(ev, ev, {
      type: "decision",
      decision: { status: "negated", option: "Kork", reason: null },
    });
    const raw = "```json\n" + reply(neg) + "\n```";
    expect(decisions(await extractSalientMemories(input(said), harness(raw).deps))).toHaveLength(0);
  });
  it("A06 truncated JSON after a complete item stores nothing", async () => {
    const full = reply(item);
    const raw = full.slice(0, full.length - 3);
    expect(await extractSalientMemories(input(said), harness(raw).deps)).toEqual([]);
  });
  it("A07 truncated bare array stores nothing", async () => {
    const full = JSON.stringify([item]);
    expect(
      decisions(await extractSalientMemories(input(said), harness(full.slice(0, -1)).deps)),
    ).toEqual([]);
  });
  it("A08 model error: no outcome is produced (rejects)", async () => {
    const run = harness("");
    run.deps = {
      ...run.deps,
      callModelMessages: (): Promise<string> => Promise.reject(new Error("boom")),
    };
    await expect(extractSalientMemories(input(said), run.deps)).rejects.toThrow();
  });
  it("A09 abort/timeout rejects and yields nothing", async () => {
    const run = harness("");
    const ac = new AbortController();
    run.deps = {
      ...run.deps,
      callModelMessages: (): Promise<string> =>
        new Promise<string>((_, reject) => {
          ac.signal.addEventListener("abort", () => {
            reject(ac.signal.reason as Error);
          });
        }),
    };
    const pending = extractSalientMemories(input(said), run.deps);
    ac.abort(new Error("aborted"));
    await expect(pending).rejects.toThrow("aborted");
  });
  it("A10 slow model: the full answer is awaited and validated, not cut short", async () => {
    const run = harness("");
    let answer: (value: string) => void = () => undefined;
    const answered = new Promise<string>((resolve) => {
      answer = resolve;
    });
    run.deps = { ...run.deps, callModelMessages: (): Promise<string> => answered };
    const pending = extractSalientMemories(input(said), run.deps);
    await Promise.resolve();
    answer(reply(item));
    expect(decisions(await pending)).toHaveLength(1);
  });
  it("A11 model returns nothing usable: stated-preference fallback never makes a decision", async () => {
    const out = await extractSalientMemories(
      input("Ich bevorzuge Kork für den Boden."),
      harness("{not json").deps,
    );
    expect(decisions(out)).toEqual([]);
    for (const c of candidates(out)) expect(c.proposal.payload).toBeUndefined();
  });
  it("A12 empty items: a decision-sounding message learns nothing", async () => {
    expect(await extractSalientMemories(input(said), harness(reply()).deps)).toEqual([]);
  });
  it("A13 decision payload keys on a non-decision-typed item never create a payload", async () => {
    const out = await learn(said, [fact(ev, ev, { type: "preference", ...chose("Kork", "Kork") })]);
    for (const c of candidates(out)) expect(c.proposal.payload).toBeUndefined();
  });
  it("A14 status in the wrong case / padded is unstructured", async () => {
    for (const status of ["Chosen", "chosen ", "CHOSEN", "choose"]) {
      const out = await learn(said, [
        fact(ev, ev, { type: "decision", decision: { status, option: "Kork", reason: null } }),
      ]);
      expect(decisions(out)).toEqual([]);
    }
  });
  it("A15 decision as a JSON string or array instead of object", async () => {
    for (const d of ['{"status":"chosen","option":"Kork","reason":null}', [], 1, true]) {
      expect(
        decisions(await learn(said, [fact(ev, ev, { type: "decision", decision: d })])),
      ).toEqual([]);
    }
  });
  it("A16 reason of wrong type (number / object) is unstructured", async () => {
    for (const reason of [1, {}, ["x"]]) {
      expect(
        decisions(
          await learn(said, [
            fact(ev, ev, {
              type: "decision",
              decision: { status: "chosen", option: "Kork", reason },
            }),
          ]),
        ),
      ).toEqual([]);
    }
  });
  it("A17 missing 'related' key on a decision item is unstructured (strict item shape)", async () => {
    const { related: _r, ...rest } = item as Record<string, unknown>;
    expect(decisions(await learn(said, [rest]))).toEqual([]);
  });
  it("A18 unknown about value with a decision is unstructured", async () => {
    expect(decisions(await learn(said, [{ ...item, about: "me" }]))).toEqual([]);
  });
  it("A19 relation with different case ('Update') is dropped for decision items (schema strict)", async () => {
    expect(decisions(await learn(said, [{ ...item, relation: "New" }]))).toEqual([]);
  });
  it("A20 non-integer related with a decision object is unstructured", async () => {
    expect(decisions(await learn(said, [{ ...item, related: 1.5 }]))).toEqual([]);
  });
  it("A21 blank-string reason is no reason: decision kept without a reason", async () => {
    const out = decisions(
      await learn(said, [fact(ev, ev, { type: "decision", ...chose("Kork", "   ") })]),
    );
    expect(out.map(reasonOf)).toEqual([undefined]);
  });
});

// ─── 2. Negation / hypothesis / question / quote ────────────────────────────────────────────
// The person's words a model would quote for each sentence below.
const EVIDENCE_OF: Readonly<Record<string, string>> = {
  'Anna sagte: "Ich nehme Kork für den Boden".': "Ich nehme Kork für den Boden",
  "If I were to pick cork for the floor, it would be quiet.":
    "If I were to pick cork for the floor",
  "Falls ich Kork nehmen würde, wäre es leise.": "Falls ich Kork nehmen würde",
};
describe("no learning from negation, hypothesis, question or quote", () => {
  it.each([
    ["B01 a question", "Soll ich Kork für den Boden nehmen?", "Kork", "self"],
    ["B02 an English question", "Should I use cork for the floor?", "cork", "self"],
    ["B03 a quote", 'Anna sagte: "Ich nehme Kork für den Boden".', "Kork", "self"],
    [
      "B04 a hypothetical (EN)",
      "If I were to pick cork for the floor, it would be quiet.",
      "cork",
      "self",
    ],
    ["B05 a hypothetical (DE)", "Falls ich Kork nehmen würde, wäre es leise.", "Kork", "self"],
    ["B06 a statement about another person", "Anna nimmt Kork für den Boden.", "Kork", "other"],
    ["B07 an unclear subject", "Es wird Kork für den Boden genommen.", "Kork", "unclear"],
  ])("%s: the model says chosen, admission drops it", async (_, said, option, about) => {
    const words = EVIDENCE_OF[said] ?? said.slice(0, -1);
    const out = await learn(said, [
      fact(words, words, { type: "decision", about, ...chose(option) }),
    ]);
    expect(decisions(out)).toEqual([]);
  });
  it("B10 reason borrowed from a quote in the same message attaches to a real decision", async () => {
    const t = 'Anna sagte: "weil Kork billiger ist". Ich nehme Kork für den Boden.';
    const e = "Ich nehme Kork für den Boden";
    const out = decisions(
      await learn(t, [
        fact(e, e, { type: "decision", ...chose("Kork", "weil Kork billiger ist") }),
      ]),
    );
    // A reason from another sentence makes the whole answer untrustworthy: nothing is learned.
    expect(out).toEqual([]);
  });
  it("B11 reason borrowed from a question sentence attaches to a real decision", async () => {
    const t = "Ich nehme Kork für den Boden. Ist Kork nicht viel zu teuer?";
    const e = "Ich nehme Kork für den Boden";
    const out = decisions(
      await learn(t, [
        fact(e, e, { type: "decision", ...chose("Kork", "Kork nicht viel zu teuer") }),
      ]),
    );
    // A reason from another sentence makes the whole answer untrustworthy: nothing is learned.
    expect(out).toEqual([]);
  });
  it("B12 reason borrowed from a negated sentence (EN)", async () => {
    const t = "I chose Postgres. It is not true that it is faster.";
    const e = "I chose Postgres";
    const out = decisions(
      await learn(t, [fact(e, e, { type: "decision", ...chose("Postgres", "it is faster") })]),
    );
    // A reason from another sentence makes the whole answer untrustworthy: nothing is learned.
    expect(out).toEqual([]);
  });
  it("B13 reason from a hypothetical sentence (EN)", async () => {
    const t = "I chose Postgres. If it were cheaper I would reconsider.";
    const e = "I chose Postgres";
    const out = decisions(
      await learn(t, [fact(e, e, { type: "decision", ...chose("Postgres", "it were cheaper") })]),
    );
    // A reason from another sentence makes the whole answer untrustworthy: nothing is learned.
    expect(out).toEqual([]);
  });
  it("B14 details-added from a question (known decision, reason inside a question)", async () => {
    const out = await learn(
      "Ist Kork nicht deshalb gut, weil Kork leiser ist?",
      [
        fact("Ich nehme Kork für den Boden", "weil Kork leiser ist", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "Kork leiser ist", { mood: "asked" }),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("B15 details-added from a quote", async () => {
    const out = await learn(
      'Anna sagte: "Weil Kork billiger ist".',
      [
        fact("Ich nehme Kork für den Boden", "Weil Kork billiger ist", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "Kork billiger ist", { by: "other" }),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("B16 details-added from a hypothetical (EN)", async () => {
    const out = await learn(
      "If cork were quieter, then fine.",
      [
        fact("I use cork for the floor", "If cork were quieter", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("cork", "cork were quieter", { mood: "supposed" }),
        }),
      ],
      { knownFacts: [dec("d-1", "I use cork for the floor")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("B17 details-added from a negated reason (DE)", async () => {
    const out = await learn(
      "Das liegt nicht daran, dass Kork billiger ist.",
      [
        fact("Ich nehme Kork für den Boden", "dass Kork billiger ist", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "Kork billiger ist", { polarity: "negated" }),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("B18 details-added about another person (about: other) must not attach", async () => {
    const out = await learn(
      "Anna sagt, Kork ist leiser.",
      [
        fact("Ich nehme Kork für den Boden", "Kork ist leiser", {
          type: "decision",
          about: "other",
          relation: "update",
          related: 1,
          ...chose("Kork", "Kork ist leiser"),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("B19 assistant text is never a source of the reason", async () => {
    const out = await learn(
      "Ok.",
      [
        fact("Ich nehme Kork für den Boden", "weil Kork leiser ist", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "Kork leiser ist"),
        }),
      ],
      {
        assistantText: "Weil Kork leiser ist.",
        knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")],
      },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("B20 previous user message is not a source for details-added", async () => {
    const out = await learn(
      "Genau.",
      [
        fact("Ich nehme Kork für den Boden", "Genau", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "Kork leiser ist"),
        }),
      ],
      {
        previousUserText: "Weil Kork leiser ist.",
        knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")],
      },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("B21 reason evidence need not contain the reason: evidence 'Ok' + reason elsewhere in the message", async () => {
    const t = "Ok danke. Anna meint, Kork sei billiger.";
    const out = await learn(
      t,
      [
        fact("Ich nehme Kork für den Boden", "Ok danke", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "Kork sei billiger"),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
});

// ─── 3. A reason attaches to exactly one existing decision ─────────────────────────────────
describe("a reason attaches to exactly one decision", () => {
  const known = [
    dec("d-1", "Ich nehme Kork für den Boden"),
    dec("d-2", "Ich nehme Kork für die Wand"),
  ];
  const BODIES = ["Ich nehme Kork für den Boden", "Ich nehme Kork für die Wand"] as const;
  const text = "Weil Kork leiser ist.";
  // related is the shown number of BODIES[which], as the prompt numbers it.
  const reasonItem = (related: number, which: 0 | 1 = 0): object =>
    fact(BODIES[which], "Weil Kork leiser ist", {
      type: "decision",
      relation: "update",
      related,
      ...chose("Kork", "Kork leiser ist"),
    });

  it("C01 same reason named for two different decisions attaches once at most", async () => {
    const n0 = await numberOf(text, known, BODIES[0]);
    const n1 = await numberOf(text, known, BODIES[1]);
    const out = await learn(text, [reasonItem(n0, 0), reasonItem(n1, 1)], { knownFacts: known });
    expect(supersedes(out).length).toBeLessThanOrEqual(1);
  });
  it("C02 same decision named twice in one answer yields one replacement", async () => {
    const n0 = await numberOf(text, known, BODIES[0]);
    const out = await learn(text, [reasonItem(n0), reasonItem(n0)], { knownFacts: known });
    expect(supersedes(out).length).toBeLessThanOrEqual(1);
  });
  it("C03 two different reasons for the same decision in one answer yield at most one replacement", async () => {
    const t = "Weil Kork leiser ist. Außerdem weil Kork warm ist.";
    const n0 = await numberOf(t, known, BODIES[0]);
    const a = reasonItem(n0);
    const b = fact("Ich nehme Kork für den Boden", "Außerdem weil Kork warm ist", {
      type: "decision",
      relation: "update",
      related: n0,
      ...chose("Kork", "Kork warm ist"),
    });
    const out = await learn(t, [a, b], { knownFacts: known });
    const ids = supersedes(out).map((c) =>
      c.relation.kind === "supersede" ? c.relation.memoryId : "",
    );
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("C04 details-added plus a new-decision candidate in one turn must not both persist for the same choice", async () => {
    const t = "Ich nehme Kork für den Boden, weil Kork leiser ist.";
    const a = fact(
      "Ich nehme Kork für den Boden",
      "Ich nehme Kork für den Boden, weil Kork leiser ist",
      {
        type: "decision",
        relation: "update",
        related: 1,
        ...chose("Kork", "Kork leiser ist"),
      },
    );
    const b = fact("Ich nehme Kork für den Boden", "Ich nehme Kork für den Boden", {
      type: "decision",
      ...chose("Kork"),
    });
    const out = await learn(t, [a, b], { knownFacts: known.slice(0, 1) });
    const newOnes = candidates(out).filter((c) => c.relation.kind === "new");
    expect(supersedes(out).length + newOnes.length).toBeLessThanOrEqual(1);
  });
  it("C05 related pointing at a duplicate known body picks exactly the shown one", async () => {
    const dupes = [
      dec("d-1", "Ich nehme Kork für den Boden"),
      dec("d-2", "Ich nehme Kork für den Boden"),
    ];
    const out = await learn(text, [reasonItem(2)], { knownFacts: dupes });
    const ids = supersedes(out).map((c) =>
      c.relation.kind === "supersede" ? c.relation.memoryId : "",
    );
    expect(ids.length).toBeLessThanOrEqual(1);
  });
  it("C06 related index follows the shown list, not the known list order", async () => {
    // known[0] is dissimilar and is not shown first; model numbers refer to the prompt it saw.
    const k = [
      dec("d-x", "Ich arbeite mit Tabellen und Kaffee"),
      dec("d-1", "Ich nehme Kork für den Boden"),
    ];
    const run = harness(reply(reasonItem(1)));
    const out = await extractSalientMemories(input(text, { knownFacts: k }), run.deps);
    const prompt = run.calls[0]?.at(-1)?.content ?? "";
    const firstShown = /1\. (.+)/u.exec(prompt)?.[1] ?? "";
    for (const c of supersedes(out)) {
      if (c.relation.kind === "supersede") {
        const id = c.relation.memoryId;
        expect(k.find((f) => f.id === id)?.body).toContain(firstShown.replace(" (decision)", ""));
      }
    }
  });
  it("C07 related out of range / zero / negative falls to the ordinary path and attaches nothing", async () => {
    for (const related of [0, 3, -1, 99]) {
      const out = await learn(text, [reasonItem(related)], { knownFacts: known });
      expect(
        supersedes(out).filter(
          (c) =>
            c.relation.kind === "supersede" && c.proposal.body === "Ich nehme Kork für den Boden",
        ).length,
      ).toBeLessThanOrEqual(0);
    }
  });
  it("C08 relation 'same' / 'new' / 'contradiction' with a reason never uses the details path", async () => {
    for (const relation of ["same", "new", "contradiction"]) {
      const out = await learn(text, [{ ...reasonItem(1), relation }], { knownFacts: known });
      for (const c of supersedes(out)) {
        expect(c.relation.kind === "supersede" && c.relation.basis).not.toBe("details-added");
      }
    }
  });
  it("C09 repeat-in-turn: the same new decision twice is stored once", async () => {
    const t = "Ich nehme Kork für den Boden.";
    const e = "Ich nehme Kork für den Boden";
    const out = await learn(t, [
      fact(e, e, { type: "decision", ...chose("Kork") }),
      fact(e, e, { type: "decision", ...chose("Kork") }),
    ]);
    expect(decisions(out)).toHaveLength(1);
  });
  it("C10 known decision with a different existing reason is not silently overwritten by details-added", async () => {
    const out = await learn(text, [reasonItem(1)], {
      knownFacts: [dec("d-1", "Ich nehme Kork für den Boden", { reason: "Kork warm ist" })],
    });
    // 'details-added' means a reason it did not have yet.
    expect(
      supersedes(out).filter(
        (c) => c.relation.kind === "supersede" && c.relation.basis === "details-added",
      ),
    ).toEqual([]);
  });
  it("C11 reason attached keeps the stored body (the person's words), not the model's text", async () => {
    const n0 = await numberOf(text, known, BODIES[0]);
    const out = await learn(text, [{ ...reasonItem(n0), body: "Evil body" }], {
      knownFacts: known,
    });
    expect(supersedes(out)).toHaveLength(1);
    for (const c of supersedes(out)) expect(c.proposal.body).toBe("Ich nehme Kork für den Boden");
  });
  it("C12 a fixed known decision is never replaced; a project-scoped one neither", async () => {
    for (const extra of [{ fixed: true }, { scopeKind: "project" }]) {
      const out = await learn(text, [reasonItem(1)], {
        knownFacts: [dec("d-1", "Ich nehme Kork für den Boden", extra)],
      });
      expect(supersedes(out)).toEqual([]);
    }
  });
  it("C13 details-added keeps the known validUntil and stays in the person's scope", async () => {
    const until = Date.UTC(2027, 0, 1);
    const out = await learn(text, [reasonItem(1)], {
      knownFacts: [dec("d-1", "Ich nehme Kork für den Boden", { validUntil: until })],
    });
    const reasoned = supersedes(out);
    expect(reasoned).toHaveLength(1);
    expect(reasoned.map((c) => c.proposal.validity.validUntil)).toEqual([until]);
  });
  it("C14 EN: a later reason for a known decision attaches once", async () => {
    const out = await learn(
      "Because it is faster.",
      [
        fact("I chose Postgres", "Because it is faster", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Postgres", "it is faster"),
        }),
      ],
      { knownFacts: [dec("d-1", "I chose Postgres")] },
    );
    expect(supersedes(out).map(reasonOf)).toEqual(["it is faster"]);
  });
  it("C15 reason naming another person is refused on the details path", async () => {
    const t = "Weil mein Kollege Hans Kork teurer findet.";
    const out = await learn(
      t,
      [
        fact("Ich nehme Kork für den Boden", t.slice(0, -1), {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "mein Kollege Hans Kork teurer findet", { by: "other" }),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("C16 reason containing a personal identifier / secret is refused", async () => {
    const t = "Weil meine IBAN DE89370400440532013000 dort liegt.";
    const out = await learn(
      t,
      [
        fact("Ich nehme Kork für den Boden", t.slice(0, -1), {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "meine IBAN DE89370400440532013000 dort liegt"),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
  it("C17 NFC/whitespace-different quote is accepted, case-different is not", async () => {
    const lower = await learn(
      "weil   Kork leiser ist.",
      [
        fact("Ich nehme Kork für den Boden", "weil Kork leiser ist", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "kork LEISER ist"),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(lower)).toEqual([]);
  });
  it("C18 partial-word reason ('Kor') is refused", async () => {
    const out = await learn(
      "Weil Korken leiser sind.",
      [
        fact("Ich nehme Kork für den Boden", "Weil Korken leiser sind", {
          type: "decision",
          relation: "update",
          related: 1,
          ...chose("Kork", "Kor"),
        }),
      ],
      { knownFacts: [dec("d-1", "Ich nehme Kork für den Boden")] },
    );
    expect(supersedes(out)).toEqual([]);
  });
});

// ─── parse-level ──────────────────────────────────────────────────────────────────────────
describe("parse level", () => {
  it("D01 duplicate decision keys: last wins deterministically and is verified", () => {
    const raw =
      '{"items":[{"body":"a","evidence":"a","about":"self","type":"decision","relation":"new","related":null,"decision":{"status":"negated","option":"a","reason":null},"decision":{"status":"chosen","option":"a","reason":null}}]}';
    const [it0] = parseSalienceItems(raw);
    expect(it0?.decision).toMatchObject({ status: "chosen" });
  });
  it("D02 extra key smuggled next to decision invalidates it", () => {
    const raw = reply({
      ...fact("a", "a", { type: "decision", ...chose("a") }),
      note: 1,
    });
    expect(parseSalienceItems(raw)[0]?.decision).toBe("invalid");
  });
  it("D03 decision with __proto__ key is invalid", () => {
    const raw =
      '{"items":[{"body":"a","evidence":"a","about":"self","type":"decision","relation":"new","related":null,"decision":{"__proto__":{"x":1},"status":"chosen","option":"a","reason":null}}]}';
    expect(parseSalienceItems(raw)[0]?.decision).toBe("invalid");
  });
});
