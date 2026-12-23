import { scryptSync } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ModelProviderConfig } from "@oscharko-dev/keiko-model-gateway";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import {
  OWNER_CHECK_GAPS,
  ModelMemoryFileUnread,
  readModelMemoryFile,
  type OwnerCheckGap,
} from "./ownerPrivateStateFile.js";
import { savePrivateJson } from "./private-json.js";

/**
 * Remembers which chat models a person activated (ADR-0171 D2, owner decisions 2026-11-28 and
 * 2026-12-18).
 *
 * An activation is the model's basic-chat readiness proof. It used to live in the server process
 * only, so every restart cost every person a re-activation. This module keeps the fact in a private
 * file beside `keiko.config.json` and gives it back at the next start WITHOUT sending a request
 * (startup loads no model): the record is trusted only while its whole binding still holds.
 *
 *  - the installation: the record carries a digest of this installation's identity;
 *  - the configuration of the model: a digest of its endpoint, provider protocol and model id;
 *  - the credential: a digest salted with the installation identity, never the credential itself.
 *
 * Any mismatch discards the record and the model is inactive until a person activates it again.
 * An update keeps the record (owner decision 2026-12-18: only a new installation forgets): the
 * product version it carries is only restamped, and a model that fails after an update is discarded
 * by its proven failure like at any other time.
 * The file holds digests and times only: no credential, endpoint, model id or path.
 */

export const MODEL_ACTIVATION_FILE = "model-activations.json";
// Version 2: the credential hash is a memory-hard scrypt derivation, not a plain SHA-256. A
// version 1 record is discarded whole and never migrated.
const SCHEMA_VERSION = 2;
const PREVIOUS_SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 262_144;
const MAX_ENTRIES = 512;

/** A withheld sync replays only a model that was already wanted; an allowed one replays all. */
function stillWanted(
  additions: "allowed" | "withheld",
  before: ReadonlySet<string>,
  key: string,
): boolean {
  return additions === "allowed" || before.has(key);
}

/**
 * Withheld, a model the record does not hold adds nothing. One an earlier change withheld stays
 * withheld even when its stored entry is gone (a withdrawn record), so no settle writes it later.
 */
function withheldWithoutEntry(
  held: ReadonlySet<string>,
  key: string,
): { saved: false; withheld?: true } {
  return held.has(key) ? { saved: false, withheld: true } : { saved: false };
}

/** Files one model's plan into the record being built; true when it saved a new entry. */
function collectPlanned(
  key: string,
  planned: { entry?: StoredActivation; binding?: Binding; saved: boolean; withheld?: true },
  into: {
    readonly next: Map<string, StoredActivation>;
    readonly bindings: Map<string, Binding>;
    readonly withheld: Set<string>;
  },
): boolean {
  if (planned.withheld) into.withheld.add(key);
  if (planned.entry !== undefined) into.next.set(key, planned.entry);
  if (planned.binding !== undefined) into.bindings.set(key, planned.binding);
  return planned.saved;
}

export const ACTIVATION_DISCARD_REASONS = [
  "first-start",
  "unreadable",
  "format-changed",
  "capacity",
  "foreign-installation",
  "configuration-changed",
  "credential-changed",
  "deactivated",
  "invalidated",
] as const;
export type ActivationDiscardReason = (typeof ACTIVATION_DISCARD_REASONS)[number];

/** Why the activated set shrank while the server was running. */
export type ActivationRemovalReason = Extract<
  ActivationDiscardReason,
  "deactivated" | "invalidated" | "configuration-changed"
>;

// `kept`: the record could not be read just now, so it stays as it is and is read again later.
const ACTIVATION_CHANGES = ["restored", "discarded", "saved", "kept"] as const;

const MODEL_ACTIVATION_PERSISTENCE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.activation.persistence",
  category: "gateway",
  owner: "keiko-server",
  emitter: "model-activation-memory.logActivationChange",
  fields: {
    change: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ACTIVATION_CHANGES,
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ACTIVATION_DISCARD_REASONS,
    },
    count: { type: "integer", dataClass: "count", required: true },
    // Only when the record was read although the owner check of Windows had no answer.
    ownerCheck: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: OWNER_CHECK_GAPS,
    },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-readiness"],
  proofIds: ["gateway.activation.persistence.line"],
  releaseImpact: "patch",
});

