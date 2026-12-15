// The memory audit ledger's persistence (#4698 review 4908734460).
//
// One UTC day of audit events is a run of bounded segments in the evidence store, all on ONE hash
// chain: `memory-audit-YYYY-MM-DD` is segment 0, then `memory-audit-YYYY-MM-DD.s000001`, … Each
// segment is the JSON array every reader already parses. An append rewrites only the day's newest
// segment, which holds at most MAX_SEGMENT_EVENTS events (plus the batch that filled it), so the work
// per append stays bounded however many events the day has gathered; a full segment is never
// written again, and the next append starts the next segment, chained to the full one's last event.
//
// Concurrency and crashes: an append writes one segment through the store's per-run lock (atomic
// temp + rename), and only while that segment is below the bound, read under the lock. A segment
// at the bound is immutable, so a new segment may read its predecessor's last hash without the
// predecessor's lock. A crash leaves either the old or the new segment, never a torn one, and the
// chain still verifies. The newest segment of a day is remembered per store in this process, so an
// append normally reads one bounded segment; a stale or missing position is found again by reading
// forward from segment 0.
//
// A day written before segments existed can hold more than the bound in segment 0. It is treated as
// full: the next append starts segment 1, chained to its last event, and never rewrites it.

import { createHash } from "node:crypto";
import type { MemoryAuditEvent } from "@oscharko-dev/keiko-contracts";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";

export const RUNID_PREFIX = "memory-audit-";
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

const SEGMENT_RUN_ID = /^(memory-audit-\d{4}-\d{2}-\d{2})(?:\.s(\d{6}))?$/u;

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
    const [, day, segment] = SEGMENT_RUN_ID.exec(runId) ?? [];
    if (day === undefined || day < firstDay) continue;
    const index = segment === undefined ? 0 : Number(segment);
    if (runId !== auditSegmentRunId(day, index)) {
      throw new Error("memory audit segment has a noncanonical manifest ID");
    }
    const indices = days.get(day);
    if (indices === undefined) days.set(day, [index]);
    else indices.push(index);
  }
  return days;
}

/** Snapshot all candidate days in one listing, including days whose segment zero is missing. */
export function listMemoryAuditDays(
  store: EvidenceStore,
  since: number,
): readonly (readonly [string, readonly number[]])[] {
  const days = listedDaySegments(store, RUNID_PREFIX, auditRunIdFor(since));
  return [...days].sort(([left], [right]) => compareCodeUnits(left, right));
}

function listedSegmentIndices(store: EvidenceStore, dayRunId: string): readonly number[] {
  return listedDaySegments(store, dayRunId, dayRunId).get(dayRunId) ?? [];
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
function locateOpenSegment(store: EvidenceStore, dayRunId: string): number {
  let index = rememberedSegment(store, dayRunId);
  if (index > 0 && !segmentOrPredecessorExists(store, dayRunId, index)) index = 0;
  for (; index <= MAX_SEGMENTS_PER_DAY; index += 1) {
    const state = segmentState(store, auditSegmentRunId(dayRunId, index));
    if (state === "absent") assertSegmentEndsDay(store, dayRunId, index);
    if (state !== "full") return index;
  }
  throw new Error("memory audit day has no room for another segment");
}

// Appends to one segment if it is still below the bound under its lock; returns whether it did.
function appendToSegment(
  store: EvidenceStore,
  dayRunId: string,
  index: number,
  events: readonly MemoryAuditEvent[],
): boolean {
  let appended = false;
  updateRecord(store, auditSegmentRunId(dayRunId, index), (existingJson) => {
    const existing = parseExistingEvents(existingJson);
    if (existingJson !== undefined && existing.length >= MAX_SEGMENT_EVENTS) return existingJson;
    appended = true;
    const chained = existing.some((event) => event.integrity !== undefined);
    const start = chained ? GENESIS_ANCHOR : segmentStart(store, dayRunId, index);
    return JSON.stringify(appendIntegrity(existing, events, start));
  });
  return appended;
}

/**
 * Appends events to the day's ledger. Batch callers pass every event of one operation at once, so
 * they land in one segment write.
 */
export function appendMemoryAuditEvents(
  store: EvidenceStore,
  dayRunId: string,
  events: readonly MemoryAuditEvent[],
): void {
  if (events.length === 0) return;
  let index = locateOpenSegment(store, dayRunId);
  // A segment that reached the bound while this append waited for its lock is skipped.
  while (!appendToSegment(store, dayRunId, index, events)) {
    rememberSegment(store, dayRunId, index + 1);
    index = locateOpenSegment(store, dayRunId);
  }
  rememberSegment(store, dayRunId, index);
}

/** Proves the day's open segment can be read and written, without adding an event. */
export function assertMemoryAuditDayWritable(store: EvidenceStore, dayRunId: string): void {
  const index = locateOpenSegment(store, dayRunId);
  updateRecord(store, auditSegmentRunId(dayRunId, index), (existingJson) => {
    parseExistingEvents(existingJson);
    return existingJson ?? "[]";
  });
}

/**
 * A day's segment run ids, in order. Throws when one is missing between segments that exist
 * (segment 0 included): a reader never presents part of a day as the whole day.
 */
export function memoryAuditDaySegments(store: EvidenceStore, dayRunId: string): readonly string[] {
  return orderedSegmentIds(dayRunId, listedSegmentIndices(store, dayRunId));
}

function orderedSegmentIds(dayRunId: string, indices: readonly number[]): readonly string[] {
  const ordered = [...indices].sort((left, right) => left - right);
  if (ordered.some((index, position) => index !== position)) {
    throw new Error("memory audit day is missing a segment");
  }
  return ordered.map((index) => auditSegmentRunId(dayRunId, index));
}

/**
 * Reads a whole day in chain order and verifies the chain across its segments. Throws when the chain
 * is broken or a segment is unreadable: a reader never shows a ledger it cannot trust.
 */
export function readVerifiedMemoryAuditDay(
  store: EvidenceStore,
  dayRunId: string,
  indices = listedSegmentIndices(store, dayRunId),
): readonly MemoryAuditEvent[] {
  const out: MemoryAuditEvent[] = [];
  let anchor = GENESIS_ANCHOR;
  for (const runId of orderedSegmentIds(dayRunId, indices)) {
    const json = store.get(runId);
    if (json === undefined) throw new Error("listed memory audit segment could not be read");
    const events = parseAuditEvents(json);
    const check = verifyEvents(events, anchor);
    if (!check.ok) throw new Error(check.error);
    anchor = check.anchor;
    for (const event of events as readonly MemoryAuditEvent[]) out.push(event);
  }
  return out;
}

/** A day's events across its segments, unverified. A segment that is no event list throws. */
export function readMemoryAuditDayUnverified(
  store: EvidenceStore,
  dayRunId: string,
): readonly MemoryAuditEvent[] {
  return memoryAuditDaySegments(store, dayRunId).flatMap(
    (runId) => parseAuditEvents(store.get(runId) ?? "[]") as readonly MemoryAuditEvent[],
  );
}
