// The memory audit ledger's persistence (#4698 review 4908734460).
//
// One UTC day of audit events is a run of bounded segments in the evidence store, all on ONE hash
// chain: `memory-audit-YYYY-MM-DD` is segment 0, then `memory-audit-YYYY-MM-DD.s000001`, … Each
// segment is the JSON array every reader already parses. An append rewrites only the day's newest
// segment, which holds at most MAX_SEGMENT_EVENTS events (plus the batch that filled it), so the work
// per append stays bounded however many events the day has gathered; a full segment is never
// written again, and the next append starts the next segment, chained to the full one's last event.
//
// The day checkpoint contains only the last committed segment index, sequence and event hash.
// The store locks that checkpoint while writing the bounded segment and atomically advances it
// afterward. A crash between those writes leaves the previous checkpoint and a valid extension.
// A partial restore that loses the committed tail cannot be read or extended as a complete day.
// Full segments remain immutable, and the writer's remembered position is only a search hint.
//
// A day written before segments existed can hold more than the bound in segment 0. It is treated as
// full: the next append starts segment 1, chained to its last event, and never rewrites it.

import { createHash } from "node:crypto";
import {
  isMemoryAuditDayId,
  MEMORY_AUDIT_NAMESPACE,
  MEMORY_AUDIT_RUN_ID,
} from "@oscharko-dev/keiko-contracts/runtime/evidence";
import type { MemoryAuditEvent } from "@oscharko-dev/keiko-contracts";
import type { EvidenceStore, NodeEvidenceStore } from "@oscharko-dev/keiko-evidence";

export const RUNID_PREFIX = `${MEMORY_AUDIT_NAMESPACE}-`;
export const MAX_SEGMENT_EVENTS = 512;
// Far above any real day; reached only by a corrupt or hostile store, where the append fails closed.
const MAX_SEGMENTS_PER_DAY = 999_999;
const SEGMENT_MARK = ".s";
const AUDIT_HASH_CHAIN_VERSION = "sha256-v1";
const AUDIT_HASH_GENESIS = "0".repeat(64);

interface MemoryAuditIntegrity {
  readonly version: typeof AUDIT_HASH_CHAIN_VERSION;
  readonly previousHash: string;
  readonly eventHash: string;
  readonly sequence: number;
}

type PersistedMemoryAuditEvent = MemoryAuditEvent & {
  readonly integrity?: MemoryAuditIntegrity;
};

type ParsedAuditIntegrity = Omit<MemoryAuditIntegrity, "version"> & {
  readonly version: string;
};

type ParsedPersistedMemoryAuditEvent = Omit<PersistedMemoryAuditEvent, "integrity"> & {
  readonly integrity?: ParsedAuditIntegrity;
};

/** Where a segment's chain continues from: the previous event's hash and the next sequence. */
export interface MemoryAuditChainAnchor {
  readonly previousHash: string;
  readonly sequence: number;
  /** Whether the chain had started: an event without integrity after it is a broken chain. */
  readonly started: boolean;
}

const GENESIS_ANCHOR: MemoryAuditChainAnchor = {
  previousHash: AUDIT_HASH_GENESIS,
  sequence: 0,
  started: false,
};

// UTC date-bucket key. Stable across timezones; the audit ledger is local-only so a single
// UTC bucket is unambiguous. Always 10 chars (`YYYY-MM-DD`), which combined with the
// 13-char prefix yields a 23-char runId well under MAX_RUN_ID_LENGTH (256).
export function auditRunIdFor(nowMs: number): string {
  const iso = new Date(nowMs).toISOString();
  return `${RUNID_PREFIX}${iso.slice(0, 10)}`;
}

/** Segment `index` of a day: 0 is the day's own run id. */
export function auditSegmentRunId(dayRunId: string, index: number): string {
  return index === 0 ? dayRunId : `${dayRunId}${SEGMENT_MARK}${String(index).padStart(6, "0")}`;
}

const AUDIT_DAY_ROUTE = JSON.stringify({ version: 2, layout: "day-evidence-scope" });
const AUDIT_TAIL_VERSION = 1;

interface MemoryAuditDayTail {
  readonly version: typeof AUDIT_TAIL_VERSION;
  readonly segmentIndex: number;
  readonly sequence: number;
  readonly eventHash: string;
}