interface StoredActivation {
  /** Digest of the model id salted with the installation identity; the id itself is never stored. */
  readonly modelDigest: string;
  readonly configurationDigest: string;
  readonly credentialDigest: string;
  readonly activatedAt: string;
}

export interface ActivatedModel {
  readonly provider: ModelProviderConfig;
  readonly activatedAt: string;
}

export interface RestoredActivation {
  readonly modelId: string;
  readonly activatedAt: string;
}

export interface ModelActivationMemory {
  /**
   * Reads the record at start and returns the activations whose binding still holds. While the
   * record is `unread`, a later call reads it again.
   */
  readonly restore: (
    providers: readonly ModelProviderConfig[],
    correlationId: string,
  ) => readonly RestoredActivation[];
  /** Brings the record in line with the activated set; `reason` names why a model left it. */
  readonly sync: (
    activated: readonly ActivatedModel[],
    reason: ActivationRemovalReason,
    correlationId: string,
    /** A model's own reason, when one change removed models for different reasons (by model id). */
    removalReasons?: ReadonlyMap<string, ActivationRemovalReason>,
    /** `withheld` records removals only: nothing new is written (a change that failed midway). */
    additions?: "allowed" | "withheld",
  ) => void;
  /** Whether the record could not be read yet; it is then on disk, unchanged and unused. */
  readonly unread: () => boolean;
  /**
   * This process proved or was told that a model is not activated. While the record is `unread`,
   * its entry of that model no longer counts, so a later read never brings the model back.
   */
  readonly forget: (modelId: string, reason: ActivationRemovalReason) => void;
  /** A connection changed again while the record was unread: an undone change must reach it. */
  readonly changedAgain: (modelId: string) => void;
  /**
   * Whether the durable record equals the activated set the last `sync` was given. False after a
   * write that failed: the old record may still hold a model a person took out of use, and the
   * next `sync` (or `settle`) tries again.
   */
  readonly recorded: () => boolean;
  /** Retries a record that could not be written; true when the durable record is now in line. */
  readonly settle: (reason: ActivationRemovalReason, correlationId: string) => boolean;
}

export interface ModelActivationMemoryOptions {
  readonly path: string;
  /** The installation's identity; without one nothing is remembered or restored. */
  readonly installationId: string;
  readonly productVersion: string;
  readonly log: ServerLogSink;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly now?: () => number;
}

function installationDigest(installationId: string): string {
  return sha256Hex(canonicalise({ purpose: "model-activation-installation", installationId }));
}

function configurationDigest(provider: ModelProviderConfig): string {
  const stated: Record<string, string> = {
    modelId: provider.modelId,
    baseUrl: provider.baseUrl,
  };
  const optional = {
    endpointStyle: provider.endpointStyle,
    apiVersion: provider.apiVersion,
    apiKeyHeaderName: provider.apiKeyHeaderName,
    deploymentIdentitySha256: provider.deploymentIdentitySha256,
  };
  for (const [name, value] of Object.entries(optional)) {
    if (value !== undefined) stated[name] = value;
  }
  return sha256Hex(canonicalise(stated));
}

