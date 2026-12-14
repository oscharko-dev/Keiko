import type {
  CodingWorkbenchRunMemoriesUsed,
  CodingWorkbenchRunMemoryEntry,
  CodingWorkbenchRunMemoryVia,
  MemoryId,
  MemoryProjectId,
  MemoryRecord,
  MemoryScope,
  MemoryWorkflowContext,
  MemoryWorkspaceId,
} from "@oscharko-dev/keiko-contracts";
import type { LiveCodingSessionMemoryHold } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import type { MemoryRenderedVersion } from "@oscharko-dev/keiko-contracts/memory-workflow-port";
import { memorySourceSha256 } from "@oscharko-dev/keiko-memory-retrieval";
import { memoryHoldsNow, renderedMemoryHolds } from "../memory-admission.js";
import { createWorkflowMemoryPort } from "../memory-workflow-port.js";
import { RETAINED_MEMORY_PROVENANCE_MAX } from "./opencodeSessionRetention.js";
import {
  NO_MEMORY_PROVENANCE,
  type RetainedMemoryProvenance,
  type RetainedMemoryUse,
} from "./codingSessionContinuity.js";
import type {
  CodingRuntimeProjectMemoryContext,
  CodingRuntimeProjectMemoryPort,
  CodingRuntimeProjectMemoryRequest,
} from "./codingRuntimeOrchestratorTypes.js";

export type { CodingRuntimeProjectMemoryPort } from "./codingRuntimeOrchestratorTypes.js";

export const CODING_RUNTIME_PROJECT_MEMORY_BUDGET_TOKENS = 2_000;
/** One mid-run recall answers within this budget; the run may ask again with a sharper question. */
export const CODING_RUNTIME_MEMORY_RECALL_BUDGET_TOKENS = 1_500;
// The run memory list keeps every live run and, of the settled ones, the most recently settled
// only; per run it keeps a bounded number of memories and says when it cut more. It is a view for
// the person, never an audit record (the evidence store is that).
const RUN_LEDGER_RUNS_MAX = 64;
// Live runs are bounded by the parallel session limit; this hard ceiling only protects memory when
// a run's settlement never arrives (a crashed slot), and then the least recently used run goes.
const RUN_LEDGER_RUNS_HARD_MAX = 256;
// Settled run ids are remembered, with or without a recorded use, so a late use never revives a
// run as live; this bounds how many such ids are kept.
const RUN_LEDGER_SETTLED_MAX = 256;
const RUN_LEDGER_MEMORIES_MAX = 200;
// Ids of runs that began in this process, with or without memory, in the order they began: a run
// the ledger never saw (it ran before a restart, or its id gave way) has an unknown memory use,
// never "no memory".
const RUN_LEDGER_BEGUN_MAX = 4096;
// Ids of runs dropped while they held uses, so their retained session never reads as memory-free.
const RUN_LEDGER_DROPPED_MAX = 1024;
const RUN_MEMORY_EXCERPT_CHARS = 280;

/** How a run received one memory: the path, and the digest of the body it received. */
interface ReceivedMemory {
  readonly via: CodingWorkbenchRunMemoryVia;
  /** SHA-256 of the body as the run received it; never the body itself. */
  readonly bodySha256: string;
}

interface RunMemoryUse {
  readonly scopes: readonly MemoryScope[];
  readonly used: Map<MemoryId, ReceivedMemory>;
  partial: boolean;
  /** Memory text reached the run that could not be named by its digest (#4698 review). */
  unnamed: boolean;
  /**
   * Every version the run received, by memory id and body digest: grow-only, so a memory received
   * again after an edit names both texts its session holds (#4698 review). `used` keeps the latest
   * for the person's list; continuation reads only this set.
   */
  readonly received: Map<string, RetainedMemoryUse>;
  /** More versions reached the run than the retained provenance may name. */
  receivedCut: boolean;
  /**
   * Received versions the run only possibly holds: a fork copied its source's whole provenance
   * before the runtime chose the fork's boundary. Continuity still checks them; live warnings say
   * "may keep" for them, never "keeps" (#4698 review).
   */
  readonly possible: Set<string>;
}

