// Fault injection for every supported Ask Human failure class (AGENTS.md section 8). Each proof
// formats the captured line exactly as the production file sink persists it, then asserts the
// operation, the correlation, the failure kind, the closed error kind and that no request body
// reached the line.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  activityLogLossCounters,
  resetActivityLogLossCountersForTests,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import type { AskHumanStore, MaterialSink } from "./ports.js";
import { askHumanCauseChain, classShapedKind, recordAskHumanRequest } from "./log.js";
import { AskHumanContentionError, AskHumanUnavailableError } from "./errors.js";
import { FACT, GUIDE, RUN, ownerFixture, target } from "./_support.js";
import { createInMemoryAskHumanStore, type RecordedAskHumanLine } from "./testing.js";
import { codePointCount } from "./validation.js";

// Every body a line must never carry: question, why, reference, answer, material and its title.
const SECRET_ANSWER = "Answer body that must stay out of the log";
const MATERIAL_TITLE = "Release notes title kept out of logs";
const BODIES = [GUIDE.question, GUIDE.why, GUIDE.reference ?? "", SECRET_ANSWER, MATERIAL_TITLE];

function persisted(
  proof: (line: string) => Record<string, unknown>,
  line: RecordedAskHumanLine,
): Record<string, unknown> {
  const text = formatActivityLogProofLine(line);
  for (const body of BODIES) expect(text).not.toContain(body);
  return proof(text);
}

function failureLine(lines: readonly RecordedAskHumanLine[], kind: string): RecordedAskHumanLine {
  const line = lines.find((candidate) => candidate.extra?.failureKind === kind);
  if (line === undefined) throw new Error(`No ${kind} failure line was written.`);
  return line;
}

class SyntheticOutage extends Error {
  readonly code = "ECONNRESET";
}

/** Shaped like a real `node:sqlite` failure: an underscore code the Activity Log cannot keep as is. */
class SqliteFailure extends Error {
  readonly code = "ERR_SQLITE_ERROR";
}

function failingCommitStore(): AskHumanStore {
  const inner = createInMemoryAskHumanStore();
  return {
    ...inner,
    commit: () =>
      Promise.reject(new SyntheticOutage("disk gone", { cause: new TypeError("inner") })),
  };
}

