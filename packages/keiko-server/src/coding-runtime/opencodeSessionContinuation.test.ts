import { NATIVE_SESSION_ANCESTRY_MAX_DEPTH } from "./opencodeNativeSessionTree.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { formatActivityLogProofLine } from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import type { MemoryScope } from "@oscharko-dev/keiko-contracts";

import {
  blockedWakeMayRetry,
  createCodingSessionContinuity,
  freshSessionNotice,
  type CodingSessionContinuity,
  type ContinuityIntent,
  type ContinuityOutcome,
  type RetainedMemoryProvenance,
  type RetainedMemoryUse,
  type SessionMemoryContinuity,
} from "./codingSessionContinuity.js";
import { OPENCODE_RUNTIME_READINESS_PROMPT } from "./opencodeLaunchProfile.js";
import { OPENCODE_PERSISTENCE_SCHEMAS } from "./opencodePersistenceContract.js";
import { OPENCODE_HISTORY_RESPONSE_MAX_BYTES } from "./opencodeProtocol.js";
import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import { releaseSchedulerLease } from "./opencodeScheduleLease.js";
import {
  bindContinuedSession,
  retainSettledRun,
  runtimeDatabasePath,
  ScheduledWakeBlockedError,
  seedContinuation,
  SESSION_MOVE_ARRIVAL_TIMEOUT_MS,
  withoutBaseline,
  type ContinuationClient,
  type RunContinuation,
  type SessionContinuationContext,
  type SettledContinuedRun,
} from "./opencodeSessionContinuation.js";
import {
  createRetainedSessionStore,
  retainedSessionKey,
  type CheckoutResult,
  type RetainedSessionStore,
  type RetainResult,
} from "./opencodeSessionRetention.js";
import { createOpenCodeV2HttpClient } from "./opencodeV2HttpClient.js";

const RUN = "run-continuation-1";
const WORKSPACE = "/work/space";
const TASK = "task-1";
const SESSION = "ses_retained_1";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-continuation-"));
  roots.push(root);
  return root;
}

interface StoreCalls {
  readonly checkouts: Parameters<RetainedSessionStore["checkout"]>[0][];
  readonly retains: Parameters<RetainedSessionStore["retain"]>[0][];
  readonly removed: string[];
}

function fakeStore(
  results: {
    checkout?: CheckoutResult | Error;
    retain?: RetainResult | Error;
    remove?: Error;
  } = {},
): {
  readonly store: RetainedSessionStore;
  readonly calls: StoreCalls;
} {
  const calls: StoreCalls = { checkouts: [], retains: [], removed: [] };
  const store: RetainedSessionStore = {
    checkout: (input) => {
      calls.checkouts.push(input);
      const result = results.checkout ?? {
        ok: true,
        sessionId: SESSION,
        databaseBytes: 2048,
        messageCount: 9,
        ageMs: 4000,
        memoryProvenance: { memories: [], complete: true },
      };
      if (result instanceof Error) throw result;
      return result;
    },
    retain: (input) => {
      calls.retains.push(input);
      const result = results.retain ?? {
        ok: true,
        databaseBytes: 2048,
        messageCount: 9,
        subagentSessionCount: 2,
        entryCount: 2,
        prunedCount: 1,
        blockedCount: 0,
      };
      if (result instanceof Error) throw result;
      return result;
    },
    remove: (taskId) => {
      calls.removed.push(taskId);
      if (results.remove !== undefined) throw results.remove;
    },
    prune: () => ({ expired: 0, orphaned: 0, invalid: 0, quota: 0, blocked: 0, entryCount: 0 }),
    readEntry: () => undefined,
    editEntry: () => ({ ok: false, reason: "no-retained-state" }),
    listTaskIds: () => [],
  };
  return { store, calls };
}

interface Harness {
  readonly service: CodingSessionContinuity;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
  readonly context: SessionContinuationContext;
  readonly calls: StoreCalls;
  readonly outcomes: ContinuityOutcome[];
}

function harness(
  options: {
    store?: RetainedSessionStore | null;
    taskOfRun?: (runId: string) => string | undefined;
    results?: Parameters<typeof fakeStore>[0];
    workspaceId?: string;
    forkSource?: SessionContinuationContext["forkSource"];
  } = {},
): Harness {
  const fake = fakeStore(options.results);
  const store = options.store === null ? undefined : (options.store ?? fake.store);
  const service = createCodingSessionContinuity({
    store,
    taskOfRun:
      options.taskOfRun ?? ((runId): string | undefined => (runId === RUN ? TASK : undefined)),
  });
  const outcomes: ContinuityOutcome[] = [];
  const settle = service.settle.bind(service);
  service.settle = (runId, outcome): void => {
    outcomes.push(outcome);
    settle(runId, outcome);
  };
  const log = createBufferedServerLogSink();
  return {
    service,
    log,
    calls: fake.calls,
    outcomes,
    context: {
      service,
      workspaceId: options.workspaceId ?? "workspace-1",
      runtimeVersion: OPENCODE_PINNED_VERSION,
      maxInputTokens: 24_000,
      activityLog: log,
      ...(options.forkSource === undefined ? {} : { forkSource: options.forkSource }),
    },
  };
}

/** The continuity lines written so far, each with its envelope and its `extra` fields side by side. */
function lines(h: Harness): readonly Record<string, unknown>[] {
  return h.log.events
    .filter((event) => event.op === "coding-runtime.session-continuity")
    .map((event) => ({ ...event, ...(event.extra as Record<string, unknown>) }));
}

function location(runRoot = "/run/root"): {
  runId: string;
  runRoot: string;
  workspaceRoot: string;
} {
  return { runId: RUN, runRoot, workspaceRoot: WORKSPACE };
}

const RESUME: ContinuityIntent = { kind: "resume", taskId: TASK };

