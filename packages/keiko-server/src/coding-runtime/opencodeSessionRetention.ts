import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
} from "../diagnostics-log.js";
import { processServerLogSinkFor } from "../process-log-sink.js";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
  type BigIntStats,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";
import {
  compareCodingWorkbenchModeAuthority,
  isCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";

import {
  inspectWindowsOwnerPrivateFiles,
  protectWindowsOwnerPrivateFile,
  windowsOwnerPrivateVerdict,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  openSafeArtifactFile,
  SafeArtifactFileError,
  syncSafeArtifactDirectory,
  verifySafeArtifactFileDescriptor,
  type OpenSafeArtifactFileOptions,
} from "@oscharko-dev/keiko-security/fs-hardening";

import { NATIVE_SESSION_ANCESTRY_MAX_DEPTH } from "./opencodeNativeSessionTree.js";
import {
  AUTOMATION_ID_PATTERN,
  RETIRED_SCHEDULE_ID_PATTERN,
  RETAINED_SCHEDULE_MAX,
  UNADMITTED_AUTOMATION_PREDICATE,
} from "./opencodeAutomationRows.js";
import { openCodeContractVersion } from "./opencodeRuntimeVersions.js";
import {
  OPENCODE_PERSISTENCE_SCHEMAS,
  OPENCODE_PERSISTENCE_TABLE_CLASSES,
  OPENCODE_PROCESS_LIFETIME_ROWS,
  type OpenCodePersistenceTableClass,
} from "./opencodePersistenceContract.js";

/**
 * Server-owned retention of a settled native run's own session state (S02/S03, #3904).
 *
 * A native run keeps its OpenCode database in a private, per-run state directory that is deleted
 * when the run is disposed. To let the next run of the same Coding History task resume the
 * runtime's own session instead of replaying a bounded excerpt of Coding History, a run that
 * settled normally leaves a compacted copy of that database here, bound to the task, the workspace,
 * the pinned runtime version and the model window it was built under. One entry per task; bounded
 * in size, number and age; never inside a workspace.
 *
 * Nothing here is authority. The copy is audited so that it carries no saved permission grant, no
 * credential, no queued input and no staged undo, and a resumed run mints its own authority and
 * capabilities exactly like a fresh one. Anything that does not match the run that asks for it is
 * refused with a closed reason, and the run falls back to a fresh session with Coding History
 * context. The module reads no database content: it counts rows and compares identities. The one
 * owner that reads or edits a retained session's schedules does so through `readEntry` and
 * `editEntry` (`opencodeRetainedSchedules.ts`).
 */

const MIB = 1024 * 1024;

export interface RetainedSessionLimits {
  readonly maxDatabaseBytes: number;
  readonly maxTotalBytes: number;
  readonly maxEntries: number;
  readonly maxAgeMs: number;
  readonly maxManifestBytes: number;
  /**
   * Messages in the session. The runtime's history read, which every run makes again and again,
   * refuses a longer session, so a longer one is not retained into a run that could not start.
   */
  readonly maxMessages: number;
}

export const RETAINED_SESSION_LIMITS: RetainedSessionLimits = Object.freeze({
  /** One entry's database. A larger runtime database is not retained. */
  maxDatabaseBytes: 128 * MIB,
  /** Every entry together; the oldest entries are removed first. */
  maxTotalBytes: 512 * MIB,
  maxEntries: 32,
  /** An entry older than this is removed unread. */
  maxAgeMs: 14 * 24 * 60 * 60 * 1000,
  /** Room for a session's memory provenance (#4698 review): 128 ids of up to 256 characters. */
  maxManifestBytes: 64 * 1024,
  maxMessages: 3000,
});

const MANIFEST_SCHEMA_VERSION = 1;
const MANIFEST_FILE = "manifest.json";
const DATABASE_FILE = "opencode.db";
const ENTRY_NAME = /^[a-f0-9]{64}$/u;
const WAKE_FENCE_PREFIX = ".wake-fenced-";
// Old fences have one name per task. New fences have a separate name for each handoff.
const WAKE_FENCE_NAME = /^\.wake-fenced-(?:[a-f0-9]{16}-)?([a-f0-9]{64})$/u;
const WAKE_FENCE_MARKER_BYTE = 0x21; // "!"
/** What an interrupted retain leaves behind: a staging directory or an entry moved aside. */
const INTERRUPTED_ENTRY = /^\.(?:staging|replaced)-[a-f0-9]{16}$/u;
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,251}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const RUNTIME_VERSION = /^\d+\.\d+\.\d+$/u;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const HASH_CHUNK_BYTES = MIB;

/** The closed vocabulary the Activity Log and the caller use for every refusal. */
export type RetentionRefusal =
  | "database-missing"
  | "database-oversized"
  | "copy-failed"
  | "schema-unknown"
  | "grant-present"
  | "credential-present"
  | "pending-input"
  | "revert-staged"
  | "session-mismatch"
  | "no-retained-state"
  | "integrity-failed"
  | "expired"
  | "version-changed"
  | "workspace-changed"
  | "window-shrunk"
  | "model-route-changed";

/**
 * Which audit check refused a copy as `schema-unknown`, so a refusal names the table or read that
 * failed without naming any content: rows in a table Keiko does not model, a copy SQLite cannot
 * read, a database or table the audit cannot read as it expects, a count that is not one, or a
 * schema that is not the producer's persistence contract for the session's runtime version.
 */
export type RetentionAuditCheck =
  | "kv-rows"
  | "workspace-rows"
  | "machine-rows"
  | "job-rows"
  | "blob-rows"
  | "schedule-rows"
  | "space-rows"
  | "copy-unreadable"
  | "audit-unreadable"
  | "count-invalid"
  | "schema-drift";

/** The workspace a fork's target was provisioned from, and where its session was retained. */
export interface RetainedSessionSource {
  readonly workspaceKey: string;
  readonly directory: string;
}

/** What a retained entry is valid for. A resume must present the same task, workspace and version. */
export interface RetainedSessionBinding {
  readonly continuationRouteDigest?: string | undefined;
  readonly taskId: string;
  /** A digest of the workspace identity (id and canonical root); never the root itself. */
  readonly workspaceKey: string;
  readonly runtimeVersion: string;
  /** The input window the history was built under; a smaller window cannot take it back. */
  readonly maxInputTokens: number;
}

/**
 * Per schedule of the retained session, the narrowest autonomy mode a run that held it was in
 * (#4271, ADR-0137 D10): the consent a scheduled wake is bounded by. Keyed by the schedule's id.
 */
export type RetainedScheduleModes = Readonly<Record<string, CodingWorkbenchMode>>;

/**
 * One memory whose text a retained session may hold: its id and the digest of the body it got.
 * `possible` marks text the session may hold without Keiko knowing it reached the model (a fork cut
 * before the session read it): a session continued from it holds that text only possibly as well.
 */
export interface RetainedMemoryUse {
  readonly memoryId: string;
  readonly bodySha256: string;
  readonly possible?: true;
  /**
   * The record reached the run as an earlier value another memory's entry showed: it holds only
   * while it still reads as that superseded record (#4698 review).
   */
  readonly role?: "earlier";
}

/**
 * Which memory text a retained session may hold (#4698 review). OpenCode replays a session's earlier
 * tool results and context to the model, and its history cannot be scrubbed through public
 * surfaces, so a session whose memory text no longer holds never continues: the run falls back to a
 * fresh session. `complete: false` means Keiko cannot name every such memory, which never continues
 * either; an entry retained before this record existed reads as that.
 */
export interface RetainedMemoryProvenance {
  readonly memories: readonly RetainedMemoryUse[];
  readonly complete: boolean;
}

export type RetainedMemoryRefusal = "memory-withdrawn" | "memory-provenance-unknown";

/** A session holds at most this many named memories; beyond it its provenance is incomplete. */
export const RETAINED_MEMORY_PROVENANCE_MAX = 128;
const MEMORY_ID_MAX_CHARS = 256;

export interface RetainedSessionManifest extends RetainedSessionBinding {
  readonly schemaVersion: typeof MANIFEST_SCHEMA_VERSION;
  readonly sessionId: string;
  readonly databaseBytes: number;
  readonly databaseSha256: string;
  readonly retainedAtMs: number;
  /** The run whose private database was copied. Older entries lack this provenance. */
  readonly retainedByRunId?: string | undefined;
  /** Absent when the session holds no schedule. */
  readonly scheduleModes?: RetainedScheduleModes | undefined;
  /** The exact fenced predecessor this audited Wake continued, if it released the lease. */
  readonly wakeFenceSha256?: string | undefined;
  /** The memory text the session may hold; absent on an entry retained before it was recorded. */
  readonly memoryProvenance?: RetainedMemoryProvenance | undefined;
}

export type RetainResult =
  | {
      readonly ok: true;
      readonly databaseBytes: number;
      readonly messageCount: number;
      /** The subagent sessions retained under the run's own session (#4546). */
      readonly subagentSessionCount: number;
      readonly entryCount: number;
      readonly prunedCount: number;
      /** Entries a pruning wanted gone but a process holds open; the next pruning retries them. */
      readonly blockedCount: number;
    }
  | {
      readonly ok: false;
      readonly reason: RetentionRefusal;
      readonly check?: RetentionAuditCheck | undefined;
    };

/** The exact predecessor retired from the retained store before a scheduled handoff. */
export interface RetainedWakePredecessor {
  readonly scheduleModes: RetainedScheduleModes | undefined;
  /** Only a definitive refusal to release the lease can make the original eligible again. */
  readonly restore: () => void;
}

type WakePredecessorLease = Pick<RetainedWakePredecessor, "scheduleModes">;