function auditDayTailRunId(dayRunId: string): string {
  return `${dayRunId}.tail`;
}

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function parseAuditDayTail(json: string | undefined): MemoryAuditDayTail | undefined {
  if (json === undefined || json === "null") return undefined;
  const tail = JSON.parse(json) as Partial<MemoryAuditDayTail> | null;
  if (
    tail?.version !== AUDIT_TAIL_VERSION ||
    !isBoundedInteger(tail.segmentIndex, 0, MAX_SEGMENTS_PER_DAY) ||
    !isBoundedInteger(tail.sequence, 1, Number.MAX_SAFE_INTEGER) ||
    typeof tail.eventHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(tail.eventHash)
  ) {
    throw new Error("memory audit day tail anchor is invalid");
  }
  return {
    version: tail.version,
    segmentIndex: tail.segmentIndex,
    sequence: tail.sequence,
    eventHash: tail.eventHash,
  };
}

function requireAnchoredEvent(
  tail: MemoryAuditDayTail,
  events: readonly ParsedPersistedMemoryAuditEvent[],
): void {
  if (
    !events.some(
      (event) =>
        event.integrity?.sequence === tail.sequence - 1 &&
        event.integrity.eventHash === tail.eventHash,
    )
  ) {
    throw new Error("memory audit day tail is missing");
  }
}

function listAuditManifests(store: EvidenceStore, prefix: string): readonly string[] {
  const listing = (store as Partial<{ listByPrefix: (value: string) => readonly string[] }>)
    .listByPrefix;
  return listing?.call(store, prefix) ?? store.list().filter((id) => id.startsWith(prefix));
}

function listedDaySegments(
  store: EvidenceStore,
  prefix: string,
  firstDay: string,
): Map<string, number[]> {
  const days = new Map<string, number[]>();
  for (const runId of listAuditManifests(store, prefix)) {
    const [, day, segment, tail] = MEMORY_AUDIT_RUN_ID.exec(runId) ?? [];
    if (day === undefined || day < firstDay) continue;
    const indices = days.get(day) ?? [];
    if (tail === undefined) {
      const index = segment === undefined ? 0 : Number(segment);
      if (runId !== auditSegmentRunId(day, index)) {
        throw new Error("memory audit segment has a noncanonical manifest ID");
      }
      indices.push(index);
    }
    days.set(day, indices);
  }
  return days;
}

/** Snapshot all candidate days in one listing, including days whose segment zero is missing. */
export function listMemoryAuditDays(
  store: EvidenceStore,
  since: number,
): readonly (readonly [string, readonly number[]])[] {
  const firstDay = auditRunIdFor(since);
  const days = listedDaySegments(store, RUNID_PREFIX, firstDay);
  for (const day of evidenceScope(store, [MEMORY_AUDIT_NAMESPACE])?.listChildScopes() ?? []) {
    if (day >= firstDay && isMemoryAuditDayId(day) && !days.has(day)) days.set(day, []);
  }
  return [...days].sort(([left], [right]) => compareCodeUnits(left, right));
}

function listedSegmentIndices(store: EvidenceStore, dayRunId: string): readonly number[] {
  return listedDaySegments(store, dayRunId, dayRunId).get(dayRunId) ?? [];
}

function supportsEvidenceScopes(store: EvidenceStore): store is NodeEvidenceStore {
  return typeof (store as Partial<NodeEvidenceStore>).scope === "function";
}

function evidenceScope(
  store: EvidenceStore,
  parts: readonly string[],
): NodeEvidenceStore | undefined {
  return supportsEvidenceScopes(store) ? store.scope(parts) : undefined;
}

function auditScopeParts(dayRunId: string): readonly string[] {
  if (!isMemoryAuditDayId(dayRunId)) throw new Error("invalid memory audit day");
  return [MEMORY_AUDIT_NAMESPACE, dayRunId];
}

interface AuditReadLocation {
  readonly store: EvidenceStore;
  readonly tailJson: string | undefined;
}