describe("seeding a run's database from a task's retained entry", () => {
  it("does nothing for a run that asked for nothing", () => {
    const h = harness();

    expect(seedContinuation(h.context, location())).toBeUndefined();
    expect(h.calls.checkouts).toEqual([]);
    expect(h.outcomes).toEqual([]);
    expect(lines(h)).toEqual([]);
  });

  it("checks the entry out for the run's own workspace, window and version and keeps its facts", () => {
    const h = harness();
    h.service.declare(RUN, RESUME);

    const continuation = seedContinuation(h.context, location("/run/root"));

    expect(continuation).toEqual({
      intent: RESUME,
      taskId: TASK,
      sessionId: SESSION,
      databaseBytes: 2048,
      messageCount: 9,
      ageMs: 4000,
    });
    expect(h.calls.checkouts).toEqual([
      {
        binding: {
          taskId: TASK,
          workspaceKey: expect.stringMatching(/^[a-f0-9]{64}$/u) as string,
          runtimeVersion: OPENCODE_PINNED_VERSION,
          maxInputTokens: 24_000,
        },
        directory: WORKSPACE,
        destinationDatabase: join("/run/root", "state", "opencode.db"),
        refuseMemory: expect.any(Function) as () => unknown,
      },
    ]);
    // Settled later, once the session is bound inside the started runtime.
    expect(h.outcomes).toEqual([]);
    expect(lines(h)).toEqual([]);
  });

  it("derives the workspace key from the workspace id and root, so either one changing refuses", () => {
    const keyOf = (workspaceId: string, workspaceRoot: string): string => {
      const h = harness({ workspaceId });
      h.service.declare(RUN, RESUME);
      seedContinuation(h.context, { ...location(), workspaceRoot });
      return h.calls.checkouts[0]?.binding.workspaceKey ?? "";
    };

    const base = keyOf("workspace-1", WORKSPACE);

    expect(keyOf("workspace-1", WORKSPACE)).toBe(base);
    expect(keyOf("workspace-2", WORKSPACE)).not.toBe(base);
    expect(keyOf("workspace-1", "/another/root")).not.toBe(base);
  });

  it("seeds a fork from its source task's entry", () => {
    const h = harness();
    h.service.declare(RUN, {
      kind: "fork",
      sourceTaskId: "source-task",
      boundary: { kind: "end" },
    });

    const continuation = seedContinuation(h.context, location());

    expect(continuation).toMatchObject({ taskId: "source-task", sessionId: SESSION });
    expect(h.calls.checkouts[0]?.binding.taskId).toBe("source-task");
  });

  it.each([["retention switched off", { store: null }, "disabled"]] as const)(
    "falls back to a fresh session for %s",
    (_name, options, reason) => {
      const h = harness(options);
      h.service.declare(RUN, RESUME);

      expect(seedContinuation(h.context, location())).toBeUndefined();

      expect(h.outcomes).toEqual([{ kind: "fresh", reason }]);
      expect(lines(h)).toMatchObject([{ action: "resume", outcome: "fresh", reason }]);
    },
  );

  it.each([
    ["no-retained-state", "fresh"],
    ["expired", "refused"],
    ["workspace-changed", "refused"],
    ["version-changed", "refused"],
    ["window-shrunk", "refused"],
    ["integrity-failed", "refused"],
    ["grant-present", "refused"],
    ["credential-present", "refused"],
    ["pending-input", "refused"],
    ["schema-unknown", "refused"],
    ["session-mismatch", "refused"],
  ] as const)("falls back with %s and records it as %s", (reason, outcome) => {
    const h = harness({ results: { checkout: { ok: false, reason, removed: false } } });
    h.service.declare(RUN, RESUME);

    expect(seedContinuation(h.context, location())).toBeUndefined();

    expect(h.outcomes).toEqual([{ kind: "fresh", reason }]);
    expect(h.service.outcome(RUN)).toEqual({ kind: "fresh", reason });
    expect(lines(h)).toMatchObject([
      { action: "resume", outcome, reason, taskDigest: retainedSessionKey(TASK) },
    ]);
  });

  // #3903 AC4, #3902 AC3: the workspace the run's own one was provisioned from.
  it("names the provisioning source to a fork's checkout, never to a resume's", () => {
    const source = { workspaceKey: "f".repeat(64), directory: "/work/source" };
    const h = harness({
      forkSource: () => source,
      results: {
        checkout: {
          ok: true,
          sessionId: SESSION,
          databaseBytes: 2048,
          messageCount: 9,
          ageMs: 4000,
          sourceDirectory: source.directory,
          memoryProvenance: { memories: [], complete: true },
        },
      },
    });
    h.service.declare(RUN, {
      kind: "fork",
      sourceTaskId: "source-task",
      boundary: { kind: "end" },
    });
    expect(seedContinuation(h.context, location())).toMatchObject({
      sourceDirectory: source.directory,
    });
    expect(h.calls.checkouts[0]).toMatchObject({ purpose: "fork", source });

    h.service.declare(RUN, RESUME);
    seedContinuation(h.context, location());
    expect(h.calls.checkouts[1]).not.toHaveProperty("source");
  });

  it("names a fork's source and boundary on its fallback and the new task by digest", () => {
    const h = harness({
      results: { checkout: { ok: false, reason: "version-changed", removed: true } },
    });
    h.service.declare(RUN, {
      kind: "fork",
      sourceTaskId: "source-task",
      boundary: { kind: "turn", ordinal: 1, userTurnCount: 3 },
    });

    seedContinuation(h.context, location());

    expect(lines(h)).toMatchObject([
      {
        action: "fork",
        outcome: "refused",
        reason: "version-changed",
        taskDigest: retainedSessionKey(TASK),
        sourceTaskDigest: retainedSessionKey("source-task"),
        boundary: "turn",
      },
    ]);
  });

  it("starts fresh and records a checkout that throws with its error frames", () => {
    const h = harness({ results: { checkout: new Error("EIO: /secret/path") } });
    h.service.declare(RUN, RESUME);

    expect(() => seedContinuation(h.context, location())).not.toThrow();

    expect(h.outcomes).toEqual([{ kind: "fresh", reason: "copy-failed" }]);
    const [line] = lines(h);
    expect(line).toMatchObject({ outcome: "failed", reason: "copy-failed", level: "warn" });
    expect(Array.isArray((line as { frames?: unknown }).frames)).toBe(true);
    expect(JSON.stringify(line)).not.toContain("/secret/path");
  });

  it("seeds the database a real store retained and refuses it for another workspace", () => {
    const root = tempRoot();
    const real = createRetainedSessionStore({ root: join(root, "retained") });
    const settled = join(root, "settled-run");
    mkdirSync(join(settled, "state"), { recursive: true });
    realisticDatabase(join(settled, "state", "opencode.db"));
    const retaining = harness({ store: real });
    retainSettledRun(
      retaining.context,
      { runId: RUN, runRoot: settled, workspaceRoot: WORKSPACE, sessionId: SESSION },
      "succeeded",
    );
    expect(lines(retaining)).toMatchObject([
      { outcome: "retained", messageCount: 1, subagentSessionCount: 0 },
    ]);

    const resuming = harness({ store: real });
    const resumed = join(root, "resumed-run");
    mkdirSync(join(resumed, "state"), { recursive: true });
    resuming.service.declare(RUN, RESUME);
    expect(seedContinuation(resuming.context, location(resumed))).toMatchObject({
      sessionId: SESSION,
      messageCount: 1,
    });
    const database = new DatabaseSync(join(resumed, "state", "opencode.db"), { readOnly: true });
    try {
      expect(database.prepare("SELECT COUNT(*) AS n FROM session_message").get()).toEqual({ n: 1 });
    } finally {
      database.close();
    }

    const elsewhere = harness({ store: real, workspaceId: "another-workspace" });
    elsewhere.service.declare(RUN, RESUME);
    const refusedRoot = join(root, "refused-run");
    mkdirSync(join(refusedRoot, "state"), { recursive: true });
    expect(seedContinuation(elsewhere.context, location(refusedRoot))).toBeUndefined();
    expect(elsewhere.outcomes).toEqual([{ kind: "fresh", reason: "workspace-changed" }]);
    expect(lines(elsewhere)).toMatchObject([{ outcome: "refused", reason: "workspace-changed" }]);
  });
});

const USED: RetainedMemoryUse = { memoryId: "mem-1", bodySha256: "a".repeat(64) };
const WORKSPACE_SCOPE: MemoryScope = { kind: "workspace", workspaceId: "workspace-1" as never };

interface MemoryFake {
  readonly memory: SessionMemoryContinuity;
  readonly asked: { memories: readonly RetainedMemoryUse[]; scopes: readonly MemoryScope[] }[];
  readonly inherited: {
    runId: string;
    provenance: RetainedMemoryProvenance;
    certainty: "certain" | "possible" | undefined;
  }[];
}

function memoryFake(
  holds: boolean,
  provenance: RetainedMemoryProvenance = { memories: [], complete: true },
): MemoryFake {
  const asked: MemoryFake["asked"] = [];
  const inherited: MemoryFake["inherited"] = [];
  return {
    asked,
    inherited,
    memory: {
      heldByLiveRun: (): undefined => undefined,
      provenanceOf: () => provenance,
      inherit: (runId, _scopes, held, certainty): void => {
        inherited.push({ runId, provenance: held, certainty });
      },
      holds: (memories, scopes): boolean => {
        asked.push({ memories, scopes });
        return holds;
      },
    },
  };
}

/** A resume whose retained copy holds the given memory text, seeded into a real run root. */
/** `memoryResume` for a seeding that throws: the harness and run root are assigned first. */
function memoryResumeHarness(
  provenance: RetainedMemoryProvenance | undefined,
  fake: MemoryFake | undefined,
  scopes: readonly MemoryScope[],
  intent: ContinuityIntent,
): { h: Harness; runRoot: string } {
  const h = harness({
    results: {
      checkout: {
        ok: true,
        sessionId: SESSION,
        databaseBytes: 2048,
        messageCount: 9,
        ageMs: 4000,
        ...(provenance === undefined ? {} : { memoryProvenance: provenance }),
      },
    },
  });
  if (fake !== undefined) h.service.useMemory(fake.memory);
  h.service.declare(RUN, intent);
  const runRoot = tempRoot();
  mkdirSync(join(runRoot, "state"), { recursive: true });
  realisticDatabase(join(runRoot, "state", "opencode.db"));
  blockedSeedings.push({ h, runRoot });
  seedContinuation({ ...h.context, memoryScopes: scopes }, location(runRoot));
  return { h, runRoot };
}

const blockedSeedings: { h: Harness; runRoot: string }[] = [];

function memoryResume(
  provenance: RetainedMemoryProvenance | undefined,
  fake: MemoryFake | undefined,
  scopes: readonly MemoryScope[],
  intent: ContinuityIntent = RESUME,
): { h: Harness; runRoot: string; result: ReturnType<typeof seedContinuation> } {
  const h = harness({
    results: {
      checkout: {
        ok: true,
        sessionId: SESSION,
        databaseBytes: 2048,
        messageCount: 9,
        ageMs: 4000,
        ...(provenance === undefined ? {} : { memoryProvenance: provenance }),
      },
    },
  });
  if (fake !== undefined) h.service.useMemory(fake.memory);
  h.service.declare(RUN, intent);
  const runRoot = tempRoot();
  mkdirSync(join(runRoot, "state"), { recursive: true });
  realisticDatabase(join(runRoot, "state", "opencode.db"));
  const result = seedContinuation({ ...h.context, memoryScopes: scopes }, location(runRoot));
  return { h, runRoot, result };
}

function retainRealMemoryDatabase(
  provenance: RetainedMemoryProvenance,
  protectPrivatePath?: (path: string) => void,
): {
  readonly store: RetainedSessionStore;
  readonly storeRoot: string;
  readonly destination: string;
} {
  const root = tempRoot();
  const storeRoot = join(root, "retained");
  const store = createRetainedSessionStore({ root: storeRoot, protectPrivatePath });
  const retaining = harness({ store });
  retaining.service.useMemory(memoryFake(true, provenance).memory);
  const settled = join(root, "settled");
  const destination = join(root, "continuing");
  mkdirSync(join(settled, "state"), { recursive: true });
  mkdirSync(join(destination, "state"), { recursive: true });
  realisticDatabase(runtimeDatabasePath(settled));
  retainSettledRun(retaining.context, { ...location(settled), sessionId: SESSION }, "succeeded");
  expect(store.listTaskIds()).toEqual([TASK]);
  return { store, storeRoot, destination };
}

