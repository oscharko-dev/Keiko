import { describe, expect, it } from "vitest";

import type {
  MemoryId,
  MemoryProposalId,
  MemoryStructuredPayload,
  ProjectId,
  UserId,
} from "@oscharko-dev/keiko-contracts/memory";

import {
  extractSalientMemories,
  salienceTurnAnswer,
  splitSalienceWindowAnswer,
} from "./salience.js";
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

function parseSalienceItems(raw: string): ReturnType<typeof salienceTurnAnswer>["items"] {
  return salienceTurnAnswer(
    splitSalienceWindowAnswer(raw, { turns: [{ userText: "a" }], known: [] }),
    0,
  ).items;
}

function reply(...items: readonly object[]): string {
  return JSON.stringify({ items });
}

function fact(body: string, evidence: string, overrides: object = {}): object {
  return {
    turn: 1,
    earlier: null,
    state: null,
    kind: "lasting",
    relevance: "high",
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

// Every change capture asks for to a known memory: a replacing candidate, or a reason added in place.
interface Mutation {
  readonly memoryId: string;
  readonly basis: string;
  readonly body: string | undefined;
  readonly reason: string | undefined;
}

function payloadValue(
  payload: MemoryStructuredPayload | undefined,
  key: string,
): string | undefined {
  return payload?.kind === "key-value"
    ? payload.entries.find((entry) => entry.key === key)?.value
    : undefined;
}

function supersedes(outcomes: readonly SalienceOutcome[]): readonly Mutation[] {
  return outcomes.flatMap((outcome): Mutation[] => {
    if (outcome.kind === "details-added") {
      return [
        {
          memoryId: outcome.memoryId,
          basis: "details-added",
          body: payloadValue(outcome.payload, "decision"),
          reason: payloadValue(outcome.payload, "reason"),
        },
      ];
    }
    if (outcome.kind !== "candidate" || outcome.relation.kind !== "supersede") return [];
    return [
      {
        memoryId: outcome.relation.memoryId,
        basis: outcome.relation.basis,
        body: outcome.proposal.body,
        reason: reasonOf(outcome),
      },
    ];
  });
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
  const line = prompt
    .split("\n")
    .find(
      (l) =>
        l.endsWith(`. ${body} (decision)`) ||
        l.endsWith(`. ${body} (decision, latest in this chat)`),
    );
  return Number(/^(\d+)\./u.exec(line ?? "")?.[1] ?? 0);
}

const dec = (
  id: string,
  body: string,
  extra: object = {},
): SalienceInput["knownFacts"][number] => ({
  id,
  body,
  type: "decision",
  inConversation: true,
  ...extra,
});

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
  it.each([
    ["a bare array", (): string => JSON.stringify([item])],
    ["a truncated envelope with a recoverable array", (): string => reply(item).slice(0, -1)],
    ["an envelope with an extra root key", (): string => JSON.stringify({ items: [item], x: 1 })],
    [
      "prose around the envelope",
      (): string => `Here you go: ${JSON.stringify({ items: [item] })}`,
    ],
  ])("A04 learns no decision from %s, only from the exact envelope", async (_, raw) => {
    expect(decisions(await extractSalientMemories(input(said), harness(raw()).deps))).toEqual([]);
  });
  it.each(["Decision", " decision", "decisions"])(
    "A04b learns no decision from an item typed %j outside the schema's enum",
    async (type) => {
      expect(decisions(await learn(said, [{ ...item, type }]))).toEqual([]);
    },
  );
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
  it("A11 model returns nothing usable: nothing becomes a decision", async () => {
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
  it.each(["", "   "])(
    "A21 a blank reason %j quotes nothing and voids the answer",
    async (blank) => {
      const out = decisions(
        await learn(said, [fact(ev, ev, { type: "decision", ...chose("Kork", blank) })]),
      );
      expect(out).toEqual([]);
    },
  );
});

// ─── 2. Negation / hypothesis / question / quote ────────────────────────────────────────────
// The person's words a model would quote for each sentence below.
describe("no learning from negation, hypothesis, question or quote", () => {
  // Whether words are a question, a quote or a hypothesis is the model's judgement (#4205 L2); whose
  // choice it is stays the model's label, and only "self" makes it the person's decision.
  it.each([
    ["B06 a statement about another person", "Anna nimmt Kork für den Boden.", "Kork", "other"],
    ["B07 an unclear subject", "Es wird Kork für den Boden genommen.", "Kork", "unclear"],
  ])("%s: the model says chosen, learning drops it", async (_, said, option, about) => {
    const words = said.slice(0, -1);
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
    const ids = supersedes(out).map((c) => c.memoryId);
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
    const ids = supersedes(out).map((c) => c.memoryId);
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
      expect(k.find((f) => f.id === c.memoryId)?.body).toContain(
        firstShown.replace(" (decision)", ""),
      );
    }
  });
  it("C07 related out of range / zero / negative falls to the ordinary path and attaches nothing", async () => {
    for (const related of [0, 3, -1, 99]) {
      const out = await learn(text, [reasonItem(related)], { knownFacts: known });
      expect(
        supersedes(out).filter((c) => c.body === "Ich nehme Kork für den Boden").length,
      ).toBeLessThanOrEqual(0);
    }
  });
  it("C08 relation 'same' / 'new' / 'contradiction' with a reason never uses the details path", async () => {
    for (const relation of ["same", "new", "contradiction"]) {
      const out = await learn(text, [{ ...reasonItem(1), relation }], { knownFacts: known });
      for (const c of supersedes(out)) {
        expect(c.basis).not.toBe("details-added");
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
    expect(supersedes(out).filter((c) => c.basis === "details-added")).toEqual([]);
  });
  it("C11 reason attached keeps the stored body (the person's words), not the model's text", async () => {
    const latest = [dec("d-1", BODIES[0], { latestInConversation: true }), dec("d-2", BODIES[1])];
    const n0 = await numberOf(text, latest, BODIES[0]);
    const item = {
      ...reasonItem(n0),
      ...chose("Kork für den Boden", "Kork leiser ist"),
      body: "Evil body",
    };
    const out = await learn(text, [item], { knownFacts: latest });
    expect(supersedes(out)).toEqual([
      {
        memoryId: "d-1",
        basis: "details-added",
        body: "Ich nehme Kork für den Boden",
        reason: "Kork leiser ist",
      },
    ]);
  });
  it("C12 a fixed known decision is never replaced; a project-scoped one neither", async () => {
    for (const extra of [{ fixed: true }, { scopeKind: "project" }]) {
      const out = await learn(text, [reasonItem(1)], {
        knownFacts: [dec("d-1", "Ich nehme Kork für den Boden", extra)],
      });
      expect(supersedes(out)).toEqual([]);
    }
  });
  it("C13 a reason is added in place: the decision's record, validity and scope stay", async () => {
    const until = Date.UTC(2027, 0, 1);
    const out = await learn(text, [reasonItem(1)], {
      knownFacts: [
        dec("d-1", "Ich nehme Kork für den Boden", {
          validUntil: until,
          latestInConversation: true,
        }),
      ],
    });
    expect(candidates(out)).toEqual([]);
    expect(out).toEqual([expect.objectContaining({ kind: "details-added", memoryId: "d-1" })]);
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
      { knownFacts: [dec("d-1", "I chose Postgres", { latestInConversation: true })] },
    );
    expect(supersedes(out).map((c) => c.reason)).toEqual(["it is faster"]);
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
      '{"items":[{"turn":1,"kind":"lasting","relevance":"high","earlier":null,"state":null,"body":"a","evidence":"a","about":"self","type":"decision","relation":"new","related":null,"decision":{"status":"negated","option":"a","reason":null},"decision":{"status":"chosen","option":"a","reason":null}}]}';
    const [it0] = parseSalienceItems(raw);
    expect(it0?.decision).toMatchObject({ status: "chosen" });
  });
  it("D02 extra key smuggled next to decision invalidates it", () => {
    const raw = reply({
      ...fact("a", "a", { type: "decision", ...chose("a") }),
      note: 1,
    });
    expect(parseSalienceItems(raw)).toEqual([]);
  });
  it("D03 decision with __proto__ key is invalid", () => {
    const raw =
      '{"items":[{"turn":1,"kind":"lasting","relevance":"high","earlier":null,"state":null,"body":"a","evidence":"a","about":"self","type":"decision","relation":"new","related":null,"decision":{"__proto__":{"x":1},"status":"chosen","option":"a","reason":null}}]}';
    expect(parseSalienceItems(raw)).toEqual([]);
  });
});

// ─── 4. Review findings on #4699, pinned through extractSalientMemories ─────────────────────
describe("a choice the model rejects teaches nothing under any type, in any order", () => {
  const said = "I prefer cork this time.";
  const ev = "I prefer cork this time";
  const oneOff = fact(ev, ev, {
    type: "preference",
    decision: { status: "one-off", option: "cork", reason: null },
  });
  const plain = fact(ev, ev, { type: "fact" });

  it.each([
    ["alone", [oneOff]],
    ["before an ordinary reading of the same words", [oneOff, plain]],
    ["after an ordinary reading of the same words", [plain, oneOff]],
  ])("E01 one-off choice %s: no outcome at all", async (_, items) => {
    expect(await learn(said, items)).toEqual([]);
  });

  it.each(["negated", "retracted"])(
    "a low %s choice still protects its evidence in either order",
    async (status) => {
      const rejected = fact(ev, ev, {
        type: "decision",
        relevance: "low",
        decision: { status, option: "cork", reason: null },
      });
      const other = fact("I use Vim", "I use Vim", { type: "fact" });
      for (const entries of [
        [rejected, plain, other],
        [plain, other, rejected],
      ]) {
        const out = await learn(said + " I use Vim.", entries);
        expect(candidates(out).map((item) => item.proposal.body)).toEqual(["I use Vim"]);
      }
    },
  );

  it("E02 a retracted choice teaches nothing", async () => {
    const text = "I prefer Kork. No, Filz instead.";
    const retracted = fact("I prefer Kork", "I prefer Kork", {
      type: "preference",
      decision: { status: "retracted", option: "Kork", reason: null },
    });
    expect(await learn(text, [retracted])).toEqual([]);
  });
});

describe("a reason belongs to exactly one choice", () => {
  const text =
    "Ich nehme Kork für den Boden, weil er leise ist, und ich nehme Filz für die Wand, weil er warm ist.";
  const floor = "Ich nehme Kork für den Boden";
  const wall = "ich nehme Filz für die Wand";
  const swapped = [
    fact(floor, floor, { type: "decision", ...chose("Kork", "er warm ist") }),
    fact(wall, wall, { type: "decision", ...chose("Filz", "er leise ist") }),
  ];

  it.each([
    ["in the model's order", swapped],
    ["in reverse order", [...swapped].reverse()],
  ])("E04 two choices in one sentence keep their choices but no reason, %s", async (_, items) => {
    const out = decisions(await learn(text, items));
    expect(out.map(reasonOf)).toEqual([undefined, undefined]);
  });

  it("E05 one reason quoted for two choices in two sentences attaches to neither", async () => {
    const t = "Ich nehme Kork. Ich nehme Filz, weil es leise ist.";
    const out = decisions(
      await learn(t, [
        fact("Ich nehme Kork", "Ich nehme Kork", {
          type: "decision",
          ...chose("Kork", "es leise ist"),
        }),
        fact("Ich nehme Filz", "Ich nehme Filz", {
          type: "decision",
          ...chose("Filz", "es leise ist"),
        }),
      ]),
    );
    // The first choice's reason stands in another sentence, which voids that answer; the second
    // keeps its choice but not a reason another item also claims.
    expect(out.map(reasonOf)).toEqual([undefined]);
  });

  it("E06b a lone choice keeps no reason from beyond a semicolon", async () => {
    const t =
      "Ich nehme Kork für den Boden, weil er leise ist; ich nehme Filz für die Wand, weil er warm ist.";
    const own = decisions(
      await learn(t, [fact(floor, floor, { type: "decision", ...chose("Kork", "er leise ist") })]),
    );
    expect(own.map(reasonOf)).toEqual(["er leise ist"]);
    const beyond = decisions(
      await learn(t, [fact(floor, floor, { type: "decision", ...chose("Kork", "er warm ist") })]),
    );
    expect(beyond.map(reasonOf)).toEqual([undefined]);
  });

  it("E06c a reason stays in the clause of the decision's own words, whatever the other clause names", async () => {
    const t =
      "Ich nehme Kork für den Boden, weil er leise ist; ich nehme Kork für die Wand, weil er warm ist.";
    const reasonFrom = async (reason: string): Promise<readonly (string | undefined)[]> =>
      decisions(
        await learn(t, [fact(floor, floor, { type: "decision", ...chose("Kork", reason) })]),
      ).map(reasonOf);
    expect(await reasonFrom("er leise ist")).toEqual(["er leise ist"]);
    expect(await reasonFrom("er warm ist")).toEqual([undefined]);
  });

  it("E06 a lone choice keeps the reason of its own sentence", async () => {
    const t = "Ich nehme Kork für den Boden, weil er leise ist.";
    const out = decisions(
      await learn(t, [fact(floor, floor, { type: "decision", ...chose("Kork", "er leise ist") })]),
    );
    expect(out.map(reasonOf)).toEqual(["er leise ist"]);
  });
});

describe("a later reason names its decision unambiguously", () => {
  const floor = "Ich nehme Kork für den Boden";
  const wall = "Ich nehme Kork für die Wand";
  const reason = (option: string, related: number): object =>
    fact(floor, "Weil Kork leiser ist", {
      type: "decision",
      relation: "update",
      related,
      ...chose(option, "Kork leiser ist"),
    });

  it("E07 an option two shown decisions share is ambiguous, whatever number the model gives", async () => {
    const known = [dec("d-1", floor, { latestInConversation: true }), dec("d-2", wall)];
    for (const related of [1, 2]) {
      expect(
        supersedes(
          await learn("Weil Kork leiser ist.", [reason("Kork", related)], { knownFacts: known }),
        ),
      ).toEqual([]);
    }
  });

  it("E08 a distinct option the person did not name binds only to the latest decision", async () => {
    const known = [dec("d-1", floor), dec("d-2", wall, { latestInConversation: true })];
    const n1 = await numberOf("Weil Kork leiser ist.", known, floor);
    const n2 = await numberOf("Weil Kork leiser ist.", known, wall);
    const toFloor = await learn("Weil Kork leiser ist.", [reason("Kork für den Boden", n1)], {
      knownFacts: known,
    });
    expect(supersedes(toFloor)).toEqual([]);
    const toWall = await learn("Weil Kork leiser ist.", [reason("Kork für die Wand", n2)], {
      knownFacts: known,
    });
    expect(supersedes(toWall).map((c) => c.memoryId)).toEqual(["d-2"]);
  });

  it("E09 an option the person names in this message binds to that decision", async () => {
    const t = "Kork für den Boden, weil Kork leiser ist.";
    const known = [dec("d-1", floor), dec("d-2", wall)];
    const n1 = await numberOf(t, known, floor);
    const item = fact(floor, "Kork für den Boden, weil Kork leiser ist", {
      type: "decision",
      relation: "update",
      related: n1,
      ...chose("Kork für den Boden", "Kork leiser ist"),
    });
    expect(
      supersedes(await learn(t, [item], { knownFacts: known })).map((c) => c.memoryId),
    ).toEqual(["d-1"]);
  });

  it("E10 competing targets are settled before any mutation, in either order", async () => {
    const t = "Weil Kork leiser ist.";
    const known = [dec("d-1", floor, { latestInConversation: true }), dec("d-2", wall)];
    const a = reason("Kork für den Boden", await numberOf(t, known, floor));
    const b = reason("Kork für die Wand", await numberOf(t, known, wall));
    expect(supersedes(await learn(t, [a, b], { knownFacts: known }))).toEqual([]);
    expect(supersedes(await learn(t, [b, a], { knownFacts: known }))).toEqual([]);
  });

  it("E11 the same binding twice adds the reason once", async () => {
    const t = "Weil Kork leiser ist.";
    const known = [dec("d-1", floor, { latestInConversation: true })];
    const item = reason("Kork", 1);
    expect(supersedes(await learn(t, [item, item], { knownFacts: known }))).toHaveLength(1);
  });

  it("E12 the latest decision is shown to the model even without shared words", async () => {
    const known = [
      ...Array.from({ length: 12 }, (_, index) =>
        dec(`f-${String(index)}`, `Weil Tee ${String(index)} leiser ist`),
      ),
      dec("d-1", "I chose Postgres", { latestInConversation: true }),
    ];
    const run = harness(reply());
    await extractSalientMemories(input("Weil es leiser ist.", { knownFacts: known }), run.deps);
    expect(run.calls[0]?.at(-1)?.content).toContain(
      "I chose Postgres (decision, latest in this chat)",
    );
  });
});

describe("what a reason may carry", () => {
  const ev = "Ich nehme Kork für den Boden";

  it("E13 a reason past the Vault's value bound drops the decision, an independent item stays", async () => {
    const long = "x".repeat(4100);
    const t = `${ev}, weil ${long}.\nIch mag Tabellen.`;
    const out = await learn(t, [
      fact(ev, ev, { type: "decision", ...chose("Kork", long) }),
      fact("Ich mag Tabellen", "Ich mag Tabellen", { type: "preference" }),
    ]);
    expect(decisions(out)).toEqual([]);
    expect(candidates(out).map((c) => c.proposal.type)).toEqual(["preference"]);
  });

  it("E14 a reason holding a secret-floor identifier is never learned", async () => {
    const t = `${ev}.\nMein Grund ist IBAN DE89 3704 0044 0532 0130 00: Es dämpft Geräusche.`;
    const [learned] = decisions(
      await learn(t, [
        fact(ev, ev, {
          type: "decision",
          ...chose("Kork", "IBAN DE89 3704 0044 0532 0130 00: Es dämpft Geräusche"),
        }),
      ]),
    );
    // The reason stands in another sentence than the choice, so it voids the answer; the same reason
    // in the choice's own sentence is classified with it.
    expect(learned).toBeUndefined();
    const same = `${ev}, IBAN DE89 3704 0044 0532 0130 00: weil es Geräusche dämpft.`;
    const [kept] = decisions(
      await learn(same, [
        fact(ev, ev, {
          type: "decision",
          ...chose("Kork", "IBAN DE89 3704 0044 0532 0130 00: weil es Geräusche dämpft"),
        }),
      ]),
    );
    // Owner decisions 33 and 34 (#4205): marker words no longer route a reason to approval; an
    // identifier of the secret floor in the choice's own sentence refuses the decision outright.
    expect(kept).toBeUndefined();
  });

  it("E15 a quote with other spacing than the person's still finds their span", async () => {
    const t = "Ich nehme  Kork für den Boden.";
    const out = decisions(await learn(t, [fact(ev, ev, { type: "decision", ...chose("Kork") })]));
    expect(out.map((c) => c.proposal.provenance.evidenceSpan)).toEqual([
      "Ich nehme  Kork für den Boden",
    ]);
  });
});

describe("second review round on #4699", () => {
  const floor = "Ich nehme Kork für den Boden";
  const known = [dec("d-1", floor, { latestInConversation: true })];
  const laterReason = (said: string, reason: string): object =>
    fact(floor, said, {
      type: "decision",
      relation: "update",
      related: 1,
      ...chose("Kork", reason),
    });

  it.each([
    ["a quoted line", "> weil er leise ist.", "weil er leise ist"],
    ["quotation marks", 'Er sagte: "weil er leise ist".', "weil er leise ist"],
    ["a code block", "```\nweil er leise ist\n```", "weil er leise ist"],
    ["a question", "Ist Kork gut, weil er leise ist?", "Ist Kork gut, weil er leise ist"],
  ])("F1 a later reason in %s adds nothing, whatever the model marks", async (_, said, words) => {
    const out = await learn(said, [laterReason(words, "er leise ist")], { knownFacts: known });
    expect(supersedes(out)).toEqual([]);
  });

  it("F2 one reason claimed by a later reason and a new choice belongs to neither", async () => {
    const said = "Ich nehme Filz für die Wand, weil er leise ist.";
    const wall = "Ich nehme Filz für die Wand";
    const items = [
      laterReason(said.slice(0, -1), "er leise ist"),
      fact(wall, wall, { type: "decision", ...chose("Filz", "er leise ist") }),
    ];
    for (const order of [items, [...items].reverse()]) {
      const out = await learn(said, order, { knownFacts: known });
      expect(supersedes(out)).toEqual([]);
      expect(decisions(out).map(reasonOf)).toEqual([undefined]);
    }
  });

  it("F3 a long run of sentences is split once per turn, in linear time", async () => {
    const items = Array.from({ length: 16 }, () =>
      fact(floor, floor, { type: "decision", ...chose("Kork") }),
    );
    const timed = async (runs: number): Promise<number> => {
      const said = `${floor}. ${"A. ".repeat(runs)}`;
      const started = performance.now();
      await learn(said, items);
      return performance.now() - started;
    };
    await timed(500);
    const small = await timed(2000);
    const large = await timed(8000);
    // Four times the text may cost a few times more, never the sixteen-fold of a quadratic split.
    expect(large).toBeLessThan(Math.max(small, 5) * 10);
  });

  it("F4 a later reason keeps the person's own spacing as its evidence", async () => {
    const out = await learn(
      "Weil  Kork leiser ist.",
      [laterReason("Weil Kork leiser ist", "Kork leiser ist")],
      {
        knownFacts: known,
      },
    );
    expect(out).toEqual([
      expect.objectContaining({ kind: "details-added", evidenceSpan: "Weil  Kork leiser ist" }),
    ]);
  });

  it("F5 a choice the model repeats keeps its reason", async () => {
    const said = `${floor}, weil er leise ist.`;
    const item = fact(floor, floor, { type: "decision", ...chose("Kork", "er leise ist") });
    expect(decisions(await learn(said, [item, item])).map(reasonOf)).toEqual(["er leise ist"]);
  });

  it("F7 a decision no longer in force gains no reason", async () => {
    const run = harness(reply(laterReason("Weil Kork leiser ist", "Kork leiser ist")));
    const outcomes = await extractSalientMemories(
      input("Weil Kork leiser ist.", {
        knownFacts: [dec("d-1", floor, { latestInConversation: true, validUntil: 0 })],
      }),
      run.deps,
    );
    expect(outcomes).toEqual([]);
    expect(run.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "dropped-model-items", reason: "past-statement" }),
    );
  });

  it("F6 a different reason for a decision that holds one is counted, and changes nothing", async () => {
    const run = harness(reply(laterReason("Weil Kork leiser ist", "Kork leiser ist")));
    const outcomes = await extractSalientMemories(
      input("Weil Kork leiser ist.", {
        knownFacts: [dec("d-1", floor, { latestInConversation: true, reason: "Kork warm ist" })],
      }),
      run.deps,
    );
    expect(outcomes).toEqual([]);
    expect(run.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "dropped-model-items", reason: "decision-reason-kept" }),
    );
  });
});