function requireRoutedAuditScope(store: EvidenceStore, dayRunId: string): AuditReadLocation {
  const scope = evidenceScope(store, auditScopeParts(dayRunId));
  const tailJson = scope?.get(auditDayTailRunId(dayRunId));
  if (scope === undefined || tailJson === undefined) {
    throw new Error("memory audit day scope or checkpoint is missing");
  }
  return { store: scope, tailJson };
}

function legacyAuditScopeRecords(
  store: EvidenceStore,
  dayRunId: string,
  tailJson: string | undefined,
  runIds: readonly string[] = listedSegmentIndices(store, dayRunId).map((index) =>
    auditSegmentRunId(dayRunId, index),
  ),
): ReadonlyMap<string, string> {
  const tailId = auditDayTailRunId(dayRunId);
  const records = new Map<string, string>([[tailId, tailJson ?? "null"]]);
  for (const runId of runIds) records.set(runId, readListedAuditJson(store, runId));
  return records;
}

function requireConsistentStagedAuditScope(
  scope: EvidenceStore,
  legacy: ReadonlyMap<string, string>,
): void {
  for (const runId of scope.list()) {
    const original = legacy.get(runId);
    if (original === undefined || scope.get(runId) !== original) {
      throw new Error("memory audit day scope conflicts with its unpublished routing record");
    }
  }
}

function openAuditDayForRead(store: EvidenceStore, dayRunId: string): AuditReadLocation {
  const tailId = auditDayTailRunId(dayRunId);
  const tailJson = store.get(tailId);
  if (tailJson === AUDIT_DAY_ROUTE) return requireRoutedAuditScope(store, dayRunId);
  const legacyView = { store, tailJson };
  const staged = evidenceScope(store, auditScopeParts(dayRunId));
  if (staged === undefined) return legacyView;
  try {
    requireConsistentStagedAuditScope(staged, legacyAuditScopeRecords(store, dayRunId, tailJson));
  } catch (error) {
    // A concurrent first write can publish the fully copied scope before this comparison finishes.
    if (store.get(tailId) === AUDIT_DAY_ROUTE) return requireRoutedAuditScope(store, dayRunId);
    throw error;
  }
  return legacyView;
}

function requireCapturedAuditJson(records: ReadonlyMap<string, string>, runId: string): string {
  const json = records.get(runId);
  if (json === undefined) throw new Error("memory audit migration lost a listed segment");
  return json;
}

function initializeAuditDayScope(
  store: NodeEvidenceStore,
  dayRunId: string,
  legacyTail: string | undefined,
): void {
  const snapshot = memoryAuditDaySnapshot({ store, tailJson: legacyTail }, dayRunId);
  const captured = legacyAuditScopeRecords(store, dayRunId, legacyTail, snapshot.runIds);
  replayAuditDay(snapshot, (runId) => requireCapturedAuditJson(captured, runId));
  const scope = store.scope(auditScopeParts(dayRunId), true);
  if (scope === undefined) throw new Error("memory audit day scope could not be prepared");
  requireConsistentStagedAuditScope(scope, captured);
  for (const [runId, json] of captured) {
    if (scope.get(runId) === undefined) scope.put(runId, json);
    if (scope.get(runId) !== json) throw new Error("memory audit day copy differs from its source");
  }
  requireConsistentStagedAuditScope(scope, captured);
}

function openAuditDayForWrite(store: EvidenceStore, dayRunId: string): EvidenceStore {
  if (!supportsEvidenceScopes(store)) return store;
  const tailId = auditDayTailRunId(dayRunId);
  if (store.get(tailId) !== AUDIT_DAY_ROUTE) {
    // Publish the route only after the entire verified day and its checkpoint are durable.
    updateRecord(store, tailId, (legacyTail) => {
      if (legacyTail !== AUDIT_DAY_ROUTE) initializeAuditDayScope(store, dayRunId, legacyTail);
      return AUDIT_DAY_ROUTE;
    });
  }
  return requireRoutedAuditScope(store, dayRunId).store;
}

// ─── Hash chain ───────────────────────────────────────────────────────────────

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort(compareCodeUnits)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function withoutIntegrity(event: ParsedPersistedMemoryAuditEvent): MemoryAuditEvent {
  const rest: Record<string, unknown> = { ...event };
  delete rest.integrity;
  return rest as unknown as MemoryAuditEvent;
}

