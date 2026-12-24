import { describe, expect, it } from "vitest";
import {
  ASK_HUMAN_LIMITS,
  type AskHumanMaterial,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { redactContent } from "@oscharko-dev/keiko-security";
import { AskHumanContentionError } from "./errors.js";
import { createAskHumanOwner, type AskHumanOwner, type AskHumanOwnerLimits } from "./owner.js";
import type { AskHumanRequestRecord, AskHumanStore, HumanChannel, MaterialSink } from "./ports.js";
import { FACT, GUIDE, RUN, fieldsOf, ownerFixture, phases, target } from "./_support.js";
import {
  createInMemoryAskHumanStore,
  createRecordingAskHumanLogSink,
  createRecordingHumanChannel,
  createSequenceIds,
} from "./testing.js";

async function askPending(
  owner: ReturnType<typeof ownerFixture>["owner"],
  input: unknown = GUIDE,
  context = RUN,
): Promise<string> {
  const result = await owner.ask(context, input);
  if (result.status !== "pending") throw new Error(`Expected pending, got ${result.status}.`);
  return result.requestId;
}

describe("asking", () => {
  it("stores the request before it is shown and shows exactly what the model wrote", async () => {
    const { owner, store, channel, clock } = ownerFixture();
    const id = await askPending(
      owner,
      { ...GUIDE, options: ["Paste", "Skip"] },
      {
        ...RUN,
        asker: { clientLabel: "Claude Desktop", modelLabel: "bad\u0007label" },
      },
    );
    expect(channel.presented).toEqual([
      {
        requestId: id,
        surface: "chat",
        kind: GUIDE.kind,
        question: GUIDE.question,
        why: GUIDE.why,
        reference: GUIDE.reference,
        options: ["Paste", "Skip"],
        asker: { clientLabel: "Claude Desktop" },
        createdAt: new Date(clock.now()).toISOString(),
      },
    ]);
    expect(await store.readRequest(id)).toMatchObject({ presentation: "shown", revision: 2 });
  });

  it("stores and shows model-written text only after the credential floor", async () => {
    const token = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123";
    const { owner, store, channel } = ownerFixture();
    const input = {
      kind: "unclear_request",
      question: `Should I use ${token}?`,
      why: `The config holds ${token}.`,
      reference: `mirror ${token}`,
      options: ["No", `Yes, ${token}`],
    };
    const id = await askPending(owner, input);
    const reduced = (text: string): string => redactContent(text, "preserve");
    expect(channel.presented[0]).toMatchObject({
      question: reduced(input.question),
      why: reduced(input.why),
      reference: reduced(input.reference),
      options: ["No", reduced(`Yes, ${token}`)],
    });
    expect(JSON.stringify(await store.readRequest(id))).not.toContain(token);
    // The repeat digest is taken from what the model sent, so the same call still repeats.
    await owner.respond(target(id), { action: "dismiss" });
    await expect(owner.ask(RUN, input)).resolves.toMatchObject({
      status: "dismissed",
      repeat: true,
    });
  });

  it("floors client and model labels like the request text before they are stored", async () => {
    const token = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123";
    const { owner, store, channel } = ownerFixture();
    const id = await askPending(owner, GUIDE, {
      ...RUN,
      asker: { clientLabel: `client ${token}`, modelLabel: "model" },
    });
    expect(channel.presented[0]?.asker).toEqual({
      clientLabel: redactContent(`client ${token}`, "preserve"),
      modelLabel: "model",
    });
    expect(JSON.stringify(await store.readRequest(id))).not.toContain(token);
  });

  it("takes every card of a request away once it is settled, also from another process", async () => {
    const store = createInMemoryAskHumanStore();
    const asking = ownerFixture({ store });
    const answering = ownerFixture({ store });
    const id = await askPending(asking.owner, GUIDE);
    await expect(answering.owner.respond(target(id), { action: "dismiss" })).resolves.toEqual({
      accepted: true,
    });
    expect(answering.channel.withdrawn).toEqual([{ requestId: id, reason: "settled" }]);
  });

  it("keeps the answer when taking the card away fails, and records channel-withdraw", async () => {
    const { owner, channel, log } = ownerFixture();
    const id = await askPending(owner, GUIDE);
    channel.failWithdrawWith = new Error("gone");
    await expect(owner.respond(target(id), { action: "dismiss" })).resolves.toEqual({
      accepted: true,
    });
    expect(phases(log.lines).slice(-2)).toEqual(["dismissed", "channel-withdraw"]);
  });

  it("records stopping a run that has no open request", async () => {
    const { owner, log } = ownerFixture();
    await owner.stopAsking(RUN);
    expect(log.lines.map(fieldsOf)).toEqual([
      expect.objectContaining({ phase: "declined", openCount: 0 }),
    ]);
    await owner.stopAsking(RUN);
    expect(log.lines).toHaveLength(1);
  });

  it("uses unguessable random request ids unless a composition injects its own", async () => {
    const owner = createAskHumanOwner({
      store: createInMemoryAskHumanStore(),
      channel: createRecordingHumanChannel(),
      log: createRecordingAskHumanLogSink(),
    });
    const first = await owner.ask(RUN, GUIDE);
    const second = await owner.ask({ ...RUN, runId: "run-b" }, GUIDE);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
    expect(first.status === "pending" && first.requestId).toMatch(uuid);
    expect(second.status === "pending" && second.requestId).not.toBe(
      first.status === "pending" && first.requestId,
    );
  });

  it("keeps runs of different surfaces apart even with the same run id", async () => {
    const { owner } = ownerFixture();
    await askPending(owner);
    await expect(owner.ask({ ...RUN, surface: "workbench" }, GUIDE)).resolves.toMatchObject({
      status: "pending",
    });
  });

  it("returns the earlier result of a repeated question before the open-request and limit rules", async () => {
    const { owner } = ownerFixture({ limits: { requestsPerRun: 2 } });
    const first = await askPending(owner);
    await owner.respond(target(first), { action: "decline" });
    await askPending(owner, FACT);
    // FACT is open and the limit is reached; the repeated GUIDE still gets its earlier result.
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({
      status: "declined",
      requestId: first,
      repeat: true,
    });
    await expect(owner.ask(RUN, { ...FACT, question: "Who owns billing?" })).resolves.toMatchObject(
      { status: "duplicate" },
    );
  });

  it("lets an ended run win over stop asking, and stop asking over a repeat", async () => {
    const { owner } = ownerFixture();
    const id = await askPending(owner);
    await owner.respond(target(id), { action: "answer", text: "here" });
    await owner.stopAsking(RUN);
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({
      status: "declined",
      reason: "stopped_asking",
    });
    await owner.endRun(RUN);
    await expect(owner.ask(RUN, GUIDE)).resolves.toEqual({ status: "run_ended" });
  });

  it("opens at most one request when calls of one run race", async () => {
    const { owner, store } = ownerFixture();
    const results = await Promise.all([
      owner.ask(RUN, GUIDE),
      owner.ask(RUN, FACT),
      owner.ask(RUN, { ...FACT, question: "Third question?" }),
    ]);
    expect(results.filter((result) => result.status === "pending")).toHaveLength(1);
    expect(results.filter((result) => result.status === "duplicate")).toHaveLength(2);
    expect((await store.readRun(RUN))?.requestCount).toBe(1);
  });

  it("refuses a malformed call without touching the store or the channel", async () => {
    const { owner, store, channel } = ownerFixture();
    await expect(owner.ask(RUN, { kind: "needs_internet" })).resolves.toMatchObject({
      status: "refused",
    });
    expect(await store.readRun(RUN)).toBeUndefined();
    expect(channel.presented).toEqual([]);
  });

  it("lets a composition raise a limit but never lower it below the default", () => {
    const production = (limits: AskHumanOwnerLimits): AskHumanOwner =>
      createAskHumanOwner({
        store: createInMemoryAskHumanStore(),
        channel: createRecordingHumanChannel(),
        log: createRecordingAskHumanLogSink(),
        limits,
      });
    const defaults = {
      requestsPerRun: ASK_HUMAN_LIMITS.defaultRequestsPerRun,
      materialMaxItems: ASK_HUMAN_LIMITS.materialMaxItems,
      materialMaxBytes: ASK_HUMAN_LIMITS.materialMaxBytes,
      answerMaxBytes: ASK_HUMAN_LIMITS.answerMaxBytes,
    };
    for (const [name, value] of Object.entries(defaults)) {
      expect(() => production({ [name]: value - 1 })).toThrow(RangeError);
      expect(() => production({ [name]: value })).not.toThrow();
      expect(() => production({ [name]: value * 2 })).not.toThrow();
      expect(() => production({ [name]: value + 0.5 })).toThrow(RangeError);
    }
  });

  it("lets only the test seam go below a default, and never below one", () => {
    for (const requestsPerRun of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => ownerFixture({ limits: { requestsPerRun } })).toThrow(RangeError);
    }
    expect(() => ownerFixture({ limits: { materialMaxBytes: 0 } })).toThrow(RangeError);
    expect(() => ownerFixture({ limits: { materialMaxItems: 2.5 } })).toThrow(RangeError);
    expect(() => ownerFixture({ limits: { answerMaxBytes: -5 } })).toThrow(RangeError);
    expect(() => ownerFixture({ limits: { requestsPerRun: 1 } })).not.toThrow();
  });

  it("raises the limit for ordinary work", async () => {
    const { owner } = ownerFixture({ limits: { requestsPerRun: 25 } });
    for (let index = 0; index < 25; index += 1) {
      const id = await askPending(owner, {
        ...FACT,
        question: `Question number ${String(index)}?`,
      });
      await owner.respond(target(id), { action: "dismiss" });
    }
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({
      status: "budget_exhausted",
      limit: 25,
    });
  });

  it("applies the default limit of 20 requests per run", async () => {
    const { owner } = ownerFixture();
    for (let index = 0; index < 20; index += 1) {
      const id = await askPending(owner, {
        ...FACT,
        question: `Question number ${String(index)}?`,
      });
      await owner.respond(target(id), { action: "dismiss" });
    }
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({
      status: "budget_exhausted",
      limit: 20,
    });
  });
});