interface WakeFenceReceipt {
  readonly taskId: string;
  readonly sessionId: string;
  readonly sha256: string;
}

// Only a real scheduled checkout can issue the receipt passed back after a confirmed release.
const wakeFenceReceipts = new WeakMap<WakePredecessorLease, WakeFenceReceipt>();

export type CheckoutResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly databaseBytes: number;
      readonly messageCount: number;
      readonly ageMs: number;
      /** Present when the session was retained at its fork source's location, not the asker's. */
      readonly sourceDirectory?: string;
      /** A scheduled wake retires this exact predecessor before giving up the scheduler hold. */
      readonly fenceWakePredecessor?: () => RetainedWakePredecessor;
      /** The memory text the session may hold; absent when the entry never recorded it. */
      readonly memoryProvenance?: RetainedMemoryProvenance;
    }
  | {
      readonly ok: false;
      readonly reason: RetentionRefusal | RetainedMemoryRefusal | "wake-predecessor-fenced";
      /** The refusal can never become valid, so the entry was removed. */
      readonly removed: boolean;
    };

export type EditEntryResult<Value> =
  | { readonly ok: true; readonly value: Value }
  | {
      readonly ok: false;
      readonly reason: "no-retained-state" | "integrity-failed" | "schema-unknown";
    };

export interface PruneResult {
  readonly expired: number;
  readonly orphaned: number;
  readonly invalid: number;
  readonly quota: number;
  /** Entries left in place because removal or successor durability failed; pruning retries them. */
  readonly blocked: number;
  readonly entryCount: number;
}

interface RetainedSessionRemovalOptions {
  /** Used by ordinary run disposal. An uncertain wake remains fenced until recovery or replacement. */
  readonly preserveFencedWake?: true;
}

type RetainedSessionPruningFacts = Pick<
  RetainedSessionManifest,
  "taskId" | "databaseBytes" | "retainedAtMs"
>;

type FencedWakePruningFacts = RetainedSessionPruningFacts & WakeFenceReceipt;

export interface RetainedSessionStore {
  /**
   * Copies the run's settled database into the task's entry after auditing the copy. The source is
   * only read; an existing entry of the task is replaced as a whole or left as it was.
   */
  retain(input: {
    readonly binding: RetainedSessionBinding;
    readonly sessionId: string;
    readonly directory: string;
    readonly sourceDatabase: string;
    readonly retainedByRunId?: string | undefined;
    /**
     * The settled run's effective mode: a schedule the entry did not hold before is recorded with
     * it, and a schedule it held keeps the narrower of the two. Absent records the narrowest mode.
     */
    readonly scheduleConsentMode?: CodingWorkbenchMode | undefined;
    /** A released wake keeps the prior ledger and can publish only to its now-vacant entry. */
    readonly wakePredecessor?: WakePredecessorLease;
    /** The memory text the session may hold; absent records it as unknown. */
    readonly memoryProvenance?: RetainedMemoryProvenance | undefined;
  }): RetainResult;
  /**
   * Validates the task's entry against the run that asks for it and, when it matches, places a
   * verified, audited copy at `destinationDatabase`. The entry itself is never modified.
   */
  checkout(input: {
    readonly binding: RetainedSessionBinding;
    readonly directory: string;
    readonly destinationDatabase: string;
    /** Checks the bound manifest before its database is copied into the new run. */
    readonly refuseMemory?: (
      provenance: RetainedMemoryProvenance | undefined,
    ) => RetainedMemoryRefusal | undefined;
    /** A fork may refuse the asking run's binding without destroying its source task's entry. */
    readonly purpose?: "fork" | "schedule-wake";
    /**
     * A fork into a workspace provisioned from another one (#3903 AC4, #3902 AC3): the entry is
     * admitted when it is bound to exactly this source workspace, and its copy is audited at the
     * source's location. Honoured only with `purpose: "fork"`; nothing else about the binding moves.
     */
    readonly source?: RetainedSessionSource | undefined;
  }): CheckoutResult;
  remove(taskId: string, options?: RetainedSessionRemovalOptions): void;
  /**
   * Reads the task's retained database read-only, when its entry is whole and its digest matches;
   * `undefined` when the task has no entry or its entry is not one Keiko wrote.
   * With `requireVerified`, an entry that exists but cannot be verified throws instead.
   */
  readEntry<Value>(
    taskId: string,
    read: (database: DatabaseSync, manifest: RetainedSessionManifest) => Value,
    requireVerified?: true,
  ): Value | undefined;
  /**
   * Applies `edit` to a staged copy of the task's verified database and publishes it under the same
   * binding and retention time with its new digest: the entry is replaced as a whole or left as it
   * was. A copy whose classified rows the audit would refuse is never published.
   */
  editEntry<Value>(taskId: string, edit: (database: DatabaseSync) => Value): EditEntryResult<Value>;
  /** Removes expired, invalid, orphaned and over-quota entries and any interrupted staging. */
  prune(isLiveTask?: (taskId: string) => boolean): PruneResult;
  /** The ids of the tasks that have an entry, from the manifests Keiko wrote. */
  listTaskIds(): readonly string[];
}

export interface RetainedSessionStoreOptions {
  readonly root: string;
  readonly now?: (() => number) | undefined;
  readonly limits?: Partial<RetainedSessionLimits> | undefined;
  /**
   * Whether a task still exists. Every pruning, the one a retention ends with included, removes the
   * entry of a task that does not.
   */
  readonly isLiveTask?: ((taskId: string) => boolean) | undefined;
  /** Makes one retained path private to this account. Throwing refuses the retain or checkout. */
  readonly protectPrivatePath?: ((path: string) => void) | undefined;
}

export function retainedSessionKey(taskId: string): string {
  return createHash("sha256").update(`keiko.retained-session.task.v1\0${taskId}`).digest("hex");
}

export function createRetainedSessionStore(
  options: RetainedSessionStoreOptions,
): RetainedSessionStore {
  const store = new Store(options);
  return {
    retain: (input) => store.retain(input),
    checkout: (input) => store.checkout(input),
    remove: (taskId, options): void => {
      store.remove(taskId, options);
    },
    readEntry: (taskId, read, requireVerified) => store.readEntry(taskId, read, requireVerified),
    editEntry: (taskId, edit) => store.editEntry(taskId, edit),
    prune: (isLiveTask) => store.prune(isLiveTask),
    listTaskIds: () => store.listTaskIds(),
  };
}

interface AuditExpectation {
  readonly sessionId: string;
  readonly directory: string;
  readonly version: string;
}

type AuditResult =
  | { readonly ok: true; readonly messageCount: number; readonly subagentSessionCount: number }
  | {
      readonly ok: false;
      readonly reason: RetentionRefusal;
      readonly check?: RetentionAuditCheck | undefined;
    };

class Store {
  private readonly root: string;
  private readonly now: () => number;
  private readonly limits: RetainedSessionLimits;
  private readonly isLiveTask: ((taskId: string) => boolean) | undefined;
  private readonly protectPrivatePath: (path: string) => void;

  public constructor(options: RetainedSessionStoreOptions) {
    this.root = options.root;
    this.now = options.now ?? Date.now;
    this.isLiveTask = options.isLiveTask;
    this.protectPrivatePath = options.protectPrivatePath ?? protectPrivatePathOnWindows;
    this.limits = { ...RETAINED_SESSION_LIMITS, ...options.limits };
  }

  public retain(input: Parameters<RetainedSessionStore["retain"]>[0]): RetainResult {
    if (
      !validBinding(input.binding) ||
      !SESSION_ID.test(input.sessionId) ||
      !validRetentionRunId(input.retainedByRunId)
    ) {
      return { ok: false, reason: "session-mismatch" };
    }
    const receipt = wakeReceiptFor(input);
    if (input.wakePredecessor !== undefined && receipt === undefined) {
      return { ok: false, reason: "session-mismatch" };
    }
    const staging = join(this.root, `.staging-${randomBytes(8).toString("hex")}`);
    try {
      this.ensureRoot();
      const taskId = input.binding.taskId;
      const predecessor =
        input.wakePredecessor ?? this.readManifest(join(this.root, retainedSessionKey(taskId)));
      const staged = this.stage(input, staging, predecessor?.scheduleModes, receipt?.sha256);
      if (!staged.ok) return staged;
      this.publish(staging, taskId, receipt);
      const pruned = this.prune();
      return {
        ok: true,
        databaseBytes: staged.databaseBytes,
        messageCount: staged.messageCount,
        subagentSessionCount: staged.subagentSessionCount,
        entryCount: pruned.entryCount,
        prunedCount: pruned.expired + pruned.orphaned + pruned.invalid + pruned.quota,
        blockedCount: pruned.blocked,
      };
    } finally {
      // A refusal is a result; a filesystem or database failure propagates to the caller, which owns
      // the log port and records it with its frames and causes.
      rmSync(staging, { recursive: true, force: true });
    }
  }

  public checkout(input: Parameters<RetainedSessionStore["checkout"]>[0]): CheckoutResult {
    if (this.existingRoot() === undefined) {
      return { ok: false, reason: "no-retained-state", removed: false };
    }
    const { taskId } = input.binding;
    const taskKey = retainedSessionKey(taskId);
    const entry = join(this.root, taskKey);
    const manifest = this.readManifest(entry);
    if (manifest === undefined) return this.checkoutWithoutManifest(taskId, taskKey, entry);
    const refusal = this.bindingRefusal(manifest, input.binding, forkSource(input));
    if (
      input.purpose === "fork" &&
      (refusal === "workspace-changed" || refusal === "version-changed")
    ) {
      return { ok: false, reason: refusal, removed: false };
    }
    if (refusal !== undefined) return this.refuse(input.binding.taskId, refusal);
    return this.copyOut(entry, manifest, input);
  }