function hashAuditEvent(event: MemoryAuditEvent, previousHash: string, sequence: number): string {
  return createHash("sha256")
    .update(stableStringify({ event, previousHash, sequence, version: AUDIT_HASH_CHAIN_VERSION }))
    .digest("hex");
}

// Where the chain continues after these events. Events written before the chain existed only
// advance the sequence, as they always did.
function anchorAfter(
  events: readonly PersistedMemoryAuditEvent[],
  from: MemoryAuditChainAnchor,
): MemoryAuditChainAnchor {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const integrity = events[i]?.integrity;
    if (integrity !== undefined) {
      return { previousHash: integrity.eventHash, sequence: integrity.sequence + 1, started: true };
    }
  }
  return { ...from, sequence: from.sequence + events.length };
}

function appendIntegrity(
  existing: readonly PersistedMemoryAuditEvent[],
  events: readonly MemoryAuditEvent[],
  from: MemoryAuditChainAnchor,
): readonly PersistedMemoryAuditEvent[] {
  const out: PersistedMemoryAuditEvent[] = [...existing];
  const anchor = anchorAfter(existing, from);
  let previousHash = anchor.previousHash;
  let sequence = anchor.sequence;
  for (const event of events) {
    const eventHash = hashAuditEvent(event, previousHash, sequence);
    out.push({
      ...event,
      integrity: { version: AUDIT_HASH_CHAIN_VERSION, previousHash, eventHash, sequence },
    });
    previousHash = eventHash;
    sequence += 1;
  }
  return out;
}

/** Parses one segment's event list; an unreadable segment throws, with the parse error as cause. */
function parseAuditEvents(json: string): readonly ParsedPersistedMemoryAuditEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error("memory audit manifest is invalid JSON", { cause: error });
  }
  if (!Array.isArray(parsed)) throw new TypeError("memory audit manifest is not an array");
  return parsed as readonly ParsedPersistedMemoryAuditEvent[];
}

function verifyEventIntegrity(
  event: ParsedPersistedMemoryAuditEvent,
  expectedPreviousHash: string,
  expectedSequence: number,
): string | null {
  const integrity = event.integrity;
  if (integrity === undefined) return "missing integrity metadata after hash chain started";
  if (integrity.version !== AUDIT_HASH_CHAIN_VERSION) {
    return "unsupported audit hash chain version";
  }
  if (integrity.previousHash !== expectedPreviousHash) {
    return "audit hash chain previousHash mismatch";
  }
  if (integrity.sequence !== expectedSequence) {
    return "audit hash chain sequence mismatch";
  }
  const actualHash = hashAuditEvent(
    withoutIntegrity(event),
    integrity.previousHash,
    integrity.sequence,
  );
  return integrity.eventHash === actualHash ? null : "audit hash chain eventHash mismatch";
}

type ChainCheck =
  | { readonly ok: true; readonly anchor: MemoryAuditChainAnchor }
  | { readonly ok: false; readonly error: string };

function verifyEvents(
  events: readonly ParsedPersistedMemoryAuditEvent[],
  from: MemoryAuditChainAnchor,
): ChainCheck {
  let { previousHash, sequence, started } = from;
  for (const event of events) {
    if (event.integrity === undefined && !started) {
      sequence += 1;
      continue;
    }
    const error = verifyEventIntegrity(event, previousHash, sequence);
    if (error !== null || event.integrity === undefined) {
      return { ok: false, error: error ?? "missing integrity metadata after hash chain started" };
    }
    started = true;
    previousHash = event.integrity.eventHash;
    sequence += 1;
  }
  return { ok: true, anchor: { previousHash, sequence, started } };
}

/**
 * Verifies one segment that starts the chain: a day's segment 0. A segment that is no event list
 * throws, as every other reader of the ledger does.
 */
export function verifyMemoryAuditHashChain(
  json: string,
): { ok: true } | { ok: false; error: string } {
  const events = parseAuditEvents(json);
  const check = verifyEvents(events, GENESIS_ANCHOR);
  return check.ok ? { ok: true } : check;
}

// ─── Segments ─────────────────────────────────────────────────────────────────