describe("continuing a retained session only while its memory text still holds", () => {
  const holding = { memories: [USED], complete: true };

  it.each([
    ["resume", RESUME],
    ["fork", { kind: "fork", sourceTaskId: TASK, boundary: { kind: "end" } }],
    ["scheduled wake", { kind: "resume", taskId: TASK, scheduled: true }],
  ] as const)(
    "refuses withdrawn Memory before copying a real retained database for %s",
    (_kind, intent) => {
      const protectPrivatePath = vi.fn<(path: string) => void>();
      const { store, destination } = retainRealMemoryDatabase(holding, protectPrivatePath);
      protectPrivatePath.mockClear();

      const continuing = harness({ store });
      const memory = memoryFake(false);
      continuing.service.useMemory(memory.memory);
      continuing.service.declare(RUN, intent);
      const seed = (): RunContinuation | undefined =>
        seedContinuation(
          { ...continuing.context, memoryScopes: [WORKSPACE_SCOPE] },
          location(destination),
        );
      if (intent.kind === "resume" && "scheduled" in intent) {
        expect(seed).toThrow(ScheduledWakeBlockedError);
      } else {
        expect(seed()).toBeUndefined();
      }

      expect(memory.asked).toEqual([{ memories: [USED], scopes: [WORKSPACE_SCOPE] }]);
      expect(protectPrivatePath).not.toHaveBeenCalledWith(runtimeDatabasePath(destination));
      expect(existsSync(runtimeDatabasePath(destination))).toBe(false);
      expect(store.listTaskIds()).toEqual([TASK]);
      expect(continuing.outcomes).toEqual([
        {
          kind: intent.kind === "resume" && "scheduled" in intent ? "blocked" : "fresh",
          reason: "memory-withdrawn",
        },
      ]);
    },
  );

  it("reports a missing retained database before checking Memory eligibility", () => {
    const { store, storeRoot, destination } = retainRealMemoryDatabase(holding);
    rmSync(join(storeRoot, retainedSessionKey(TASK), "opencode.db"));
    const continuing = harness({ store });
    const memory = memoryFake(false);
    continuing.service.useMemory(memory.memory);
    continuing.service.declare(RUN, RESUME);

    expect(
      seedContinuation(
        { ...continuing.context, memoryScopes: [WORKSPACE_SCOPE] },
        location(destination),
      ),
    ).toBeUndefined();
    expect(memory.asked).toEqual([]);
    expect(continuing.outcomes).toEqual([{ kind: "fresh", reason: "integrity-failed" }]);
    expect(store.listTaskIds()).toEqual([]);
  });

  it("removes the verified copy if Memory eligibility changes during checkout", () => {
    const protectPrivatePath = vi.fn<(path: string) => void>();
    const { store, destination } = retainRealMemoryDatabase(holding, protectPrivatePath);
    const memory = memoryFake(true);
    const holds = vi
      .fn<SessionMemoryContinuity["holds"]>()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    const continuing = harness({ store });
    continuing.service.useMemory({ ...memory.memory, holds });
    continuing.service.declare(RUN, RESUME);

    expect(
      seedContinuation(
        { ...continuing.context, memoryScopes: [WORKSPACE_SCOPE] },
        location(destination),
      ),
    ).toBeUndefined();
    expect(holds).toHaveBeenCalledTimes(2);
    expect(protectPrivatePath).toHaveBeenCalledWith(runtimeDatabasePath(destination));
    expect(existsSync(runtimeDatabasePath(destination))).toBe(false);
    expect(memory.inherited).toEqual([]);
    expect(continuing.outcomes).toEqual([{ kind: "fresh", reason: "memory-withdrawn" }]);
    expect(store.listTaskIds()).toEqual([TASK]);
  });

  it.each([
    ["resume", RESUME, "certain"],
    ["fork", { kind: "fork", sourceTaskId: "source-task", boundary: { kind: "end" } }, "possible"],
  ] as const)(
    "a %s continues while every memory the session holds still reads unchanged in this run's scopes",
    (_case, intent, certainty) => {
      const fake = memoryFake(true);
      const { h, runRoot, result } = memoryResume(holding, fake, [WORKSPACE_SCOPE], intent);

      expect(result).toMatchObject({ sessionId: SESSION });
      expect(fake.asked).toEqual([{ memories: [USED], scopes: [WORKSPACE_SCOPE] }]);
      // The continued session holds that text from the run's start: Memory names it as the run's own.
      // A fork may cut the source before a memory was read, so it holds that text only possibly.
      expect(fake.inherited).toEqual([{ runId: location().runId, provenance: holding, certainty }]);
      expect(existsSync(join(runRoot, "state", "opencode.db"))).toBe(true);
      expect(lines(h)).toEqual([]);
    },
  );

  it("continues a session that never held memory text, even with Memory off for this run", () => {
    const fake = memoryFake(false);
    const { result } = memoryResume({ memories: [], complete: true }, fake, []);

    expect(result).toMatchObject({ sessionId: SESSION });
    expect(fake.asked).toEqual([]);
  });

  it.each([
    ["a forgotten or changed memory", memoryFake(false), [WORKSPACE_SCOPE]],
    ["Memory switched off for this run", memoryFake(true), []],
    ["a server without a memory vault", undefined, [WORKSPACE_SCOPE]],
  ] as const)("starts fresh after %s and says so", (_case, fake, scopes) => {
    const { h, runRoot, result } = memoryResume(holding, fake, scopes);

    expect(result).toBeUndefined();
    expect(existsSync(join(runRoot, "state", "opencode.db"))).toBe(false);
    expect(fake?.inherited ?? []).toEqual([]);
    expect(h.outcomes).toEqual([{ kind: "fresh", reason: "memory-withdrawn" }]);
    expect(lines(h)).toMatchObject([
      { action: "resume", outcome: "fresh", reason: "memory-withdrawn" },
    ]);
    expect(JSON.stringify(h.log.events)).not.toContain(USED.memoryId);
  });

  it.each([
    ["an entry retained before provenance existed", undefined],
    ["an entry whose provenance is incomplete", { memories: [USED], complete: false }],
  ] as const)("starts fresh for %s, since its memory text cannot be named", (_case, provenance) => {
    const fake = memoryFake(true);
    const { h, runRoot, result } = memoryResume(provenance, fake, [WORKSPACE_SCOPE]);

    expect(result).toBeUndefined();
    expect(existsSync(join(runRoot, "state", "opencode.db"))).toBe(false);
    expect(fake.asked).toEqual([]);
    expect(h.outcomes).toEqual([{ kind: "fresh", reason: "memory-provenance-unknown" }]);
  });

  // #4698 review: a wake posts no prompt and needs the session's schedules, so it never starts fresh.
  it("blocks a scheduled wake whose session holds memory it may not have, and keeps the entry", () => {
    const fake = memoryFake(true);
    const wake: ContinuityIntent = { kind: "resume", taskId: TASK, scheduled: true };
    expect(() => memoryResumeHarness(holding, fake, [], wake)).toThrow(ScheduledWakeBlockedError);
    const seeded = blockedSeedings.at(-1);
    if (seeded === undefined) throw new Error("expected the seeding");
    const { h, runRoot } = seeded;

    expect(existsSync(join(runRoot, "state", "opencode.db"))).toBe(false);
    expect(fake.inherited).toEqual([]);
    expect(h.outcomes).toEqual([{ kind: "blocked", reason: "memory-withdrawn" }]);
    expect(lines(h)).toMatchObject([
      { action: "resume", outcome: "blocked", reason: "memory-withdrawn", level: "warn" },
    ]);
    expect(h.calls.removed).toEqual([]);

    // Should the run ever settle, its retention leaves the task's entry and schedules as they were.
    retainSettledRun(
      h.context,
      { runId: RUN, runRoot, workspaceRoot: WORKSPACE, sessionId: undefined },
      "failed",
    );
    expect(h.calls.removed).toEqual([]);
    expect(h.calls.retains).toEqual([]);
    expect(lines(h).at(-1)).toMatchObject({ outcome: "skipped", reason: "wake-blocked" });
  });

  it("blocks a scheduled wake for a refused entry too, and resumes one that may continue", () => {
    const refused = harness({
      results: { checkout: { ok: false, reason: "version-changed", removed: false } },
    });
    refused.service.declare(RUN, { kind: "resume", taskId: TASK, scheduled: true });
    expect(() => seedContinuation(refused.context, location())).toThrow(ScheduledWakeBlockedError);
    expect(refused.outcomes).toEqual([{ kind: "blocked", reason: "version-changed" }]);

    const { result } = memoryResume({ memories: [], complete: true }, memoryFake(false), [], {
      kind: "resume",
      taskId: TASK,
      scheduled: true,
    });
    expect(result).toMatchObject({ sessionId: SESSION });
  });

  // #4698 review: a locked database or a full disk may pass, so a wake whose copy failed is a
  // missed start (the schedule's backoff decides), never a fresh run and never a session the person
  // has to look at. The entry stays either way.
  it("blocks a scheduled wake whose copy failed as a failed start, and keeps the entry", () => {
    const h = harness({ results: { checkout: new Error("SQLITE_BUSY: database is locked") } });
    h.service.declare(RUN, { kind: "resume", taskId: TASK, scheduled: true });

    expect(() => seedContinuation(h.context, location())).toThrow(ScheduledWakeBlockedError);

    expect(h.outcomes).toEqual([{ kind: "blocked", reason: "copy-failed" }]);
    expect(lines(h)).toMatchObject([
      { action: "resume", outcome: "failed", reason: "copy-failed", level: "warn" },
    ]);
    expect(h.calls.removed).toEqual([]);
    expect(blockedWakeMayRetry("copy-failed")).toBe(true);
    for (const reason of ["memory-withdrawn", "version-changed", "integrity-failed"] as const)
      expect(blockedWakeMayRetry(reason)).toBe(false);
  });

  it("retains the memory text Memory names for the run, inherited and received alike", () => {
    const received: RetainedMemoryUse = { memoryId: "mem-2", bodySha256: "b".repeat(64) };
    const h = harness();
    h.service.useMemory(memoryFake(true, { memories: [USED, received], complete: true }).memory);

    retainSettledRun(
      h.context,
      { runId: RUN, runRoot: "/run/root", workspaceRoot: WORKSPACE, sessionId: SESSION },
      "succeeded",
    );

    expect(h.calls.retains[0]?.memoryProvenance).toEqual({
      memories: [USED, received],
      complete: true,
    });
  });

  it("retains an unknown provenance when either side cannot name its memory text", () => {
    const h = harness();
    h.service.useMemory(memoryFake(true, { memories: [], complete: false }).memory);

    retainSettledRun(
      h.context,
      { runId: RUN, runRoot: "/run/root", workspaceRoot: WORKSPACE, sessionId: SESSION },
      "succeeded",
    );

    expect(h.calls.retains[0]?.memoryProvenance).toMatchObject({ complete: false });
  });
});