  private checkoutWithoutManifest(taskId: string, taskKey: string, entry: string): CheckoutResult {
    // A valid canonical successor takes priority. Without a readable manifest, an interrupted
    // rename can leave the marker here or under its task's separate fence name.
    const fenced =
      this.hasWakeFence(entry) ||
      readdirSync(this.root).some(
        (name) => wakeFenceTaskKey(name) === taskKey && this.hasWakeFence(join(this.root, name)),
      );
    if (fenced) return { ok: false, reason: "wake-predecessor-fenced", removed: false };
    if (existsSync(entry)) return this.refuse(taskId, "integrity-failed");
    return { ok: false, reason: "no-retained-state", removed: false };
  }

  public remove(taskId: string, options?: RetainedSessionRemovalOptions): void {
    if (this.existingRoot() === undefined) return;
    const taskKey = retainedSessionKey(taskId);
    const entry = join(this.root, taskKey);
    if (options?.preserveFencedWake !== true) {
      rmSync(entry, { recursive: true, force: true });
      this.removeTaskFences(taskKey);
    } else if (!this.hasWakeFence(entry)) {
      rmSync(entry, { recursive: true, force: true });
    }
  }

  private removeTaskFences(taskKey: string): void {
    for (const name of readdirSync(this.root)) {
      if (wakeFenceTaskKey(name) !== taskKey) continue;
      const path = join(this.root, name);
      if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true)
        rmSync(path, { recursive: true, force: true });
    }
  }

  private wakeFencePath(taskId: string): string {
    const nonce = randomBytes(8).toString("hex");
    return join(this.root, `${WAKE_FENCE_PREFIX}${nonce}-${retainedSessionKey(taskId)}`);
  }

  private hasWakeFence(entry: string): boolean {
    return readWakeFence(entry, this.limits.maxManifestBytes, true) !== undefined;
  }

  public readEntry<Value>(
    taskId: string,
    read: (database: DatabaseSync, manifest: RetainedSessionManifest) => Value,
    requireVerified?: true,
  ): Value | undefined {
    const entry = join(this.root, retainedSessionKey(taskId));
    const present =
      requireVerified === true
        ? lstatSync(entry, { throwIfNoEntry: false }) !== undefined
        : existsSync(entry);
    if (!present) return undefined;
    const manifest = this.readManifest(entry);
    const path = join(entry, DATABASE_FILE);
    if (manifest?.taskId !== taskId || !this.verifiedDatabase(path, manifest)) {
      if (requireVerified === true) throw new Error("Retained session could not be verified.");
      return undefined;
    }
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      return read(database, manifest);
    } finally {
      database.close();
    }
  }

  // A database is hashed once per digest, size and modification time: a periodic reader does not
  // rehash an unchanged entry, and any change to the file is hashed again.
  private readonly verified = new Map<string, string>();

  private verifiedDatabase(path: string, manifest: RetainedSessionManifest): boolean {
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (!stat.isFile() || stat.size !== manifest.databaseBytes) return false;
    const key = `${manifest.databaseSha256}:${String(stat.size)}:${String(stat.mtimeMs)}`;
    if (this.verified.get(path) === key) return true;
    if (hashFile(path).sha256 !== manifest.databaseSha256) return false;
    this.verified.set(path, key);
    return true;
  }

  public listTaskIds(): readonly string[] {
    if (!existsSync(this.root)) return [];
    const ids: string[] = [];
    for (const name of readdirSync(this.root)) {
      if (!ENTRY_NAME.test(name)) continue;
      const manifest = this.readManifest(join(this.root, name));
      if (manifest !== undefined && retainedSessionKey(manifest.taskId) === name)
        ids.push(manifest.taskId);
    }
    return ids;
  }

  public editEntry<Value>(
    taskId: string,
    edit: (database: DatabaseSync) => Value,
  ): EditEntryResult<Value> {
    const entry = join(this.root, retainedSessionKey(taskId));
    if (!existsSync(entry)) return { ok: false, reason: "no-retained-state" };
    const manifest = this.readManifest(entry);
    const source = join(entry, DATABASE_FILE);
    if (
      manifest?.taskId !== taskId ||
      fileSize(source) !== manifest.databaseBytes ||
      hashFile(source).sha256 !== manifest.databaseSha256
    ) {
      return { ok: false, reason: "integrity-failed" };
    }
    const staging = join(this.root, `.staging-${randomBytes(8).toString("hex")}`);
    try {
      mkdirSync(staging, { mode: 0o700 });
      const database = join(staging, DATABASE_FILE);
      copyFileSync(source, database, fsConstants.COPYFILE_EXCL);
      chmodSync(database, 0o600);
      const value = editDatabase(database, edit);
      if (stagedRowsRefused(database, manifest)) return { ok: false, reason: "schema-unknown" };
      const hashed = hashFile(database);
      const { scheduleModes: _previous, ...rest } = manifest;
      // An edit adds no schedule and widens no consent; a removed schedule leaves the ledger.
      const scheduleModes = consentLedger(
        database,
        manifest.scheduleModes,
        "governed-assist",
        "autonomous-delivery",
      );
      const updated: RetainedSessionManifest = {
        ...rest,
        databaseBytes: hashed.bytes,
        databaseSha256: hashed.sha256,
        ...(scheduleModes === undefined ? {} : { scheduleModes }),
      };
      writeFileSync(join(staging, MANIFEST_FILE), JSON.stringify(updated), { mode: 0o600 });
      this.publish(staging, taskId);
      return { ok: true, value };
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  public prune(
    isLiveTask: ((taskId: string) => boolean) | undefined = this.isLiveTask,
  ): PruneResult {
    const counts = { expired: 0, orphaned: 0, invalid: 0, quota: 0, blocked: 0 };
    if (this.existingRoot() === undefined) return { ...counts, entryCount: 0 };
    const entries: PrunableEntry[] = [];
    for (const name of readdirSync(this.root)) {
      if (INTERRUPTED_ENTRY.test(name)) {
        if (!removeUnlessHeld(join(this.root, name))) counts.blocked += 1;
        continue;
      }
      // A name Keiko did not write is not Keiko's to delete.
      const taskKey = wakeFenceTaskKey(name) ?? name;
      if (!ENTRY_NAME.test(taskKey)) continue;
      const kept = this.pruneEntry(name, taskKey, isLiveTask, counts);
      if (kept !== undefined) entries.push(kept);
    }
    this.evictOverQuota(entries, counts);
    return {
      ...counts,
      blocked: counts.blocked + entries.filter((entry) => entry.durabilityBlocked).length,
      entryCount: entries.length + counts.blocked,
    };
  }

  // The steps of a retain, in the order that makes a refusal cost nothing: the compacted copy is
  // made and audited in a private staging directory that only a complete entry ever leaves.
  private stage(
    input: Parameters<RetainedSessionStore["retain"]>[0],
    staging: string,
    previousModes: RetainedScheduleModes | undefined,
    wakeFenceSha256: string | undefined,
  ): StageResult {
    const size = fileSize(input.sourceDatabase);
    if (size === undefined) return { ok: false, reason: "database-missing" };
    if (size > this.limits.maxDatabaseBytes) return { ok: false, reason: "database-oversized" };
    mkdirSync(staging, { mode: 0o700 });
    this.protectPrivatePath(staging);
    const database = join(staging, DATABASE_FILE);
    if (compactCopy(input.sourceDatabase, database) === "unreadable") {
      return { ok: false, reason: "schema-unknown", check: "copy-unreadable" };
    }
    this.protectPrivatePath(database);
    dropProcessLifetimeRows(database, input.binding.runtimeVersion);
    const audit = auditDatabase(database, {
      sessionId: input.sessionId,
      directory: input.directory,
      version: input.binding.runtimeVersion,
    });
    if (!audit.ok) return audit;
    if (audit.messageCount > this.limits.maxMessages) {
      return { ok: false, reason: "database-oversized" };
    }
    const hashed = hashFile(database);
    if (hashed.bytes > this.limits.maxDatabaseBytes) {
      return { ok: false, reason: "database-oversized" };
    }
    const consent = input.scheduleConsentMode ?? "governed-assist";
    const scheduleModes = consentLedger(database, previousModes, consent, consent);
    const manifest = manifestOf(input, hashed, this.now(), scheduleModes, wakeFenceSha256);
    writeFileSync(join(staging, MANIFEST_FILE), JSON.stringify(manifest), { mode: 0o600 });
    this.protectPrivatePath(join(staging, MANIFEST_FILE));
    return {
      ok: true,
      databaseBytes: hashed.bytes,
      messageCount: audit.messageCount,
      subagentSessionCount: audit.subagentSessionCount,
    };
  }

  // The previous entry moves aside before the new one is renamed in, so a reader sees one whole
  // entry or none; an interruption in between leaves no entry, and the leftover is pruned.
  private publish(staging: string, taskId: string, receipt?: WakeFenceReceipt): void {
    const entry = join(this.root, retainedSessionKey(taskId));
    const aside = existsSync(entry) ? this.stageReplacement(entry, taskId, receipt) : undefined;
    renameSync(staging, entry);
    // The new entry is published; a replaced one a process still holds is an interrupted leftover.
    if (aside !== undefined) removeUnlessHeld(aside);
  }

  private stageReplacement(
    entry: string,
    taskId: string,
    receipt: WakeFenceReceipt | undefined,
  ): string | undefined {
    if (this.hasWakeFence(entry)) {
      if (
        receipt !== undefined &&
        fencedWakePruningFacts(entry, this.limits.maxManifestBytes)?.sha256 !== receipt.sha256
      ) {
        throw new Error("retained-wake-entry-occupied");
      }
      // The marker can survive a crash that lost the original directory move. Even when a new
      // session can publish here, only the fence-pruning path may discard the moved predecessor.
      this.moveAside(entry, this.wakeFencePath(taskId));
      return undefined;
    }
    if (receipt !== undefined) throw new Error("retained-wake-entry-occupied");
    return this.moveAside(entry);
  }

  private moveAside(
    entry: string,
    aside = join(this.root, `.replaced-${randomBytes(8).toString("hex")}`),
  ): string {
    if (existsSync(aside)) throw new Error("retained-wake-entry-occupied");
    renameSync(entry, aside);
    return aside;
  }

  private wakePredecessorGuard(
    entry: string,
    manifest: RetainedSessionManifest,
    path: string,
  ): () => RetainedWakePredecessor {
    const expected = wakePredecessorEvidence(entry, manifest);
    // An inherited schedule with no consent can only retain the narrowest mode. A schedule
    // created in the successor instead gets the settled run's mode.
    const scheduleModes = consentLedger(
      path,
      manifest.scheduleModes,
      "governed-assist",
      "autonomous-delivery",
    );
    return () => {
      if (this.existingRoot() === undefined) throw new Error("retained-wake-predecessor-missing");
      assertWakeDirectory(entry, expected.directory);
      const aside = this.wakeFencePath(manifest.taskId);
      this.retireWakePredecessor(entry, aside, expected);
      const predecessor: RetainedWakePredecessor = {
        scheduleModes,
        restore: (): void => {
          if (existsSync(entry)) throw new Error("retained-wake-entry-occupied");
          assertWakeDirectory(aside, expected.directory);
          wakeFenceReceipts.delete(predecessor);
          renameSync(aside, entry);
          rewriteWakeManifest(entry, expected, "restore");
        },
      };
      wakeFenceReceipts.set(predecessor, {
        taskId: manifest.taskId,
        sessionId: manifest.sessionId,
        sha256: wakeFenceSha256(expected.retired, expected.directory),
      });
      return predecessor;
    };
  }

  private retireWakePredecessor(
    entry: string,
    aside: string,
    expected: WakePredecessorEvidence,
  ): void {
    if (existsSync(aside)) throw new Error("retained-wake-entry-occupied");
    const retirement = { writeStarted: false };
    try {
      rewriteWakeManifest(entry, expected, "retire", retirement);
      this.moveAside(entry, aside);
    } catch (error) {
      if (!retirement.writeStarted) throw error;
      // The scheduler has not been released. Recover only the same directory and manifest;
      // an unreadable or displaced predecessor stays retired.
      try {
        rewriteWakeManifest(entry, expected, "rollback");
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], "retained-wake-predecessor-changed", {
          cause: restoreError,
        });
      }
      throw error;
    }
  }

  private copyOut(
    entry: string,
    manifest: RetainedSessionManifest,
    input: Parameters<RetainedSessionStore["checkout"]>[0],
  ): CheckoutResult {
    const source = join(entry, DATABASE_FILE);
    if (fileSize(source, "retained") !== manifest.databaseBytes) {
      return this.refuse(input.binding.taskId, "integrity-failed");
    }
    const memoryRefusal = input.refuseMemory?.(manifest.memoryProvenance);
    if (memoryRefusal !== undefined) return { ok: false, reason: memoryRefusal, removed: false };
    // Exclusive: a file that is already there is not Keiko's to overwrite, and not to delete either.
    copyFileSync(source, input.destinationDatabase, fsConstants.COPYFILE_EXCL);
    try {
      return this.verifiedCopy(entry, manifest, input);
    } catch (error) {
      rmSync(input.destinationDatabase, { force: true });
      throw error;
    }
  }

  // The copy is what the runtime will open, so the copy is what is verified and audited.
  private verifiedCopy(
    entry: string,
    manifest: RetainedSessionManifest,
    input: Parameters<RetainedSessionStore["checkout"]>[0],
  ): CheckoutResult {
    chmodSync(input.destinationDatabase, 0o600);
    this.protectPrivatePath(input.destinationDatabase);
    const verdict = copyVerdict(manifest, input);
    if (typeof verdict === "string") {
      rmSync(input.destinationDatabase, { force: true });
      return this.refuse(input.binding.taskId, verdict);
    }
    const relocated = retainedAtSource(manifest, input);
    return {
      ok: true,
      sessionId: manifest.sessionId,
      databaseBytes: manifest.databaseBytes,
      messageCount: verdict.messageCount,
      ageMs: Math.max(0, this.now() - manifest.retainedAtMs),
      ...(relocated === undefined ? {} : { sourceDirectory: relocated.directory }),
      ...(input.purpose === "schedule-wake"
        ? {
            fenceWakePredecessor: this.wakePredecessorGuard(
              entry,
              manifest,
              input.destinationDatabase,
            ),
          }
        : {}),
      ...(manifest.memoryProvenance === undefined
        ? {}
        : { memoryProvenance: manifest.memoryProvenance }),
    };
  }

  // A refusal that cannot become valid removes the entry; one that depends on the asking run only
  // (a smaller window, another model route) leaves it for a run that can take it.
  private refuse(taskId: string, reason: RetentionRefusal): CheckoutResult {
    const removed =
      reason !== "window-shrunk" &&
      reason !== "model-route-changed" &&
      removeUnlessHeld(join(this.root, retainedSessionKey(taskId)));
    return { ok: false, reason, removed };
  }

  private bindingRefusal(
    manifest: RetainedSessionManifest,
    binding: RetainedSessionBinding,
    source: RetainedSessionSource | undefined,
  ): RetentionRefusal | undefined {
    if (manifest.taskId !== binding.taskId) return "integrity-failed";
    if (this.now() - manifest.retainedAtMs > this.limits.maxAgeMs) return "expired";
    if (!retainedUnderRuntime(manifest, binding.runtimeVersion)) return "version-changed";
    if (
      manifest.workspaceKey !== binding.workspaceKey &&
      manifest.workspaceKey !== source?.workspaceKey
    )
      return "workspace-changed";
    if (binding.continuationRouteDigest !== manifest.continuationRouteDigest)
      return "model-route-changed";
    if (binding.maxInputTokens < manifest.maxInputTokens) return "window-shrunk";
    return undefined;
  }

  private ensureRoot(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const stat = this.existingRoot();
    if (stat === undefined) throw new Error("retained-root-invalid");
    if ((stat.mode & 0o077) !== 0) chmodSync(this.root, 0o700);
  }

  // Recheck at every public entry: a root accepted during retain may have been redirected since.
  // This rejects an existing link/junction; it is not descriptor-relative protection from races.
  private existingRoot(): Stats | undefined {
    let stat: Stats;
    try {
      stat = lstatSync(this.root);
    } catch (error) {
      if (isAbsentPath(error)) return undefined;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("retained-root-invalid");
    return stat;
  }

  private readManifest(entry: string): RetainedSessionManifest | undefined {
    const path = join(entry, MANIFEST_FILE);
    try {
      const directory = lstatSync(entry);
      if (!directory.isDirectory() || directory.isSymbolicLink()) return undefined;
      const size = fileSize(path, "retained");
      if (size === undefined || size > this.limits.maxManifestBytes) return undefined;
      return parseManifest(JSON.parse(readFileSync(path, "utf8")) as unknown);
    } catch (error) {
      // Text that is not JSON is a manifest that cannot be trusted; an unreadable file is a failure.
      if (error instanceof SyntaxError || isAbsentPath(error)) return undefined;
      throw error;
    }
  }

  private pruneEntry(
    name: string,
    taskKey: string,
    isLiveTask: ((taskId: string) => boolean) | undefined,
    counts: { expired: number; orphaned: number; invalid: number; blocked: number },
  ): PrunableEntry | undefined {
    const path = join(this.root, name);
    const canonical = name === taskKey;
    const { manifest, fence } = this.pruningFacts(path, canonical);
    const verdict = this.pruneVerdict(taskKey, manifest, isLiveTask);
    if (verdict === "kept" && manifest !== undefined) {
      const successor =
        canonical || fence === undefined
          ? "unverified"
          : this.fencedSuccessorVerdict(taskKey, path, fence);
      if (successor !== "durable") {
        return {
          path,
          bytes: manifest.databaseBytes,
          retainedAtMs: manifest.retainedAtMs,
          durabilityBlocked: successor === "blocked",
        };
      }
    }
    if (!removeUnlessHeld(path)) counts.blocked += 1;
    else if (verdict !== "kept") counts[verdict] += 1;
    return undefined;
  }

  private pruningFacts(
    path: string,
    canonical: boolean,
  ): {
    readonly manifest?: RetainedSessionPruningFacts;
    readonly fence?: FencedWakePruningFacts;
  } {
    // A restart may recover the fence under the canonical name if it lost the directory move.
    const live = canonical ? this.readManifest(path) : undefined;
    if (live !== undefined) return { manifest: live };
    const fence = fencedWakePruningFacts(path, this.limits.maxManifestBytes);
    return fence === undefined ? {} : { manifest: fence, fence };
  }

  private fencedSuccessorVerdict(
    taskKey: string,
    path: string,
    fence: WakeFenceReceipt,
  ): "durable" | "unverified" | "blocked" {
    // Node cannot sync Windows directories. Keep the fence under the ordinary retention limits.
    if (process.platform === "win32") return "unverified";
    let correlationId: string = UNKNOWN_CORRELATION_ID;
    try {
      const entry = join(this.root, taskKey);
      const manifest = this.readManifest(entry);
      if (!manifestContinuesFence(manifest, fence)) return "unverified";
      correlationId = manifest.retainedByRunId ?? UNKNOWN_CORRELATION_ID;
      if (!durableWakeSuccessor(this.root, entry, manifest)) return "unverified";
      return fencedWakePruningFacts(path, this.limits.maxManifestBytes)?.sha256 === fence.sha256
        ? "durable"
        : "unverified";
    } catch (error) {
      // The retain that triggered this prune may belong to a different task. Keep this failure
      // with its fence and include it once in the existing body-free blocked count.
      emitServerDiagnostic(
        undefined,
        serverDiagnosticFromError({
          correlationId,
          operation: "coding-runtime.session-continuity",
          source: "opencode-session-retention.fence-durability",
          error,
          redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
        }),
      );
      return "blocked";
    }
  }

  private pruneVerdict(
    name: string,
    manifest: RetainedSessionPruningFacts | undefined,
    isLiveTask: ((taskId: string) => boolean) | undefined,
  ): "kept" | "expired" | "orphaned" | "invalid" {
    if (manifest === undefined || retainedSessionKey(manifest.taskId) !== name) return "invalid";
    if (this.now() - manifest.retainedAtMs > this.limits.maxAgeMs) return "expired";
    return isLiveTask !== undefined && !isLiveTask(manifest.taskId) ? "orphaned" : "kept";
  }

  private evictOverQuota(
    entries: PrunableEntry[],
    counts: { quota: number; blocked: number },
  ): void {
    entries.sort((a, b) => a.retainedAtMs - b.retainedAtMs);
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    while (
      entries.length > 0 &&
      (entries.length > this.limits.maxEntries || total > this.limits.maxTotalBytes)
    ) {
      const oldest = entries.shift();
      if (oldest === undefined) break;
      total -= oldest.bytes;
      if (removeUnlessHeld(oldest.path)) counts.quota += 1;
      else counts.blocked += 1;
    }
  }
}