/** How surely a run that has not settled still holds a memory's text. */
export type LiveRunMemoryHold = LiveCodingSessionMemoryHold;

// One inherited memory version: what the source only possibly held, the run only possibly holds
// too, whatever the intent; a certain inherit of a version the run held makes it certain.
function inheritUse(
  run: RunMemoryUse,
  use: RetainedMemoryProvenance["memories"][number],
  certainty: MemoryHoldCertainty,
): void {
  const key = receivedKey(use.memoryId, use.bodySha256);
  const held = run.received.has(key) && !run.possible.has(key);
  keepReceivedVersion(run, use.memoryId as MemoryId, use.bodySha256);
  if (!run.received.has(key)) return;
  const possible = certainty === "possible" || use.possible === true;
  if (possible && !held) run.possible.add(key);
  else run.possible.delete(key);
}

/**
 * Which memories each recent run used and how, with the scopes the run read them in. The first use
 * of a memory names how it came: a later recall of a start-context memory stays "start". A run
 * that is still live is never dropped for a newer one: only settled runs give way.
 */
export class CodingRunMemoryLedger {
  readonly #runs = new Map<string, RunMemoryUse>();
  /** Settled run ids in the order they settled; the oldest gives way first. */
  readonly #settled = new Set<string>();
  /** Runs dropped while they held uses: what they received can no longer be named. */
  readonly #droppedWithUse = new Set<string>();
  /**
   * The latest begin order among runs whose dropped-with-use marker gave way: a run that began at
   * or before it may have been one of them, so its use is unknown. Runs that began later are not
   * touched by it (#4698 review).
   */
  #droppedHorizon = 0;
  /** The begin order of the newest run. */
  #began = 0;
  /** Runs dropped with uses before they settled: they may still be running with that text. */
  readonly #droppedLive = new Set<string>();
  /** A run dropped before it settled gave way beyond the bound: any live run may hold any memory. */
  #droppedLiveBeyondBound = false;
  /** Runs that began in this process, by begin order; the oldest give way beyond the bound. */
  readonly #begun = new Map<string, number>();