describe("ask-human.request lines", () => {
  it("persists a requested line with counts and a digest, never the question", async () => {
    const { owner, log } = ownerFixture();
    await owner.ask(
      { ...RUN, parentCorrelationId: "corr-parent-0001" },
      { ...GUIDE, options: ["Paste", "Skip"] },
    );
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.line", text),
      log.lines[0] ?? { op: "", category: "process" },
    );
    expect(record).toMatchObject({
      op: "ask-human.request",
      correlationId: RUN.correlationId,
      parentCorrelationId: "corr-parent-0001",
      phase: "requested",
      surface: "chat",
      kind: "needs_internet",
      requestId: "ask-request-1",
      questionChars: codePointCount(GUIDE.question),
      optionCount: 2,
      requestCount: 1,
      openCount: 1,
    });
    expect(record.requestDigest).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("persists every settlement, resume and pod line of one request, joined to the asking call", async () => {
    const saved: unknown[] = [];
    const materialSink: MaterialSink = {
      save: (material) => {
        saved.push(material);
        return Promise.resolve();
      },
    };
    const { owner, log } = ownerFixture({ materialSink });
    await owner.ask(RUN, GUIDE);
    await owner.respond(target("ask-request-1"), {
      action: "answer",
      text: SECRET_ANSWER,
      material: [{ title: MATERIAL_TITLE, text: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123" }],
      saveMaterial: true,
    });
    await owner.resume(target("ask-request-1"));
    await owner.ask(RUN, { kind: "unclear_request" });
    const records = log.lines.map((line) =>
      persisted((text) => expectActivityLogProof("ask-human.request.line", text), line),
    );
    expect(records.map((record) => record.phase)).toEqual([
      "requested",
      "answered",
      "saved-to-pod",
      "resumed",
      "refused",
    ]);
    // The asking call writes the first line; the answering and resuming calls write theirs under
    // their own correlation, with the asking call as their parent.
    expect(records[0]).toMatchObject({ correlationId: RUN.correlationId });
    for (const record of records.slice(1, 4)) {
      expect(record).toMatchObject({
        correlationId: "corr-target-0001",
        parentCorrelationId: RUN.correlationId,
        requestId: "ask-request-1",
      });
    }
    expect(records[1]).toMatchObject({ attachmentCount: 1, redactedAttachmentCount: 1 });
    expect(records[4]).toMatchObject({ level: "warn", issueCount: 2 });
    expect(saved).toHaveLength(1);
  });
});

describe("ask-human.request.failed lines", () => {
  it("store-write: a failed commit is a typed error and a failure line, and nothing is shown", async () => {
    const { owner, log, channel } = ownerFixture({ store: failingCommitStore() });
    const error = await owner.ask(RUN, GUIDE).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AskHumanUnavailableError);
    expect((error as AskHumanUnavailableError).failureKind).toBe("store-write");
    expect(channel.presented).toEqual([]);
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.store-write", text),
      failureLine(log.lines, "store-write"),
    );
    expect(record).toMatchObject({
      op: "ask-human.request.failed",
      level: "error",
      correlationId: RUN.correlationId,
      errorKind: "write-failed",
      surface: "chat",
    });
    expect(record.causeChain).toEqual(["ECONNRESET", "TypeError"]);
    expect(JSON.stringify(record)).not.toContain("disk gone");
  });

  it("store-write: a failed repeat claim is logged on the earlier request's lines", async () => {
    const inner = createInMemoryAskHumanStore();
    const store: AskHumanStore = {
      ...inner,
      commit: (change) =>
        change.requests[0]?.next.resumeClaimed === true
          ? Promise.reject(new SyntheticOutage("claim lost"))
          : inner.commit(change),
    };
    const { owner, log } = ownerFixture({ store });
    const asked = await owner.ask(RUN, GUIDE);
    if (asked.status !== "pending") throw new Error("expected pending");
    await owner.respond(target(asked.requestId), { action: "dismiss" });
    const repeat = {
      ...RUN,
      correlationId: "corr-repeat-0001",
      parentCorrelationId: "corr-turn-0002",
    };
    await expect(owner.ask(repeat, GUIDE)).rejects.toBeInstanceOf(AskHumanUnavailableError);
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.store-write", text),
      failureLine(log.lines, "store-write"),
    );
    expect(record).toMatchObject({
      correlationId: "corr-repeat-0001",
      parentCorrelationId: "corr-turn-0002",
      requestId: asked.requestId,
      kind: GUIDE.kind,
    });
  });

  it("store-write: a node:sqlite error keeps its cause chain on the persisted line", async () => {
    const inner = createInMemoryAskHumanStore();
    const store: AskHumanStore = {
      ...inner,
      commit: () =>
        Promise.reject(new SqliteFailure("database is locked", { cause: new RangeError("busy") })),
    };
    const { owner, log } = ownerFixture({ store });
    await expect(owner.ask(RUN, GUIDE)).rejects.toBeInstanceOf(AskHumanUnavailableError);
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.store-write", text),
      failureLine(log.lines, "store-write"),
    );
    expect(record.causeChain).toEqual(["ErrSqliteError", "RangeError"]);
    expect(JSON.stringify(record)).not.toContain("database is locked");
  });

  it("store-write: an unexpected failure inside a call, such as a throwing clock, is logged as store-write", async () => {
    let broken = false;
    const clock = {
      now: (): number => {
        if (broken) throw new SyntheticOutage("clock gone");
        return Date.UTC(2026, 11, 22, 12, 0, 0);
      },
    };
    const { owner, log } = ownerFixture({ clock });
    const asked = await owner.ask(RUN, GUIDE);
    if (asked.status !== "pending") throw new Error("expected pending");
    broken = true;
    const error = await owner
      .respond(target(asked.requestId), { action: "dismiss" })
      .catch((caught: unknown) => caught);
    expect((error as AskHumanUnavailableError).failureKind).toBe("store-write");
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.store-write", text),
      failureLine(log.lines, "store-write"),
    );
    // The failure joins the request it happened on and the turn that asked.
    expect(record).toMatchObject({
      errorKind: "write-failed",
      correlationId: "corr-target-0001",
      parentCorrelationId: RUN.correlationId,
      requestId: asked.requestId,
    });
    expect(JSON.stringify(record)).not.toContain("clock gone");
  });

  it("store-read: a failed read is a typed error and its own failure line, and nothing is shown", async () => {
    const inner = createInMemoryAskHumanStore();
    const store: AskHumanStore = {
      ...inner,
      readRun: () => Promise.reject(new SyntheticOutage("table locked")),
    };
    const { owner, log, channel } = ownerFixture({ store });
    const error = await owner.ask(RUN, GUIDE).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AskHumanUnavailableError);
    expect((error as AskHumanUnavailableError).failureKind).toBe("store-read");
    expect(channel.presented).toEqual([]);
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.store-read", text),
      failureLine(log.lines, "store-read"),
    );
    expect(record).toMatchObject({ level: "error", errorKind: "read-failed", kind: GUIDE.kind });
    expect(record.causeChain).toEqual(["ECONNRESET"]);
  });

  it("store-contention: a runaway conflict loop is the typed contention error and its own line", async () => {
    const inner = createInMemoryAskHumanStore();
    const store: AskHumanStore = { ...inner, commit: () => Promise.resolve("conflict") };
    const { owner, log, channel } = ownerFixture({ store });
    await expect(owner.ask(RUN, GUIDE)).rejects.toBeInstanceOf(AskHumanContentionError);
    expect(channel.presented).toEqual([]);
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.store-contention", text),
      failureLine(log.lines, "store-contention"),
    );
    expect(record).toMatchObject({ level: "error", errorKind: "conflict", surface: "chat" });
  });

  it("store-write: a card that is shown but cannot be marked shown stays shown and is logged", async () => {
    const inner = createInMemoryAskHumanStore();
    let commits = 0;
    const store: AskHumanStore = {
      ...inner,
      commit: (change) => {
        commits += 1;
        // The first commit stores the request; the second, marking it shown, fails.
        return commits === 2
          ? Promise.reject(new SyntheticOutage("disk full"))
          : inner.commit(change);
      },
    };
    const { owner, log, channel } = ownerFixture({ store });
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({ status: "pending" });
    expect(channel.presented).toHaveLength(1);
    expect(failureLine(log.lines, "store-write")).toMatchObject({
      level: "error",
      errorKind: "write-failed",
    });
  });

  it("resume: a failed read on resume is a typed error and a failure line", async () => {
    const inner = createInMemoryAskHumanStore();
    const store: AskHumanStore = {
      ...inner,
      readRequest: () => Promise.reject(new Error("read failed")),
    };
    const { owner, log } = ownerFixture({ store });
    await expect(owner.resume(target("ask-request-1"))).rejects.toBeInstanceOf(
      AskHumanUnavailableError,
    );
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.resume", text),
      failureLine(log.lines, "resume"),
    );
    expect(record).toMatchObject({ correlationId: "corr-target-0001", errorKind: "unavailable" });
  });

  it("resume: a failure after the request matched is logged on that request's lines", async () => {
    const inner = createInMemoryAskHumanStore();
    let failCommits = false;
    const store: AskHumanStore = {
      ...inner,
      commit: (change) =>
        failCommits ? Promise.reject(new Error("claim failed")) : inner.commit(change),
    };
    const { owner, log } = ownerFixture({ store });
    await owner.ask(RUN, GUIDE);
    await owner.respond(target("ask-request-1"), { action: "dismiss" });
    failCommits = true;
    await expect(owner.resume(target("ask-request-1"))).rejects.toBeInstanceOf(
      AskHumanUnavailableError,
    );
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.resume", text),
      failureLine(log.lines, "resume"),
    );
    expect(record).toMatchObject({
      correlationId: "corr-target-0001",
      parentCorrelationId: RUN.correlationId,
      requestId: "ask-request-1",
      errorKind: "unavailable",
    });
  });

  it("store-write: a failed run change about an open request is logged on that request's lines", async () => {
    const inner = createInMemoryAskHumanStore();
    let failCommits = false;
    const store: AskHumanStore = {
      ...inner,
      commit: (change) =>
        failCommits ? Promise.reject(new Error("close failed")) : inner.commit(change),
    };
    const { owner, log } = ownerFixture({ store });
    await owner.ask(RUN, GUIDE);
    failCommits = true;
    await expect(owner.endRun({ ...RUN, correlationId: "corr-end-0002" })).rejects.toBeInstanceOf(
      AskHumanUnavailableError,
    );
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.store-write", text),
      failureLine(log.lines, "store-write"),
    );
    expect(record).toMatchObject({
      correlationId: "corr-end-0002",
      parentCorrelationId: RUN.correlationId,
      requestId: "ask-request-1",
    });
  });

  it("store-write: a throwing clock while closing a run with an open request joins that request", async () => {
    let broken = false;
    const clock = {
      now: (): number => {
        if (broken) throw new SyntheticOutage("clock gone");
        return Date.UTC(2026, 11, 22, 12, 0, 0);
      },
    };
    const { owner, log } = ownerFixture({ clock });
    await owner.ask(RUN, GUIDE);
    broken = true;
    await expect(
      owner.stopAsking({ ...RUN, correlationId: "corr-stop-0002" }),
    ).rejects.toBeInstanceOf(AskHumanUnavailableError);
    const line = failureLine(log.lines, "store-write");
    expect(line).toMatchObject({
      correlationId: "corr-stop-0002",
      parentCorrelationId: RUN.correlationId,
    });
    expect(line.extra?.requestId).toBe("ask-request-1");
  });

  it("store-read: a retry that cannot read again does not name the request of an earlier try", async () => {
    const inner = createInMemoryAskHumanStore();
    let conflicted = false;
    const store: AskHumanStore = {
      ...inner,
      commit: (change) => {
        if (change.run?.next.state === "ended" && !conflicted) {
          conflicted = true;
          return Promise.resolve("conflict");
        }
        return inner.commit(change);
      },
      readRun: (key) =>
        conflicted ? Promise.reject(new SyntheticOutage("table locked")) : inner.readRun(key),
    };
    const { owner, log } = ownerFixture({ store });
    await owner.ask(RUN, GUIDE);
    await expect(owner.endRun({ ...RUN, correlationId: "corr-end-0003" })).rejects.toBeInstanceOf(
      AskHumanUnavailableError,
    );
    const line = failureLine(log.lines, "store-read");
    expect(line).toMatchObject({ correlationId: "corr-end-0003" });
    expect(line.parentCorrelationId).toBeUndefined();
    expect(line.extra?.requestId).toBeUndefined();
  });

  it("material-rejected: a too-large material keeps the request open and logs only counts", async () => {
    const { owner, log } = ownerFixture({ limits: { materialMaxItems: 1 } });
    await owner.ask(RUN, GUIDE);
    await expect(
      owner.respond(target("ask-request-1"), {
        action: "answer",
        material: [{ text: "a" }, { text: SECRET_ANSWER }],
      }),
    ).resolves.toEqual({ accepted: false, reason: "material_rejected" });
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.material-rejected", text),
      failureLine(log.lines, "material-rejected"),
    );
    expect(record).toMatchObject({
      errorKind: "validation-failed",
      requestId: "ask-request-1",
      kind: "needs_internet",
    });
    await expect(
      owner.respond(target("ask-request-1"), { action: "answer", text: "short" }),
    ).resolves.toEqual({ accepted: true });
  });

  it("channel-present: an unshown card is logged and shown again on the next ask and on recover", async () => {
    const { owner, log, channel, store } = ownerFixture();
    channel.failPresentWith = new Error("window closed");
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({
      status: "pending",
      requestId: "ask-request-1",
    });
    expect(channel.presented).toEqual([]);
    expect(await store.readRequest("ask-request-1")).toMatchObject({ presentation: "pending" });
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.channel-present", text),
      failureLine(log.lines, "channel-present"),
    );
    expect(record).toMatchObject({ errorKind: "unavailable", requestId: "ask-request-1" });

    channel.failPresentWith = undefined;
    await expect(owner.ask(RUN, FACT)).resolves.toMatchObject({
      status: "duplicate",
      openRequestId: "ask-request-1",
    });
    expect(channel.presented.map((card) => card.requestId)).toEqual(["ask-request-1"]);
    expect(await store.readRequest("ask-request-1")).toMatchObject({ presentation: "shown" });
    await expect(
      owner.recover({ surface: "chat", correlationId: "corr-recover-0001" }),
    ).resolves.toEqual({ presented: 1, failed: 0 });
  });

  it("channel-present: recover counts a card it could not show", async () => {
    const { owner, log, channel } = ownerFixture();
    await owner.ask(RUN, GUIDE);
    channel.failPresentWith = new Error("still closed");
    await expect(
      owner.recover({ surface: "chat", correlationId: "corr-recover-0001" }),
    ).resolves.toEqual({ presented: 0, failed: 1 });
    expect(failureLine(log.lines, "channel-present")).toMatchObject({
      correlationId: "corr-recover-0001",
      parentCorrelationId: RUN.correlationId,
    });
    expect(log.lines.at(-1)?.extra).toMatchObject({
      phase: "recovered",
      openCount: 1,
      unshownCount: 1,
    });
  });

  it("channel-withdraw: a card that cannot be withdrawn is logged and the run still ends", async () => {
    const { owner, log, channel } = ownerFixture();
    await owner.ask(RUN, GUIDE);
    channel.failWithdrawWith = new Error("gone");
    await owner.endRun(RUN);
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.channel-withdraw", text),
      failureLine(log.lines, "channel-withdraw"),
    );
    expect(record).toMatchObject({ errorKind: "unavailable", requestId: "ask-request-1" });
    await expect(owner.resume(target("ask-request-1"))).resolves.toMatchObject({
      result: { status: "run_ended" },
    });
  });

  it("material-sink: a failed save is logged, reported as not saved, and the answer stands", async () => {
    const materialSink: MaterialSink = { save: () => Promise.reject(new Error("pod locked")) };
    const { owner, log } = ownerFixture({ materialSink });
    await owner.ask(RUN, GUIDE);
    await expect(
      owner.respond(target("ask-request-1"), {
        action: "answer",
        material: [{ text: "page" }],
        saveMaterial: true,
      }),
    ).resolves.toEqual({ accepted: true });
    const record = persisted(
      (text) => expectActivityLogProof("ask-human.request.failed.material-sink", text),
      failureLine(log.lines, "material-sink"),
    );
    expect(record).toMatchObject({ errorKind: "write-failed", requestId: "ask-request-1" });
    expect(log.lines.at(-1)?.extra).toMatchObject({ phase: "saved-to-pod", savedToPod: false });
    await expect(owner.resume(target("ask-request-1"))).resolves.toMatchObject({
      resumed: true,
      result: { status: "answered" },
    });
  });
});