type StageResult =
  | {
      readonly ok: true;
      readonly databaseBytes: number;
      readonly messageCount: number;
      readonly subagentSessionCount: number;
    }
  | {
      readonly ok: false;
      readonly reason: RetentionRefusal;
      readonly check?: RetentionAuditCheck | undefined;
    };

interface PrunableEntry {
  readonly path: string;
  readonly bytes: number;
  readonly retainedAtMs: number;
  readonly durabilityBlocked: boolean;
}

type CheckoutInput = Parameters<RetainedSessionStore["checkout"]>[0];

/** The fork source a checkout names; only a fork may name one. */
function forkSource(input: CheckoutInput): RetainedSessionSource | undefined {
  return input.purpose === "fork" ? input.source : undefined;
}

/** The source the entry was retained at, when it is not the asking run's own workspace. */
function retainedAtSource(
  manifest: RetainedSessionManifest,
  input: CheckoutInput,
): RetainedSessionSource | undefined {
  const source = forkSource(input);
  return manifest.workspaceKey !== input.binding.workspaceKey &&
    manifest.workspaceKey === source?.workspaceKey
    ? source
    : undefined;
}

/** The refusal for a copy that is not the entry's database, or the audit of the copy that is. */
function copyVerdict(
  manifest: RetainedSessionManifest,
  input: CheckoutInput,
): RetentionRefusal | { readonly messageCount: number } {
  if (hashFile(input.destinationDatabase).sha256 !== manifest.databaseSha256) {
    return "integrity-failed";
  }
  // The copy is audited where its session was retained: the asker's location, or the fork source's.
  const audit = auditDatabase(input.destinationDatabase, {
    sessionId: manifest.sessionId,
    directory: retainedAtSource(manifest, input)?.directory ?? input.directory,
    version: input.binding.runtimeVersion,
  });
  return audit.ok ? { messageCount: audit.messageCount } : audit.reason;
}

