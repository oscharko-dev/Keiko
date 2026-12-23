// Pins for owner rules whose production lines no other test guarded: changing any of them turns a
// test here red. Each describe names the rule; each test drives the owner only through its public
// calls and a store or channel double, never through its internals.

import { describe, expect, it } from "vitest";
import {
  ASK_HUMAN_LIMITS,
  type AskHumanRespondOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { redactContent } from "@oscharko-dev/keiko-security";
import { AskHumanUnavailableError } from "./errors.js";
import type { AskHumanCallContext } from "./owner.js";
import type {
  AskHumanRequestRecord,
  AskHumanRunRecord,
  AskHumanStore,
  MaterialSink,
} from "./ports.js";
import { FACT, GUIDE, RUN, fieldsOf, ownerFixture, target } from "./_support.js";
import { createInMemoryAskHumanStore, type RecordedAskHumanLine } from "./testing.js";

type Fixture = ReturnType<typeof ownerFixture>;

async function askPending(
  owner: Fixture["owner"],
  input: unknown = GUIDE,
  context: AskHumanCallContext = RUN,
): Promise<string> {
  const result = await owner.ask(context, input);
  if (result.status !== "pending") throw new Error(`Expected pending, got ${result.status}.`);
  return result.requestId;
}

function failureLine(lines: readonly RecordedAskHumanLine[], kind: string): RecordedAskHumanLine {
  const line = lines.find((candidate) => candidate.extra?.failureKind === kind);
  if (line === undefined) throw new Error(`No ${kind} failure line was written.`);
  return line;
}

/** The settlement phases written about one request, in order. */
function settlementPhasesOf(lines: readonly RecordedAskHumanLine[], requestId: string): unknown[] {
  const settlementPhases = new Set(["answered", "declined", "dismissed", "run-ended"]);
  return lines
    .filter((line) => line.extra?.requestId === requestId)
    .map((line) => line.extra?.phase)
    .filter((phase) => typeof phase === "string" && settlementPhases.has(phase));
}

// A synthetic credential, assembled at runtime so no token literal sits in the source.
const TOKEN = ["ghp_", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123"].join("");
const SECRET = "my-secret-literal-123";

describe("closing a run", () => {
  it("keeps an ended run ended when the person stops asking afterwards", async () => {
    const { owner, store, log } = ownerFixture();
    await owner.endRun(RUN);
    const linesAfterEnd = log.lines.length;
    await owner.stopAsking(RUN);
    expect(log.lines, "stopping an ended run changes nothing and logs nothing").toHaveLength(
      linesAfterEnd,
    );
    expect(await store.readRun(RUN)).toMatchObject({ state: "ended" });
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({ status: "run_ended" });
  });

  it("keeps the run_ended settlement of an ended run's request when stop asking follows", async () => {
    const { owner, store } = ownerFixture();
    const id = await askPending(owner);
    await owner.endRun(RUN);
    await owner.stopAsking(RUN);
    expect((await store.readRequest(id))?.settlement?.outcome).toBe("run_ended");
    expect(await store.readRun(RUN)).toMatchObject({ state: "ended" });
  });
});

describe("configured secrets and the credential floor", () => {
  it("removes a configured secret literal from the request text, labels and the whole answer", async () => {
    // The literal is no credential shape: only the configured secret list removes it.
    expect(redactContent(`a ${SECRET} b`, "preserve")).toContain(SECRET);
    const { owner, store, channel } = ownerFixture({ secrets: [SECRET] });
    const id = await askPending(
      owner,
      {
        kind: "unclear_request",
        question: `Use ${SECRET} here?`,
        why: `The config holds ${SECRET}.`,
        reference: `mirror ${SECRET}`,
        options: ["No", `Yes, ${SECRET}`],
      },
      { ...RUN, asker: { clientLabel: `client ${SECRET}`, modelLabel: `model ${SECRET}` } },
    );
    expect(channel.presented).toHaveLength(1);
    expect(channel.presented[0]?.question).toContain("Use ");
    expect(JSON.stringify(channel.presented)).not.toContain(SECRET);
    await expect(
      owner.respond(target(id), {
        action: "answer",
        text: `It is ${SECRET}.`,
        material: [
          { title: `Title ${SECRET}`, text: "A plain body." },
          { title: "Plain title", text: `Body ${SECRET}` },
        ],
      }),
    ).resolves.toEqual({ accepted: true });
    const record = await store.readRequest(id);
    expect(JSON.stringify(record)).not.toContain(SECRET);
    const settlement = record?.settlement;
    if (settlement?.outcome !== "answered") throw new Error("expected an answered settlement");
    expect(settlement.answer.text).toContain("It is ");
    // Each item was changed by the floor: the first only in its title, the second only in its text.
    expect(settlement.answer.material.map((item) => item.reduced)).toEqual([true, true]);
    expect(JSON.stringify(await owner.resume(target(id)))).not.toContain(SECRET);
  });
});

describe("refusing a response", () => {
  it.each([
    { action: "approve", text: "yes" },
    { action: "grant", optionIndex: 0 },
    { action: "Answer", text: "yes" },
    { action: "approve" },
  ])(
    "refuses the unknown action %j as invalid_response and leaves the request open",
    async (raw) => {
      const { owner, store, log } = ownerFixture();
      const id = await askPending(owner, { ...FACT, options: ["Billing", "Payments"] });
      await expect(owner.respond(target(id), raw)).resolves.toEqual({
        accepted: false,
        reason: "invalid_response",
      });
      expect((await store.readRequest(id))?.settlement).toBeUndefined();
      expect(fieldsOf(log.lines.at(-1) ?? { op: "", category: "process" })).toMatchObject({
        phase: "response-refused",
        refusal: "invalid_response",
      });
    },
  );
});

describe("asker labels", () => {
  it("floors a model label like a client label before it is stored or shown", async () => {
    const { owner, store, channel } = ownerFixture();
    const modelLabel = `model ${TOKEN}`;
    const clientLabel = `client ${TOKEN}`;
    expect(redactContent(modelLabel, "preserve")).not.toContain(TOKEN);
    const id = await askPending(owner, GUIDE, { ...RUN, asker: { clientLabel, modelLabel } });
    expect(channel.presented[0]?.asker).toEqual({
      clientLabel: redactContent(clientLabel, "preserve"),
      modelLabel: redactContent(modelLabel, "preserve"),
    });
    expect(JSON.stringify(await store.readRequest(id))).not.toContain(TOKEN);
  });
});

/** A store replica that can serve one run record older than the requests it names. */
function laggingRunStore(): {
  readonly store: AskHumanStore;
  readonly serveOnce: (run: AskHumanRunRecord) => void;
} {
  const inner = createInMemoryAskHumanStore();
  let stale: AskHumanRunRecord | undefined;
  return {
    store: {
      ...inner,
      readRun: (key): Promise<AskHumanRunRecord | undefined> => {
        const served = stale;
        stale = undefined;
        return served === undefined ? inner.readRun(key) : Promise.resolve(served);
      },
    },
    serveOnce: (run): void => {
      stale = run;
    },
  };
}

describe("showing an unshown open request again", () => {
  it("never shows a request again that was settled meanwhile, even when the run record lags", async () => {
    const { store, serveOnce } = laggingRunStore();
    const { owner, channel } = ownerFixture({ store });
    channel.failPresentWith = new Error("window closed");
    const id = await askPending(owner);
    const lagging = await store.readRun(RUN);
    if (lagging?.openRequestId !== id) throw new Error("expected the run to name the open request");
    channel.failPresentWith = undefined;
    await expect(owner.respond(target(id), { action: "dismiss" })).resolves.toEqual({
      accepted: true,
    });
    // Settled, yet never accepted by a channel: only the settlement keeps it off the screen.
    expect(await store.readRequest(id)).toMatchObject({ presentation: "pending" });
    serveOnce(lagging);
    await owner.ask(RUN, FACT);
    expect(channel.presented.map((card) => card.requestId)).not.toContain(id);
  });
});

class SyntheticOutage extends Error {
  readonly code = "ECONNRESET";
}

describe("store reads are logged as store-read", () => {
  const recoverScope = { surface: "chat" as const, correlationId: "corr-recover-0001" };
  it.each([
    {
      name: "listOpen while recovering",
      broken: "listOpen" as const,
      call: (fixture: Fixture): Promise<unknown> => fixture.owner.recover(recoverScope),
      correlationId: recoverScope.correlationId,
    },
    {
      name: "readRequest while responding",
      broken: "readRequest" as const,
      call: (fixture: Fixture): Promise<unknown> =>
        fixture.owner.respond(target("ask-request-1"), { action: "dismiss" }),
      correlationId: target("ask-request-1").correlationId,
    },
    {
      name: "findSettled while asking",
      broken: "findSettled" as const,
      call: (fixture: Fixture): Promise<unknown> => fixture.owner.ask(RUN, GUIDE),
      correlationId: RUN.correlationId,
    },
  ])("a failing $name is a typed store-read error and its own line", async (scenario) => {
    const inner = createInMemoryAskHumanStore();
    const store: AskHumanStore = {
      ...inner,
      [scenario.broken]: () => Promise.reject(new SyntheticOutage("table locked")),
    };
    const fixture = ownerFixture({ store });
    const error = await scenario.call(fixture).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AskHumanUnavailableError);
    expect((error as AskHumanUnavailableError).failureKind).toBe("store-read");
    expect(fixture.log.lines.filter((line) => line.extra?.failureKind)).toHaveLength(1);
    expect(failureLine(fixture.log.lines, "store-read")).toMatchObject({
      level: "error",
      errorKind: "read-failed",
      correlationId: scenario.correlationId,
    });
  });
});

/** A store that runs `hook` once, right after the next request read returned its (then stale) record. */
function interleavingStore(): {
  readonly store: AskHumanStore;
  readonly afterNextRequestRead: (hook: () => Promise<unknown>) => void;
} {
  const inner = createInMemoryAskHumanStore();
  let pending: (() => Promise<unknown>) | undefined;
  return {
    store: {
      ...inner,
      readRequest: async (requestId): Promise<AskHumanRequestRecord | undefined> => {
        const record = await inner.readRequest(requestId);
        const hook = pending;
        pending = undefined;
        if (hook !== undefined) await hook();
        return record;
      },
    },
    afterNextRequestRead: (hook): void => {
      pending = hook;
    },
  };
}

describe("an answer and the end of the run race", () => {
  it("keeps an answer given while the run is ending, and the run still ends", async () => {
    const { store, afterNextRequestRead } = interleavingStore();
    const { owner, log } = ownerFixture({ store });
    const id = await askPending(owner);
    let answered: AskHumanRespondOutcome | undefined;
    // endRun has read the open request as unsettled when the person's answer lands.
    afterNextRequestRead(async () => {
      answered = await owner.respond(target(id), { action: "answer", text: "Here it is." });
    });
    await owner.endRun({ ...RUN, correlationId: "corr-end-0001" });
    expect(answered).toEqual({ accepted: true });
    expect((await store.readRequest(id))?.settlement?.outcome).toBe("answered");
    expect(await store.readRun(RUN)).toMatchObject({ state: "ended" });
    expect(settlementPhasesOf(log.lines, id)).toEqual(["answered"]);
    await expect(owner.resume(target(id))).resolves.toMatchObject({
      resumed: true,
      result: { status: "answered" },
    });
  });

  it("refuses an answer that lands after the run ended while the answer was being prepared", async () => {
    const { store, afterNextRequestRead } = interleavingStore();
    const { owner, log } = ownerFixture({ store });
    const id = await askPending(owner);
    // respond has read the request as unsettled when the run ends.
    afterNextRequestRead(() => owner.endRun({ ...RUN, correlationId: "corr-end-0002" }));
    await expect(
      owner.respond(target(id), { action: "answer", text: "Too late." }),
    ).resolves.toEqual({ accepted: false, reason: "already_settled" });
    expect((await store.readRequest(id))?.settlement?.outcome).toBe("run_ended");
    expect(settlementPhasesOf(log.lines, id)).toEqual(["run-ended"]);
  });
});

describe("parent correlation on call lines", () => {
  const PARENT = "corr-turn-0007";

  /** Drives every refused and gate line of one asking call, each in its own run where needed. */
  async function gateLines(context: AskHumanCallContext): Promise<readonly RecordedAskHumanLine[]> {
    const { owner, log } = ownerFixture({ limits: { requestsPerRun: 1 } });
    await owner.ask(context, { kind: "unclear_request" });
    const id = await askPending(owner, GUIDE, context);
    await owner.ask(context, FACT);
    await owner.respond(target(id), { action: "dismiss" });
    await owner.ask(context, FACT);
    const stopping = { ...context, runId: "run-stop" };
    await owner.stopAsking(stopping);
    await owner.ask(stopping, FACT);
    const ending = { ...context, runId: "run-end" };
    await owner.endRun(ending);
    await owner.ask(ending, FACT);
    return log.lines.filter((line) => line.correlationId === context.correlationId);
  }

  const EXPECTED_PHASES = [
    "refused",
    "requested",
    "duplicate",
    "budget-exhausted",
    "declined",
    "declined",
    "run-ended",
    "run-ended",
  ];

  it("carries the asking call's parent on its refused, gate and run-change lines", async () => {
    const lines = await gateLines({ ...RUN, parentCorrelationId: PARENT });
    expect(lines.map((line) => line.extra?.phase)).toEqual(EXPECTED_PHASES);
    expect(lines.map((line) => line.parentCorrelationId)).toEqual(
      EXPECTED_PHASES.map(() => PARENT),
    );
  });

  it("writes no parent on the lines of a call that has none", async () => {
    const lines = await gateLines(RUN);
    expect(lines.map((line) => line.extra?.phase)).toEqual(EXPECTED_PHASES);
    expect(lines.map((line) => line.parentCorrelationId)).toEqual(
      EXPECTED_PHASES.map(() => undefined),
    );
  });
});

const failingSink: MaterialSink = { save: () => Promise.reject(new SyntheticOutage("pod gone")) };

describe("levels of the degrading failure kinds", () => {
  it.each([
    {
      kind: "channel-present",
      errorKind: "unavailable",
      trigger: async (fixture: Fixture): Promise<void> => {
        fixture.channel.failPresentWith = new SyntheticOutage("window closed");
        await fixture.owner.ask(RUN, GUIDE);
      },
    },
    {
      kind: "channel-withdraw",
      errorKind: "unavailable",
      trigger: async (fixture: Fixture): Promise<void> => {
        const id = await askPending(fixture.owner);
        fixture.channel.failWithdrawWith = new SyntheticOutage("window closed");
        await fixture.owner.respond(target(id), { action: "dismiss" });
      },
    },
    {
      kind: "material-sink",
      errorKind: "write-failed",
      trigger: async (fixture: Fixture): Promise<void> => {
        const id = await askPending(fixture.owner);
        await fixture.owner.respond(target(id), {
          action: "answer",
          material: [{ text: "Release notes." }],
          saveMaterial: true,
        });
      },
    },
    {
      kind: "material-rejected",
      errorKind: "validation-failed",
      trigger: async (fixture: Fixture): Promise<void> => {
        const id = await askPending(fixture.owner);
        await fixture.owner.respond(target(id), { action: "answer", material: [{ text: " " }] });
      },
    },
  ])("writes $kind at warn with errorKind $errorKind", async ({ kind, errorKind, trigger }) => {
    const fixture = ownerFixture({ materialSink: failingSink });
    await trigger(fixture);
    expect(failureLine(fixture.log.lines, kind)).toMatchObject({ level: "warn", errorKind });
  });
});

describe("the answered line", () => {
  it("counts the stored bytes of the supplied material in attachmentBytes", async () => {
    const { owner, store, log } = ownerFixture();
    const id = await askPending(owner);
    await owner.respond(target(id), {
      action: "answer",
      material: [{ text: "abc" }, { title: "Notes", text: "äö€" }],
    });
    const settlement = (await store.readRequest(id))?.settlement;
    if (settlement?.outcome !== "answered") throw new Error("expected an answered settlement");
    const storedBytes = settlement.answer.material.reduce((total, item) => total + item.bytes, 0);
    // 3 bytes for "abc", 2 + 2 + 3 for "äö€": the title is not material text.
    expect(storedBytes).toBe(10);
    const answeredLine = log.lines.find((line) => line.extra?.phase === "answered");
    expect(answeredLine?.extra).toMatchObject({ attachmentCount: 2, attachmentBytes: storedBytes });
  });
});

describe("answer and title bounds", () => {
  it("counts material titles in answerMaxBytes", async () => {
    const { owner, store } = ownerFixture({ limits: { answerMaxBytes: 10 } });
    const id = await askPending(owner);
    // Six bytes of text and five of title are eleven: one past the bound.
    await expect(
      owner.respond(target(id), {
        action: "answer",
        material: [{ title: "12345", text: "123456" }],
      }),
    ).resolves.toEqual({ accepted: false, reason: "material_rejected" });
    expect((await store.readRequest(id))?.settlement).toBeUndefined();
    await expect(
      owner.respond(target(id), {
        action: "answer",
        material: [{ title: "1234", text: "123456" }],
      }),
    ).resolves.toEqual({ accepted: true });
  });

  it.each([
    [ASK_HUMAN_LIMITS.materialTitleMaxChars, { accepted: true }],
    [ASK_HUMAN_LIMITS.materialTitleMaxChars + 1, { accepted: false, reason: "material_rejected" }],
  ] as const)(
    "counts a title of %i astral characters by code point",
    async (characters, expected) => {
      const { owner } = ownerFixture();
      const id = await askPending(owner);
      // Each emoji is one code point but two UTF-16 units.
      const title = "😀".repeat(characters);
      await expect(
        owner.respond(target(id), { action: "answer", material: [{ title, text: "Body." }] }),
      ).resolves.toEqual(expected);
    },
  );
});