describe("third review round on #4699: strict rules, not single cases", () => {
  const said = "I chose cork for my floor.";
  const ev = "I chose cork for my floor";
  const choice = fact(ev, ev, { type: "decision", ...chose("cork") });

  it("G1 a valid choice survives an unrelated malformed entry", async () => {
    expect(decisions(await learn(said, [choice]))).toHaveLength(1);
    const raw = JSON.stringify({ items: [choice, 2] });
    const out = await extractSalientMemories(input(said), harness(raw).deps);
    expect(decisions(out)).toHaveLength(1);
  });

  it.each([
    ["an empty body", { body: "" }],
    ["an empty evidence", { evidence: "" }],
    ["an empty option", { decision: { status: "chosen", option: "", reason: null } }],
  ])("G2 a sibling with %s does not poison a valid choice", async (_, change) => {
    const broken = { ...fact("I use Vim", "I use Vim"), ...change };
    expect(decisions(await learn(said + " I use Vim.", [choice, broken]))).toHaveLength(1);
  });

  it("G3 a reference to a fact the model was not shown leaves no decision", async () => {
    const out = await learn(said, [{ ...choice, relation: "update", related: 99 }]);
    expect(decisions(out)).toEqual([]);
  });

  it("G4 fences inside a string value are not removed before the schema check", async () => {
    const tampered = fact(ev, ev, {
      type: "decision",
      decision: { status: "chosen```", option: "cork", reason: null },
    });
    expect(decisions(await learn(said, [tampered]))).toEqual([]);
    const fenced = "```json\n" + reply(choice) + "\n```";
    const out = await extractSalientMemories(input(said), harness(fenced).deps);
    expect(decisions(out)).toEqual([]);
  });

  const prefer = "I prefer cork for my floor";
  it.each([
    ["typed as a decision without a decision object", fact(prefer, prefer, { type: "decision" })],
    [
      "with no statement at all",
      {
        ...fact(prefer, prefer, { decision: { status: "one-off", option: "cork", reason: null } }),
        body: null,
      },
    ],
  ])(
    "G5 an unreadable choice %s keeps its words from every item and the fallback",
    async (_, item) => {
      expect(await learn(`${prefer}.`, [item])).toEqual([]);
      expect(await learn(`${prefer}.`, [item, fact(prefer, prefer)])).toEqual([]);
    },
  );

  it("G6 a one-off choice blocks what admission widens another item's quote to", async () => {
    const text = "I prefer cork this time.";
    const items = [
      fact("I prefer cork", "I prefer cork", {
        decision: { status: "one-off", option: "cork", reason: null },
      }),
      fact("I prefer cork", "prefer cork this time"),
    ];
    expect(await learn(text, items)).toEqual([]);
  });

  it("G7 the latest decision does not explain a reason whose message names another one", async () => {
    const aster = "I use Aster for my notes";
    const known = [dec("d-1", aster, { latestInConversation: true })];
    const text =
      "I still use Aster for my notes. I chose Birch for my reports because it opens quickly.";
    const misread = fact(aster, "I chose Birch for my reports because it opens quickly", {
      type: "decision",
      relation: "update",
      related: 1,
      ...chose("Aster", "it opens quickly"),
    });
    expect(supersedes(await learn(text, [misread], { knownFacts: known }))).toEqual([]);
  });

  it("G8 only a decision of this conversation gains a later reason", async () => {
    const floor = "Ich nehme Kork für den Boden";
    const known = [dec("d-1", floor, { latestInConversation: true, inConversation: false })];
    const item = fact(floor, "Weil Kork leiser ist", {
      type: "decision",
      relation: "update",
      related: 1,
      ...chose("Kork", "Kork leiser ist"),
    });
    const run = harness(reply(item));
    const out = await extractSalientMemories(
      input("Weil Kork leiser ist.", { knownFacts: known }),
      run.deps,
    );
    expect(supersedes(out)).toEqual([]);
    expect(run.diagnostics).toContainEqual(
      expect.objectContaining({ kind: "dropped-model-items", reason: "decision-ambiguous" }),
    );
  });

  it("G9 a question stays a question whatever word follows its mark", async () => {
    const known = [dec("d-1", "I chose cork for my floor", { latestInConversation: true })];
    const asked = fact("I chose cork for my floor", "Why is cork quieter", {
      type: "decision",
      relation: "update",
      related: 1,
      ...chose("cork", "cork quieter"),
    });
    const out = await learn("Why is cork quieter? just wondering.", [asked], { knownFacts: known });
    expect(supersedes(out)).toEqual([]);
  });

  it.each([
    ["the disowned one first", ["other", "self"]],
    ["the disowned one last", ["self", "other"]],
  ])("G10 a disowned binding never hides an eligible one, %s", async (_, speakers) => {
    const floor = "Ich nehme Kork für den Boden";
    const known = [dec("d-1", floor, { latestInConversation: true })];
    const items = speakers.map((by) =>
      fact(floor, "Weil Kork leiser ist", {
        type: "decision",
        relation: "update",
        related: 1,
        ...chose("Kork", "Kork leiser ist", { by }),
      }),
    );
    const out = await learn("Weil Kork leiser ist.", items, { knownFacts: known });
    expect(supersedes(out).map((m) => m.reason)).toEqual(["Kork leiser ist"]);
  });

  it("G12 an option another learned decision shares is ambiguous, even if the model was not shown it", async () => {
    const floor = "Ich nehme Kork für den Boden";
    const shownOne = dec("d-1", floor, { latestInConversation: true });
    const hidden = Array.from({ length: 12 }, (_, i) =>
      dec(`h-${String(i)}`, `Ich nehme Kork für Raum ${String(i)}`),
    );
    const item = fact(floor, "Kork für den Boden, weil Kork leiser ist", {
      type: "decision",
      relation: "update",
      related: 1,
      ...chose("Kork", "Kork leiser ist"),
    });
    const out = await learn("Kork für den Boden, weil Kork leiser ist.", [item], {
      knownFacts: [shownOne, ...hidden],
    });
    expect(supersedes(out)).toEqual([]);
  });

  it("G13 a new item's number refers to nothing and leaves the answer's choices structured", async () => {
    const out = await learn(said, [choice, { ...fact("I like tea", "I like tea"), related: 5 }]);
    expect(decisions(out)).toHaveLength(1);
  });

  it("G14 the prompt marks the one decision a reason alone may explain", async () => {
    const floor = "Ich nehme Kork für den Boden";
    const wall = "Ich nehme Filz für die Wand";
    const promptFor = async (latest: string): Promise<string> => {
      const run = harness(reply());
      const known = [floor, wall].map((body, i) =>
        dec(`d-${String(i)}`, body, body === latest ? { latestInConversation: true } : {}),
      );
      await extractSalientMemories(input("Weil es länger hält.", { knownFacts: known }), run.deps);
      return run.calls[0]?.at(-1)?.content ?? "";
    };
    const floorLatest = await promptFor(floor);
    const wallLatest = await promptFor(wall);
    expect(floorLatest).not.toEqual(wallLatest);
    expect(floorLatest).toContain(`${floor} (decision, latest in this chat)`);
    expect(floorLatest).toContain(`${wall} (decision)`);
    expect(wallLatest).toContain(`${wall} (decision, latest in this chat)`);
  });

  it("G15 an update or repeat without a number leaves no decision", async () => {
    for (const relation of ["update", "same", "contradiction"]) {
      const out = await learn(said, [{ ...choice, relation, related: null }]);
      expect(decisions(out)).toEqual([]);
    }
  });

  it("G16 the latest decision does not explain a sentence that says more than a reason", async () => {
    const cork = "I chose cork for my floor";
    const known = [
      dec("d-1", cork, { latestInConversation: true }),
      dec("d-2", "I chose felt for my wall"),
    ];
    const misread = (said: string, related: number): object =>
      fact(cork, said, {
        type: "decision",
        relation: "update",
        related,
        ...chose("cork", "it is quieter"),
      });
    const text = "I chose felt for my wall because it is quieter.";
    const n = await numberOf(text, known, cork);
    expect(n).toBeGreaterThan(0);
    const out = await learn(text, [misread(text.slice(0, -1), n)], { knownFacts: known });
    expect(supersedes(out)).toEqual([]);
    const short = "Because it is quieter.";
    const m = await numberOf(short, known, cork);
    const alone = await learn(short, [misread("Because it is quieter", m)], {
      knownFacts: known,
    });
    expect(supersedes(alone).map((m) => m.memoryId)).toEqual(["d-1"]);
  });

  it("G18 a reason that repeats another decision's words explains no other decision", async () => {
    const cork = "I chose cork for my floor";
    const felt = "I chose felt for my wall";
    const known = [dec("d-1", cork, { latestInConversation: true }), dec("d-2", felt)];
    const text = `${felt} because it is quieter.`;
    const n = await numberOf(text, known, cork);
    const whole = text.slice(0, -1);
    const out = await learn(
      text,
      [
        fact(cork, whole, {
          type: "decision",
          relation: "update",
          related: n,
          ...chose("cork", whole),
        }),
      ],
      { knownFacts: known },
    );
    expect(supersedes(out)).toEqual([]);
    expect(out.filter((outcome) => outcome.kind === "details-added")).toEqual([]);
    expect(decisions(out)).toEqual([]);
  });

  it("G19 a named decision gains only a reason from the clause that names it", async () => {
    const cork = "I chose cork for my floor";
    const known = [dec("d-1", cork, { latestInConversation: true })];
    const text = "I chose cork for my floor; I chose felt for my wall because it is cheaper.";
    const n = await numberOf(text, known, cork);
    const second = "I chose felt for my wall because it is cheaper";
    const out = await learn(
      text,
      [
        fact(cork, second, {
          type: "decision",
          relation: "update",
          related: n,
          ...chose("cork", "it is cheaper"),
        }),
      ],
      { knownFacts: known },
    );
    expect(supersedes(out)).toEqual([]);
    const own = "I chose cork for my floor because it is cheaper; I chose felt for my wall.";
    const m = await numberOf(own, known, cork);
    const kept = await learn(
      own,
      [
        fact(cork, "I chose cork for my floor because it is cheaper", {
          type: "decision",
          relation: "update",
          related: m,
          ...chose("cork", "it is cheaper"),
        }),
      ],
      { knownFacts: known },
    );
    expect(supersedes(kept).map((outcome) => outcome.memoryId)).toEqual(["d-1"]);
  });

  it("G20 a date in another clause neither replaces the decision nor costs its reason", async () => {
    const cork = "I chose cork for my floor";
    const known = [dec("d-1", cork, { latestInConversation: true })];
    const cases = [
      ["Because cork is quieter", "cork is quieter"],
      ["I keep cork, because cork is quieter", "cork is quieter"],
    ] as const;
    for (const [evidence, reason] of cases) {
      const text = `${evidence}, and I rent the flat until 2099-03-01.`;
      const n = await numberOf(text, known, cork);
      const item = fact(cork, evidence, {
        type: "decision",
        relation: "update",
        related: n,
        ...chose("cork", reason),
      });
      const out = await learn(text, [item], { knownFacts: known });
      expect(supersedes(out)).toEqual([
        expect.objectContaining({ memoryId: "d-1", basis: "details-added", reason }),
      ]);
      expect(candidates(out)).toEqual([]);
    }
  });

  it("G21 a sentence that names the option binds only explicitly; a failed binding is final", async () => {
    const cork = "I chose cork for my floor";
    const known = [dec("d-1", cork, { latestInConversation: true })];
    const later = async (text: string, words: string): Promise<readonly Mutation[]> => {
      const item = fact(cork, words, {
        type: "decision",
        relation: "update",
        related: await numberOf(text, known, cork),
        ...chose("cork", words),
      });
      return supersedes(await learn(text, [item], { knownFacts: known }));
    };
    const both = "I chose cork for my floor; it is quieter";
    expect(await later(`${both}.`, both)).toEqual([]);
    const rival = "I chose cork for my floor; I chose felt for my wall because it is cheaper";
    expect(await later(`${rival}.`, rival)).toEqual([]);
    // Positive controls: the same reason alone, and the option and reason in one clause.
    expect(await later("Because it is quieter.", "it is quieter")).toEqual([
      expect.objectContaining({ memoryId: "d-1", reason: "it is quieter" }),
    ]);
    expect(await later("I keep cork because it is quieter.", "it is quieter")).toEqual([
      expect.objectContaining({ memoryId: "d-1", reason: "it is quieter" }),
    ]);
  });

  it("G22 a reason keeps its update when another clause names an unrelated date", async () => {
    const floor = "Ich nehme Kork für den Boden";
    const known = [dec("d-1", floor, { latestInConversation: true })];
    const text = "Kork ist leise; ich miete die Wohnung bis zum 1. Januar 2098.";
    const item = fact(floor, "Kork ist leise", {
      type: "decision",
      relation: "update",
      related: await numberOf(text, known, floor),
      ...chose("Kork", "Kork ist leise"),
    });
    const out = await learn(text, [item], { knownFacts: known });
    expect(supersedes(out)).toEqual([
      expect.objectContaining({
        memoryId: "d-1",
        basis: "details-added",
        reason: "Kork ist leise",
      }),
    ]);
    expect(candidates(out)).toEqual([]);
  });

  it("G23 a later reason only adds the reason; a date in its sentence never re-dates the decision", async () => {
    const cork = "I chose cork for my floor";
    const known = [dec("d-1", cork, { latestInConversation: true })];
    const later = async (text: string, reason: string): Promise<readonly SalienceOutcome[]> => {
      const item = fact(cork, text.slice(0, -1), {
        type: "decision",
        relation: "update",
        related: await numberOf(text, known, cork),
        ...chose("cork", reason),
      });
      return learn(text, [item], { knownFacts: known });
    };
    const rented = await later(
      "I rent the flat until 2099-03-01, and cork is quieter.",
      "cork is quieter",
    );
    expect(supersedes(rented)).toEqual([
      expect.objectContaining({
        memoryId: "d-1",
        basis: "details-added",
        reason: "cork is quieter",
      }),
    ]);
    expect(candidates(rented)).toEqual([]);
    for (const text of [
      "I rent the flat until 2099-03-01, cork is quieter.",
      "I rent the flat until 2099-03-01 \u2013 cork is quieter.",
      "I rent the flat until 2099-03-01: cork is quieter.",
      "I rent the flat (until 2099-03-01) because cork is quieter.",
    ]) {
      expect(supersedes(await later(text, "cork is quieter"))).toEqual([
        expect.objectContaining({ memoryId: "d-1", basis: "details-added" }),
      ]);
    }
    // When a decision holds until is the model's to state (#4205 step 2), also in its own clause.
    const own = await later(
      "I keep cork until 2099-03-01 because cork is quieter.",
      "cork is quieter",
    );
    expect(supersedes(own)).toEqual([
      expect.objectContaining({ memoryId: "d-1", basis: "details-added" }),
    ]);
  });

  it("G26 a German date in a later reason never re-dates the decision", async () => {
    const floor = "Ich nehme Kork für den Boden";
    const known = [dec("d-1", floor, { latestInConversation: true })];
    const later = async (text: string): Promise<readonly Mutation[]> => {
      const item = fact(floor, text.slice(0, -1), {
        type: "decision",
        relation: "update",
        related: await numberOf(text, known, floor),
        ...chose("Kork", "Kork leiser ist"),
      });
      return supersedes(await learn(text, [item], { knownFacts: known }));
    };
    for (const text of [
      "Ich miete die Wohnung bis 2099-03-01 \u2013 Kork bleibt, weil Kork leiser ist.",
      "Ich miete die Wohnung bis 2099-03-01, ich behalte Kork, weil Kork leiser ist.",
    ]) {
      expect(await later(text)).toEqual([
        expect.objectContaining({ memoryId: "d-1", basis: "details-added" }),
      ]);
    }
    // Also in the option's own part: the date is the model's to state (#4205 step 2).
    expect(await later("Ich behalte Kork bis 2099-03-01, weil Kork leiser ist.")).toEqual([
      expect.objectContaining({ memoryId: "d-1", basis: "details-added" }),
    ]);
  });

  // #4205 L3 review: the sentence a reason is anchored in is the one admission reads, read outward
  // from the quote, so a day's stop inside it ("14. März") never leaves the reason unanchored.
  it("G27 anchors a later reason in a sentence that holds a day", async () => {
    const floor = "Ich nehme Kork für den Boden";
    const known = [dec("d-1", floor, { latestInConversation: true })];
    const said = `${floor} bis zum 14. März 2099, weil Kork leiser ist`;
    const item = fact(floor, said, {
      type: "decision",
      relation: "update",
      related: await numberOf(`${said}.`, known, floor),
      ...chose("Kork", "Kork leiser ist"),
    });
    expect(supersedes(await learn(`${said}.`, [item], { knownFacts: known }))).toEqual([
      expect.objectContaining({
        memoryId: "d-1",
        basis: "details-added",
        reason: "Kork leiser ist",
      }),
    ]);
  });

  it("G24 a reason alone reaches the end of its sentence; a trailing word says more", async () => {
    const cork = "I chose cork for my floor";
    const known = [dec("d-1", cork, { latestInConversation: true })];
    const later = async (text: string, reason: string): Promise<readonly Mutation[]> => {
      const item = fact(cork, text.slice(0, -1), {
        type: "decision",
        relation: "update",
        related: await numberOf(text, known, cork),
        ...chose("cork", reason),
      });
      return supersedes(await learn(text, [item], { knownFacts: known }));
    };
    expect(await later("It is quieter now.", "It is quieter")).toEqual([]);
    expect(await later("Because it is quieter now.", "it is quieter")).toEqual([]);
    // Positive controls: the whole sentence, and the sentence after one leading word.
    expect(await later("It is quieter.", "It is quieter")).toEqual([
      expect.objectContaining({ memoryId: "d-1", reason: "It is quieter" }),
    ]);
    expect(await later("Because it is quieter.", "it is quieter")).toEqual([
      expect.objectContaining({ memoryId: "d-1", reason: "it is quieter" }),
    ]);
  });

  it("G25 the latest decision does not explain a reason that names another decision's option", async () => {
    const cork = "I chose cork for my floor";
    const known = [
      dec("d-1", cork, { latestInConversation: true }),
      dec("d-2", "I chose felt for my wall"),
    ];
    const later = async (text: string, reason: string): Promise<readonly Mutation[]> => {
      const item = fact(cork, text.slice(0, -1), {
        type: "decision",
        relation: "update",
        related: await numberOf(text, known, cork),
        ...chose("cork", reason),
      });
      return supersedes(await learn(text, [item], { knownFacts: known }));
    };
    expect(await later("Because felt is quieter.", "felt is quieter")).toEqual([]);
    expect(await later("Felt is quieter.", "Felt is quieter")).toEqual([]);
    // Positive control: a reason that names no option still explains the latest decision.
    expect(await later("Because it is quieter.", "it is quieter")).toEqual([
      expect.objectContaining({ memoryId: "d-1", reason: "it is quieter" }),
    ]);
  });

  it("G17 a choice not made blocks every spelling of its words", async () => {
    const text = "I prefer cork for this sample. I  prefer cork for this sample.";
    const items = [
      fact("I prefer cork", "I prefer cork for this sample", {
        decision: { status: "one-off", option: "cork", reason: null },
      }),
      fact("I prefer cork", "I  prefer cork for this sample"),
    ];
    expect(await learn(text, items)).toEqual([]);
  });
});