function validBinding(binding: RetainedSessionBinding): boolean {
  return (
    (binding.continuationRouteDigest === undefined ||
      (typeof binding.continuationRouteDigest === "string" &&
        SHA256.test(binding.continuationRouteDigest))) &&
    TASK_ID.test(binding.taskId) &&
    SHA256.test(binding.workspaceKey) &&
    RUNTIME_VERSION.test(binding.runtimeVersion) &&
    Number.isSafeInteger(binding.maxInputTokens) &&
    binding.maxInputTokens > 0
  );
}

const MANIFEST_KEYS = [
  "databaseBytes",
  "databaseSha256",
  "maxInputTokens",
  "retainedAtMs",
  "runtimeVersion",
  "schemaVersion",
  "sessionId",
  "taskId",
  "workspaceKey",
];

// Code-unit order, the order `MANIFEST_KEYS` is written in.
function compareKeys(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function wakeFenceTaskKey(name: string): string | undefined {
  return WAKE_FENCE_NAME.exec(name)?.[1];
}

function wakeReceiptFor({
  binding,
  sessionId,
  wakePredecessor,
}: Parameters<RetainedSessionStore["retain"]>[0]): WakeFenceReceipt | undefined {
  if (wakePredecessor === undefined) return undefined;
  const receipt = wakeFenceReceipts.get(wakePredecessor);
  return receipt?.taskId === binding.taskId && receipt.sessionId === sessionId
    ? receipt
    : undefined;
}

function manifestContinuesFence(
  manifest: RetainedSessionManifest | undefined,
  fence: WakeFenceReceipt,
): manifest is RetainedSessionManifest {
  return (
    manifest?.taskId === fence.taskId &&
    manifest.sessionId === fence.sessionId &&
    manifest.wakeFenceSha256 === fence.sha256
  );
}

function manifestOf(
  input: Parameters<RetainedSessionStore["retain"]>[0],
  hashed: { readonly bytes: number; readonly sha256: string },
  retainedAtMs: number,
  scheduleModes: RetainedScheduleModes | undefined,
  wakeFenceSha256: string | undefined,
): RetainedSessionManifest {
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    ...input.binding,
    sessionId: input.sessionId,
    databaseBytes: hashed.bytes,
    databaseSha256: hashed.sha256,
    retainedAtMs,
    ...(input.retainedByRunId === undefined ? {} : { retainedByRunId: input.retainedByRunId }),
    ...(scheduleModes === undefined ? {} : { scheduleModes }),
    ...(input.memoryProvenance === undefined ? {} : { memoryProvenance: input.memoryProvenance }),
    ...(wakeFenceSha256 === undefined ? {} : { wakeFenceSha256 }),
  };
}

function parseManifest(value: unknown): RetainedSessionManifest | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value)
    .filter((key) => !OPTIONAL_MANIFEST_KEYS.has(key))
    .sort(compareKeys);
  if (keys.length !== MANIFEST_KEYS.length || keys.some((key, i) => key !== MANIFEST_KEYS[i])) {
    return undefined;
  }
  const candidate = value as RetainedSessionManifest;
  return validBinding(candidate) &&
    validManifestEvidence(candidate) &&
    validOptionalFields(candidate)
    ? candidate
    : undefined;
}

function validOptionalFields(candidate: RetainedSessionManifest): boolean {
  return (
    validRetentionRunId(candidate.retainedByRunId) &&
    validScheduleModes(candidate.scheduleModes) &&
    validMemoryProvenance(candidate.memoryProvenance) &&
    (candidate.wakeFenceSha256 === undefined ||
      (typeof candidate.wakeFenceSha256 === "string" && SHA256.test(candidate.wakeFenceSha256)))
  );
}

/**
 * Exactly `{ complete, memories }`, each use exactly `{ bodySha256, memoryId }` plus an optional
 * `possible: true` and an optional `role: "earlier"`, within the bound.
 */
function validMemoryProvenance(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const provenance = value as Record<string, unknown>;
  const { memories, complete } = provenance;
  return (
    Object.keys(provenance).length === 2 &&
    typeof complete === "boolean" &&
    Array.isArray(memories) &&
    memories.length <= RETAINED_MEMORY_PROVENANCE_MAX &&
    memories.every(validMemoryUse)
  );
}

/** How many of a use's optional keys hold their one allowed value. */
function optionalUseKeys(use: Record<string, unknown>): number {
  return (use.possible === true ? 1 : 0) + (use.role === "earlier" ? 1 : 0);
}

function validMemoryUse(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const use = value as Record<string, unknown>;
  return (
    Object.keys(use).length === 2 + optionalUseKeys(use) &&
    typeof use.memoryId === "string" &&
    use.memoryId.length > 0 &&
    use.memoryId.length <= MEMORY_ID_MAX_CHARS &&
    typeof use.bodySha256 === "string" &&
    SHA256.test(use.bodySha256)
  );
}

const OPTIONAL_MANIFEST_KEYS = new Set([
  "continuationRouteDigest",
  "memoryProvenance",
  "retainedByRunId",
  "scheduleModes",
  "wakeFenceSha256",
]);

function validRetentionRunId(runId: unknown): boolean {
  return runId === undefined || (typeof runId === "string" && RUN_ID.test(runId));
}

function validManifestEvidence(manifest: RetainedSessionManifest): boolean {
  return (
    typeof manifest.sessionId === "string" &&
    SESSION_ID.test(manifest.sessionId) &&
    Number.isSafeInteger(manifest.databaseBytes) &&
    manifest.databaseBytes > 0 &&
    typeof manifest.databaseSha256 === "string" &&
    SHA256.test(manifest.databaseSha256) &&
    Number.isSafeInteger(manifest.retainedAtMs) &&
    manifest.retainedAtMs > 0
  );
}