function parseExistingEvents(json: string | undefined): PersistedMemoryAuditEvent[] {
  if (json === undefined) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      throw new TypeError("memory audit manifest has unexpected shape");
    }
    return parsed as PersistedMemoryAuditEvent[];
  } catch (error) {
    throw new Error(
      `memory audit manifest is corrupt; refusing to overwrite existing audit evidence: ${
        error instanceof Error ? error.message : "unknown"
      }`,
      { cause: error },
    );
  }
}

function updateRecord(
  store: EvidenceStore,
  runId: string,
  update: (existingJson: string | undefined) => string,
): void {
  if (store.update !== undefined) {
    store.update(runId, update);
    return;
  }
  store.put(runId, update(store.get(runId)));
}

// The newest segment each day reached in this process, per store. Only a hint: every append still
// checks the bound under the segment's lock.
const newestSegments = new WeakMap<EvidenceStore, Map<string, number>>();

function rememberedSegment(store: EvidenceStore, dayRunId: string): number {
  return newestSegments.get(store)?.get(dayRunId) ?? 0;
}

function rememberSegment(store: EvidenceStore, dayRunId: string, index: number): void {
  let days = newestSegments.get(store);
  if (days === undefined) {
    days = new Map();
    newestSegments.set(store, days);
  }
  days.clear();
  days.set(dayRunId, index);
}

// Where a segment's own chain starts: genesis for segment 0, otherwise the end of its full
// predecessor. A predecessor at the bound is never written again, so it is read without its lock;
// only a predecessor without any chained event sends the search further back.
function segmentStart(
  store: EvidenceStore,
  dayRunId: string,
  index: number,
): MemoryAuditChainAnchor {
  if (index === 0) return GENESIS_ANCHOR;
  const previous = store.get(auditSegmentRunId(dayRunId, index - 1));
  if (previous === undefined) {
    throw new Error("memory audit segment is missing its predecessor; refusing to fork the chain");
  }
  const events = parseExistingEvents(previous);
  const chained = events.some((event) => event.integrity !== undefined);
  return anchorAfter(events, chained ? GENESIS_ANCHOR : segmentStart(store, dayRunId, index - 1));
}

type SegmentState = "absent" | "open" | "full";

function segmentState(store: EvidenceStore, runId: string): SegmentState {
  const json = store.get(runId);
  if (json === undefined) return "absent";
  return parseExistingEvents(json).length >= MAX_SEGMENT_EVENTS ? "full" : "open";
}

function segmentOrPredecessorExists(
  store: EvidenceStore,
  dayRunId: string,
  index: number,
): boolean {
  return (
    store.get(auditSegmentRunId(dayRunId, index)) !== undefined ||
    store.get(auditSegmentRunId(dayRunId, index - 1)) !== undefined
  );
}

// A segment that does not exist yet may be created only at the end of the day: a later segment
// that exists means one in between is gone, and writing into that gap would fork the chain. Checked
// with one listing, which happens only when a segment is created, not on every append.
function assertSegmentEndsDay(store: EvidenceStore, dayRunId: string, index: number): void {
  if (listedSegmentIndices(store, dayRunId).some((listed) => listed > index)) {
    throw new Error("memory audit day is missing a segment; refusing to fork the chain");
  }
}

// The segment an append goes to: the first one below the bound, from the remembered position. A
// remembered position whose predecessor is gone (a removed day) sends the search back to segment 0.
function locateOpenSegment(
  store: EvidenceStore,
  dayRunId: string,
  tail: MemoryAuditDayTail | undefined,
): number {
  let index = Math.max(rememberedSegment(store, dayRunId), tail?.segmentIndex ?? 0);
  if (index > 0 && !segmentOrPredecessorExists(store, dayRunId, index)) index = 0;
  for (; index <= MAX_SEGMENTS_PER_DAY; index += 1) {
    const state = segmentState(store, auditSegmentRunId(dayRunId, index));
    if (state === "absent") assertSegmentEndsDay(store, dayRunId, index);
    if (state === "full") continue;
    if (tail !== undefined && index < tail.segmentIndex)
      throw new Error("memory audit day is missing a segment; refusing to fork the chain");
    return index;
  }
  throw new Error("memory audit day has no room for another segment");
}

