// The store contract against the in-memory store, and a broken store per rule as negative control:
// every broken store fails the contract, and every broken store whose defect a scenario can reach
// also fails the shared scenario table.

import { describe, expect, it } from "vitest";
import { createAskHumanOwner, type AskHumanOwner } from "./owner.js";
import type { AskHumanCommit, AskHumanRequestRecord, AskHumanStore } from "./ports.js";
import {
  ASK_HUMAN_SCENARIOS,
  ASK_HUMAN_STORE_CHECKS,
  runAskHumanScenario,
  runAskHumanStoreContract,
  type AskHumanScenarioComposition,
  type AskHumanStoreCheck,
  type AskHumanStoreContractSubject,
} from "./scenarios.js";
import { ownerWriter } from "./store-contract.js";
import { createInMemoryAskHumanStore, type InMemoryAskHumanStore } from "./testing.js";

interface Snapshot {
  runs: Record<string, unknown>[];
  requests: AskHumanRequestRecord[];
}

/** How a store is built over a snapshot: a defect in the store, or in what a restart keeps. */
interface StoreBuild {
  readonly wrap: (store: InMemoryAskHumanStore) => AskHumanStore;
  readonly reload: (snapshot: string) => string;
}

const SOUND: StoreBuild = { wrap: (store) => store, reload: (snapshot) => snapshot };

function snapshotOf(store: InMemoryAskHumanStore): Snapshot {
  return JSON.parse(store.snapshot()) as Snapshot;
}

/** A store over one durable state that a restart reopens through `build`. */
function durable(build: StoreBuild): {
  readonly open: () => AskHumanStore;
  readonly restart: () => AskHumanStore;
} {
  let inner = createInMemoryAskHumanStore();
  let store = build.wrap(inner);
  return {
    open: (): AskHumanStore => store,
    restart: (): AskHumanStore => {
      inner = createInMemoryAskHumanStore(build.reload(inner.snapshot()));
      store = build.wrap(inner);
      return store;
    },
  };
}

function subjectOf(build: StoreBuild): AskHumanStoreContractSubject {
  let current = durable(build);
  return {
    emptyStore: (): Promise<AskHumanStore> => {
      current = durable(build);
      return Promise.resolve(current.open());
    },
    reopen: (): Promise<AskHumanStore> => Promise.resolve(current.restart()),
  };
}

function compositionOf(build: StoreBuild): AskHumanScenarioComposition {
  const state = durable(build);
  return {
    createOwner: (ports): Promise<AskHumanOwner> =>
      Promise.resolve(createAskHumanOwner({ store: state.open(), ...ports })),
    restart: (): Promise<void> => {
      state.restart();
      return Promise.resolve();
    },
  };
}

/** Writes every part at its current revision: the expected revisions are ignored. */
function ignoresRevisions(store: InMemoryAskHumanStore): AskHumanStore {
  const current = async (change: AskHumanCommit): Promise<AskHumanCommit> => {
    const atCurrent = <T>(
      revision: number | undefined,
      next: T,
    ): { expectedRevision?: number; next: T } =>
      revision === undefined ? { next } : { expectedRevision: revision, next };
    const run =
      change.run === undefined
        ? undefined
        : atCurrent((await store.readRun(change.run.next))?.revision, change.run.next);
    const requests = await Promise.all(
      change.requests.map(async (write) =>
        atCurrent((await store.readRequest(write.next.requestId))?.revision, write.next),
      ),
    );
    return { ...(run === undefined ? {} : { run }), requests };
  };
  return { ...store, commit: async (change) => store.commit(await current(change)) };
}

/**
 * A commit made only of creates goes through unchanged (a second create conflicts); any commit with
 * an update is written whatever revisions it expects.
 */
function ignoresUpdateRevisions(store: InMemoryAskHumanStore): AskHumanStore {
  const wrapped = ignoresRevisions(store);
  return {
    ...store,
    commit: (change) =>
      change.run?.expectedRevision === undefined &&
      change.requests.every((write) => write.expectedRevision === undefined)
        ? store.commit(change)
        : wrapped.commit(change),
  };
}