describe("log sink failures", () => {
  beforeEach(() => {
    resetActivityLogLossCountersForTests();
  });
  afterEach(() => {
    resetActivityLogLossCountersForTests();
  });

  it("never turn into the failure they describe: the request goes on and the loss is counted", async () => {
    const { owner, log, channel } = ownerFixture();
    log.failWith = new Error("sink down");
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({ status: "pending" });
    expect(channel.presented).toHaveLength(1);
    expect(activityLogLossCounters()["port-sink-failed"]).toBeGreaterThan(0);
  });

  it("keep the failure line of a hostile error proxy: its cause chain only ends early", async () => {
    const trap = new Proxy(new Error("proxy"), {
      getOwnPropertyDescriptor: (): never => {
        throw new Error("trap");
      },
    });
    const inner = createInMemoryAskHumanStore();
    const store: AskHumanStore = { ...inner, readRequest: () => Promise.reject(trap) };
    const { owner, log } = ownerFixture({ store });
    await expect(owner.resume(target("ask-request-1"))).rejects.toBeInstanceOf(
      AskHumanUnavailableError,
    );
    expect(failureLine(log.lines, "resume")).toMatchObject({ errorKind: "unavailable" });
    expect(activityLogLossCounters()["port-sink-failed"]).toBe(0);
  });

  it("leave a refused field value to the sink's formatting, which never persists it", () => {
    const lines: RecordedAskHumanLine[] = [];
    recordAskHumanRequest(
      {
        write: (line) => {
          lines.push(line);
        },
      },
      { surface: "chat", correlationId: RUN.correlationId, requestId: "has a space and / slash" },
      "requested",
    );
    expect(() => formatActivityLogProofLine(lines[0] ?? {})).toThrow();
  });
});