it.each(["workspace-changed", "version-changed"] as const)(
  "a fork refused for %s leaves the source's valid native history resumable",
  (reason) => {
    const root = tempRoot();
    const store = createRetainedSessionStore({ root: join(root, "retained") });
    const sourceRoot = join(root, "source");
    mkdirSync(join(sourceRoot, "state"), { recursive: true });
    realisticDatabase(join(sourceRoot, "state", "opencode.db"));
    const source = harness({ store });
    retainSettledRun(
      source.context,
      {
        runId: RUN,
        runRoot: sourceRoot,
        workspaceRoot: WORKSPACE,
        sessionId: SESSION,
      },
      "succeeded",
    );
    const fork = harness({ store });
    const changedContext = {
      ...fork.context,
      ...(reason === "workspace-changed"
        ? { workspaceId: "another-workspace" }
        : { runtimeVersion: "2.0.10" }),
    };
    fork.service.declare(RUN, {
      kind: "fork",
      sourceTaskId: TASK,
      boundary: { kind: "end" },
    });
    const destination = join(root, "refused-fork");
    mkdirSync(join(destination, "state"), { recursive: true });
    expect(seedContinuation(changedContext, location(destination))).toBeUndefined();
    expect(fork.outcomes).toEqual([{ kind: "fresh", reason }]);
    const restored = join(root, "source-resumed");
    mkdirSync(join(restored, "state"), { recursive: true });
    const resume = harness({ store });
    resume.service.declare(RUN, { kind: "resume", taskId: TASK });
    expect(seedContinuation(resume.context, location(restored))?.sessionId).toBe(SESSION);
  },
);

/**
 * A database with the runtime's persistence contract (`opencodePersistenceContract.ts`), holding
 * the one idle session `SESSION` in `WORKSPACE`.
 */
function realisticDatabase(path: string): void {
  const database = new DatabaseSync(path);
  try {
    for (const [table, columns] of Object.entries(
      OPENCODE_PERSISTENCE_SCHEMAS[OPENCODE_PINNED_VERSION] ?? {},
    )) {
      database.exec(`CREATE TABLE "${table}" (${columns.map((name) => `"${name}"`).join(", ")})`);
    }
    // The runtime's own kv table is keyed: Keiko's scheduler lease upserts into it (2.2.5 schedules).
    database.exec(
      'DROP TABLE kv; CREATE TABLE kv ("key" TEXT PRIMARY KEY, "value", "time_created", "time_updated")',
    );
    database
      .prepare("INSERT INTO session_v2 (id, directory, version, doorbell) VALUES (?, ?, ?, 0)")
      .run(SESSION, WORKSPACE, OPENCODE_PINNED_VERSION);
    database
      .prepare("INSERT INTO session_message (id, session_id, data) VALUES ('msg_1', ?, 'x')")
      .run(SESSION);
  } finally {
    database.close();
  }
}

type SessionRecord = Readonly<Record<string, unknown>>;

interface FakeClient {
  readonly client: ContinuationClient;
  readonly calls: string[];
}

function session(id: string, overrides: SessionRecord = {}): SessionRecord {
  return { id, location: { directory: WORKSPACE }, ...overrides };
}

function message(id: string, type: string, text?: string): SessionRecord {
  return { id, type, ...(text === undefined ? {} : { text }) };
}

function fakeClient(
  options: {
    sessions?: (calls: string[]) => readonly SessionRecord[];
    messages?: Readonly<Record<string, readonly SessionRecord[] | Error>>;
    fork?: (source: string, before: string | undefined) => unknown;
    removeFails?: boolean;
    switchFails?: boolean;
    moveFails?: boolean;
  } = {},
): FakeClient {
  const calls: string[] = [];
  const client: ContinuationClient = {
    sessions: () => {
      calls.push("sessions");
      return Promise.resolve(options.sessions?.(calls) ?? [session(SESSION)]);
    },
    messages: (sessionId) => {
      calls.push(`messages:${sessionId}`);
      const found = options.messages?.[sessionId] ?? [];
      return found instanceof Error ? Promise.reject(found) : Promise.resolve(found);
    },
    forkSession: (source, before) => {
      calls.push(`fork:${source}:${before ?? "end"}`);
      const result = options.fork?.(source, before) ?? {
        id: "ses_fork_1",
        directory: WORKSPACE,
        sourceSessionId: source,
        boundary:
          before === undefined
            ? { type: "through", messageId: "msg_last" }
            : { type: "before", messageId: before },
      };
      return Promise.resolve(result as Awaited<ReturnType<ContinuationClient["forkSession"]>>);
    },
    moveSession: (sessionId, directory) => {
      calls.push(`move:${sessionId}:${directory}`);
      return options.moveFails === true ? Promise.reject(new Error("move")) : Promise.resolve();
    },
    removeSession: (sessionId) => {
      calls.push(`remove:${sessionId}`);
      return options.removeFails === true ? Promise.reject(new Error("remove")) : Promise.resolve();
    },
    switchAgent: (sessionId, agent) => {
      calls.push(`agent:${sessionId}:${agent}`);
      return options.switchFails === true ? Promise.reject(new Error("agent")) : Promise.resolve();
    },
    createSession: () => Promise.reject(new Error("not used")),
  };
  return { client, calls };
}

function continuation(intent: RunContinuation["intent"]): RunContinuation {
  return {
    intent,
    taskId: TASK,
    sessionId: SESSION,
    databaseBytes: 1,
    messageCount: 1,
    ageMs: 0,
  };
}

describe.each(["resume", "fork"] as const)("%s complete history read", (kind) => {
  function bind(
    fetch: typeof globalThis.fetch,
    signal?: AbortSignal,
  ): ReturnType<typeof bindContinuedSession> {
    const client = createOpenCodeV2HttpClient({
      endpoint: "http://127.0.0.1:1984/",
      password: "test-only",
      fetch,
    });
    const intent: ContinuityIntent =
      kind === "resume"
        ? RESUME
        : { kind, sourceTaskId: TASK, boundary: { kind: "turn", ordinal: 0, userTurnCount: 1 } };
    return bindContinuedSession(
      { ...fakeClient().client, messages: (id, abort) => client.messages(id, abort) },
      continuation(intent),
      WORKSPACE,
      signal,
    );
  }

  it.each([
    { label: "transport", failure: new TypeError("fetch failed") },
    { label: "non-Error", failure: { message: "opencode-v2-history-oversized" } },
    { label: "unrelated size", failure: new Error("opencode-v2-text-oversized") },
  ])("propagates the original $label rejection without retry", async ({ failure }) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(failure);
    await expect(bind(fetch)).rejects.toBe(failure);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves cancellation during the message request", async () => {
    const stop = new AbortController();
    const reason = new DOMException("cancelled", "AbortError");
    const read = bind((_input, init) => {
      stop.abort(reason);
      init?.signal?.throwIfAborted();
      return Promise.resolve(Response.json({ data: [] }));
    }, stop.signal);
    await expect(read).rejects.toBe(reason);
  });

  it("propagates the V2 client's malformed message envelope error", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ data: {} }));
    await expect(bind(fetch)).rejects.toThrow("opencode-v2-envelope-invalid");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a response over the V2 byte limit and keeps the cause", async () => {
    const response = Response.json(
      { data: [] },
      { headers: { "content-length": String(OPENCODE_HISTORY_RESPONSE_MAX_BYTES + 1) } },
    );
    await expect(bind(() => Promise.resolve(response))).resolves.toMatchObject({
      ok: false,
      reason: "history-oversized",
      error: new Error("opencode-v2-response-oversized"),
    });
  });

  it("refuses history over the complete V2 read bound and keeps the cause", async () => {
    const read = bind((input) => {
      const { searchParams } = new URL(new Request(input).url);
      const start = Number(searchParams.get("cursor"));
      const length = Number(searchParams.get("limit"));
      const data = Array.from({ length }, (_, i) => message(`msg_${String(start + i)}`, "user"));
      return Promise.resolve(Response.json({ data, cursor: { next: String(start + length) } }));
    });
    await expect(read).resolves.toMatchObject({
      ok: false,
      reason: "history-oversized",
      error: new Error("opencode-v2-history-oversized"),
    });
  });
});