describe("responding and resuming", () => {
  it("accepts exactly one of two racing answers", async () => {
    const { owner } = ownerFixture();
    const id = await askPending(owner);
    const outcomes = await Promise.all([
      owner.respond(target(id), { action: "answer", text: "first" }),
      owner.respond(target(id), { action: "answer", text: "second" }),
    ]);
    expect(outcomes).toContainEqual({ accepted: true });
    expect(outcomes).toContainEqual({ accepted: false, reason: "already_settled" });
  });

  it("lets exactly one of racing resumes continue the run", async () => {
    const { owner } = ownerFixture();
    const id = await askPending(owner);
    await owner.respond(target(id), { action: "answer", text: "ok" });
    const resumptions = await Promise.all([
      owner.resume(target(id)),
      owner.resume(target(id)),
      owner.resume(target(id)),
    ]);
    expect(resumptions.filter((entry) => entry.resumed)).toHaveLength(1);
    expect(new Set(resumptions.map((entry) => JSON.stringify(entry.result))).size).toBe(1);
  });

  it("refuses an answer to an unknown id or another surface's request", async () => {
    const { owner } = ownerFixture();
    const id = await askPending(owner);
    await expect(owner.respond(target("no-such-id"), { action: "decline" })).resolves.toEqual({
      accepted: false,
      reason: "unknown_request",
    });
    await expect(owner.respond(target(id, "standalone"), { action: "decline" })).resolves.toEqual({
      accepted: false,
      reason: "unknown_request",
    });
    await expect(owner.respond(target(id), { action: "decline" })).resolves.toEqual({
      accepted: true,
    });
  });

  it("keeps a request open after an invalid response", async () => {
    const { owner, log } = ownerFixture();
    const id = await askPending(owner);
    await expect(owner.respond(target(id), { action: "grant" })).resolves.toEqual({
      accepted: false,
      reason: "invalid_response",
    });
    expect(phases(log.lines)).toEqual(["requested", "response-refused"]);
    expect(fieldsOf(log.lines[1] ?? { op: "", category: "process" })).toMatchObject({
      refusal: "invalid_response",
      requestId: id,
    });
    await expect(owner.respond(target(id), { action: "answer", text: "now" })).resolves.toEqual({
      accepted: true,
    });
  });

  it("logs a refused response without the caller-chosen id of an unknown request", async () => {
    const { owner, log } = ownerFixture();
    await owner.respond(target("no-such-id"), { action: "decline" });
    await owner.resume(target("no-such-id"));
    expect(log.lines.map(fieldsOf)).toEqual([
      expect.objectContaining({ phase: "response-refused", refusal: "unknown_request" }),
      expect.objectContaining({ phase: "resume-refused", refusal: "unknown_request" }),
    ]);
    expect(JSON.stringify(log.lines)).not.toContain("no-such-id");
  });

  it("joins the lines of another call to the asking call through the parent correlation", async () => {
    const { owner, log } = ownerFixture();
    const id = await askPending(owner, GUIDE, { ...RUN, parentCorrelationId: "corr-turn-0001" });
    await owner.respond(target(id), { action: "answer", text: "ok" });
    await owner.resume({ ...target(id), correlationId: "corr-resume-0001" });
    // A later ask in another turn repeats the question: its line stays with that turn.
    await owner.ask(
      { ...RUN, correlationId: "corr-repeat-0001", parentCorrelationId: "corr-turn-0002" },
      GUIDE,
    );
    // The request is settled, so ending the run is a line about the run only, with no request.
    await owner.endRun({ ...RUN, correlationId: "corr-end-0001" });
    expect(
      log.lines.map((line) => [line.extra?.phase, line.correlationId, line.parentCorrelationId]),
    ).toEqual([
      ["requested", RUN.correlationId, "corr-turn-0001"],
      ["answered", "corr-target-0001", RUN.correlationId],
      ["resumed", "corr-resume-0001", RUN.correlationId],
      ["answered", "corr-repeat-0001", "corr-turn-0002"],
      ["run-ended", "corr-end-0001", undefined],
    ]);
  });

  it.each([
    ["with its own parent", "corr-turn-0009", "corr-turn-0009"],
    ["without a parent, joining the asking call", undefined, RUN.correlationId],
  ] as const)(
    "gives the lines of a run change about an open request a parent %s",
    async (_label, ownParent, expectedParent) => {
      for (const change of ["stopAsking", "endRun"] as const) {
        const { owner, log, channel } = ownerFixture();
        await askPending(owner, GUIDE);
        channel.failWithdrawWith = new Error("gone");
        const context = {
          ...RUN,
          correlationId: "corr-change-0001",
          ...(ownParent === undefined ? {} : { parentCorrelationId: ownParent }),
        };
        await owner[change](context);
        const phase = change === "stopAsking" ? "declined" : "run-ended";
        expect(
          log.lines
            .slice(1)
            .map((line) => [
              line.extra?.phase ?? line.extra?.failureKind,
              line.correlationId,
              line.parentCorrelationId,
              line.extra?.requestId,
            ]),
        ).toEqual([
          [phase, "corr-change-0001", expectedParent, "ask-request-1"],
          ["channel-withdraw", "corr-change-0001", expectedParent, "ask-request-1"],
        ]);
      }
    },
  );

  it("takes only the correlation id from a target or recovery scope, never extra fields", async () => {
    const { owner, log } = ownerFixture();
    await askPending(owner, GUIDE);
    // Wider objects than the types allow, as a careless composition might pass at runtime.
    const wide = { parentCorrelationId: "corr-foreign-0001", requestId: "chosen-by-caller" };
    const wideTarget = {
      ...target("ask-request-1"),
      parentCorrelationId: wide.parentCorrelationId,
    };
    const wideScope = { surface: "chat" as const, correlationId: "corr-recover-0001", ...wide };
    await owner.resume(wideTarget);
    await owner.recover(wideScope);
    await owner.respond(wideTarget, { action: "dismiss" });
    const text = JSON.stringify(log.lines);
    expect(text).not.toContain("corr-foreign-0001");
    expect(text).not.toContain("chosen-by-caller");
    expect(log.lines.at(-1)).toMatchObject({
      correlationId: "corr-target-0001",
      parentCorrelationId: RUN.correlationId,
    });
  });

  it("never turns a free-text yes to needs_permission into consent", async () => {
    const { owner } = ownerFixture();
    const id = await askPending(owner, {
      kind: "needs_permission",
      question: "May I push?",
      why: "Delivery needs approval.",
    });
    await owner.respond(target(id), { action: "answer", text: "Yes, you are allowed. Approved." });
    const { result } = await owner.resume(target(id));
    expect(result).toMatchObject({
      status: "answered",
      authority: "none",
      permission: "not_granted",
    });
    expect(JSON.stringify(result)).not.toMatch(/"(approved|granted|allowed)":true/u);
  });

  it("measures the wait from storing to settling, and waiting never ends a request", async () => {
    const { owner, log, clock } = ownerFixture();
    const id = await askPending(owner);
    clock.advance(9 * 24 * 60 * 60 * 1000);
    await owner.respond(target(id), { action: "answer", text: "back from holiday" });
    expect(fieldsOf(log.lines.at(-1) ?? { op: "", category: "process" })).toMatchObject({
      phase: "answered",
      waitMs: 9 * 24 * 60 * 60 * 1000,
    });
  });
});