/** Writes the parts of a commit one by one and stops at the first conflict: not atomic. */
function partWise(store: InMemoryAskHumanStore): AskHumanStore {
  return {
    ...store,
    commit: async (change): Promise<"committed" | "conflict"> => {
      const parts: AskHumanCommit[] = [
        ...(change.run === undefined ? [] : [{ run: change.run, requests: [] }]),
        ...change.requests.map((write) => ({ requests: [write] })),
      ];
      for (const part of parts) {
        // One part after the other is the defect this store stands for.
        if ((await store.commit(part)) === "conflict") return "conflict"; // NOSONAR typescript:S9382 -- sequential by design
      }
      return "committed";
    },
  };
}

function settledAnywhere(store: InMemoryAskHumanStore): AskHumanStore {
  return {
    ...store,
    findSettled: (_key, digest) =>
      Promise.resolve(
        snapshotOf(store)
          .requests.filter(
            (record) => record.repeatDigest === digest && record.settlement !== undefined,
          )
          .at(-1),
      ),
  };
}

function openEverywhereReversed(store: InMemoryAskHumanStore): AskHumanStore {
  return {
    ...store,
    listOpen: () =>
      Promise.resolve(
        snapshotOf(store)
          .requests.filter((record) => record.settlement === undefined)
          .reverse(),
      ),
  };
}

/** Indexes a request only when it is created, so a settle by update never moves it. */
function indexedAtCreation(store: InMemoryAskHumanStore): AskHumanStore {
  const created = new Map<string, AskHumanRequestRecord>();
  const all = (): AskHumanRequestRecord[] =>
    [...created.values()].sort((left, right) => left.createdAt - right.createdAt);
  return {
    ...store,
    commit: async (change): Promise<"committed" | "conflict"> => {
      const result = await store.commit(change);
      const creates = change.requests.filter((write) => write.expectedRevision === undefined);
      if (result === "committed")
        for (const write of creates) created.set(write.next.requestId, write.next);
      return result;
    },
    listOpen: (surface) =>
      Promise.resolve(
        all().filter((record) => record.surface === surface && record.settlement === undefined),
      ),
    findSettled: (key, digest) =>
      Promise.resolve(
        all()
          .reverse()
          .find(
            (record) =>
              record.surface === key.surface &&
              record.runId === key.runId &&
              record.repeatDigest === digest &&
              record.settlement !== undefined,
          ),
      ),
  };
}

function reloadWith(change: (snapshot: Snapshot) => Snapshot): (text: string) => string {
  return (text) => JSON.stringify(change(JSON.parse(text) as Snapshot));
}

const BROKEN: readonly {
  readonly rule: string;
  readonly build: StoreBuild;
  /** The store check this defect breaks, by the start of its name. */
  readonly breaks: string;
  /** The step of that check at which it fails. */
  readonly failsAt: string;
  readonly scenario: boolean;
}[] = [
  {
    rule: "a commit that ignores the expected revisions",
    build: { ...SOUND, wrap: ignoresRevisions },
    breaks: "a second create",
    failsAt: "a second create of the request",
    // Only concurrent writers reach this defect; the store check does.
    scenario: false,
  },
  {
    rule: "an update that ignores its expected revision",
    build: { ...SOUND, wrap: ignoresUpdateRevisions },
    breaks: "a commit with a stale revision",
    failsAt: "a request write with a wrong revision",
    scenario: false,
  },
  {
    rule: "a commit that writes its parts until the first conflict",
    build: { ...SOUND, wrap: partWise },
    breaks: "a commit of which one part conflicts",
    failsAt: "run",
    scenario: false,
  },
  {
    rule: "findSettled that ignores run and surface",
    build: { ...SOUND, wrap: settledAnywhere },
    breaks: "findSettled",
    failsAt: "this run",
    scenario: true,
  },
  {
    rule: "listOpen that returns every surface, in reverse order",
    build: { ...SOUND, wrap: openEverywhereReversed },
    breaks: "listOpen",
    failsAt: "chat",
    scenario: true,
  },
  {
    rule: "an index that never moves a request settled by an update",
    build: { ...SOUND, wrap: indexedAtCreation },
    breaks: "findSettled",
    // Every settled request of the check is settled by an update, so the first lookup fails.
    failsAt: "this run",
    scenario: true,
  },
  {
    rule: "a restart that turns an absent field into null",
    build: {
      ...SOUND,
      reload: (text): string => {
        const snapshot = JSON.parse(text) as { readonly requests: readonly object[] };
        return JSON.stringify({
          ...snapshot,
          requests: snapshot.requests.map((record) => ({ reference: null, ...record })),
        });
      },
    },
    breaks: "every field reads back",
    failsAt: "requests after the restart",
    scenario: true,
  },
  {
    rule: "a restart that loses all run records",
    build: { ...SOUND, reload: reloadWith((snapshot) => ({ ...snapshot, runs: [] })) },
    breaks: "every field reads back",
    failsAt: "runs after the restart",
    scenario: true,
  },
  {
    rule: "a restart that loses options and changes why, repeatDigest and correlationId",
    build: {
      ...SOUND,
      reload: reloadWith((snapshot) => ({
        ...snapshot,
        requests: snapshot.requests.map(({ options: _options, ...record }) => ({
          ...record,
          why: `${record.why} (restored)`,
          repeatDigest: "0".repeat(64),
          correlationId: "corr-restored",
        })),
      })),
    },
    breaks: "every field reads back",
    failsAt: "requests after the restart",
    scenario: true,
  },
];