describe("binding a run to the retained session it resumes", () => {
  it("resumes the one retained session in the run's workspace and reads what it already holds", async () => {
    const fake = fakeClient({
      messages: { [SESSION]: [message("msg_a", "user", "one"), message("msg_b", "assistant")] },
    });

    const bound = await bindContinuedSession(
      fake.client,
      continuation(RESUME),
      WORKSPACE,
      undefined,
    );

    expect(bound).toEqual({
      ok: true,
      sessionId: SESSION,
      baselineIds: new Set(["msg_a", "msg_b"]),
    });
    expect(fake.calls).toEqual(["sessions", `messages:${SESSION}`]);
  });

  it.each([
    ["two sessions", (): readonly SessionRecord[] => [session(SESSION), session("ses_other")]],
    ["no session", (): readonly SessionRecord[] => []],
    ["another session", (): readonly SessionRecord[] => [session("ses_other")]],
    [
      "another workspace directory",
      (): readonly SessionRecord[] => [session(SESSION, { location: { directory: "/else" } })],
    ],
    ["no location", (): readonly SessionRecord[] => [{ id: SESSION }]],
    // #4546: a session that is not the run's own root and not under it.
    [
      "a session whose parent is not listed",
      (): readonly SessionRecord[] => [
        session(SESSION),
        session("ses_orphan", { parentID: "ses_gone" }),
      ],
    ],
    [
      "the run's session listed twice",
      (): readonly SessionRecord[] => [
        session(SESSION),
        session(SESSION, { parentID: "ses_child" }),
        session("ses_child", { parentID: SESSION }),
      ],
    ],
    [
      "two sessions that are each other's parent",
      (): readonly SessionRecord[] => [
        session(SESSION),
        session("ses_a", { parentID: "ses_b" }),
        session("ses_b", { parentID: "ses_a" }),
      ],
    ],
    [
      "the run's session listed as another session's child",
      (): readonly SessionRecord[] => [
        session("ses_root"),
        session(SESSION, { parentID: "ses_root" }),
      ],
    ],
    [
      "a descendant deeper than the session tree's bound",
      (): readonly SessionRecord[] => [
        session(SESSION),
        ...Array.from({ length: NATIVE_SESSION_ANCESTRY_MAX_DEPTH + 1 }, (_unused, index) =>
          session(`ses_depth_${String(index)}`, {
            parentID: index === 0 ? SESSION : `ses_depth_${String(index - 1)}`,
          }),
        ),
      ],
    ],
  ])("refuses %s as a session mismatch", async (_name, sessions) => {
    const fake = fakeClient({ sessions });

    const bound = await bindContinuedSession(
      fake.client,
      continuation(RESUME),
      WORKSPACE,
      undefined,
    );

    expect(bound).toMatchObject({ ok: false, reason: "session-mismatch" });
    expect(fake.calls).toEqual(["sessions"]);
  });

  // #4546: the subagent sessions a turn spawned stay under the run's session in the database.
  it("binds the run's session when the runtime also lists the subagent sessions under it", async () => {
    const fake = fakeClient({
      sessions: () => [
        session(SESSION),
        session("ses_child", { parentID: SESSION }),
        session("ses_grandchild", { parentID: "ses_child" }),
      ],
    });

    expect(
      await bindContinuedSession(fake.client, continuation(RESUME), WORKSPACE, undefined),
    ).toMatchObject({ ok: true, sessionId: SESSION });
  });

  it("refuses a history the client will not read", async () => {
    const fake = fakeClient({
      messages: { [SESSION]: new Error("opencode-v2-history-oversized") },
    });

    expect(
      await bindContinuedSession(fake.client, continuation(RESUME), WORKSPACE, undefined),
    ).toMatchObject({ ok: false, reason: "history-oversized" });
  });

  it("propagates a runtime that cannot be asked instead of calling it a mismatch", async () => {
    const fake = fakeClient({
      sessions: () => {
        throw new Error("socket hang up");
      },
    });

    await expect(
      bindContinuedSession(fake.client, continuation(RESUME), WORKSPACE, undefined),
    ).rejects.toThrow("socket hang up");
  });

  it("starts under the default agent: a session left under plan is switched back, one under build is not", async () => {
    const plan = fakeClient({ sessions: () => [session(SESSION, { agent: "plan" })] });
    const build = fakeClient({ sessions: () => [session(SESSION, { agent: "build" })] });
    const none = fakeClient();

    for (const fake of [plan, build, none]) {
      expect(
        await bindContinuedSession(fake.client, continuation(RESUME), WORKSPACE, undefined),
      ).toMatchObject({ ok: true });
    }

    expect(plan.calls).toContain(`agent:${SESSION}:build`);
    expect(build.calls.some((call) => call.startsWith("agent:"))).toBe(false);
    expect(none.calls.some((call) => call.startsWith("agent:"))).toBe(false);
  });

  it("refuses the run when the agent cannot be reset", async () => {
    const fake = fakeClient({
      sessions: () => [session(SESSION, { agent: "plan" })],
      switchFails: true,
    });

    expect(
      await bindContinuedSession(fake.client, continuation(RESUME), WORKSPACE, undefined),
    ).toMatchObject({ ok: false, reason: "agent-reset-failed" });
  });
});