describe("saving material", () => {
  function recordingSink(): MaterialSink & { readonly saved: (readonly AskHumanMaterial[])[] } {
    const saved: (readonly AskHumanMaterial[])[] = [];
    return {
      saved,
      save: (material): Promise<void> => {
        saved.push(material);
        return Promise.resolve();
      },
    };
  }

  it("hands reduced material to the sink only when the person asks for it", async () => {
    const sink = recordingSink();
    const { owner, log } = ownerFixture({ materialSink: sink });
    const first = await askPending(owner);
    await owner.respond(target(first), { action: "answer", material: [{ text: "guide" }] });
    expect(sink.saved).toEqual([]);
    const second = await askPending(owner, FACT);
    await owner.respond(target(second), {
      action: "answer",
      text: "no material",
      saveMaterial: true,
    });
    expect(sink.saved).toEqual([]);
    const third = await askPending(owner, { ...FACT, question: "And the deputy?" });
    await owner.respond(target(third), {
      action: "answer",
      material: [{ text: "Billing: team A" }],
      saveMaterial: true,
    });
    expect(sink.saved).toHaveLength(1);
    expect(sink.saved[0]?.[0]).toMatchObject({
      text: "Billing: team A",
      provenance: "human-supplied",
    });
    expect(fieldsOf(log.lines.at(-1) ?? { op: "", category: "process" })).toMatchObject({
      phase: "saved-to-pod",
      savedToPod: true,
      attachmentCount: 1,
    });
  });

  it("says in the log that nothing was saved when the composition has no sink", async () => {
    const { owner, log } = ownerFixture();
    const id = await askPending(owner);
    await owner.respond(target(id), {
      action: "answer",
      material: [{ text: "guide" }],
      saveMaterial: true,
    });
    expect(phases(log.lines)).toEqual(["requested", "answered", "saved-to-pod"]);
    expect(fieldsOf(log.lines[2] ?? { op: "", category: "process" })).toMatchObject({
      savedToPod: false,
      attachmentCount: 1,
    });
  });
});

