// Seeded property: whatever a model and a person do in whatever order, one run never has more than
// one open request, never counts more requests than its limit, never shows a request twice at once,
// and every pending request id stays known to the store. A second property runs batches of calls
// concurrently, so the compare-and-set writes of racing calls are exercised, not only their order.

import { describe, expect, it } from "vitest";
import type { AskHumanRequestInput } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  arrayOf,
  checkProperty,
  oneOf,
  shrinkArray,
  type Generator,
} from "../../../tests/support/property-testing.js";
import type { AskHumanCallContext } from "./owner.js";
import { ownerFixture, target } from "./_support.js";

type Step =
  | { readonly step: "ask"; readonly run: number; readonly question: number }
  | {
      readonly step: "respond";
      readonly run: number;
      readonly action: "answer" | "decline" | "dismiss" | "stop_asking";
    }
  | { readonly step: "resume"; readonly run: number }
  | { readonly step: "stop"; readonly run: number }
  | { readonly step: "end"; readonly run: number };

const LIMIT = 2;
const RUNS = ["run-a", "run-b"] as const;

const ask: Generator<Step> = (random) => ({
  step: "ask",
  run: random.integer(0, 1),
  question: random.integer(0, 9),
});
const respond: Generator<Step> = (random) => ({
  step: "respond",
  run: random.integer(0, 1),
  action: random.chance(0.1)
    ? "stop_asking"
    : random.pick(["answer", "decline", "dismiss"] as const),
});
// Asking and answering dominate, so runs reach their limit; stopping and ending stay rarer.
const step: Generator<Step> = oneOf<Step>(
  ask,
  ask,
  ask,
  respond,
  respond,
  respond,
  (random) => ({ step: "resume", run: random.integer(0, 1) }),
  (random) => ({ step: "stop", run: random.integer(0, 1) }),
  (random) => ({ step: "end", run: random.integer(0, 1) }),
);

function context(run: number): AskHumanCallContext {
  return {
    surface: "chat",
    runId: RUNS[run] ?? "run-a",
    correlationId: `corr-${RUNS[run] ?? "run-a"}-0001`,
  };
}

function question(index: number): AskHumanRequestInput {
  return {
    kind: "missing_knowledge",
    question: `Question number ${String(index)}?`,
    why: "Needed.",
  };
}

type Fixture = ReturnType<typeof ownerFixture>;

async function respondToOpen(
  fixture: Fixture,
  current: Extract<Step, { step: "respond" }>,
): Promise<void> {
  const open = (await fixture.store.readRun(context(current.run)))?.openRequestId;
  if (open === undefined) return;
  await fixture.owner.respond(
    target(open),
    current.action === "answer" ? { action: "answer", text: "ok" } : { action: current.action },
  );
}

async function askAndTrack(
  fixture: Fixture,
  current: Extract<Step, { step: "ask" }>,
  pending: string[][],
): Promise<void> {
  const result = await fixture.owner.ask(context(current.run), question(current.question));
  if (result.status === "pending") pending[current.run]?.push(result.requestId);
}

async function apply(fixture: Fixture, current: Step, pending: string[][]): Promise<void> {
  const { owner } = fixture;
  const ctx = context(current.run);
  switch (current.step) {
    case "ask":
      return askAndTrack(fixture, current, pending);
    case "respond":
      return respondToOpen(fixture, current);
    case "resume":
      for (const id of pending[current.run] ?? []) await owner.resume(target(id));
      return;
    case "stop":
      return owner.stopAsking(ctx);
    case "end":
      return owner.endRun(ctx);
  }
}

async function expectRunInvariants(fixture: Fixture, pending: readonly string[][]): Promise<void> {
  for (const run of [0, 1]) {
    const record = await fixture.store.readRun(context(run));
    const stillOpen: string[] = [];
    for (const id of pending[run] ?? []) {
      const request = await fixture.store.readRequest(id);
      expect(request, "a pending request id is known to the store").toBeDefined();
      if (request?.settlement === undefined) stillOpen.push(id);
    }
    expect(stillOpen.length, "at most one open request per run").toBeLessThanOrEqual(1);
    expect(record?.openRequestId).toBe(stillOpen[0]);
    expect(record?.requestCount ?? 0, "never more requests than the limit").toBeLessThanOrEqual(
      LIMIT,
    );
  }
}

/** A card still on screen (its last event is a show) always belongs to an unsettled request. */
async function expectCardsMatchRequests(fixture: Fixture): Promise<void> {
  const last = new Map<string, "present" | "withdraw">();
  for (const event of fixture.channel.events) last.set(event.requestId, event.kind);
  for (const [id, kind] of last) {
    if (kind === "withdraw") continue;
    const request = await fixture.store.readRequest(id);
    expect(request?.settlement, "a visible card belongs to an unsettled request").toBeUndefined();
  }
}

async function expectInvariants(fixture: Fixture, pending: readonly string[][]): Promise<void> {
  await expectRunInvariants(fixture, pending);
  await expectCardsMatchRequests(fixture);
  const shown = fixture.channel.presented.map((card) => card.requestId);
  expect(new Set(shown).size, "a request is shown once").toBe(shown.length);
}

async function replay(steps: readonly Step[]): Promise<void> {
  const fixture = ownerFixture({ limits: { requestsPerRun: LIMIT } });
  const pending: string[][] = [[], []];
  for (const current of steps) {
    await apply(fixture, current, pending);
    await expectInvariants(fixture, pending);
  }
}

/**
 * Applies each batch of steps at once. `present` is idempotent by request id, so racing calls may
 * show a card twice; the run invariants must still hold after every batch.
 */
async function replayConcurrently(batches: readonly (readonly Step[])[]): Promise<void> {
  const fixture = ownerFixture({ limits: { requestsPerRun: LIMIT } });
  const pending: string[][] = [[], []];
  for (const batch of batches) {
    await Promise.all(batch.map((current) => apply(fixture, current, pending)));
    await expectRunInvariants(fixture, pending);
    await expectCardsMatchRequests(fixture);
  }
}

describe("ask-human owner property", () => {
  it("keeps one open request and the limit for every interleaving", async () => {
    await expect(
      checkProperty<Step[]>({
        name: "ask-human one open request and limit",
        generate: arrayOf(step, 1, 60),
        shrink: (steps) => shrinkArray(steps),
        property: replay,
        runs: 150,
      }),
    ).resolves.toBeUndefined();
  });

  it("keeps one open request and the limit when calls race", async () => {
    await expect(
      checkProperty<Step[][]>({
        name: "ask-human one open request and limit under races",
        generate: arrayOf(arrayOf(step, 1, 4), 1, 30),
        shrink: (batches) => shrinkArray(batches),
        property: replayConcurrently,
        runs: 150,
      }),
    ).resolves.toBeUndefined();
  });
});