// Appends to one segment if it is still below the bound under its lock.
function appendToSegment(
  store: EvidenceStore,
  dayRunId: string,
  index: number,
  events: readonly MemoryAuditEvent[],
): MemoryAuditChainAnchor | undefined {
  let appended: MemoryAuditChainAnchor | undefined;
  updateRecord(store, auditSegmentRunId(dayRunId, index), (existingJson) => {
    const existing = parseExistingEvents(existingJson);
    if (existingJson !== undefined && existing.length >= MAX_SEGMENT_EVENTS) return existingJson;
    const chained = existing.some((event) => event.integrity !== undefined);
    const start = chained ? GENESIS_ANCHOR : segmentStart(store, dayRunId, index);
    const next = appendIntegrity(existing, events, start);
    appended = anchorAfter(next, start);
    return JSON.stringify(next);
  });
  return appended;
}

function verifiedSegmentEnd(
  events: readonly ParsedPersistedMemoryAuditEvent[],
  start: MemoryAuditChainAnchor,
): MemoryAuditChainAnchor {
  const check = verifyEvents(events, start);
  if (!check.ok) throw new Error(check.error);
  return check.anchor;
}

function checkpointSegmentStart(
  events: readonly ParsedPersistedMemoryAuditEvent[],
  segmentIndex: number,
): MemoryAuditChainAnchor {
  if (segmentIndex === 0) return GENESIS_ANCHOR;
  const first = events[0]?.integrity;
  if (first === undefined) throw new Error("memory audit checkpoint segment has no first hash");
  // The committed tail authenticates the links in this segment back to its first stored anchor.
  return { previousHash: first.previousHash, sequence: first.sequence, started: true };
}

function assertAuditTailAvailable(
  store: EvidenceStore,
  dayRunId: string,
  tail: MemoryAuditDayTail | undefined,
): void {
  if (tail === undefined) return;
  const indices = verifyDayMembership(listedSegmentIndices(store, dayRunId), tail);
  const known = parseExistingEvents(
    readListedAuditJson(store, auditSegmentRunId(dayRunId, tail.segmentIndex)),
  );
  requireAnchoredEvent(tail, known);
  let anchor = verifiedSegmentEnd(known, checkpointSegmentStart(known, tail.segmentIndex));
  for (const index of indices.slice(tail.segmentIndex + 1)) {
    const recovered = parseExistingEvents(
      readListedAuditJson(store, auditSegmentRunId(dayRunId, index)),
    );
    anchor = verifiedSegmentEnd(recovered, anchor);
  }
}

function appendAndAdvanceTail(
  store: EvidenceStore,
  dayRunId: string,
  events: readonly MemoryAuditEvent[],
  tail: MemoryAuditDayTail | undefined,
): string {
  assertAuditTailAvailable(store, dayRunId, tail);
  for (;;) {
    const index = locateOpenSegment(store, dayRunId, tail);
    const appended = appendToSegment(store, dayRunId, index, events);
    if (appended !== undefined) {
      rememberSegment(store, dayRunId, index);
      const next: MemoryAuditDayTail = {
        version: AUDIT_TAIL_VERSION,
        segmentIndex: index,
        sequence: appended.sequence,
        eventHash: appended.previousHash,
      };
      return JSON.stringify(next);
    }
    rememberSegment(store, dayRunId, index + 1);
  }
}

/**
 * A successful append advances the day's durable checkpoint after the segment lands. Holding the
 * checkpoint lock also serializes writers from different processes. If a process ends between these
 * writes, the preceding checkpoint still proves the prefix and a chained extension can be recovered.
 */
export function appendMemoryAuditEvents(
  store: EvidenceStore,
  dayRunId: string,
  events: readonly MemoryAuditEvent[],
): void {
  if (events.length === 0) return;
  const dayStore = openAuditDayForWrite(store, dayRunId);
  updateRecord(dayStore, auditDayTailRunId(dayRunId), (existing) =>
    appendAndAdvanceTail(dayStore, dayRunId, events, parseAuditDayTail(existing)),
  );
}