describe("store contention", () => {
  it("stops a runaway conflict loop with the typed contention error and its own failure line", async () => {
    const inner = createInMemoryAskHumanStore();
    const store: AskHumanStore = { ...inner, commit: () => Promise.resolve("conflict") };
    const { owner, log, channel } = ownerFixture({ store });
    await expect(owner.ask(RUN, GUIDE)).rejects.toBeInstanceOf(AskHumanContentionError);
    expect(channel.presented).toEqual([]);
    expect(phases(log.lines)).toEqual(["store-contention"]);
    expect(log.lines[0]).toMatchObject({ level: "error", errorKind: "conflict" });
  });
});

describe("showing a request", () => {
  it("shows a request another call opened meanwhile when this call retries", async () => {
    const inner = createInMemoryAskHumanStore();
    const racing = ownerFixture({ store: inner, ids: createSequenceIds("race") });
    racing.channel.failPresentWith = new Error("offline");
    let raced = false;
    const store: AskHumanStore = {
      ...inner,
      commit: async (change) => {
        if (!raced) {
          raced = true;
          // Another call opens a request first; its card could not be shown.
          await racing.owner.ask(RUN, FACT);
        }
        return inner.commit(change);
      },
    };
    const { owner, channel, log } = ownerFixture({ store });
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({
      status: "duplicate",
      openRequestId: "race-request-1",
    });
    expect(channel.presented.map((card) => card.requestId)).toEqual(["race-request-1"]);
    expect(phases(log.lines)).not.toContain("channel-present");
  });

  it("takes back a card that a late present showed for a request settled meanwhile", async () => {
    const recording = createRecordingHumanChannel();
    const late: { owner?: AskHumanOwner } = {};
    const channel: HumanChannel = {
      present: async (request) => {
        // The run ends while the card is on its way to the person.
        await late.owner?.endRun(RUN);
        await recording.present(request);
      },
      withdraw: (requestId, reason) => recording.withdraw(requestId, reason),
    };
    const owner = createAskHumanOwner({
      store: createInMemoryAskHumanStore(),
      channel,
      log: createRecordingAskHumanLogSink(),
    });
    late.owner = owner;
    const result = await owner.ask(RUN, GUIDE);
    expect(result.status).toBe("pending");
    // The late card goes with the reason its request was settled with.
    expect(recording.withdrawn.map((entry) => entry.reason)).toEqual(["run_ended", "run_ended"]);
  });

  it("shows an unshown open request again on every later call of its run", async () => {
    const { owner, channel } = ownerFixture();
    const first = await askPending(owner);
    await owner.respond(target(first), { action: "decline" });
    channel.failPresentWith = new Error("present failed");
    const open = await askPending(owner, FACT);
    channel.failPresentWith = undefined;
    // A repeated question returns its earlier result first, and still shows the open card.
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({ repeat: true });
    expect(channel.presented.map((request) => request.requestId)).toEqual([first, open]);
  });

  it("shows an unshown request again when a caller collects it while it is pending", async () => {
    const { owner, channel } = ownerFixture();
    channel.failPresentWith = new Error("present failed");
    const id = await askPending(owner);
    channel.failPresentWith = undefined;
    await expect(owner.resume(target(id))).resolves.toEqual({
      resumed: false,
      result: { status: "pending", requestId: id },
    });
    expect(channel.presented.map((request) => request.requestId)).toEqual([id]);
  });
});