// ─── The lab's two-memories conversations (English) ───────────────────────────────────────────
// #4698 lab finding: Gemma labelled the person's own choice about a project with a subject other
// than "self", and a later reason restating a known decision with relation "same". The cause is
// fixed in the extraction contract (the prompt says the subject is whose words these are, with the
// person's own project choice as the example). The code learns a choice only under the model's
// "self" or "team" label, and a "team" label makes it the project's (#4205 L2: no word rule
// second-guesses the label); it accepts "same" as well as "update" for a later reason.
describe("two-memories lab conversations under the extraction contract", () => {
  const notSelf = ["other", "unclear"] as const;
  const choices = [
    ["I chose CockroachDB for the storage of project Atlas.", "CockroachDB"],
    ["I chose ArangoDB for the storage of project Borealis.", "ArangoDB"],
  ] as const;

  it("L01 learns each project's storage choice the model labels self", async () => {
    for (const [text, option] of choices) {
      const evidence = text.slice(0, -1);
      const out = await learn(text, [
        fact(evidence, evidence, { about: "self", type: "decision", ...chose(option) }),
      ]);
      expect(decisions(out).map((c) => c.proposal.body)).toEqual([evidence]);
    }
  });

  it.each(notSelf)("L01 learns nothing when the model labels the choice %s", async (about) => {
    for (const [text, option] of choices) {
      const evidence = text.slice(0, -1);
      const out = await learn(text, [
        fact(evidence, evidence, { about, type: "decision", ...chose(option) }),
      ]);
      expect(decisions(out)).toEqual([]);
    }
  });

  it.each(["same", "update"] as const)(
    "L02 adds the batch window's later reason related as %s",
    async (relation) => {
      const window = "I decided to set the batch window to 02:20";
      const known = [dec("d-1", window, { latestInConversation: true })];
      const text = "I keep the batch window because the nightly settlement feed finishes by 01:30.";
      const reason = "the nightly settlement feed finishes by 01:30";
      const related = await numberOf(text, known, window);
      const out = await learn(
        text,
        [
          fact(window, text.slice(0, -1), {
            type: "decision",
            relation,
            related,
            ...chose("batch window", reason),
          }),
          // The model's second item: the feed's own timing, a fact about no person.
          fact(reason, reason, { about: "other", type: "fact" }),
        ],
        { knownFacts: known },
      );
      expect(supersedes(out)).toEqual([
        expect.objectContaining({ memoryId: "d-1", basis: "details-added", reason }),
      ]);
      // The feed's timing is something the person told; it is learned as the model states it, with
      // their whole clause as evidence, since no list of words cuts it at "because" (#4205 L2).
      expect(candidates(out).map((c) => c.proposal.body)).toEqual([reason]);
      expect(candidates(out).map((c) => c.proposal.provenance.evidenceSpan)).toEqual([
        text.slice(0, -1),
      ]);
    },
  );

  // Schema v2 (#4205 build step 1): a learned decision's body is the model's statement, so the
  // option the person names is found in the person's words it rests on.
  it.each(["same", "update"] as const)(
    "L02 adds a later reason to a decision stored as the model's statement, related as %s",
    async (relation) => {
      const window = "I decided to set the batch window to 02:20";
      const known = [
        dec("d-1", "Batch window set to 02:20", { latestInConversation: true, evidence: window }),
      ];
      const text = "I keep the batch window because the nightly settlement feed finishes by 01:30.";
      const reason = "the nightly settlement feed finishes by 01:30";
      const related = await numberOf(text, known, "Batch window set to 02:20");
      const out = await learn(
        text,
        [
          fact("Keeps the batch window", text.slice(0, -1), {
            type: "decision",
            relation,
            related,
            ...chose("batch window", reason),
          }),
        ],
        { knownFacts: known },
      );
      expect(supersedes(out)).toEqual([
        expect.objectContaining({ memoryId: "d-1", basis: "details-added", reason }),
      ]);
    },
  );

  it.each(notSelf)("L02 adds no later reason the model labels %s", async (about) => {
    const window = "I decided to set the batch window to 02:20";
    const known = [dec("d-1", window, { latestInConversation: true })];
    const text = "I keep the batch window because the nightly settlement feed finishes by 01:30.";
    const reason = "the nightly settlement feed finishes by 01:30";
    const related = await numberOf(text, known, window);
    const out = await learn(
      text,
      [
        fact(window, text.slice(0, -1), {
          about,
          type: "decision",
          relation: "same",
          related,
          ...chose("batch window", reason),
        }),
      ],
      { knownFacts: known },
    );
    expect(supersedes(out)).toEqual([]);
    expect(out.filter((outcome) => outcome.kind === "details-added")).toEqual([]);
    expect(decisions(out)).toEqual([]);
  });

  it.each([
    [
      "a colleague's choice",
      "My colleague Anna chose CockroachDB for project Atlas.",
      "CockroachDB",
    ],
    ["another team's choice", "The platform team chose ArangoDB for project Borealis.", "ArangoDB"],
    ["a shared choice", "Anna and I chose ArangoDB for project Borealis.", "ArangoDB"],
  ])("L03 refuses %s under every non-self label", async (_case, text, option) => {
    const evidence = text.slice(0, -1);
    for (const about of notSelf) {
      const out = await learn(text, [
        fact(evidence, evidence, { about, type: "decision", ...chose(option) }),
      ]);
      expect(decisions(out)).toEqual([]);
    }
  });

  // What the person heard or saw of others is "other" under the contract; the code refuses it there.
  it.each([
    ["I heard the team chose CockroachDB.", "CockroachDB"],
    ["I saw Tom choose CockroachDB.", "CockroachDB"],
  ])("L03 refuses the perceived choice %s under every non-self label", async (text, option) => {
    const evidence = text.slice(0, -1);
    for (const about of notSelf) {
      const out = await learn(text, [
        fact(evidence, evidence, { about, type: "decision", ...chose(option) }),
      ]);
      expect(decisions(out)).toEqual([]);
    }
  });
});