interface WakePredecessorEvidence {
  readonly directory: BigIntStats;
  readonly manifest: BigIntStats;
  readonly live: Buffer;
  readonly retired: Buffer;
}

function wakeFenceSha256(bytes: Buffer, directory: BigIntStats): string {
  return createHash("sha256")
    .update(`${String(directory.dev)}:${String(directory.ino)}:`)
    .update(bytes)
    .digest("hex");
}

function wakePredecessorEvidence(
  entry: string,
  manifest: RetainedSessionManifest,
): WakePredecessorEvidence {
  const live = Buffer.from(JSON.stringify(manifest));
  const retired = Buffer.from(live);
  // Keiko writes manifest objects without leading whitespace. An invalid first byte is enough
  // for every retained-entry reader, including earlier builds, to refuse it.
  retired[0] = WAKE_FENCE_MARKER_BYTE;
  return {
    directory: lstatSync(entry, { bigint: true }),
    manifest: lstatSync(join(entry, MANIFEST_FILE), { bigint: true }),
    live,
    retired,
  };
}

function sameRetainedInode(actual: BigIntStats, expected: BigIntStats): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

function assertWakeDirectory(entry: string, expected: BigIntStats): void {
  const actual = lstatSync(entry, { bigint: true });
  if (!actual.isDirectory() || !sameRetainedInode(actual, expected))
    throw new Error("retained-wake-predecessor-changed");
}

function samePrivateWakeManifest(actual: BigIntStats, expected: BigIntStats): boolean {
  return (
    actual.isFile() &&
    sameRetainedInode(actual, expected) &&
    actual.nlink === 1n &&
    actual.size === expected.size
  );
}

function assertWakeManifestFile(actual: BigIntStats, expected: WakePredecessorEvidence): void {
  if (
    !samePrivateWakeManifest(actual, expected.manifest) ||
    actual.size !== BigInt(expected.live.length)
  ) {
    throw new Error("retained-wake-manifest-changed");
  }
}

function readWakeFence(
  entry: string,
  maxBytes: number,
  markerOnly: boolean,
): { readonly bytes: Buffer; readonly directory: BigIntStats } | undefined {
  try {
    const directory = lstatSync(entry, { bigint: true });
    if (!directory.isDirectory()) return undefined;
    const path = join(entry, MANIFEST_FILE);
    const named = lstatSync(path, { bigint: true });
    if (!named.isFile() || named.nlink !== 1n || Number(named.size) > maxBytes) return undefined;
    const bytes = readWakeFenceFile(entry, directory, path, named, markerOnly);
    return bytes === undefined ? undefined : { bytes, directory };
  } catch (error) {
    if (isAbsentPath(error)) return undefined;
    throw error;
  }
}