describe("binding a run to a fork of the retained session", () => {
  const FORK = (boundary: ContinuityIntent & { kind: "fork" }): RunContinuation =>
    continuation(boundary);
  const END: ContinuityIntent & { kind: "fork" } = {
    kind: "fork",
    sourceTaskId: TASK,
    boundary: { kind: "end" },
  };

  function turns(): readonly SessionRecord[] {
    return [
      message("msg_h", "user", OPENCODE_RUNTIME_READINESS_PROMPT),
      message("msg_h_a", "assistant"),
      message("msg_1", "user", "first"),
      message("msg_1_a", "assistant"),
      message("msg_2", "user", "second"),
      message("msg_2_a", "assistant"),
      message("msg_3", "user", "third"),
    ];
  }

  it("forks through the end, removes the source and answers with the fork alone", async () => {
    let removed = false;
    const fake = fakeClient({
      sessions: (calls) => {
        removed = calls.includes(`remove:${SESSION}`);
        return removed ? [session("ses_fork_1")] : [session(SESSION)];
      },
      messages: { ses_fork_1: [message("msg_f1", "user"), message("msg_f2", "assistant")] },
    });

    const bound = await bindContinuedSession(fake.client, FORK(END), WORKSPACE, undefined);

    expect(bound).toEqual({
      ok: true,
      sessionId: "ses_fork_1",
      baselineIds: new Set(["msg_f1", "msg_f2"]),
    });
    expect(fake.calls).toEqual([
      "sessions",
      `fork:${SESSION}:end`,
      `remove:${SESSION}`,
      "sessions",
      "messages:ses_fork_1",
    ]);
  });

  // #3903 AC4, #3902 AC3: the runtime itself moves a session retained at the fork source.
  it("moves a session retained at its source into the run's workspace before it forks", async () => {
    const SOURCE_DIR = "/work/source";
    const fake = fakeClient({
      sessions: (calls) => {
        if (calls.includes(`remove:${SESSION}`)) return [session("ses_fork_1")];
        const moved = calls.includes(`move:${SESSION}:${WORKSPACE}`);
        return [session(SESSION, { location: { directory: moved ? WORKSPACE : SOURCE_DIR } })];
      },
      messages: { ses_fork_1: [message("msg_f1", "user")] },
    });

    const bound = await bindContinuedSession(
      fake.client,
      { ...FORK(END), sourceDirectory: SOURCE_DIR },
      WORKSPACE,
      undefined,
    );

    expect(bound).toMatchObject({ ok: true, sessionId: "ses_fork_1" });
    expect(fake.calls).toEqual([
      "sessions",
      `move:${SESSION}:${WORKSPACE}`,
      "sessions",
      `fork:${SESSION}:end`,
      `remove:${SESSION}`,
      "sessions",
      "messages:ses_fork_1",
    ]);
  });

  it("refuses a move the runtime refuses, and a session the move left elsewhere", async () => {
    const SOURCE_DIR = "/work/source";
    const atSource = (): readonly SessionRecord[] => [
      session(SESSION, { location: { directory: SOURCE_DIR } }),
    ];
    const refused = fakeClient({ sessions: atSource, moveFails: true });
    expect(
      await bindContinuedSession(
        refused.client,
        { ...FORK(END), sourceDirectory: SOURCE_DIR },
        WORKSPACE,
        undefined,
      ),
    ).toMatchObject({ ok: false, reason: "move-failed" });
    const stayed = fakeClient({ sessions: atSource });
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const pending = bindContinuedSession(
        stayed.client,
        { ...FORK(END), sourceDirectory: SOURCE_DIR },
        WORKSPACE,
        undefined,
      );
      await vi.advanceTimersByTimeAsync(SESSION_MOVE_ARRIVAL_TIMEOUT_MS + 1_000);
      expect(await pending).toMatchObject({ ok: false, reason: "session-mismatch" });
    } finally {
      vi.useRealTimers();
    }
    expect(stayed.calls.some((call) => call.startsWith("fork:"))).toBe(false);
    // A session that is already where the run is, but was declared at its source, is refused too.
    const elsewhere = fakeClient();
    expect(
      await bindContinuedSession(
        elsewhere.client,
        { ...FORK(END), sourceDirectory: SOURCE_DIR },
        WORKSPACE,
        undefined,
      ),
    ).toMatchObject({ ok: false, reason: "session-mismatch" });
    expect(elsewhere.calls).toEqual(["sessions"]);
  });

  // #4068: the pinned runtime answers session.move before the session has arrived. On a Windows host
  // a first move into a new root reached it about 230 ms after the answer, so an immediate read lost
  // the race and refused a move that was about to succeed.
  describe("a move the runtime answered before the session arrived", () => {
    const SOURCE_DIR = "/work/source";
    const at = (directory: string): readonly SessionRecord[] => [
      session(SESSION, { location: { directory } }),
    ];
    const moved = (calls: readonly string[]): boolean =>
      calls.includes(`move:${SESSION}:${WORKSPACE}`);
    /** Still at its source for the first reads after the move, then wherever `arrival` says. */
    const arriving = (
      readsAtSource: number,
      arrival: () => readonly SessionRecord[],
    ): { sessions: (calls: string[]) => readonly SessionRecord[] } => {
      let reads = 0;
      return {
        sessions: (calls): readonly SessionRecord[] => {
          if (calls.includes(`remove:${SESSION}`)) return [session("ses_fork_1")];
          if (!moved(calls)) return at(SOURCE_DIR);
          reads += 1;
          return reads > readsAtSource ? arrival() : at(SOURCE_DIR);
        },
      };
    };

    it("waits for it, and forks only once it has arrived", async () => {
      const fake = fakeClient({
        ...arriving(2, () => at(WORKSPACE)),
        messages: { ses_fork_1: [message("msg_f1", "user")] },
      });

      const bound = await bindContinuedSession(
        fake.client,
        { ...FORK(END), sourceDirectory: SOURCE_DIR },
        WORKSPACE,
        undefined,
      );

      expect(bound).toMatchObject({ ok: true, sessionId: "ses_fork_1" });
      expect(fake.calls).toEqual([
        "sessions",
        `move:${SESSION}:${WORKSPACE}`,
        "sessions",
        "sessions",
        "sessions",
        `fork:${SESSION}:end`,
        `remove:${SESSION}`,
        "sessions",
        "messages:ses_fork_1",
      ]);
    });

    it("refuses at once a session that turns up anywhere else", async () => {
      const fake = fakeClient(arriving(1, () => at("/work/third")));

      expect(
        await bindContinuedSession(
          fake.client,
          { ...FORK(END), sourceDirectory: SOURCE_DIR },
          WORKSPACE,
          undefined,
        ),
      ).toMatchObject({ ok: false, reason: "session-mismatch" });
      expect(fake.calls).toEqual([
        "sessions",
        `move:${SESSION}:${WORKSPACE}`,
        "sessions",
        "sessions",
      ]);
    });

    it("refuses at once when another session appears while it waits", async () => {
      const fake = fakeClient(arriving(1, () => [session(SESSION), session("ses_other")]));

      expect(
        await bindContinuedSession(
          fake.client,
          { ...FORK(END), sourceDirectory: SOURCE_DIR },
          WORKSPACE,
          undefined,
        ),
      ).toMatchObject({ ok: false, reason: "session-mismatch" });
      expect(fake.calls.filter((call) => call === "sessions")).toHaveLength(3);
    });

    it("stops waiting when the run is cancelled, which is no refusal", async () => {
      const cancel = new AbortController();
      const fake = fakeClient({
        sessions: (calls) => {
          if (!moved(calls)) return at(SOURCE_DIR);
          cancel.abort(new Error("run-cancelled"));
          return at(SOURCE_DIR);
        },
      });

      await expect(
        bindContinuedSession(
          fake.client,
          { ...FORK(END), sourceDirectory: SOURCE_DIR },
          WORKSPACE,
          cancel.signal,
        ),
      ).rejects.toThrow("run-cancelled");
      expect(fake.calls.filter((call) => call === "sessions")).toHaveLength(2);
    });
  });

  it("forks just before the user turn the boundary names, the runtime's handshake not counting", async () => {
    const fake = fakeClient({
      sessions: (calls) =>
        calls.includes(`remove:${SESSION}`) ? [session("ses_fork_1")] : [session(SESSION)],
      messages: { [SESSION]: turns() },
    });

    const bound = await bindContinuedSession(
      fake.client,
      FORK({
        kind: "fork",
        sourceTaskId: TASK,
        boundary: { kind: "turn", ordinal: 1, userTurnCount: 3 },
      }),
      WORKSPACE,
      undefined,
    );

    expect(bound).toMatchObject({ ok: true, sessionId: "ses_fork_1" });
    expect(fake.calls).toContain(`fork:${SESSION}:msg_2`);
  });

  it.each([1, 2])(
    "counts a scheduled prompt but only forks at an operator boundary (%i)",
    async (ordinal) => {
      const rows = turns().map((row) =>
        row.id === "msg_2"
          ? {
              ...row,
              type: "synthetic",
              metadata: { source: "automation", automation: { id: "aut_1" } },
            }
          : row,
      );
      const fake = fakeClient({
        sessions: (calls) =>
          calls.includes(`remove:${SESSION}`) ? [session("ses_fork_1")] : [session(SESSION)],
        messages: { [SESSION]: rows },
      });
      const bound = await bindContinuedSession(
        fake.client,
        FORK({
          kind: "fork",
          sourceTaskId: TASK,
          boundary: { kind: "turn", ordinal, userTurnCount: 3 },
        }),
        WORKSPACE,
        undefined,
      );
      if (ordinal === 1) {
        expect(bound).toMatchObject({ ok: false, reason: "fork-boundary-unresolved" });
        expect(fake.calls.some((call) => call.startsWith("fork:"))).toBe(false);
      } else {
        expect(bound).toMatchObject({ ok: true, sessionId: "ses_fork_1" });
        expect(fake.calls).toContain(`fork:${SESSION}:msg_3`);
      }
    },
  );

  it.each([
    ["more user turns than the runtime has", { ordinal: 1, userTurnCount: 4 }],
    ["fewer user turns than the runtime has", { ordinal: 1, userTurnCount: 2 }],
    ["a turn past the last one", { ordinal: 3, userTurnCount: 3 }],
  ])("does not guess a boundary when Coding History holds %s", async (_name, boundary) => {
    const fake = fakeClient({ messages: { [SESSION]: turns() } });

    const bound = await bindContinuedSession(
      fake.client,
      FORK({ kind: "fork", sourceTaskId: TASK, boundary: { kind: "turn", ...boundary } }),
      WORKSPACE,
      undefined,
    );

    expect(bound).toMatchObject({ ok: false, reason: "fork-boundary-unresolved" });
    expect(fake.calls.some((call) => call.startsWith("fork:"))).toBe(false);
    expect(fake.calls.some((call) => call.startsWith("remove:"))).toBe(false);
  });

  it.each([
    ["a fork of another session", { sourceSessionId: "ses_other" }],
    ["a fork in another directory", { directory: "/else" }],
    ["a boundary of the wrong kind", { boundary: { type: "before", messageId: "msg_x" } }],
  ])("refuses %s and leaves the source in place", async (_name, receipt) => {
    const fake = fakeClient({
      fork: (source) => ({
        id: "ses_fork_1",
        directory: WORKSPACE,
        sourceSessionId: source,
        boundary: { type: "through", messageId: "msg_last" },
        ...receipt,
      }),
    });

    expect(await bindContinuedSession(fake.client, FORK(END), WORKSPACE, undefined)).toMatchObject({
      ok: false,
      reason: "fork-failed",
    });
    expect(fake.calls.some((call) => call.startsWith("remove:"))).toBe(false);
  });

  it("refuses a fork whose source cannot be removed, and one the runtime refuses to make", async () => {
    const removal = fakeClient({ removeFails: true });
    expect(
      await bindContinuedSession(removal.client, FORK(END), WORKSPACE, undefined),
    ).toMatchObject({
      ok: false,
      reason: "fork-failed",
    });

    const refused = fakeClient({
      fork: () => {
        throw new Error("opencode-v2-response-invalid");
      },
    });
    expect(
      await bindContinuedSession(refused.client, FORK(END), WORKSPACE, undefined),
    ).toMatchObject({
      ok: false,
      reason: "fork-failed",
    });
  });

  it("refuses a database that still holds more than the fork once the source is gone", async () => {
    const fake = fakeClient({ sessions: () => [session("ses_fork_1"), session("ses_extra")] });
    // The first read sees the source only; afterwards two sessions remain.
    let reads = 0;
    const sessions = fake.client.sessions.bind(fake.client);
    fake.client.sessions = (signal): ReturnType<ContinuationClient["sessions"]> => {
      reads += 1;
      return reads === 1 ? Promise.resolve([session(SESSION)]) : sessions(signal);
    };

    expect(await bindContinuedSession(fake.client, FORK(END), WORKSPACE, undefined)).toMatchObject({
      ok: false,
      reason: "session-mismatch",
    });
  });
});

describe("keeping the earlier runs' messages out of a continued session's history", () => {
  const messages = [{ id: "msg_a" }, { id: "msg_b" }, { id: "msg_c" }, { text: "no id" }];

  it("removes the baseline and keeps everything else in order", () => {
    expect(withoutBaseline(messages, new Set(["msg_a", "msg_b"]))).toEqual([
      { id: "msg_c" },
      { text: "no id" },
    ]);
  });

  it("returns the messages as they are without a baseline or with an empty one", () => {
    expect(withoutBaseline(messages, undefined)).toBe(messages);
    expect(withoutBaseline(messages, new Set())).toBe(messages);
  });
});

interface ReleasedWakeFixture {
  readonly root: string;
  readonly storeRoot: string;
  readonly h: Harness;
  readonly run: SettledContinuedRun;
  readonly fencedDatabase: string;
  readonly previousDatabase: Buffer;
  readonly protectPath: ReturnType<typeof vi.fn<(path: string) => void>>;
}