/** Proves the segment and its checkpoint writable before a mutation requires an audit event. */
export function assertMemoryAuditDayWritable(store: EvidenceStore, dayRunId: string): void {
  const dayStore = openAuditDayForWrite(store, dayRunId);
  updateRecord(dayStore, auditDayTailRunId(dayRunId), (existing) => {
    const tail = parseAuditDayTail(existing);
    assertAuditTailAvailable(dayStore, dayRunId, tail);
    const index = locateOpenSegment(dayStore, dayRunId, tail);
    updateRecord(dayStore, auditSegmentRunId(dayRunId, index), (existingJson) => {
      parseExistingEvents(existingJson);
      return existingJson ?? "[]";
    });
    return existing ?? "null";
  });
}

/** A day's segment IDs, with contiguous membership and its committed tail present. */
export function memoryAuditDaySegments(store: EvidenceStore, dayRunId: string): readonly string[] {
  return memoryAuditDaySnapshot(openAuditDayForRead(store, dayRunId), dayRunId).runIds;
}

function verifyDayMembership(
  indices: readonly number[],
  tail: MemoryAuditDayTail | undefined,
): readonly number[] {
  const ordered = [...indices].sort((left, right) => left - right);
  if (ordered.some((index, position) => index !== position)) {
    throw new Error("memory audit day is missing a segment");
  }
  if (tail !== undefined && ordered[tail.segmentIndex] === undefined)
    throw new Error("memory audit day tail is missing");
  return ordered;
}

interface AuditDaySnapshot {
  readonly runIds: readonly string[];
  readonly tail: MemoryAuditDayTail | undefined;
}

function memoryAuditDaySnapshot(
  location: AuditReadLocation,
  dayRunId: string,
  candidates?: readonly number[],
): AuditDaySnapshot {
  const { store, tailJson } = location;
  const tail = parseAuditDayTail(tailJson);
  // A replay's listing can precede a concurrent rotation. Refresh that day's membership once
  // after capturing the tail so an ordinary rotation does not look like missing evidence.
  const indices =
    candidates !== undefined && (tail === undefined || candidates.includes(tail.segmentIndex))
      ? candidates
      : listedSegmentIndices(store, dayRunId);
  const ordered = verifyDayMembership(indices, tail);
  return { runIds: ordered.map((index) => auditSegmentRunId(dayRunId, index)), tail };
}

function readListedAuditJson(store: EvidenceStore, runId: string): string {
  const json = store.get(runId);
  if (json === undefined) throw new Error("listed memory audit segment could not be read");
  return json;
}

/**
 * Checks the chain and the committed tail, including after a partial external restore. Legacy
 * records without a checkpoint can still establish chain integrity but have no tail anchor.
 */
export function readVerifiedMemoryAuditDay(
  store: EvidenceStore,
  dayRunId: string,
  indices?: readonly number[],
): readonly MemoryAuditEvent[] {
  const location = openAuditDayForRead(store, dayRunId);
  const snapshot = memoryAuditDaySnapshot(
    location,
    dayRunId,
    location.store === store ? indices : undefined,
  );
  return replayAuditDay(snapshot, (runId) => readListedAuditJson(location.store, runId));
}

function replayAuditDay(
  { runIds, tail }: AuditDaySnapshot,
  readJson: (runId: string) => string,
): readonly MemoryAuditEvent[] {
  const tailRunId = tail === undefined ? undefined : runIds[tail.segmentIndex];
  const out: MemoryAuditEvent[] = [];
  let anchor = GENESIS_ANCHOR;
  for (const runId of runIds) {
    const events = parseAuditEvents(readJson(runId));
    anchor = verifiedSegmentEnd(events, anchor);
    if (tail !== undefined && runId === tailRunId) requireAnchoredEvent(tail, events);
    for (const event of events as readonly MemoryAuditEvent[]) out.push(event);
  }
  return out;
}

/** Reads the segment contents without checking the hash chain or filling unavailable segments. */
export function readMemoryAuditDayUnverified(
  store: EvidenceStore,
  dayRunId: string,
): readonly MemoryAuditEvent[] {
  const location = openAuditDayForRead(store, dayRunId);
  return memoryAuditDaySnapshot(location, dayRunId).runIds.flatMap(
    (runId) =>
      parseAuditEvents(readListedAuditJson(location.store, runId)) as readonly MemoryAuditEvent[],
  );
}