describe("askHumanCauseChain", () => {
  it("collects at most five kinds, stops at a cycle and survives a hostile getter", () => {
    const deep = Array.from({ length: 8 }).reduce<unknown>(
      (cause) => new Error("x", { cause }),
      undefined,
    );
    expect(askHumanCauseChain(deep)).toHaveLength(5);
    const cyclic = new Error("a");
    Object.defineProperty(cyclic, "cause", { value: cyclic });
    expect(askHumanCauseChain(cyclic)).toHaveLength(1);
    const hostile = new Error("b");
    Object.defineProperty(hostile, "cause", {
      get: () => {
        throw new Error("trap");
      },
    });
    expect(askHumanCauseChain(hostile)).toHaveLength(1);
    const inherited = Object.create(new Error("parent", { cause: new Error("c") })) as Error;
    expect(askHumanCauseChain(inherited)).toHaveLength(1);
    expect(askHumanCauseChain("plain string")).toEqual([]);
    expect(askHumanCauseChain(new Error("Contains /etc/passwd and a token")).join(" ")).not.toMatch(
      /passwd|token/u,
    );
  });

  it("writes every kind in the class shape the Activity Log keeps", () => {
    const coded = (code: unknown): Error => Object.assign(new Error("x"), { code });
    expect(askHumanCauseChain(coded("ERR_SQLITE_ERROR"))).toEqual(["ErrSqliteError"]);
    expect(askHumanCauseChain(coded("ECONNRESET"))).toEqual(["ECONNRESET"]);
    expect(askHumanCauseChain({ name: "plain" })).toEqual(["Plain"]);
    expect(askHumanCauseChain({})).toEqual(["Unknown"]);
    expect(classShapedKind("42_ERR")).toBe("Unknown");
    expect(classShapedKind("___")).toBe("Unknown");
    expect(classShapedKind(`a${"x".repeat(70)}`)).toBe("Unknown");
    for (const kind of askHumanCauseChain(coded("sqlite.busy-retry"))) {
      expect(kind).toMatch(/^[A-Z][A-Za-z0-9]{0,63}$/u);
    }
  });
});