function readWakeFenceFile(
  entry: string,
  directory: BigIntStats,
  path: string,
  named: BigIntStats,
  markerOnly: boolean,
): Buffer | undefined {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    if (!samePrivateWakeManifest(fstatSync(fd, { bigint: true }), named)) return undefined;
    const bytes = Buffer.alloc(markerOnly ? 1 : Number(named.size));
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    if (!sameRetainedInode(lstatSync(entry, { bigint: true }), directory)) return undefined;
    if (!samePrivateWakeManifest(lstatSync(path, { bigint: true }), named)) return undefined;
    return size === bytes.length && bytes[0] === WAKE_FENCE_MARKER_BYTE ? bytes : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Only pruning reads a fenced manifest's metadata. Eligibility checks read just its marker byte. */
function fencedWakePruningFacts(
  entry: string,
  maxBytes: number,
): FencedWakePruningFacts | undefined {
  const marker = readWakeFence(entry, maxBytes, false);
  if (marker === undefined) return undefined;
  const { bytes, directory } = marker;
  try {
    const manifest = parseManifest(JSON.parse(`{${bytes.subarray(1).toString("utf8")}`) as unknown);
    if (
      manifest === undefined ||
      fileSize(join(entry, DATABASE_FILE), "retained") !== manifest.databaseBytes
    )
      return undefined;
    const { taskId, sessionId, databaseBytes, retainedAtMs } = manifest;
    return {
      taskId,
      sessionId,
      databaseBytes,
      retainedAtMs,
      sha256: wakeFenceSha256(bytes, directory),
    };
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function rewriteWakeManifest(
  entry: string,
  expected: WakePredecessorEvidence,
  action: "retire" | "restore" | "rollback",
  retirement?: { writeStarted: boolean },
): void {
  assertWakeDirectory(entry, expected.directory);
  const path = join(entry, MANIFEST_FILE);
  assertWakeManifestFile(lstatSync(path, { bigint: true }), expected);
  const fd = openSync(path, fsConstants.O_RDWR | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    assertWakeManifestFile(fstatSync(fd, { bigint: true }), expected);
    const buffer = Buffer.alloc(expected.live.length + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    const actual = buffer.subarray(0, read);
    if (action === "rollback" && actual.equals(expected.live)) return;
    const [before, after] =
      action === "retire" ? [expected.live, expected.retired] : [expected.retired, expected.live];
    if (!actual.equals(before)) throw new Error("retained-wake-manifest-changed");
    assertWakeDirectory(entry, expected.directory);
    assertWakeManifestFile(lstatSync(path, { bigint: true }), expected);
    if (retirement !== undefined) retirement.writeStarted = true;
    if (writeSync(fd, after, 0, 1, 0) !== 1) throw new Error("retained-wake-manifest-short-write");
    // Make retirement durable on the existing inode before relying on a directory rename.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fileSize(path: string, kind: "source" | "retained" = "source"): number | undefined {
  try {
    // Stored entries are private copies: never read through a final link or a second file name.
    // The runtime-owned source retains its existing read-only input semantics.
    const stat = kind === "retained" ? lstatSync(path) : statSync(path);
    return stat.isFile() && (kind !== "retained" || stat.nlink === 1) ? stat.size : undefined;
  } catch (error) {
    // Only an absent path is "no file"; a path that cannot be examined is a failure.
    if (isAbsentPath(error)) return undefined;
    throw error;
  }
}

/**
 * On Windows a file a process holds open cannot be removed, nor can a directory above it. That is a
 * state to retry, counted by the caller and written to the Activity Log; any other failure, and any
 * failure on a host whose removal does not depend on open handles, keeps its own cause.
 */
function removeUnlessHeld(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const held = code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "ENOTEMPTY";
    if (process.platform === "win32" && held) return false;
    throw error;
  }
}

/**
 * Windows reports synthesized mode bits, so `chmod` keeps nobody out and a retained conversation
 * would inherit whatever its parent directory grants. The DACL is replaced, and a file is read back
 * through the shared owner-private verdict. A failure propagates and refuses the operation.
 */
function protectPrivatePathOnWindows(path: string): void {
  if (process.platform !== "win32") return;
  const securityLogSink = processServerLogSinkFor(UNKNOWN_CORRELATION_ID);
  protectWindowsOwnerPrivateFile(path, { securityLogSink });
  const opened = statSync(path, { bigint: true });
  if (!opened.isFile()) return;
  const inspection = inspectWindowsOwnerPrivateFiles([path], { securityLogSink });
  const facts = inspection.files[0] ?? { kind: "unavailable" as const };
  const verdict = windowsOwnerPrivateVerdict(facts, inspection.principal, opened);
  if (verdict.kind !== "owner-private") throw new Error("retained-session-not-owner-private");
}

function isAbsentPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function durableWakeSuccessor(
  root: string,
  entry: string,
  manifest: RetainedSessionManifest,
): boolean {
  const rootIdentity = lstatSync(root, { bigint: true });
  const entryIdentity = lstatSync(entry, { bigint: true });
  const options = {
    artifactClass: "manifest",
    trustedRoot: root,
    mode: "read-write-existing",
  } as const;
  const database = join(entry, DATABASE_FILE);
  const manifestPath = join(entry, MANIFEST_FILE);
  return withDurabilityFile(database, options, (databaseFd) =>
    withDurabilityFile(manifestPath, options, (manifestFd) => {
      const databaseBefore = fstatSync(databaseFd, { bigint: true });
      const manifestBefore = fstatSync(manifestFd, { bigint: true });
      if (!openedSuccessorMatches(databaseFd, manifestFd, manifest)) return false;
      syncWakeFiles(databaseFd, manifestFd);
      if (syncSafeArtifactDirectory(entry, options) !== "verified") return false;
      if (syncSafeArtifactDirectory(root, options) !== "verified") return false;
      verifySafeArtifactFileDescriptor(databaseFd, database, options);
      verifySafeArtifactFileDescriptor(manifestFd, manifestPath, options);
      assertWakeDirectory(entry, entryIdentity);
      assertWakeDirectory(root, rootIdentity);
      return (
        sameDurabilityState(databaseFd, databaseBefore) &&
        sameDurabilityState(manifestFd, manifestBefore)
      );
    }),
  );
}

function sameDurabilityState(descriptor: number, before: BigIntStats): boolean {
  const after = fstatSync(descriptor, { bigint: true });
  return (
    after.size === before.size &&
    after.mtimeNs === before.mtimeNs &&
    after.ctimeNs === before.ctimeNs
  );
}

function withDurabilityFile<Value>(
  path: string,
  options: OpenSafeArtifactFileOptions,
  use: (descriptor: number) => Value,
): Value {
  const descriptor = openSafeArtifactFile(path, options);
  try {
    return use(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function openedSuccessorMatches(
  databaseFd: number,
  manifestFd: number,
  manifest: RetainedSessionManifest,
): boolean {
  const expected = Buffer.from(JSON.stringify(manifest));
  const opened = Buffer.alloc(expected.length);
  if (
    fstatSync(databaseFd).size !== manifest.databaseBytes ||
    fstatSync(manifestFd).size !== expected.length ||
    readSync(manifestFd, opened, 0, opened.length, 0) !== expected.length ||
    !opened.equals(expected)
  )
    return false;
  const hashed = hashOpenedFile(databaseFd, manifest.databaseBytes);
  return hashed.bytes === manifest.databaseBytes && hashed.sha256 === manifest.databaseSha256;
}

function syncWakeFiles(databaseFd: number, manifestFd: number): void {
  try {
    fsyncSync(databaseFd);
    fsyncSync(manifestFd);
  } catch {
    throw new SafeArtifactFileError("manifest", "durability-failed");
  }
}

function hashFile(path: string): { readonly sha256: string; readonly bytes: number } {
  const fd = openSync(path, "r");
  try {
    if (!fstatSync(fd).isFile()) throw new Error("retained-file-invalid");
    return hashOpenedFile(fd);
  } finally {
    closeSync(fd);
  }
}

function hashOpenedFile(
  descriptor: number,
  limit = Number.POSITIVE_INFINITY,
): { readonly sha256: string; readonly bytes: number } {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let bytes = 0;
  while (bytes < limit) {
    const read = readSync(descriptor, chunk, 0, Math.min(chunk.length, limit - bytes), bytes);
    if (read === 0) break;
    hash.update(chunk.subarray(0, read));
    bytes += read;
  }
  return { sha256: hash.digest("hex"), bytes };
}

/**
 * `VACUUM INTO` writes a consistent, compacted, standalone copy, including what a write-ahead log
 * still holds, and leaves free pages (content of removed sessions) behind.
 */
function compactCopy(source: string, destination: string): "copied" | "unreadable" {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(source, { readOnly: true });
    database.prepare("VACUUM INTO ?").run(destination);
    chmodSync(destination, 0o600);
    return "copied";
  } catch (error) {
    // SQLITE_CORRUPT and SQLITE_NOTADB: the file is not a database Keiko can vouch for. Anything
    // else (a full disk, a permission) is an I/O failure and keeps its own cause.
    if (sqliteErrorCode(error) === 11 || sqliteErrorCode(error) === 26) return "unreadable";
    throw error;
  } finally {
    database?.close();
  }
}

/**
 * The one way to write a staged copy. A row deleted there may hold connector-provided content (MCP
 * instructions, tool descriptions, skills) that the retained session must not keep, so SQLite
 * overwrites every deleted cell and freed page before the copy is hashed and published. A build
 * that does not turn secure deletion on fails the stage instead of publishing residue.
 */
function openStagedDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  try {
    database.exec("PRAGMA secure_delete = ON");
    const state = database.prepare("PRAGMA secure_delete").get() as
      { readonly secure_delete?: unknown } | undefined;
    if (state?.secure_delete !== 1) {
      throw new Error("retained-session staging needs SQLite secure deletion");
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Runs an edit on a private copy; closing the last connection leaves no journal beside it. */
function editDatabase<Value>(path: string, edit: (database: DatabaseSync) => Value): Value {
  const database = openStagedDatabase(path);
  try {
    return edit(database);
  } finally {
    database.close();
  }
}

/** Whether the classified rows of an edited copy are ones a retain would refuse. */
function stagedRowsRefused(path: string, manifest: RetainedSessionManifest): boolean {
  // Contract equivalence only chooses the table classes that judge the rows; which runtime an entry
  // belongs to is decided by `retainedUnderRuntime` alone.
  const contractVersion = openCodeContractVersion(manifest.runtimeVersion);
  const classes = Object.hasOwn(OPENCODE_PERSISTENCE_TABLE_CLASSES, contractVersion)
    ? OPENCODE_PERSISTENCE_TABLE_CLASSES[contractVersion]
    : undefined;
  if (classes === undefined) return true;
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return refusalForClassifiedRows(database, classes, manifest.sessionId) !== undefined;
  } finally {
    database.close();
  }
}

/**
 * Drops the rows the runtime keeps for its own process or re-derives at start, as the pinned
 * version that governs `runtimeVersion` declares them (`OPENCODE_PROCESS_LIFETIME_ROWS`). An
 * unknown version drops nothing, and its audit refuses the copy; every undeclared `kv` or `space`
 * row still refuses it.
 */
export function dropProcessLifetimeRows(path: string, runtimeVersion: string): void {
  const rows = OPENCODE_PROCESS_LIFETIME_ROWS[openCodeContractVersion(runtimeVersion)];
  if (rows === undefined) return;
  const database = openStagedDatabase(path);
  try {
    if (hasTable(database, "kv")) {
      const exact = database.prepare("DELETE FROM kv WHERE key = ?");
      for (const key of rows.kvKeys) exact.run(key);
      // Check for NUL explicitly: SQLite text length and GLOB stop there.
      const hashed = database.prepare(`DELETE FROM kv
        WHERE substr(key, 1, ?) = ? AND instr(key, char(0)) = 0
          AND length(key) = ? AND substr(key, ?) NOT GLOB '*[^0-9a-f]*'`);
      for (const prefix of rows.kvSha256KeyPrefixes) {
        hashed.run(prefix.length, prefix, prefix.length + 64, prefix.length + 1);
      }
    }
    if (hasTable(database, "space")) {
      const space = database.prepare("DELETE FROM space WHERE space = ? AND key = ?");
      for (const row of rows.spaceKeys) space.run(row.space, row.key);
    }
  } finally {
    database.close();
  }
}

function hasTable(database: DatabaseSync, name: string): boolean {
  return (
    database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

/** A ledger names the runtime's automations, or the schedules of an entry retained under 2.2.5. */
function ledgerId(id: string): boolean {
  return AUTOMATION_ID_PATTERN.test(id) || RETIRED_SCHEDULE_ID_PATTERN.test(id);
}

function validScheduleModes(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.length <= RETAINED_SCHEDULE_MAX &&
    entries.every(([id, mode]) => ledgerId(id) && isCodingWorkbenchMode(mode))
  );
}

/**
 * The consent ledger of a staged copy: every schedule it holds, with the narrower of the mode it
 * was recorded with and `bound`; a schedule the ledger did not hold is recorded with `unrecorded`.
 * `undefined` when the copy holds no schedule.
 */
function consentLedger(
  path: string,
  previous: RetainedScheduleModes | undefined,
  unrecorded: CodingWorkbenchMode,
  bound: CodingWorkbenchMode,
): RetainedScheduleModes | undefined {
  const ids = scheduleIds(path);
  if (ids.length === 0) return undefined;
  const ledger: Record<string, CodingWorkbenchMode> = {};
  for (const id of ids) {
    const recorded =
      (previous !== undefined && Object.hasOwn(previous, id) ? previous[id] : undefined) ??
      unrecorded;
    ledger[id] = compareCodingWorkbenchModeAuthority(recorded, bound) < 0 ? recorded : bound;
  }
  return ledger;
}

function scheduleIds(path: string): readonly string[] {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const table = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'automation'")
      .get();
    if (table === undefined) return [];
    const rows = database
      .prepare("SELECT id FROM automation ORDER BY id LIMIT ?")
      .all(RETAINED_SCHEDULE_MAX + 1) as readonly { readonly id?: unknown }[];
    const ids = rows.map((row) => row.id);
    if (
      ids.length > RETAINED_SCHEDULE_MAX ||
      ids.some((id) => typeof id !== "string" || !AUTOMATION_ID_PATTERN.test(id))
    )
      throw new Error("retained-schedules-invalid");
    return ids as readonly string[];
  } finally {
    database.close();
  }
}

function sqliteErrorCode(error: unknown): number | undefined {
  const code = (error as { readonly errcode?: unknown } | null)?.errcode;
  return typeof code === "number" ? code : undefined;
}

/** Which refusal a row in each class of table earns; the classes are per runtime version. */
const CLASS_REFUSALS = [
  ["grant", "grant-present"],
  ["credential", "credential-present"],
  ["pending-input", "pending-input"],
] as const;
/** The closed check each table of unknown content reports. */
const UNKNOWN_STATE_CHECKS: Readonly<Record<string, RetentionAuditCheck>> = {
  kv: "kv-rows",
  workspace: "workspace-rows",
  machine: "machine-rows",
  job: "job-rows",
  blob: "blob-rows",
  blob_ref: "blob-rows",
  blob_ref_v2: "blob-rows",
  session_asset: "blob-rows",
  space: "space-rows",
};

interface SessionRow {
  readonly id?: unknown;
  readonly directory?: unknown;
  readonly version?: unknown;
  readonly parent_id?: unknown;
  readonly workspace_id?: unknown;
  readonly permission?: unknown;
  readonly revert?: unknown;
  readonly time_archived?: unknown;
  readonly time_suspended?: unknown;
  readonly doorbell?: unknown;
}

/** The audit could not read what it must: the schema is not the one it knows. */
class AuditRefused extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "AuditRefused";
  }
}

/** The `code` node:sqlite gives every error SQLite reports (an unopenable file, a missing table). */
const SQLITE_ERROR = "ERR_SQLITE_ERROR";

/**
 * Proves that a database holds exactly one top-level session, the expected one, with only the
 * subagent sessions its turns spawned under it, and no state that could act
 * with authority a later run does not have: saved grants, credentials, queued inputs, a staged undo.
 * An unknown schema is refused rather than guessed at.
 */
export function auditDatabase(path: string, expected: AuditExpectation): AuditResult {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(path, { readOnly: true });
    return auditOpenDatabase(database, expected);
  } catch (error) {
    // A file SQLite cannot open or whose tables are not the ones audited is an unknown schema.
    if (error instanceof AuditRefused) {
      return { ok: false, reason: "schema-unknown", check: "count-invalid" };
    }
    if ((error as { code?: unknown } | undefined)?.code === SQLITE_ERROR) {
      return { ok: false, reason: "schema-unknown", check: "audit-unreadable" };
    }
    throw error;
  } finally {
    database?.close();
  }
}

function auditOpenDatabase(database: DatabaseSync, expected: AuditExpectation): AuditResult {
  const contractVersion = openCodeContractVersion(expected.version);
  const classes = Object.hasOwn(OPENCODE_PERSISTENCE_TABLE_CLASSES, contractVersion)
    ? OPENCODE_PERSISTENCE_TABLE_CLASSES[contractVersion]
    : undefined;
  const refusal =
    classes === undefined
      ? undefined
      : refusalForClassifiedRows(database, classes, expected.sessionId);
  if (refusal !== undefined) return refusal;
  if (!matchesPersistenceContract(database, expected.version)) {
    return { ok: false, reason: "schema-unknown", check: "schema-drift" };
  }
  const sessions = database
    .prepare(
      "SELECT id, directory, version, parent_id, workspace_id, permission, revert, time_archived, time_suspended, doorbell FROM session_v2",
    )
    .all() as SessionRow[];
  const sessionProblem = sessionTreeRefusal(sessions, expected);
  if (sessionProblem !== undefined) return { ok: false, reason: sessionProblem };
  const messageCount = rowCount(
    database,
    "SELECT COUNT(*) AS n FROM session_message WHERE session_id = ?",
    expected.sessionId,
  );
  return { ok: true, messageCount, subagentSessionCount: sessions.length - 1 };
}

function refusalForClassifiedRows(
  database: DatabaseSync,
  classes: Readonly<Record<string, OpenCodePersistenceTableClass>>,
  sessionId: string,
): AuditResult | undefined {
  const entries = Object.entries(classes);
  const hasRows = ([name]: readonly [string, unknown]): boolean =>
    rowCount(database, `SELECT COUNT(*) AS n FROM "${name}"`) !== 0;
  for (const [tableClass, reason] of CLASS_REFUSALS) {
    if (entries.filter((entry) => entry[1] === tableClass).some((entry) => hasRows(entry))) {
      return { ok: false, reason };
    }
  }
  const unknown = entries
    .filter((entry) => entry[1] === "unknown-state")
    .find((entry) => hasRows(entry));
  if (unknown === undefined) {
    const schedules = entries.filter((entry) => entry[1] === "schedule-state");
    return schedules.some(([name]) => unadmittedScheduleRows(database, name, sessionId) !== 0)
      ? { ok: false, reason: "schema-unknown", check: "schedule-rows" }
      : undefined;
  }
  return {
    ok: false,
    reason: "schema-unknown",
    check: UNKNOWN_STATE_CHECKS[unknown[0]] ?? "schema-drift",
  };
}

/**
 * Automation rows a retained copy may not carry (`opencodeAutomationRows.ts`): anything but a
 * prompt into the retained session on a time, an interval or a cron. A shell action runs with the
 * runtime server's whole environment, its secrets included, outside the policy hook's shell scrub,
 * and a Code Mode program or an MCP event watch runs without a human; the policy refuses all three
 * at creation, so a row that carries one is state Keiko did not admit. More than
 * `RETAINED_SCHEDULE_MAX` rows count too.
 */
function unadmittedScheduleRows(database: DatabaseSync, table: string, sessionId: string): number {
  const unadmitted = rowCount(
    database,
    `SELECT COUNT(*) AS n FROM "${table}" WHERE ${UNADMITTED_AUTOMATION_PREDICATE}`,
    sessionId,
    sessionId,
  );
  const total = rowCount(database, `SELECT COUNT(*) AS n FROM "${table}"`);
  return unadmitted + Math.max(0, total - RETAINED_SCHEDULE_MAX);
}

interface SchemaObjectRow {
  readonly type?: unknown;
  readonly name?: unknown;
}

/**
 * Whether the database has exactly the tables and columns the producer's own migrations create
 * for the session's runtime version (`opencodePersistenceContract.ts`), and no view or trigger. An
 * added table or column may hold state none of the checks above examined, so it is refused even
 * when empty; a missing one is not the schema the audit knows either. SQLite's own `sqlite_*`
 * tables are the engine's, not the producer's.
 */
function matchesPersistenceContract(database: DatabaseSync, version: string): boolean {
  // A signed admission runs under the schema of the pin it was qualified against (#4679).
  const contractVersion = openCodeContractVersion(version);
  const contract = Object.hasOwn(OPENCODE_PERSISTENCE_SCHEMAS, contractVersion)
    ? OPENCODE_PERSISTENCE_SCHEMAS[contractVersion]
    : undefined;
  if (contract === undefined) return false;
  const objects = database
    .prepare(
      String.raw`SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite\_%' ESCAPE '\'`,
    )
    .all() as SchemaObjectRow[];
  const tables = objects.flatMap((row) =>
    row.type === "table" && typeof row.name === "string" ? [row.name] : [],
  );
  if (tables.length !== objects.length || !sameMembers(tables, Object.keys(contract))) {
    return false;
  }
  // Every table is one of the contract's own keys by now, so the lookup cannot reach a prototype.
  return tables.every((table) => sameMembers(columnNames(database, table), contract[table]));
}

function columnNames(database: DatabaseSync, table: string): readonly string[] {
  const rows = database.prepare("SELECT name FROM pragma_table_xinfo(?)").all(table) as {
    readonly name?: unknown;
  }[];
  return rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []));
}

function sameMembers(actual: readonly string[], expected: readonly string[] | undefined): boolean {
  if (actual.length !== expected?.length) return false;
  const known = new Set(expected);
  return new Set(actual).size === actual.length && actual.every((name) => known.has(name));
}

/**
 * The spelling the runtime's database keeps a directory in. Its API answers `C:\work`, and its
 * `session_v2` row holds `C:/work`. A backslash is an ordinary file name character on POSIX, so only
 * a drive path is respelled.
 */
function persistedDirectory(directory: string): string {
  return /^[A-Za-z]:[\\/]/u.test(directory) ? directory.replaceAll("\\", "/") : directory;
}

/**
 * The run's session and the subagent sessions its turns spawned: exactly one root, the run's own
 * session, and every other session a descendant of it whose parent chain ends at the root. Each one
 * passes the same checks, so a child carries no grant, queued input or staged undo either (#4546).
 */
function sessionTreeRefusal(
  sessions: readonly SessionRow[],
  expected: AuditExpectation,
): RetentionRefusal | undefined {
  const roots = sessions.filter((session) => session.parent_id === null);
  const root = roots[0];
  if (roots.length !== 1 || root?.id !== expected.sessionId || !descendsFromRoot(sessions, root)) {
    return "session-mismatch";
  }
  for (const session of [root, ...sessions.filter((entry) => entry !== root)]) {
    const problem = sessionRefusal(session, expected);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/** Every session's parent chain ends at the root within the live session tree's depth bound. */
function descendsFromRoot(sessions: readonly SessionRow[], root: SessionRow): boolean {
  const parents = new Map<unknown, unknown>(
    sessions.map((session) => [session.id, session.parent_id]),
  );
  if (parents.size !== sessions.length) return false;
  return sessions.every((session) => {
    let current: unknown = session.id;
    for (let step = 0; step <= NATIVE_SESSION_ANCESTRY_MAX_DEPTH; step += 1) {
      if (current === root.id) return true;
      if (!parents.has(current)) return false;
      current = parents.get(current);
    }
    return false;
  });
}

function sessionRefusal(
  session: SessionRow,
  expected: AuditExpectation,
): RetentionRefusal | undefined {
  if (
    typeof session.id !== "string" ||
    !SESSION_ID.test(session.id) ||
    session.directory !== persistedDirectory(expected.directory) ||
    session.version !== expected.version ||
    session.workspace_id !== null ||
    session.time_archived !== null
  ) {
    return "session-mismatch";
  }
  if (owesWork(session)) return "pending-input";
  if (session.revert !== null) return "revert-staged";
  return emptyRuleset(session.permission) ? undefined : "grant-present";
}

// OpenCode 2.6.x records an idle doorbell as integer zero. Treat every other value as pending.
function owesWork(session: SessionRow): boolean {
  return session.time_suspended !== null || session.doorbell !== 0;
}

function emptyRuleset(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed === null || (Array.isArray(parsed) && parsed.length === 0);
  } catch (error) {
    // A ruleset that is not JSON is not provably empty.
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function rowCount(database: DatabaseSync, sql: string, ...parameters: string[]): number {
  const row = database.prepare(sql).get(...parameters) as { readonly n?: unknown } | undefined;
  const count = row?.n;
  if (typeof count === "bigint") return Number(count);
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new AuditRefused("retained-count-invalid");
  }
  return count;
}

/**
 * Whether a retained entry belongs to the runtime this process activated: its exact OpenCode
 * version, never only the contracts it shares (#4698 review). The one rule for every reader of a
 * retained entry, the checkout and the scheduled wakes alike, so a wake is never due for an entry
 * the checkout would refuse and remove. Without an activated runtime nothing belongs.
 */
export function retainedUnderRuntime(
  manifest: Pick<RetainedSessionManifest, "runtimeVersion">,
  runtimeVersion: string | undefined,
): boolean {
  return runtimeVersion !== undefined && manifest.runtimeVersion === runtimeVersion;
}