function prepareReleasedWake(): ReleasedWakeFixture {
  const root = tempRoot();
  const storeRoot = join(root, "retained");
  const protectPath = vi.fn<(path: string) => void>();
  const store = createRetainedSessionStore({ root: storeRoot, protectPrivatePath: protectPath });
  const retained = harness({ store, taskOfRun: () => TASK });
  const originalRoot = join(root, "original");
  mkdirSync(join(originalRoot, "state"), { recursive: true });
  const originalDatabase = runtimeDatabasePath(originalRoot);
  realisticDatabase(originalDatabase);
  const original = new DatabaseSync(originalDatabase);
  try {
    original
      .prepare(
        "INSERT INTO automation (id, session_id, status, trigger, action, run_count) VALUES ('aut_previous', ?, 'active', ?, ?, 0)",
      )
      .run(
        SESSION,
        JSON.stringify({ type: "at", at: 1 }),
        JSON.stringify({ type: "prompt", prompt: "Check task", to: { session: SESSION } }),
      );
  } finally {
    original.close();
  }
  retainSettledRun(
    retained.context,
    { ...location(originalRoot), runId: "run-before-wake", sessionId: SESSION },
    "succeeded",
  );
  expect(lines(retained)).toMatchObject([{ outcome: "retained" }]);
  const previousDatabase = readFileSync(join(storeRoot, retainedSessionKey(TASK), "opencode.db"));
  const h = harness({ store });
  const runRoot = join(root, "wake");
  mkdirSync(join(runRoot, "state"), { recursive: true });
  const intent: ContinuityIntent = { kind: "resume", taskId: TASK, scheduled: true };
  h.service.declare(RUN, intent);
  const checkout = seedContinuation(h.context, location(runRoot));
  if (checkout?.fenceWakePredecessor === undefined) throw new Error("Missing Wake predecessor");
  const predecessor = checkout.fenceWakePredecessor();
  expect(releaseSchedulerLease(runtimeDatabasePath(runRoot))).toBe("released");
  const [fencedName] = readdirSync(storeRoot);
  if (fencedName === undefined) throw new Error("Missing fenced predecessor");
  return {
    root,
    storeRoot,
    h,
    protectPath,
    previousDatabase,
    fencedDatabase: join(storeRoot, fencedName, "opencode.db"),
    run: {
      ...location(runRoot),
      sessionId: checkout.sessionId,
      continuationIntent: intent,
      scheduledWakeHandoff: { disposition: "released", predecessor },
    },
  };
}

describe.each(["aside", "canonical", "aside-with-invalid-canonical"] as const)(
  "checkout with a %s Wake fence",
  (layout) => {
    function reopenFence(): {
      readonly fixture: ReleasedWakeFixture;
      readonly store: RetainedSessionStore;
      readonly destination: string;
      readonly database: string;
    } {
      const fixture = prepareReleasedWake();
      const canonical = join(fixture.storeRoot, retainedSessionKey(TASK));
      if (layout === "canonical") renameSync(dirname(fixture.fencedDatabase), canonical);
      if (layout === "aside-with-invalid-canonical") mkdirSync(canonical);
      const destination = join(fixture.root, "next-run");
      mkdirSync(join(destination, "state"), { recursive: true });
      const database = join(
        layout === "canonical" ? canonical : dirname(fixture.fencedDatabase),
        "opencode.db",
      );
      return {
        fixture,
        store: createRetainedSessionStore({ root: fixture.storeRoot }),
        destination,
        database,
      };
    }

    it.each([
      { kind: "resume", taskId: TASK },
      { kind: "fork", sourceTaskId: TASK, boundary: { kind: "end" } },
    ] as const satisfies readonly ContinuityIntent[])(
      "reports a dedicated fresh-session notice for an explicit $kind",
      (intent) => {
        const { fixture, store, destination, database } = reopenFence();
        const h = harness({ store });
        h.service.declare(RUN, intent);

        expect(seedContinuation(h.context, location(destination))).toBeUndefined();
        expect(freshSessionNotice(h.service.outcome(RUN))).toBe("wake-predecessor-fenced");
        expect(lines(h)).toMatchObject([
          { action: intent.kind, outcome: "refused", reason: "wake-predecessor-fenced" },
        ]);
        expect(existsSync(runtimeDatabasePath(destination))).toBe(false);
        expect(readFileSync(database)).toEqual(fixture.previousDatabase);
      },
    );

    it("blocks an automatic Wake without replaying or exposing the fenced schedules", () => {
      const { fixture, store, destination, database } = reopenFence();
      const h = harness({ store });
      h.service.declare(RUN, { kind: "resume", taskId: TASK, scheduled: true });

      expect(() => seedContinuation(h.context, location(destination))).toThrow(
        ScheduledWakeBlockedError,
      );
      const outcome = h.service.outcome(RUN);
      expect(outcome).toEqual({ kind: "blocked", reason: "wake-predecessor-fenced" });
      if (outcome?.kind !== "blocked") throw new Error("Expected blocked Wake outcome");
      expect(blockedWakeMayRetry(outcome.reason)).toBe(false);
      expect(lines(h)).toMatchObject([
        { action: "resume", outcome: "blocked", reason: "wake-predecessor-fenced" },
      ]);
      const [event] = h.log.events;
      if (event === undefined) throw new Error("Missing Wake evidence");
      const persisted = formatActivityLogProofLine(event);
      expect(persisted).toContain('"reason":"wake-predecessor-fenced"');
      expect(persisted).not.toContain(fixture.root);
      expect(persisted).not.toContain("Check task");
      expect(store.listTaskIds()).toEqual([]);
      expect(store.readEntry(TASK, () => SESSION)).toBeUndefined();
      expect(existsSync(runtimeDatabasePath(destination))).toBe(false);
      expect(readFileSync(database)).toEqual(fixture.previousDatabase);
    });

    it("keeps the ordinary missing-state outcome for another task", () => {
      const { store, destination } = reopenFence();
      const h = harness({ store });
      h.service.declare(RUN, { kind: "resume", taskId: "another-task" });

      expect(seedContinuation(h.context, location(destination))).toBeUndefined();
      expect(freshSessionNotice(h.service.outcome(RUN))).toBe("previous-session-not-kept");
    });
  },
);