const CREDENTIAL_KDF = { N: 2 ** 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const CREDENTIAL_MEMO_LIMIT = 256;
// Per process only, never persisted or logged. Keyed by the KDF input itself (salt and credential,
// which this process already holds in its configuration), so no fast hash of the credential is ever
// computed: such a hash could be tested against guesses far cheaper than the KDF.
const credentialMemo = new Map<string, string>();

/**
 * The value stored for a credential. The credential may be low-entropy (a gateway's "sk-1234") and
 * the value lands on disk, so it is derived with a memory-hard KDF salted per installation: a plain
 * hash could be brute-forced from the file.
 */
function credentialDigest(installationId: string, provider: ModelProviderConfig): string {
  const salt = canonicalise({ purpose: "model-activation-credential", installationId });
  const memoKey = `${salt}\u0000${provider.apiKey}`;
  const known = credentialMemo.get(memoKey);
  if (known !== undefined) return known;
  const derived = scryptSync(provider.apiKey, salt, 32, CREDENTIAL_KDF).toString("hex");
  if (credentialMemo.size >= CREDENTIAL_MEMO_LIMIT) credentialMemo.clear();
  credentialMemo.set(memoKey, derived);
  return derived;
}

function modelDigest(installationId: string, modelId: string): string {
  return sha256Hex(canonicalise({ purpose: "model-activation-model", installationId, modelId }));
}

function bindingOf(
  installationId: string,
  provider: ModelProviderConfig,
  activatedAt: string,
): StoredActivation {
  return {
    modelDigest: modelDigest(installationId, provider.modelId),
    configurationDigest: configurationDigest(provider),
    credentialDigest: credentialDigest(installationId, provider),
    activatedAt,
  };
}

/**
 * Whether a model's connection is the same one an activation was proven against: the same
 * configuration digest and the same credential. A replaced configuration keeps exactly these.
 */
export function sameActivationBinding(
  left: ModelProviderConfig,
  right: ModelProviderConfig,
): boolean {
  return configurationDigest(left) === configurationDigest(right) && left.apiKey === right.apiKey;
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function parseEntry(value: unknown): StoredActivation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { activatedAt } = record;
  if (!isDigest(record.modelDigest)) return undefined;
  if (typeof activatedAt !== "string" || Number.isNaN(Date.parse(activatedAt))) return undefined;
  if (!isDigest(record.configurationDigest) || !isDigest(record.credentialDigest)) return undefined;
  return {
    modelDigest: record.modelDigest,
    activatedAt,
    configurationDigest: record.configurationDigest,
    credentialDigest: record.credentialDigest,
  };
}

interface StoredFile {
  readonly productVersion: string;
  readonly entries: readonly StoredActivation[];
  /** Stored entries that did not parse, and entries past the bound a restart reads. */
  readonly malformed: number;
  readonly overflow: number;
}

interface Binding {
  readonly configurationDigest: string;
  readonly apiKey: string;
}

type ReadOutcome =
  | { readonly kind: "none" }
  | {
      readonly kind: "unreadable" | "format-changed" | "foreign-installation";
      /** How many stored entries the record held, 0 only when that is truly unknown. */
      readonly entries: number;
    }
  | StoredFileOutcome;
interface StoredFileOutcome {
  readonly kind: "file";
  readonly file: StoredFile;
}
interface ReadRecord {
  /** Absent when the file could not be read just now: nothing is known about the record. */
  readonly outcome?: ReadOutcome | undefined;
  readonly ownerCheck?: OwnerCheckGap | undefined;
}

/** The stored entry count as the file declares it, never capped: a discard reports what it lost. */
function entryCountOf(record: Record<string, unknown>): number {
  return Array.isArray(record.entries) ? record.entries.length : 0;
}

function parseFile(raw: Buffer, installation: string): ReadOutcome {
  // A malformed file throws here; the reader reports it and treats the record as unreadable.
  const parsed: unknown = JSON.parse(raw.toString("utf8"));
  if (typeof parsed !== "object" || parsed === null) return { kind: "unreadable", entries: 0 };
  const record = parsed as Record<string, unknown>;
  const entries = entryCountOf(record);
  if (record.schemaVersion === PREVIOUS_SCHEMA_VERSION) return { kind: "format-changed", entries };
  if (record.schemaVersion !== SCHEMA_VERSION) return { kind: "unreadable", entries };
  if (record.installation !== installation) return { kind: "foreign-installation", entries };
  const { productVersion } = record;
  if (typeof productVersion !== "string" || !Array.isArray(record.entries))
    return { kind: "unreadable", entries };
  const kept = record.entries
    .slice(0, MAX_ENTRIES)
    .map(parseEntry)
    .filter((entry): entry is StoredActivation => entry !== undefined);
  const considered = Math.min(record.entries.length, MAX_ENTRIES);
  return {
    kind: "file",
    file: {
      productVersion,
      entries: kept,
      malformed: considered - kept.length,
      overflow: record.entries.length - considered,
    },
  };
}

function countDropped(counts: Map<ActivationDiscardReason, number>, file: StoredFile): void {
  if (file.malformed > 0) counts.set("unreadable", file.malformed);
  if (file.overflow > 0) counts.set("capacity", file.overflow);
}

function sameBinding(left: StoredActivation, right: StoredActivation): boolean {
  return (
    left.configurationDigest === right.configurationDigest &&
    left.credentialDigest === right.credentialDigest
  );
}

function reportActivationFailure(
  options: ModelActivationMemoryOptions,
  operation: string,
  error: unknown,
  correlationId: string,
): void {
  emitServerDiagnostic(
    options.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation,
      source: "model-activation-memory",
      error,
      redact: () => "Keiko could not read or write its record of activated models.",
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
  );
}

export function createModelActivationMemory(
  options: ModelActivationMemoryOptions,
): ModelActivationMemory {
  return new FileModelActivationMemory(options);
}

class FileModelActivationMemory implements ModelActivationMemory {
  /** What the file holds now: advanced only by a write that succeeded (or by removing the file). */
  private durable = new Map<string, StoredActivation>();
  /** The activated set the last `sync` asked for, kept so `settle` can retry a failed write. */
  private desired: readonly ActivatedModel[] = [];
  /** The connection each stored model was bound with, so an unchanged one derives nothing again. */
  private readonly bound = new Map<
    string,
    { readonly configurationDigest: string; readonly apiKey: string }
  >();
  /** The bindings the next successful write makes durable; never trusted before it lands. */
  private plannedBindings = new Map<
    string,
    { readonly configurationDigest: string; readonly apiKey: string }
  >();
  /** Models whose changed binding a withheld change kept out of the record; a settle keeps them out. */
  private withheldKeys: ReadonlySet<string> = new Set();
  /** The overflow count last reported by this instance, so an unchanged one is not repeated. */
  private reportedOverflow = 0;
  private unrecorded = false;
  /** The file may still hold a record this start could not replace or withdraw. */
  private rewritePending = false;
  /** The pending rewrite only drops entries the reader skipped: a failed write never withdraws. */
  private droppedOnly = false;
  private recordUnread = false;
  /** Models this process found not activated while the record was unread, by digest. */
  private readonly forgotten = new Map<string, ActivationRemovalReason>();
  private readonly installation: string;

  public constructor(private readonly options: ModelActivationMemoryOptions) {
    this.installation = installationDigest(options.installationId);
  }

  public restore(
    providers: readonly ModelProviderConfig[],
    correlationId: string,
  ): readonly RestoredActivation[] {
    const { outcome, ownerCheck } = this.read(correlationId);
    if (outcome === undefined) return [];
    this.recordUnread = false;
    const { counts, restored } = this.classify(outcome, providers);
    const entries = new Map(restored.map(({ entry }) => [entry.modelDigest, entry]));
    this.durable = entries;
    // What the process now treats as activated, so a settle before the first sync keeps it.
    this.desired = restored.map(({ entry, provider }) => ({
      provider,
      activatedAt: entry.activatedAt,
    }));
    this.plannedBindings = new Map(
      restored.map(({ entry, provider }) => [
        entry.modelDigest,
        { configurationDigest: entry.configurationDigest, apiKey: provider.apiKey },
      ]),
    );
    this.commitBindings();
    this.forgotten.clear();
    this.logChange("restored", undefined, restored.length, correlationId, ownerCheck);
    for (const [reason, count] of counts)
      this.logChange("discarded", reason, count, correlationId, ownerCheck);
    // A record every entry of which was restored is already what the file should hold: rewriting it
    // is redundant, and a failed redundant write must never withdraw a valid record.
    // A missing file writes nothing; every other discard, even one of zero entries, rewrites.
    const invalidates = [...counts.keys()].some((reason) => reason !== "first-start");
    if (invalidates && !this.write(entries, correlationId)) {
      // The discard of an incompatible record did not land: keep it pending, never call it done.
      this.rewritePending = true;
      // A valid record that only carries dropped entries is never withdrawn; it stays pending.
      this.droppedOnly = this.onlyReaderDropped(outcome, counts);
      if (!this.droppedOnly) this.withdrawRecord(entries, new Map(), correlationId);
    } else if (!invalidates && this.fromOtherVersion(outcome)) {
      // An update keeps the activations; the record only takes the new version. A failed restamp
      // changes nothing the next start needs, so it is reported and never withdraws the record.
      this.write(entries, correlationId);
    }
    return restored.map(({ entry, provider }) => ({
      modelId: provider.modelId,
      activatedAt: entry.activatedAt,
    }));
  }

  public unread(): boolean {
    return this.recordUnread;
  }

  public forget(modelId: string, reason: ActivationRemovalReason): void {
    if (this.recordUnread)
      this.forgotten.set(modelDigest(this.options.installationId, modelId), reason);
  }

  /** A changed connection changes once more: it may now match the stored binding again. */
  public changedAgain(modelId: string): void {
    const digest = modelDigest(this.options.installationId, modelId);
    if (this.forgotten.get(digest) === "configuration-changed") this.rewritePending = true;
  }

  public recorded(): boolean {
    return !this.unrecorded;
  }

  public settle(reason: ActivationRemovalReason, correlationId: string): boolean {
    // A binding an earlier change withheld stays withheld: a retry replays what was wanted.
    this.apply(this.desired, reason, correlationId, undefined, "allowed", this.withheldKeys);
    return !this.unrecorded;
  }

  public sync(
    activated: readonly ActivatedModel[],
    reason: ActivationRemovalReason,
    correlationId: string,
    removalReasons?: ReadonlyMap<string, ActivationRemovalReason>,
    additions: "allowed" | "withheld" = "allowed",
  ): void {
    // A further failed change keeps what an earlier one withheld; a regular sync recomputes it.
    const held = additions === "withheld" ? this.withheldKeys : new Set<string>();
    this.apply(activated, reason, correlationId, removalReasons, additions, held);
  }

  private apply(
    activated: readonly ActivatedModel[],
    reason: ActivationRemovalReason,
    correlationId: string,
    removalReasons: ReadonlyMap<string, ActivationRemovalReason> | undefined,
    additions: "allowed" | "withheld",
    held: ReadonlySet<string>,
  ): void {
    const { next, saved, overflow, bindings, kept, withheld } = this.plan(
      activated,
      additions,
      held,
    );
    this.plannedBindings = bindings;
    this.desired = kept;
    this.withheldKeys = withheld;
    this.reportCapacity(overflow, correlationId);
    const removed = this.removalsByReason(next, reason, removalReasons);
    const removedCount = [...removed.values()].reduce((sum, count) => sum + count, 0);
    // Still unread, the record is given up only for a change that must reach the disk. A changed
    // connection need not as long as it stays changed: its stored binding no longer matches when the
    // record is read (`changedAgain` covers a change that is undone).
    const mustReachDisk = [...this.forgotten.values()].some(
      (why) => why !== "configuration-changed",
    );
    if (this.recordUnread && mustReachDisk) this.rewritePending = true;
    const stale = this.rewritePending;
    if (saved === 0 && removedCount === 0 && !stale) {
      // Nothing to write, but a rebind to an identical stored value is still worth remembering.
      this.commitBindings();
      this.unrecorded = false;
      return;
    }
    if (this.write(next, correlationId)) {
      this.durable = next;
      this.commitBindings();
      this.unrecorded = false;
      this.rewritePending = false;
      this.droppedOnly = false;
      this.giveUpUnread(correlationId);
      this.logWritten(removed, saved, correlationId);
    } else this.afterFailedWrite(next, removed, saved, correlationId);
  }

  /** The record was replaced without ever being read: how many entries it held is not known. */
  private giveUpUnread(correlationId: string): void {
    if (!this.recordUnread) return;
    this.recordUnread = false;
    this.forgotten.clear();
    this.logChange("discarded", "unreadable", 0, correlationId, undefined, "unknown");
  }

  /** Reports what the bound refused, on every path, once per distinct count of this instance. */
  private reportCapacity(overflow: number, correlationId: string): void {
    if (overflow > 0 && overflow !== this.reportedOverflow)
      this.logChange("discarded", "capacity", overflow, correlationId);
    this.reportedOverflow = overflow;
  }

  /**
   * A write failed. A removal withdraws the record; so does a stale one, unless it only drops
   * entries the reader skipped, which leaves the on-disk record correct and still recorded.
   */
  private afterFailedWrite(
    next: ReadonlyMap<string, StoredActivation>,
    removed: ReadonlyMap<ActivationRemovalReason, number>,
    saved: number,
    correlationId: string,
  ): void {
    const removals = removed.size > 0;
    if (removals || (this.rewritePending && !this.droppedOnly))
      this.withdrawRecord(next, removed, correlationId);
    else if (!this.droppedOnly || saved > 0) this.unrecorded = true;
  }

  private logWritten(
    removed: ReadonlyMap<ActivationRemovalReason, number>,
    saved: number,
    correlationId: string,
  ): void {
    this.logRemovals(removed, correlationId);
    if (saved > 0) this.logChange("saved", undefined, saved, correlationId);
  }

  /**
   * The record the activated set needs. A model whose connection is the one it was stored with
   * derives nothing again: only a new or changed one pays for its credential derivation. At most
   * `MAX_ENTRIES` are stored, which is exactly what a restart reads back; the rest is counted.
   * With additions withheld a model the record does not hold (or holds under another binding) is
   * left out instead of written.
   */
  private plan(
    activated: readonly ActivatedModel[],
    additions: "allowed" | "withheld",
    held: ReadonlySet<string>,
  ): {
    readonly next: Map<string, StoredActivation>;
    readonly saved: number;
    readonly overflow: number;
    readonly bindings: Map<string, Binding>;
    /** The activated models a later settle replays: a model past the capacity stays, unsaved. */
    readonly kept: ActivatedModel[];
    /** The models whose changed binding was kept out of the record in this plan. */
    readonly withheld: Set<string>;
  } {
    const next = new Map<string, StoredActivation>();
    const bindings = new Map<string, Binding>();
    const kept: ActivatedModel[] = [];
    const withheld = new Set<string>();
    const before = new Set(
      this.desired.map((model) => modelDigest(this.options.installationId, model.provider.modelId)),
    );
    let saved = 0;
    let overflow = 0;
    for (const model of activated) {
      const key = modelDigest(this.options.installationId, model.provider.modelId);
      if (next.size >= MAX_ENTRIES) {
        overflow += 1;
        // Past the capacity a withheld binding stays withheld, so freed capacity never writes it.
        if (held.has(key)) withheld.add(key);
        // Past the capacity too, a withheld sync keeps only what was already wanted.
        if (stillWanted(additions, before, key)) kept.push(model);
        continue;
      }
      const planned = this.planModel(key, model, additions, held);
      if (collectPlanned(key, planned, { next, bindings, withheld })) saved += 1;
      // A withheld sync drops an addition it never saw before, but keeps what was already wanted.
      if (planned.entry !== undefined || stillWanted(additions, before, key)) kept.push(model);
    }
    return { next, saved, overflow, bindings, kept, withheld };
  }

  /** The entry one model needs: its stored one when still bound the same way, else a new one. */
  private planModel(
    key: string,
    model: ActivatedModel,
    requested: "allowed" | "withheld",
    held: ReadonlySet<string>,
  ): { entry?: StoredActivation; binding?: Binding; saved: boolean; withheld?: true } {
    const additions = held.has(key) ? "withheld" : requested;
    const known = this.durable.get(key);
    if (known !== undefined && this.unchanged(key, model.provider))
      return { entry: known, saved: false };
    if (known === undefined && additions === "withheld") return withheldWithoutEntry(held, key);
    const entry = bindingOf(this.options.installationId, model.provider, model.activatedAt);
    const binding = {
      configurationDigest: entry.configurationDigest,
      apiKey: model.provider.apiKey,
    };
    if (known !== undefined && sameBinding(known, entry))
      return { entry: known, binding, saved: false };
    // Withheld, a changed binding keeps the stored entry: the model is live, and nothing is added.
    if (known !== undefined && additions === "withheld")
      return { entry: known, saved: false, withheld: true };
    return { entry, binding, saved: true };
  }

  /** Trusts the planned bindings only for what the file now holds, and forgets the rest. */
  private commitBindings(): void {
    for (const [key, binding] of this.plannedBindings)
      if (this.durable.has(key)) this.bound.set(key, binding);
    for (const key of this.bound.keys()) if (!this.durable.has(key)) this.bound.delete(key);
  }

  private unchanged(key: string, provider: ModelProviderConfig): boolean {
    const known = this.bound.get(key);
    return (
      known?.apiKey === provider.apiKey &&
      known.configurationDigest === configurationDigest(provider)
    );
  }

  /** The stored models the next set drops, counted per reason (a model's own reason, else `reason`). */
  private removalsByReason(
    next: ReadonlyMap<string, StoredActivation>,
    reason: ActivationRemovalReason,
    removalReasons: ReadonlyMap<string, ActivationRemovalReason> | undefined,
  ): Map<ActivationRemovalReason, number> {
    const byKey = new Map<string, ActivationRemovalReason>();
    for (const [modelId, own] of removalReasons ?? [])
      byKey.set(modelDigest(this.options.installationId, modelId), own);
    const counts = new Map<ActivationRemovalReason, number>();
    for (const key of this.durable.keys()) {
      if (next.has(key)) continue;
      const own = byKey.get(key) ?? reason;
      counts.set(own, (counts.get(own) ?? 0) + 1);
    }
    return counts;
  }

  private logRemovals(
    removed: ReadonlyMap<ActivationRemovalReason, number>,
    correlationId: string,
  ): void {
    for (const [reason, count] of removed)
      this.logChange("discarded", reason, count, correlationId);
  }

  /**
   * A removal the file could not take must not come back at the next start. Removing the whole
   * file makes the old record unusable (every activation then needs its re-activation, the safe
   * side); when even that fails the record stays unrecorded and the next change retries. The
   * models that stay activated are written once more right after, so they survive a restart.
   */
  private withdrawRecord(
    next: ReadonlyMap<string, StoredActivation>,
    removed: ReadonlyMap<ActivationRemovalReason, number>,
    correlationId: string,
  ): void {
    try {
      rmSync(this.options.path, { force: true });
    } catch (error) {
      reportActivationFailure(this.options, "gateway.activation.withdraw", error, correlationId);
      this.unrecorded = true;
      return;
    }
    this.durable = new Map();
    this.commitBindings();
    this.unrecorded = false;
    this.rewritePending = false;
    this.droppedOnly = false;
    this.giveUpUnread(correlationId);
    this.logRemovals(removed, correlationId);
    if (next.size > 0 && this.write(next, correlationId)) {
      this.durable = new Map(next);
      this.commitBindings();
      this.logChange("saved", undefined, next.size, correlationId);
    }
  }

  private fromOtherVersion(outcome: ReadOutcome): boolean {
    return outcome.kind === "file" && outcome.file.productVersion !== this.options.productVersion;
  }

  /** Whether the only reasons to rewrite are entries the reader dropped from a current record. */
  private onlyReaderDropped(
    outcome: ReadOutcome,
    counts: ReadonlyMap<ActivationDiscardReason, number>,
  ): boolean {
    if (outcome.kind !== "file") return false;
    return [...counts.keys()].every((reason) => reason === "unreadable" || reason === "capacity");
  }

  private classify(
    outcome: ReadOutcome,
    providers: readonly ModelProviderConfig[],
  ): {
    readonly counts: Map<ActivationDiscardReason, number>;
    readonly restored: {
      readonly entry: StoredActivation;
      readonly provider: ModelProviderConfig;
    }[];
  } {
    const counts = new Map<ActivationDiscardReason, number>();
    const restored: { readonly entry: StoredActivation; readonly provider: ModelProviderConfig }[] =
      [];
    if (outcome.kind === "none") counts.set("first-start", 0);
    else if (outcome.kind !== "file") counts.set(outcome.kind, outcome.entries);
    else {
      for (const entry of outcome.file.entries) {
        const { reason, provider } = this.verdict(entry, providers);
        if (reason === undefined && provider !== undefined) restored.push({ entry, provider });
        else if (reason !== undefined) counts.set(reason, (counts.get(reason) ?? 0) + 1);
      }
      // Entries the reader dropped are counted, so the record is rewritten without them.
      countDropped(counts, outcome.file);
    }
    return { counts, restored };
  }

  private verdict(
    entry: StoredActivation,
    providers: readonly ModelProviderConfig[],
  ): { readonly reason?: ActivationDiscardReason; readonly provider?: ModelProviderConfig } {
    const provider = providers.find(
      (candidate) =>
        modelDigest(this.options.installationId, candidate.modelId) === entry.modelDigest,
    );
    const forgotten = this.forgotten.get(entry.modelDigest);
    if (forgotten !== undefined) return { reason: forgotten };
    if (provider === undefined) return { reason: "configuration-changed" };
    if (configurationDigest(provider) !== entry.configurationDigest)
      return { reason: "configuration-changed" };
    if (credentialDigest(this.options.installationId, provider) !== entry.credentialDigest)
      return { reason: "credential-changed" };
    return { provider };
  }

  private read(correlationId: string): ReadRecord {
    if (!existsSync(this.options.path)) return { outcome: { kind: "none" } };
    let ownerCheck: OwnerCheckGap | undefined;
    try {
      const record = readModelMemoryFile(
        this.options.path,
        MAX_FILE_BYTES,
        this.recordUnread ? "request" : "start",
      );
      if (record === undefined) return { outcome: { kind: "none" } };
      ownerCheck = record.ownerCheck;
      return { outcome: parseFile(record.bytes, this.installation), ownerCheck };
    } catch (error) {
      if (error instanceof ModelMemoryFileUnread) return this.keepUnread(error, correlationId);
      reportActivationFailure(this.options, "gateway.activation.restore", error, correlationId);
      return { outcome: { kind: "unreadable", entries: 0 }, ownerCheck };
    }
  }

  /** Reported once per process: every later change tries the read again. */
  private keepUnread(error: ModelMemoryFileUnread, correlationId: string): ReadRecord {
    if (!this.recordUnread) {
      reportActivationFailure(this.options, "gateway.activation.restore", error, correlationId);
      this.logChange("kept", undefined, 0, correlationId, undefined, "unknown");
    }
    this.recordUnread = true;
    return {};
  }

  private write(entries: ReadonlyMap<string, StoredActivation>, correlationId: string): boolean {
    try {
      savePrivateJson(this.options.path, {
        schemaVersion: SCHEMA_VERSION,
        installation: this.installation,
        productVersion: this.options.productVersion,
        entries: [...entries.values()],
      });
      return true;
    } catch (error) {
      reportActivationFailure(this.options, "gateway.activation.persist", error, correlationId);
      return false;
    }
  }

  private logChange(
    change: (typeof ACTIVATION_CHANGES)[number],
    reason: ActivationDiscardReason | undefined,
    count: number,
    correlationId: string,
    ownerCheck?: OwnerCheckGap,
    completeness: "complete" | "unknown" = "complete",
  ): void {
    this.options.log.write(
      activityLogEvent(
        MODEL_ACTIVATION_PERSISTENCE_OPERATION,
        { correlationId },
        {
          change,
          ...(reason === undefined ? {} : { reason }),
          count,
          ...(ownerCheck === undefined ? {} : { ownerCheck }),
          completeness,
          loss: "none",
        },
      ),
    );
  }
}

interface ObservationLike {
  readonly generation: number;
  readonly checkedAt: string;
  readonly conversationCheckedAt?: string | undefined;
  readonly fields: { readonly conversationReady?: boolean | undefined };
}

/**
 * The activated models of a runtime: a ready observation of the current configuration generation
 * for a model that is still configured. This one rule is what the whole chain (offering, election,
 * admission) already reads, so the record can never disagree with it.
 */
export function activatedModelsOf(
  observations: ReadonlyMap<string, ObservationLike>,
  generation: number,
  providers: readonly ModelProviderConfig[],
): readonly ActivatedModel[] {
  const activated: ActivatedModel[] = [];
  for (const provider of providers) {
    const observation = observations.get(provider.modelId);
    if (observation?.generation !== generation || observation.fields.conversationReady !== true)
      continue;
    activated.push({
      provider,
      activatedAt: observation.conversationCheckedAt ?? observation.checkedAt,
    });
  }
  return activated;
}