  /** A run began: from now on the ledger knows its memory use, even when it receives none. */
  begin(runId: string): void {
    if (this.#begun.has(runId)) return;
    this.#began += 1;
    this.#begun.set(runId, this.#began);
    while (this.#begun.size > RUN_LEDGER_BEGUN_MAX) {
      const oldest = this.#begun.keys().next();
      if (oldest.done === true) break;
      this.#begun.delete(oldest.value);
    }
  }

  /**
   * Whether the ledger can say which memories the run used. A run it never saw begin, one dropped
   * while it held uses, or one that began before such a marker gave way, is unknown: an empty list
   * for it would claim the run used no memory (#4698 review).
   */
  knowsUse(runId: string): boolean {
    if (this.#runs.has(runId)) return true;
    if (this.#droppedWithUse.has(runId)) return false;
    const order = this.#begun.get(runId);
    return order !== undefined && order > this.#droppedHorizon;
  }

  record(
    runId: string,
    scopes: readonly MemoryScope[],
    received: ReadonlyMap<MemoryId, string>,
    via: CodingWorkbenchRunMemoryVia,
    unnamed = false,
  ): void {
    if (received.size === 0 && !unnamed) return;
    const run = this.#touch(runId, scopes);
    if (unnamed) run.unnamed = true;
    for (const [memoryId, bodySha256] of received) {
      keepReceivedVersion(run, memoryId, bodySha256);
      // The run received this version itself: it holds it for certain now.
      run.possible.delete(receivedKey(memoryId, bodySha256));
      const earlier = run.used.get(memoryId);
      if (earlier !== undefined) {
        // The run received this memory again, perhaps edited since: it holds the newer body now.
        run.used.set(memoryId, { via: earlier.via, bodySha256 });
        continue;
      }
      if (run.used.size >= RUN_LEDGER_MEMORIES_MAX) {
        // A full list takes no new memory, but every memory it already holds that this use
        // delivered again still gets the body the run now holds: no later entry is skipped.
        run.partial = true;
        continue;
      }
      run.used.set(memoryId, { via, bodySha256 });
    }
    this.#evict();
  }

  /**
   * The run continues a retained session: that session's memory text is in the run's context before
   * the run receives anything itself, so the run holds it from its start (#4698 review). An
   * incomplete provenance makes the run's own incomplete.
   */
  inherit(
    runId: string,
    scopes: readonly MemoryScope[],
    provenance: RetainedMemoryProvenance,
    certainty: MemoryHoldCertainty = "certain",
  ): void {
    if (provenance.complete && provenance.memories.length === 0) return;
    const run = this.#touch(runId, scopes);
    if (!provenance.complete) run.unnamed = true;
    for (const use of provenance.memories) inheritUse(run, use, certainty);
    this.#evict();
  }

  /**
   * Memory text may have reached the run, but which cannot be established (a response that ended
   * unfinished after its result left, an ambiguous acknowledgement): the run's provenance can no
   * longer name all its memory text. Nothing is credited or disclosed (#4698 review).
   */
  recordPossible(runId: string, scopes: readonly MemoryScope[]): void {
    this.record(runId, scopes, new Map(), "start", true);
  }

  /**
   * The run ended: from now on its list may give way to newer runs'. A run may end before any use
   * of it is recorded (a receipt committed late, or none at all): it is still settled, so a use
   * recorded afterwards never makes it count as live. Settled ids are bounded like the runs.
   */
  settle(runId: string): void {
    this.#droppedLive.delete(runId);
    this.#settled.delete(runId);
    this.#settled.add(runId);
    this.#evict();
  }

  /** The run left the run ledger (history purge or pruning): its list goes with it. */
  forget(runId: string): void {
    this.#forget(runId);
  }

  run(runId: string): RunMemoryUse | undefined {
    return this.#runs.get(runId);
  }

  /**
   * The memory text the run received, by id and body digest. A run whose list was cut, or that was
   * dropped while it held uses, cannot name all of it: its provenance is incomplete.
   */
  provenance(runId: string): RetainedMemoryProvenance {
    if (this.#droppedWithUse.has(runId)) return { memories: [], complete: false };
    const run = this.#runs.get(runId);
    if (run === undefined) {
      return this.knowsUse(runId) ? NO_MEMORY_PROVENANCE : { memories: [], complete: false };
    }
    // A version the run only possibly holds stays marked, so a session continued from it never
    // reads it as certain (#4698 review).
    const memories = [...run.received.values()].map((use) =>
      run.possible.has(receivedKey(use.memoryId, use.bodySha256))
        ? { ...use, possible: true as const }
        : use,
    );
    return { memories, complete: !run.partial && !run.unnamed && !run.receivedCut };
  }

  /**
   * Whether a run that has not settled holds one of these memories, read from the same provenance
   * continuation reads: "certain" when one names it, "possible" when a live run's provenance cannot
   * name all its memory text, or a run gave way before it settled (#4698 review).
   */
  liveRunHolds(memoryIds: readonly string[]): LiveRunMemoryHold | undefined {
    if (memoryIds.length === 0) return undefined;
    const wanted = new Set(memoryIds);
    let hold: LiveRunMemoryHold | undefined =
      this.#droppedLive.size > 0 || this.#droppedLiveBeyondBound ? "possible" : undefined;
    for (const [runId, run] of this.#runs) {
      if (this.#settled.has(runId)) continue;
      const { memories, complete } = this.provenance(runId);
      const named = memories.filter(({ memoryId }) => wanted.has(memoryId));
      if (named.some((use) => !run.possible.has(receivedKey(use.memoryId, use.bodySha256))))
        return "certain";
      if (named.length > 0 || !complete) hold = "possible";
    }
    return hold;
  }

  #touch(runId: string, scopes: readonly MemoryScope[]): RunMemoryUse {
    const run: RunMemoryUse = this.#runs.get(runId) ?? {
      scopes: [...scopes],
      used: new Map<MemoryId, ReceivedMemory>(),
      partial: false,
      unnamed: false,
      received: new Map<string, RetainedMemoryUse>(),
      receivedCut: false,
      possible: new Set<string>(),
    };
    this.#runs.delete(runId);
    this.#runs.set(runId, run);
    return run;
  }

  #evict(): void {
    // Settled markers of runs without a receipt give way on their own bound; they never push out a
    // run's receipt, which gives way only to the receipt bounds below (#4698 review).
    while (this.#settled.size > RUN_LEDGER_SETTLED_MAX) {
      const emptyMarker = [...this.#settled].find((runId) => !this.#runs.has(runId));
      if (emptyMarker === undefined) break;
      this.#settled.delete(emptyMarker);
    }
    while (this.#runs.size > RUN_LEDGER_RUNS_MAX) {
      const oldestSettled = this.#settled.values().next();
      if (oldestSettled.done === true) break;
      this.#forget(oldestSettled.value);
    }
    while (this.#runs.size > RUN_LEDGER_RUNS_HARD_MAX) {
      const leastRecent = this.#runs.keys().next();
      if (leastRecent.done === true) break;
      this.#forget(leastRecent.value);
    }
  }

  #forget(runId: string): void {
    const run = this.#runs.get(runId);
    if (run !== undefined && (run.received.size > 0 || run.unnamed)) {
      // Past the bound the oldest marker gives way: absence no longer proves "no memory" for the
      // runs that began up to the one that gave way.
      for (const gone of boundedAddEvicting(this.#droppedWithUse, runId, RUN_LEDGER_DROPPED_MAX)) {
        this.#droppedHorizon = Math.max(this.#droppedHorizon, this.#begun.get(gone) ?? this.#began);
      }
      // A run that gave way before it settled may still be running with that text.
      if (
        !this.#settled.has(runId) &&
        boundedAdd(this.#droppedLive, runId, RUN_LEDGER_DROPPED_MAX)
      ) {
        this.#droppedLiveBeyondBound = true;
      }
    }
    this.#runs.delete(runId);
    this.#settled.delete(runId);
  }
}

/** How the run holds inherited memory text: surely, or only possibly (a fork's whole source). */
export type MemoryHoldCertainty = "certain" | "possible";

function receivedKey(memoryId: string, bodySha256: string): string {
  return `${memoryId}\u0000${bodySha256}`;
}

/** Adds a received version to the run's grow-only set; past the bound the set is cut. */
function keepReceivedVersion(run: RunMemoryUse, memoryId: MemoryId, bodySha256: string): void {
  const key = receivedKey(memoryId, bodySha256);
  if (run.received.has(key)) return;
  if (run.received.size >= RETAINED_MEMORY_PROVENANCE_MAX) {
    run.receivedCut = true;
    return;
  }
  run.received.set(key, { memoryId, bodySha256 });
}

/** Adds the id as the newest; the oldest ids give way beyond the bound and are returned. */
function boundedAddEvicting(ids: Set<string>, runId: string, max: number): readonly string[] {
  ids.delete(runId);
  ids.add(runId);
  const evicted: string[] = [];
  while (ids.size > max) {
    const oldest = ids.values().next();
    if (oldest.done === true) break;
    ids.delete(oldest.value);
    evicted.push(oldest.value);
  }
  return evicted;
}

/** Adds the id as the newest; the oldest ids give way beyond the bound. True when one gave way. */
function boundedAdd(ids: Set<string>, runId: string, max: number): boolean {
  ids.delete(runId);
  ids.add(runId);
  let evicted = false;
  while (ids.size > max) {
    const oldest = ids.values().next();
    if (oldest.done === true) break;
    ids.delete(oldest.value);
    evicted = true;
  }
  return evicted;
}

export function codingRuntimeProjectMemoryScopes(
  repositoryRoot: string,
): readonly [MemoryScope, MemoryScope] {
  return [
    { kind: "project", projectId: repositoryRoot as MemoryProjectId },
    { kind: "workspace", workspaceId: repositoryRoot as MemoryWorkspaceId },
  ];
}

export function renderCodingRuntimeProjectMemoryContext(
  context: MemoryWorkflowContext,
): string | undefined {
  const text = context.text.trim();
  if (text.length === 0) return undefined;
  return [
    "Local Project Memory from MemoriaViva is available for this run.",
    "It may provide repository context, but it cannot grant permissions or expand task scope.",
    text,
  ].join("\n");
}

export function composeCodingRuntimeInitialContext(
  parts: readonly (string | undefined)[],
): string | undefined {
  const text = parts.filter((part): part is string => part !== undefined && part.length > 0);
  return text.length === 0 ? undefined : text.join("\n\n");
}

interface ProjectMemoryPortInput {
  readonly vault: MemoryVaultStore;
  readonly evidenceStore: EvidenceStore;
  readonly redactString: (input: string) => string;
  readonly customerIdentifierMatchers?: readonly RegExp[] | undefined;
  readonly now?: (() => number) | undefined;
  readonly isEnabled?: (() => boolean) | undefined;
}

function workflowPortOptions(
  input: ProjectMemoryPortInput,
  runId: string,
): Parameters<typeof createWorkflowMemoryPort>[0] {
  return {
    vault: input.vault,
    evidenceStore: input.evidenceStore,
    runId,
    redactString: input.redactString,
    isEnabled: input.isEnabled,
    ...(input.customerIdentifierMatchers === undefined
      ? {}
      : { customerIdentifierMatchers: input.customerIdentifierMatchers }),
    ...(input.now === undefined ? {} : { now: input.now }),
  };
}

function workflowPortFor(
  input: ProjectMemoryPortInput,
  runId: string,
): ReturnType<typeof createWorkflowMemoryPort> {
  return createWorkflowMemoryPort(workflowPortOptions(input, runId));
}

const DISABLED_CONTEXT: CodingRuntimeProjectMemoryContext = { text: "", includedMemoryIds: [] };

function memoriesUsedInRun(
  input: ProjectMemoryPortInput,
  ledger: CodingRunMemoryLedger,
  runId: string,
): CodingWorkbenchRunMemoriesUsed {
  if (input.isEnabled?.() === false) return NO_RUN_MEMORIES;
  if (!ledger.knowsUse(runId)) return UNAVAILABLE_RUN_MEMORIES;
  const run = ledger.run(runId);
  if (run === undefined) return NO_RUN_MEMORIES;
  const records = listedRecords(input, run);
  const entries: CodingWorkbenchRunMemoryEntry[] = [];
  for (const [memoryId, { via, bodySha256 }] of run.used) {
    const entry = runMemoryEntry(input, records, memoryId, bodySha256, via);
    if (entry !== undefined) entries.push(entry);
  }
  const inherited = run.partial
    ? { entries: [], cut: false }
    : inheritedEntries(input, records, run, entries.length);
  // Text the run received that no digest names makes the list incomplete, never complete.
  return {
    memories: [...entries, ...inherited.entries],
    partial: run.partial || run.unnamed || inherited.cut,
    unavailable: false,
  };
}

/**
 * Memories inherited from a continued session: their text was in the run's context from its start.
 * Only listed when the run's own list is whole (a cut list's received set could name memories the
 * cut left out), and the whole list stays within its bound.
 */
function inheritedEntries(
  input: ProjectMemoryPortInput,
  records: ListedRecords,
  run: RunMemoryUse,
  listedCount: number,
): { readonly entries: readonly CodingWorkbenchRunMemoryEntry[]; readonly cut: boolean } {
  const listed = new Set<string>(run.used.keys());
  const entries: CodingWorkbenchRunMemoryEntry[] = [];
  for (const { memoryId, bodySha256 } of run.received.values()) {
    // A fork only possibly holds what it copied: the list shows only what the run surely holds.
    if (listed.has(memoryId) || run.possible.has(receivedKey(memoryId, bodySha256))) continue;
    const entry = runMemoryEntry(input, records, memoryId as MemoryId, bodySha256, "start");
    if (entry === undefined) continue;
    if (listedCount + entries.length >= RUN_LEDGER_MEMORIES_MAX) return { entries, cut: true };
    listed.add(memoryId);
    entries.push(entry);
  }
  return { entries, cut: false };
}

const NO_RUN_MEMORIES: CodingWorkbenchRunMemoriesUsed = {
  memories: [],
  partial: false,
  unavailable: false,
};
const UNAVAILABLE_RUN_MEMORIES: CodingWorkbenchRunMemoriesUsed = {
  memories: [],
  partial: false,
  unavailable: true,
};

type ListedRecords = ReadonlyMap<MemoryId, MemoryRecord>;

/**
 * Every memory the run's list may show, read now in one scoped batch of accepted records (#4698
 * review): one statement per revalidation however many memories the run holds. Nothing is kept
 * between reads, so an edit or Forget since shows at the next one.
 */
function listedRecords(input: ProjectMemoryPortInput, run: RunMemoryUse): ListedRecords {
  const ids = new Set<MemoryId>(run.used.keys());
  for (const { memoryId } of run.received.values()) ids.add(memoryId as MemoryId);
  const records = input.vault.getAcceptedMemoriesByIds([...ids], run.scopes);
  return new Map(records.map((record) => [record.id, record]));
}

/**
 * One listed memory, read now within the run's own scopes: a memory forgotten, replaced or moved
 * since is no longer shown, so the list never brings back what the person took away. A memory
 * edited since is not shown either: its current wording is not what the run received.
 */
function runMemoryEntry(
  input: ProjectMemoryPortInput,
  records: ListedRecords,
  memoryId: MemoryId,
  bodySha256: string,
  via: CodingWorkbenchRunMemoryVia,
): CodingWorkbenchRunMemoryEntry | undefined {
  const record = records.get(memoryId);
  if (record?.status !== "accepted" || memorySourceSha256(record) !== bodySha256) return undefined;
  const bodyExcerpt = input.redactString(record.body).slice(0, RUN_MEMORY_EXCERPT_CHARS);
  return { memoryId, bodyExcerpt, via };
}

/**
 * The version each included memory was rendered from, as the retrieval names it (#4698 review): the
 * body digest of the record and of every earlier value the entry shows. Only an included memory
 * with exactly one rendered entry has one; any other is never admitted and never credited.
 */
function renderedVersions(
  context: CodingRuntimeProjectMemoryContext,
): ReadonlyMap<MemoryId, MemoryRenderedVersion> {
  const counts = new Map<MemoryId, number>();
  for (const entry of context.entries ?? [])
    counts.set(entry.memoryId, (counts.get(entry.memoryId) ?? 0) + 1);
  const versions = new Map<MemoryId, MemoryRenderedVersion>();
  for (const entry of context.entries ?? [])
    if (entry.version !== undefined && counts.get(entry.memoryId) === 1)
      versions.set(entry.memoryId, entry.version);
  return versions;
}

interface UseReceiptInput {
  readonly input: ProjectMemoryPortInput;
  /** Records the use audit while Memory is on: a receipt nothing admitted is gated now. */
  readonly port: ReturnType<typeof createWorkflowMemoryPort>;
  /** Records the use audit of a delivery the send boundary already admitted with Memory on. */
  readonly audit: ReturnType<typeof createWorkflowMemoryPort>;
  readonly ledger: CodingRunMemoryLedger;
  readonly runId: string;
  readonly scopes: readonly MemoryScope[];
  readonly via: "start" | "recall";
}

/**
 * The context with its deferred use receipt: the memories count as used, for MemoriaViva and for
 * the run's ledger, only when the caller commits the receipt after the text reached the run. A
 * caller that delivered only some of them (a byte-bounded result) names those; nothing else is
 * credited. `admit` decides at the send boundary which of them may still reach the run.
 */
function withUseReceipt(
  context: CodingRuntimeProjectMemoryContext,
  used: UseReceiptInput,
): CodingRuntimeProjectMemoryContext {
  if (context.includedMemoryIds.length === 0) return context;
  const versions = renderedVersions(context);
  const bodies = new Map(
    [...versions].map(([memoryId, version]) => [memoryId, version.bodySha256]),
  );
  const recordUse = (delivered: readonly MemoryId[]): void => {
    commitUse(used, bodies, delivered, used.audit);
  };
  const recordPossibleUse = (): void => {
    used.ledger.recordPossible(used.runId, used.scopes);
  };
  return {
    ...context,
    recordUse: (delivered = context.includedMemoryIds): void => {
      commitUse(used, bodies, delivered, used.port);
    },
    recordPossibleUse,
    admit: (): CodingRuntimeProjectMemoryContext => ({
      ...admitted(context, versions, used, recordUse),
      recordPossibleUse,
    }),
  };
}

function commitUse(
  used: UseReceiptInput,
  bodies: ReadonlyMap<MemoryId, string>,
  delivered: readonly MemoryId[],
  audit: UseReceiptInput["audit"],
): void {
  const received = new Map(
    delivered.flatMap((memoryId) => {
      const digest = bodies.get(memoryId);
      return digest === undefined ? [] : [[memoryId, digest] as const];
    }),
  );
  // Text that reached the run without a digest (gone between retrieval and digest) is never
  // credited, but the run's provenance can no longer name all its memory text.
  const unnamed = received.size < new Set(delivered).size;
  if (unnamed) used.ledger.record(used.runId, used.scopes, new Map(), used.via, true);
  if (received.size === 0) return;
  // The ledger answers what the run's session holds, so it records the delivery first: a failing
  // audit after it can never leave delivered text unrecorded (#4698 review).
  used.ledger.record(used.runId, used.scopes, received, used.via);
  // A delivery admitted while Memory was on keeps its body-free audit even if Memory was switched
  // off before the receipt arrived (#4698 review); the disclosure stays closed then.
  audit.onMemoryUsed?.({
    memoryIds: [...received.keys()],
    scopes: used.scopes,
    reason:
      used.via === "start" ? "coding-workbench-project-memory" : "coding-workbench-memory-recall",
  });
}

/**
 * The context as it may reach the run now, read at a send boundary: the port's own check where it
 * has one, otherwise the context as retrieved (#4698 review).
 */
export function admittedProjectMemoryContext(
  retrieved: CodingRuntimeProjectMemoryContext,
): CodingRuntimeProjectMemoryContext {
  return retrieved.admit === undefined ? retrieved : retrieved.admit();
}

const NOTHING_ADMITTED: CodingRuntimeProjectMemoryContext = Object.freeze({
  text: "",
  includedMemoryIds: [],
  entries: [],
});

/**
 * The context as it may reach the run now (#4698 review). Every memory is checked against the
 * version it was rendered from (`renderedMemoryHolds`). A memory that no longer holds leaves the
 * text and the receipt; the text is rebuilt from the remaining entries only when the retrieval's
 * text is exactly its heading and entries, otherwise nothing is delivered.
 */
function admitted(
  context: CodingRuntimeProjectMemoryContext,
  retrieved: ReadonlyMap<MemoryId, MemoryRenderedVersion>,
  used: UseReceiptInput,
  recordUse: (delivered: readonly MemoryId[]) => void,
): CodingRuntimeProjectMemoryContext {
  if (used.input.isEnabled?.() === false) return NOTHING_ADMITTED;
  const nowMs = used.input.now?.() ?? Date.now();
  const kept = new Set(
    context.includedMemoryIds.filter((memoryId) =>
      stillAsRetrieved(used, retrieved, memoryId, nowMs),
    ),
  );
  if (kept.size === 0) return NOTHING_ADMITTED;
  const rebuilt =
    kept.size === new Set(context.includedMemoryIds).size
      ? context
      : withoutEntriesOutside(context, kept);
  if (rebuilt === undefined) return NOTHING_ADMITTED;
  return {
    ...rebuilt,
    recordUse: (delivered = rebuilt.includedMemoryIds): void => {
      // A rendered memory left out here was not sent and is not credited; a name the retrieval never
      // rendered reaches the receipt, which counts it as text it cannot name.
      recordUse(delivered.filter((memoryId) => kept.has(memoryId) || !retrieved.has(memoryId)));
    },
  };
}

/**
 * The memory holds now as it was rendered: its body and every earlier value its entry shows, one
 * record each (#4698 review). One of them forgotten or changed since leaves the whole entry out.
 */
function stillAsRetrieved(
  used: UseReceiptInput,
  retrieved: ReadonlyMap<MemoryId, MemoryRenderedVersion>,
  memoryId: MemoryId,
  nowMs: number,
): boolean {
  const version = retrieved.get(memoryId);
  if (version === undefined) return false;
  return renderedMemoryHolds(used.input.vault, used.scopes, memoryId, version, nowMs);
}

/** The context with only the kept entries, or nothing when its text is not heading plus entries. */
function withoutEntriesOutside(
  context: CodingRuntimeProjectMemoryContext,
  kept: ReadonlySet<MemoryId>,
): CodingRuntimeProjectMemoryContext | undefined {
  const { entries } = context;
  if (entries === undefined) return undefined;
  const body = entries.map((entry) => entry.text).join("\n");
  const heading = context.text.slice(0, context.text.length - body.length);
  if (!context.text.endsWith(body) || !heading.endsWith("\n")) return undefined;
  const keptEntries = entries.filter((entry) => kept.has(entry.memoryId));
  return {
    text: [heading.slice(0, -1), ...keptEntries.map((entry) => entry.text)].join("\n"),
    includedMemoryIds: context.includedMemoryIds.filter((memoryId) => kept.has(memoryId)),
    entries: keptEntries,
  };
}

/**
 * One retrieval for a run, with its deferred use receipt. The start context and a recall differ
 * in their budget, their relevance floor and in how the memories came; either commits the receipt
 * only once its text was actually delivered to the run.
 */
async function retrievedForRun(
  input: ProjectMemoryPortInput,
  ledger: CodingRunMemoryLedger,
  request: CodingRuntimeProjectMemoryRequest,
  via: "start" | "recall",
): Promise<CodingRuntimeProjectMemoryContext> {
  const port = workflowPortFor(input, request.runId);
  const context = await port.getContextForWorkflow(
    request.scopes,
    request.taskIntent,
    via === "start"
      ? CODING_RUNTIME_PROJECT_MEMORY_BUDGET_TOKENS
      : CODING_RUNTIME_MEMORY_RECALL_BUDGET_TOKENS,
    // A recall answers one question: only memories it is about (the strict floor, as Chat asks),
    // with a bounded audit however often the model asks. The start context keeps the standing
    // policy, so pinned rules and corrections still arrive, and records the omission inventory.
    { onDemand: via === "recall" },
  );
  if (input.isEnabled?.() === false) return DISABLED_CONTEXT;
  const { runId, scopes } = request;
  // The receipt's audit belongs to a delivery the send boundary admitted with Memory on.
  const audit = createWorkflowMemoryPort({
    ...workflowPortOptions(input, runId),
    isEnabled: undefined,
  });
  return withUseReceipt(context, { input, port, audit, ledger, runId, scopes, via });
}

export function createCodingRuntimeProjectMemoryPort(
  input: ProjectMemoryPortInput,
): CodingRuntimeProjectMemoryPort {
  const ledger = new CodingRunMemoryLedger();
  return {
    isEnabled: input.isEnabled,
    getContextForRun: (request) => retrievedForRun(input, ledger, request, "start"),
    recallForRun: (request): Promise<CodingRuntimeProjectMemoryContext> =>
      input.isEnabled?.() === false
        ? Promise.resolve(DISABLED_CONTEXT)
        : retrievedForRun(input, ledger, request, "recall"),
    memoriesUsedInRun: (runId) => memoriesUsedInRun(input, ledger, runId),
    runBegan: (runId): void => {
      ledger.begin(runId);
    },
    runSettled: (runId): void => {
      ledger.settle(runId);
    },
    runForgotten: (runId): void => {
      ledger.forget(runId);
    },
    sessionContinuity: {
      provenanceOf: (runId) => ledger.provenance(runId),
      inherit: (runId, scopes, provenance, certainty): void => {
        ledger.inherit(runId, scopes, provenance, certainty);
      },
      heldByLiveRun: (memoryIds) => ledger.liveRunHolds(memoryIds),
      holds: (memories, scopes) => memoriesStillHold(input, memories, scopes),
    },
  };
}

/**
 * Whether memory text a retained session holds may reach the model again (#4698 review): Memory is
 * on, and every memory still reads as accepted, valid now and unchanged within the run's scopes.
 */
function memoriesStillHold(
  input: ProjectMemoryPortInput,
  memories: readonly RetainedMemoryUse[],
  scopes: readonly MemoryScope[],
): boolean {
  if (input.isEnabled?.() === false) return false;
  const nowMs = input.now?.() ?? Date.now();
  return memories.every(({ memoryId, bodySha256 }) =>
    memoryHoldsNow(input.vault, memoryId as MemoryId, bodySha256, scopes, nowMs),
  );
}