describe("retaining a settled run", () => {
  const run = {
    runId: RUN,
    runRoot: "/run/root",
    workspaceRoot: WORKSPACE,
    sessionId: SESSION as string | undefined,
  };

  it("keeps the predecessor fenced and skips retention after an uncertain handoff", () => {
    const h = harness();
    retainSettledRun(
      h.context,
      {
        ...run,
        scheduledWakeHandoff: {
          disposition: "uncertain",
          predecessor: { scheduleModes: undefined, restore: (): void => undefined },
        },
      },
      "failed",
    );

    expect(h.calls.retains).toEqual([]);
    expect(h.calls.removed).toEqual([]);
    expect(lines(h)).toMatchObject([
      { action: "retain", outcome: "refused", reason: "wake-handoff-uncertain" },
    ]);
  });

  it.each([
    { failure: "audit", terminalStatus: "succeeded", outcome: "refused", reason: "schema-unknown" },
    { failure: "staging", terminalStatus: "failed", outcome: "failed", reason: "copy-failed" },
    {
      failure: "unsettled run",
      terminalStatus: undefined,
      outcome: "skipped",
      reason: "not-succeeded",
    },
  ] as const)(
    "keeps the fenced predecessor after a released wake with no successor ($failure)",
    ({ failure, terminalStatus, outcome, reason }) => {
      const fixture = prepareReleasedWake();
      if (failure === "audit") {
        const database = new DatabaseSync(runtimeDatabasePath(fixture.run.runRoot));
        try {
          database.exec("CREATE TABLE unattributed_wake_state (state)");
        } finally {
          database.close();
        }
      }
      if (failure === "staging") {
        fixture.protectPath.mockImplementationOnce((path): never => {
          expect(path).toContain(".staging-");
          throw new Error("test staging write failure");
        });
      }
      retainSettledRun(fixture.h.context, fixture.run, terminalStatus);
      expect(lines(fixture.h).at(-1)).toMatchObject({ action: "retain", outcome, reason });

      rmSync(fixture.run.runRoot, { recursive: true, force: true });
      const reopened = createRetainedSessionStore({ root: fixture.storeRoot });
      expect(reopened.prune().entryCount).toBe(1);
      expect(readFileSync(fixture.fencedDatabase)).toEqual(fixture.previousDatabase);
      expect(reopened.listTaskIds()).toEqual([]);
      expect(reopened.readEntry(TASK, () => SESSION)).toBeUndefined();
      expect(reopened.editEntry(TASK, () => undefined)).toEqual({
        ok: false,
        reason: "no-retained-state",
      });
      const restart = harness({ store: reopened });
      const successorRoot = join(fixture.root, "successor");
      mkdirSync(join(successorRoot, "state"), { recursive: true });
      restart.service.declare(RUN, { kind: "resume", taskId: TASK, scheduled: true });
      expect(() => seedContinuation(restart.context, location(successorRoot))).toThrow(
        ScheduledWakeBlockedError,
      );

      realisticDatabase(runtimeDatabasePath(successorRoot));
      const replacement = harness({ store: reopened, taskOfRun: () => TASK });
      const successorRunId = "run-after-wake";
      retainSettledRun(
        replacement.context,
        { ...location(successorRoot), runId: successorRunId, sessionId: SESSION },
        "succeeded",
      );
      expect(lines(replacement)).toMatchObject([{ action: "retain", outcome: "retained" }]);
      expect(reopened.listTaskIds()).toEqual([TASK]);
      expect(readFileSync(fixture.fencedDatabase)).toEqual(fixture.previousDatabase);
      expect(reopened.readEntry(TASK, (_, manifest) => manifest.retainedByRunId)).toBe(
        successorRunId,
      );
    },
  );

  it.each(["aside", "canonical"] as const)(
    "replaces the exact %s fence after a released Wake retains its checked-out session",
    (layout) => {
      const fixture = prepareReleasedWake();
      const canonical = join(fixture.storeRoot, retainedSessionKey(TASK));
      if (layout === "canonical") renameSync(dirname(fixture.fencedDatabase), canonical);
      retainSettledRun(fixture.h.context, fixture.run, "succeeded");

      expect(lines(fixture.h)).toMatchObject([{ action: "retain", outcome: "retained" }]);
      const reopened = createRetainedSessionStore({ root: fixture.storeRoot });
      const entryCount = process.platform === "win32" ? 2 : 1;
      expect(reopened.prune().entryCount).toBe(entryCount);
      expect(readdirSync(fixture.storeRoot)).toHaveLength(entryCount);
      expect(reopened.listTaskIds()).toEqual([TASK]);
      expect(reopened.readEntry(TASK, (_, manifest) => manifest.retainedByRunId)).toBe(RUN);
    },
  );

  it.each(["succeeded", "failed", "cancelled"] as const)(
    "audits and retains a reaped run that ended %s, recording counts only",
    (status) => {
      const h = harness();

      retainSettledRun(h.context, run, status);

      expect(h.calls.retains).toEqual([
        {
          binding: {
            taskId: TASK,
            workspaceKey: expect.stringMatching(/^[a-f0-9]{64}$/u) as string,
            runtimeVersion: OPENCODE_PINNED_VERSION,
            maxInputTokens: 24_000,
          },
          sessionId: SESSION,
          directory: WORKSPACE,
          sourceDatabase: join("/run/root", "state", "opencode.db"),
          retainedByRunId: RUN,
          memoryProvenance: { memories: [], complete: true },
        },
      ]);
      expect(h.calls.removed).toEqual([]);
      expect(lines(h)).toMatchObject([
        {
          action: "retain",
          outcome: "retained",
          taskDigest: retainedSessionKey(TASK),
          databaseBytes: 2048,
          messageCount: 9,
          subagentSessionCount: 2,
          entryCount: 2,
          prunedCount: 1,
        },
      ]);
    },
  );

  it.each([
    ["running", "not-succeeded"],
    ["awaiting-approval", "not-succeeded"],
    [undefined, "not-succeeded"],
  ] as const)(
    "removes the task's entry instead of retaining when the run ended %s, so it never lags behind",
    (status, reason) => {
      const h = harness();

      retainSettledRun(h.context, run, status);

      expect(h.calls.retains).toEqual([]);
      expect(h.calls.removed).toEqual([TASK]);
      expect(lines(h)).toMatchObject([{ action: "retain", outcome: "skipped", reason }]);
    },
  );

  it("skips a run without a session or a task", () => {
    const noSession = harness();
    retainSettledRun(noSession.context, { ...run, sessionId: undefined }, "succeeded");
    expect(lines(noSession)).toMatchObject([{ outcome: "skipped", reason: "no-session" }]);
    expect(noSession.calls.removed).toEqual([TASK]);

    const noTask = harness({ taskOfRun: () => undefined });
    retainSettledRun(noTask.context, run, "succeeded");
    expect(lines(noTask)).toMatchObject([{ outcome: "skipped", reason: "no-task" }]);
    expect(noTask.calls.removed).toEqual([]);
  });

  it("keeps nothing and removes nothing when retention is switched off", () => {
    const h = harness({ store: null });

    retainSettledRun(h.context, run, "succeeded");

    expect(lines(h)).toMatchObject([{ outcome: "skipped", reason: "disabled" }]);
    expect(h.calls.retains).toEqual([]);
    expect(h.calls.removed).toEqual([]);
  });

  it.each([
    ["grant-present", "refused"],
    ["pending-input", "refused"],
    ["database-oversized", "refused"],
  ] as const)(
    "records a store refusal of %s as %s and drops the stale entry",
    (reason, outcome) => {
      const h = harness({ results: { retain: { ok: false, reason } } });

      retainSettledRun(h.context, run, "succeeded");

      expect(lines(h)).toMatchObject([{ action: "retain", outcome, reason }]);
      expect(h.calls.removed).toEqual([TASK]);
    },
  );

  it.each(["failed", "cancelled"] as const)(
    "refuses unsafe state after %s rather than retaining or reusing an older entry",
    (status) => {
      const h = harness({ results: { retain: { ok: false, reason: "grant-present" } } });
      retainSettledRun(h.context, run, status);
      expect(h.calls.retains).toHaveLength(1);
      expect(h.calls.removed).toEqual([TASK]);
      expect(lines(h)).toMatchObject([
        { action: "retain", outcome: "refused", reason: "grant-present" },
      ]);
    },
  );

  it("names the audit check behind a schema-unknown retain refusal (#3904)", () => {
    const h = harness({
      results: { retain: { ok: false, reason: "schema-unknown", check: "workspace-rows" } },
    });

    retainSettledRun(h.context, run, "succeeded");

    const [line] = lines(h);
    expect(line).toMatchObject({
      action: "retain",
      outcome: "refused",
      reason: "schema-unknown",
      auditCheck: "workspace-rows",
    });
  });

  it("logs the retention refusal for an undeclared MCP cache lookalike without its key or value", () => {
    const root = tempRoot();
    const runRoot = join(root, "run");
    const store = createRetainedSessionStore({ root: join(root, "retained") });
    const h = harness({ store });
    const key = "mcp/tools/future-cache-format";
    const value = "retention-fixture-value";
    mkdirSync(join(runRoot, "state"), { recursive: true });
    const path = runtimeDatabasePath(runRoot);
    realisticDatabase(path);
    const database = new DatabaseSync(path);
    try {
      database.prepare("INSERT INTO kv VALUES (?, ?, 1, 1)").run(key, value);
    } finally {
      database.close();
    }

    retainSettledRun(h.context, { ...location(runRoot), sessionId: SESSION }, "succeeded");

    expect(store.listTaskIds()).toEqual([]);
    expect(lines(h)).toMatchObject([
      {
        op: "coding-runtime.session-continuity",
        correlationId: RUN,
        errorKind: "validation-failed",
        action: "retain",
        outcome: "refused",
        reason: "schema-unknown",
        auditCheck: "kv-rows",
      },
    ]);
    const log = JSON.stringify(h.log.events);
    expect(log).not.toContain(key);
    expect(log).not.toContain(value);
  });

  it("records a store that throws as one failed line and never throws itself", () => {
    const h = harness({ results: { retain: new Error("EACCES: /secret/path") } });

    expect(() => {
      retainSettledRun(h.context, run, "succeeded");
    }).not.toThrow();

    const [line] = lines(h);
    expect(line).toMatchObject({ outcome: "failed", reason: "copy-failed" });
    expect(JSON.stringify(line)).not.toContain("/secret/path");
    // The previous entry no longer describes the task once a later run could not be retained.
    expect(h.calls.removed).toEqual([TASK]);
  });

  it("records a removal that throws as its own failed line and still records the outcome", () => {
    const h = harness({
      results: { retain: { ok: false, reason: "grant-present" }, remove: new Error("EPERM") },
    });

    expect(() => {
      retainSettledRun(h.context, run, "succeeded");
    }).not.toThrow();

    expect(lines(h)).toMatchObject([
      { action: "retain", outcome: "failed", reason: "copy-failed" },
      { action: "retain", outcome: "refused", reason: "grant-present" },
    ]);
  });

  it("removes the entry of a skipped run without throwing when the removal fails", () => {
    const h = harness({ results: { remove: new Error("EPERM") } });

    expect(() => {
      retainSettledRun(h.context, run, undefined);
    }).not.toThrow();

    expect(lines(h)).toMatchObject([
      { outcome: "failed", reason: "copy-failed" },
      { outcome: "skipped", reason: "not-succeeded" },
    ]);
  });

  it("never writes the workspace path or the task id into the line", () => {
    const h = harness();

    retainSettledRun(h.context, run, "succeeded");

    expect(JSON.stringify(lines(h))).not.toContain(WORKSPACE);
    expect(JSON.stringify(lines(h))).not.toContain(TASK);
  });
});

describe("provider continuation and native history", () => {
  it.each([
    { kind: "resume", taskId: TASK },
    { kind: "fork", sourceTaskId: TASK, boundary: { kind: "end" } },
  ] as const)(
    "uses existing history replay instead of copying incomplete $kind protocol state",
    (intent) => {
      const h = harness();
      h.service.declare(RUN, intent);
      expect(
        seedContinuation({ ...h.context, freshReasoningHistory: true }, location()),
      ).toBeUndefined();
      expect(h.calls.checkouts).toHaveLength(0);
      expect(h.service.outcome(RUN)).toEqual({
        kind: "fresh",
        reason: "reasoning-history-unavailable",
      });
      expect(lines(h).at(-1)).toMatchObject({
        outcome: "fresh",
        reason: "reasoning-history-unavailable",
      });
    },
  );

  // #4698 review: retention switched off is the configuration's choice and stays quiet, even for a
  // model profile whose reasoning history cannot be replayed.
  it("names retention switched off before the model profile's limitation", () => {
    const h = harness({ store: null });
    h.service.declare(RUN, RESUME);
    expect(
      seedContinuation({ ...h.context, freshReasoningHistory: true }, location()),
    ).toBeUndefined();
    expect(h.service.outcome(RUN)).toEqual({ kind: "fresh", reason: "disabled" });
    expect(freshSessionNotice(h.service.outcome(RUN))).toBeUndefined();
  });
});