function checkNamed(start: string): AskHumanStoreCheck {
  const check = ASK_HUMAN_STORE_CHECKS.find((candidate) => candidate.name.startsWith(start));
  if (check === undefined) throw new Error(`No store check starts with "${start}".`);
  return check;
}

async function failingScenarios(build: StoreBuild): Promise<number> {
  let failures = 0;
  for (const scenario of ASK_HUMAN_SCENARIOS) {
    // One after the other: each scenario gets its own composition over an empty store.
    await runAskHumanScenario(compositionOf(build), scenario).catch(() => {
      failures += 1;
    }); // NOSONAR typescript:S9382 -- sequential by design
  }
  return failures;
}

describe("the Ask Human store contract", () => {
  it.each(ASK_HUMAN_STORE_CHECKS.map((check) => [check.name, check] as const))(
    "holds for the in-memory store: %s",
    async (_name, check) => {
      await expect(check.run(subjectOf(SOUND))).resolves.toBeUndefined();
    },
  );

  it("runs every check through one call", async () => {
    await expect(runAskHumanStoreContract(subjectOf(SOUND))).resolves.toBeUndefined();
  });

  it.each(BROKEN.map((broken) => [broken.rule, broken] as const))(
    "rejects a store with %s in the check it breaks",
    async (_rule, broken) => {
      const check = checkNamed(broken.breaks);
      const failure = await check.run(subjectOf(broken.build)).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure instanceof Error ? failure.message.split("\n")[0] : failure).toBe(
        `Ask Human store check "${check.name}": ${broken.failsAt}`,
      );
      await expect(runAskHumanStoreContract(subjectOf(broken.build))).rejects.toThrow(
        /^Ask Human store check "/u,
      );
    },
  );

  it("refuses a fixture that opens a second request in one run", async () => {
    const writer = ownerWriter(createInMemoryAskHumanStore(), "fixture");
    const open = (requestId: string): AskHumanRequestRecord => ({
      surface: "chat",
      runId: "fixture-run",
      requestId,
      revision: 1,
      kind: "unclear_request",
      question: "Which one?",
      why: "Two readings.",
      repeatDigest: "d".repeat(64),
      createdAt: 0,
      correlationId: `corr-${requestId}`,
      presentation: "pending",
      resumeClaimed: false,
    });
    await writer.write([open("fixture-request-1")]);
    await expect(writer.write([open("fixture-request-2")])).rejects.toThrow(
      "Store contract fixture: chat/fixture-run already has an open request.",
    );
    expect(writer.runs()).toHaveLength(1);
  });

  it("has a broken store for every store check", () => {
    const broken = new Set(BROKEN.map((entry) => checkNamed(entry.breaks).name));
    expect(
      ASK_HUMAN_STORE_CHECKS.map((check) => check.name).filter((name) => !broken.has(name)),
    ).toEqual([]);
  });

  it.each(
    BROKEN.filter((broken) => broken.scenario).map((broken) => [broken.rule, broken] as const),
  )("lets the scenario table also notice %s", async (_rule, broken) => {
    expect(await failingScenarios(broken.build)).toBeGreaterThan(0);
  });
});