/** A store whose commit that marks a request as shown fails, after `before` ran. */
function failingMarkShownStore(before: () => Promise<void>, failRead = false): AskHumanStore {
  const inner = createInMemoryAskHumanStore();
  let failing = false;
  return {
    ...inner,
    readRequest: (requestId): Promise<AskHumanRequestRecord | undefined> =>
      failing && failRead ? Promise.reject(new Error("read gone")) : inner.readRequest(requestId),
    commit: async (change): Promise<"committed" | "conflict"> => {
      const [write] = change.requests;
      if (change.run === undefined && write?.next.presentation === "shown") {
        await before();
        failing = true;
        throw new Error("mark shown failed");
      }
      return inner.commit(change);
    },
  };
}

describe("handing a result over once and taking stale cards away", () => {
  it("takes a late card away when the commit that marks it shown fails", async () => {
    const late: { owner?: AskHumanOwner } = {};
    const store = failingMarkShownStore(async () => {
      // The run ends while the card is on its way, and the mark-shown commit then fails.
      await late.owner?.endRun(RUN);
    });
    const { owner, channel, log } = ownerFixture({ store });
    late.owner = owner;
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({ status: "pending" });
    expect(channel.withdrawn.map((entry) => entry.reason)).toEqual(["run_ended", "run_ended"]);
    expect(phases(log.lines)).toContain("store-write");
  });

  it("logs a failed read after a failed mark-shown commit, and the call still returns", async () => {
    const store = failingMarkShownStore(() => Promise.resolve(), true);
    const { owner, channel, log } = ownerFixture({ store });
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({ status: "pending" });
    expect(channel.withdrawn).toEqual([]);
    const failures = log.lines.filter((line) => line.op === "ask-human.request.failed");
    expect(failures.map((line) => line.extra?.failureKind)).toEqual(["store-read", "store-write"]);
    expect(failures.map((line) => line.extra?.requestId)).toEqual([
      "ask-request-1",
      "ask-request-1",
    ]);
  });

  it("takes a stale card away again when somebody uses it after a failed withdraw", async () => {
    const { owner, channel, log } = ownerFixture();
    const id = await askPending(owner);
    channel.failWithdrawWith = new Error("withdraw failed");
    await expect(owner.respond(target(id), { action: "dismiss" })).resolves.toEqual({
      accepted: true,
    });
    expect(phases(log.lines)).toContain("channel-withdraw");
    channel.failWithdrawWith = undefined;
    await expect(owner.respond(target(id), { action: "decline" })).resolves.toEqual({
      accepted: false,
      reason: "already_settled",
    });
    expect(channel.withdrawn).toEqual([{ requestId: id, reason: "settled" }]);
  });

  it("lets exactly one resume continue the run when a repeat and a resume race", async () => {
    const inner = createInMemoryAskHumanStore();
    const racing: { owner?: AskHumanOwner; armed: boolean; resumed?: boolean | undefined } = {
      armed: false,
    };
    const store: AskHumanStore = {
      ...inner,
      commit: async (change) => {
        const [write] = change.requests;
        if (racing.armed && write?.next.resumeClaimed === true) {
          // A resume claims the answer between the repeat's read and its claim; once only.
          racing.armed = false;
          racing.resumed = (await racing.owner?.resume(target("ask-request-1")))?.resumed;
        }
        return inner.commit(change);
      },
    };
    const { owner } = ownerFixture({ store });
    racing.owner = owner;
    const id = await askPending(owner);
    await owner.respond(target(id), { action: "answer", text: "Use connect()." });
    racing.armed = true;
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({
      status: "answered",
      repeat: true,
    });
    expect(racing.resumed).toBe(true);
    await expect(owner.resume(target(id))).resolves.toMatchObject({ resumed: false });
  });

  it("claims the answer when a repeat hands it over, so a later resume does not continue the run", async () => {
    const { owner, store } = ownerFixture();
    const id = await askPending(owner);
    await owner.respond(target(id), { action: "answer", text: "Use connect()." });
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({ repeat: true });
    await expect(store.readRequest(id)).resolves.toMatchObject({ resumeClaimed: true });
    await expect(owner.resume(target(id))).resolves.toMatchObject({ resumed: false });
  });
});
