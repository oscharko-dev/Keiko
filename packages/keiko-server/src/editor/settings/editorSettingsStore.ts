import { createHash } from "node:crypto";
import {
  type Stats,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type {
  EditorM11SettingScope,
  EditorM7ReasonCode,
  EditorM7SettingId,
  EditorM7SettingScope,
  EditorM7SettingValue,
} from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_M7_SCHEMA_VERSION,
  parseEditorM7SettingPatch,
} from "@oscharko-dev/keiko-contracts/runtime/editor-m7";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { containsPath } from "@oscharko-dev/keiko-git";

import { newCorrelationId } from "../../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../../diagnostics-log.js";
import type { ServerLogSink } from "../../observability/index.js";
import { processServerLogSink } from "../../process-log-sink.js";
import { assertNoSymlinkedPathSegments, savePrivateJson } from "../../private-json.js";
import { inspectWorkspaceRootIdentity } from "../../workspace-root-identity.js";

const MAX_RECORD_BYTES = 512 * 1024;
const MAX_IDEMPOTENCY_RECORDS = 64;
const MAX_EVENTS = 128;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export type EditorSettingsStoreState = "absent" | "ready" | "unavailable";

/**
 * The root standing at this path is not the one the record was built for. Unlike the other
 * `commitRoot` guards, which catch programming errors, this one fires on a race a human can lose
 * innocently: replacing the directory between loading the record and persisting it. It is typed so
 * the control layer can answer with a structured mutation outcome instead of letting a raw error
 * reach the top-level handler as an opaque 500.
 */
export class EditorSettingsRootIdentityError extends Error {
  public constructor() {
    super("editor settings root identity mismatch");
    this.name = "EditorSettingsRootIdentityError";
  }
}

export interface EditorSettingsIdempotencyRecord {
  readonly keyHash: string;
  readonly requestHash: string;
  readonly resultKind: "ok" | "invalid";
  readonly changed: boolean;
  readonly revision: number;
}

export interface EditorSettingsChangeEvent {
  readonly schemaVersion: typeof EDITOR_M7_SCHEMA_VERSION;
  readonly sequence: number;
  readonly scope: EditorM11SettingScope;
  readonly action: "set" | "reset";
  readonly settingIds: readonly EditorM7SettingId[];
  readonly outcome: "accepted" | "noOp" | "rejected";
  readonly reasonCode?: EditorM7ReasonCode | undefined;
}

interface EditorSettingsRecordBase {
  readonly schemaVersion: typeof EDITOR_M7_SCHEMA_VERSION;
  readonly revision: number;
  readonly values: Readonly<Partial<Record<EditorM7SettingId, EditorM7SettingValue>>>;
  readonly idempotency: readonly EditorSettingsIdempotencyRecord[];
  readonly events: readonly EditorSettingsChangeEvent[];
}

export interface EditorSettingsUserRecord extends EditorSettingsRecordBase {
  readonly kind: "user";
  /** Installation metadata, outside editor values and profile exports. */
  readonly windowsCommandsNoticeSeen?: true;
}

export interface EditorSettingsWorkspaceRecord extends EditorSettingsRecordBase {
  readonly kind: "workspace";
  readonly workspaceFingerprint: string;
  /**
   * Bound for the same reason as the root record below, and it matters more here: the workspace
   * scope is where the governed capability opt-ins live (`debuggingEnabled`, `patchApply`,
   * `testGeneration`). Its fingerprint is `sha256(realRoot)` — a path, not a directory — so while
   * only the root record carried an identity, replacing a directory at a granted path handed the
   * new occupant the previous one's opt-ins, which is precisely the ADR-0147 "root replacement at
   * the same path" threat the root record already refuses.
   */
  readonly rootIdentityDigest: string;
  /** Server-private exact filesystem-object binding; never projected through editor contracts. */
  readonly rootObjectIdentityDigest: string;
}

export interface EditorSettingsRootRecord extends EditorSettingsRecordBase {
  readonly kind: "root";
  readonly rootFingerprint: string;
  /**
   * The filesystem identity the record was written against. The path fingerprint alone let settings
   * written for one directory apply to a different directory that later occupied the same path —
   * the ADR-0147 "root replacement at the same path" threat, and why root removal and replacement
   * must invalidate settings bindings (#2620). Binding the identity here makes the record
   * self-invalidating, so a missed invalidation signal still fails closed.
   */
  readonly rootIdentityDigest: string;
  /** Server-private exact filesystem-object binding; never projected through editor contracts. */
  readonly rootObjectIdentityDigest: string;
}

interface EditorSettingsLoadResult<T extends EditorSettingsRecordBase> {
  readonly state: EditorSettingsStoreState;
  readonly record: T;
}

export interface EditorSettingsStore {
  readonly stateDir: string;
  readonly loadUser: () => EditorSettingsLoadResult<EditorSettingsUserRecord>;
  readonly loadWorkspace: (
    realRoot: string,
  ) => EditorSettingsLoadResult<EditorSettingsWorkspaceRecord>;
  readonly loadRoot: (realRoot: string) => EditorSettingsLoadResult<EditorSettingsRootRecord>;
  readonly commitUser: (record: EditorSettingsUserRecord) => void;
  readonly commitWorkspace: (realRoot: string, record: EditorSettingsWorkspaceRecord) => void;
  readonly commitRoot: (realRoot: string, record: EditorSettingsRootRecord) => void;
}

export interface EditorSettingsStoreOptions {
  readonly stateDir: string;
  readonly save?: ((path: string, value: Record<string, unknown>) => void) | undefined;
  readonly read?: ((path: string) => string) | undefined;
  readonly size?: ((path: string) => number) | undefined;
}

type UnknownRecord = Readonly<Record<string, unknown>>;
type JsonLoadResult =
  | { readonly kind: "missing" }
  | { readonly kind: "oversized" }
  | { readonly kind: "value"; readonly value: unknown };

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function editorSettingsWorkspaceFingerprint(realRoot: string): string {
  return sha256(realRoot);
}

/**
 * The single source of truth for the `edm7` settings ETag grammar. The token is produced here and
 * parsed here so that a new precedence layer can never be added to the producer while a consumer
 * keeps an older shape — the exact drift that made debug activation unreachable once an editor
 * profile was active.
 */
const EDITOR_SETTINGS_ETAG_PATTERN =
  /^"edm7-(\d+)-(\d+)-(\d+)(?:-p(\d+))?-([A-Za-z0-9_-]{4,64})"$/u;

const EDITOR_SETTINGS_ROOT_TOKEN_CHARS = 24;

export interface EditorSettingsEtagParts {
  readonly userRevision: number;
  readonly workspaceRevision: number;
  readonly rootRevision: number;
  readonly profileRevision: number;
  readonly rootToken: string;
}

export function editorSettingsRootToken(realRoot: string | undefined): string {
  return realRoot === undefined
    ? "user"
    : editorSettingsWorkspaceFingerprint(realRoot).slice(0, EDITOR_SETTINGS_ROOT_TOKEN_CHARS);
}

export function formatEditorSettingsEtag(
  realRoot: string | undefined,
  parts: Omit<EditorSettingsEtagParts, "rootToken">,
): string {
  const profileToken = parts.profileRevision === 0 ? "" : `-p${String(parts.profileRevision)}`;
  return `"edm7-${String(parts.userRevision)}-${String(parts.workspaceRevision)}-${String(
    parts.rootRevision,
  )}${profileToken}-${editorSettingsRootToken(realRoot)}"`;
}

export function parseEditorSettingsEtag(
  value: string | undefined,
): EditorSettingsEtagParts | undefined {
  const match = value === undefined ? null : EDITOR_SETTINGS_ETAG_PATTERN.exec(value);
  if (match === null) return undefined;
  const userRevision = Number(match[1]);
  const workspaceRevision = Number(match[2]);
  const rootRevision = Number(match[3]);
  const profileRevision = match[4] === undefined ? 0 : Number(match[4]);
  const revisions = [userRevision, workspaceRevision, rootRevision, profileRevision];
  if (revisions.some((revision) => !Number.isSafeInteger(revision) || revision < 0)) {
    return undefined;
  }
  return {
    userRevision,
    workspaceRevision,
    rootRevision,
    profileRevision,
    rootToken: match[5] ?? "",
  };
}

export function editorSettingsUserRecordPath(stateDir: string): string {
  return join(stateDir, "editor-settings-user.json");
}

export function editorSettingsWorkspaceRecordPath(stateDir: string, realRoot: string): string {
  return join(stateDir, `editor-settings-${editorSettingsWorkspaceFingerprint(realRoot)}.json`);
}

export function editorSettingsRootRecordPath(stateDir: string, realRoot: string): string {
  return join(
    stateDir,
    `editor-settings-root-${editorSettingsWorkspaceFingerprint(realRoot)}.json`,
  );
}

export function emptyEditorSettingsUserRecord(): EditorSettingsUserRecord {
  return {
    kind: "user",
    schemaVersion: EDITOR_M7_SCHEMA_VERSION,
    revision: 0,
    values: {},
    idempotency: [],
    events: [],
  };
}

export function emptyEditorSettingsWorkspaceRecord(
  realRoot: string,
): EditorSettingsWorkspaceRecord {
  const identity = editorSettingsRootIdentity(realRoot);
  return {
    kind: "workspace",
    schemaVersion: EDITOR_M7_SCHEMA_VERSION,
    workspaceFingerprint: editorSettingsWorkspaceFingerprint(realRoot),
    rootIdentityDigest: identity?.identityDigest ?? "",
    rootObjectIdentityDigest: identity?.objectIdentityDigest ?? "",
    revision: 0,
    values: {},
    idempotency: [],
    events: [],
  };
}

/**
 * The live filesystem identity of a root, or `undefined` when it cannot be read — a removed root, a
 * path that is no longer a directory, or a symlink alias. `undefined` never equals a stored digest,
 * so an unreadable root fails closed: its record neither applies nor accepts a write.
 */
function editorSettingsRootIdentity(
  realRoot: string,
): ReturnType<typeof inspectWorkspaceRootIdentity> | undefined {
  try {
    return inspectWorkspaceRootIdentity(realRoot);
  } catch {
    return undefined;
  }
}

function recordMatchesLiveRoot(
  realRoot: string,
  record: Pick<EditorSettingsWorkspaceRecord, "rootIdentityDigest" | "rootObjectIdentityDigest">,
): boolean {
  const live = editorSettingsRootIdentity(realRoot);
  if (live?.objectIdentityDigest === undefined) {
    return record.rootIdentityDigest === "" && record.rootObjectIdentityDigest === "";
  }
  return (
    record.rootIdentityDigest === live.identityDigest &&
    record.rootObjectIdentityDigest === live.objectIdentityDigest
  );
}

export function emptyEditorSettingsRootRecord(realRoot: string): EditorSettingsRootRecord {
  const identity = editorSettingsRootIdentity(realRoot);
  return {
    kind: "root",
    schemaVersion: EDITOR_M7_SCHEMA_VERSION,
    rootFingerprint: editorSettingsWorkspaceFingerprint(realRoot),
    rootIdentityDigest: identity?.identityDigest ?? "",
    rootObjectIdentityDigest: identity?.objectIdentityDigest ?? "",
    revision: 0,
    values: {},
    idempotency: [],
    events: [],
  };
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: UnknownRecord, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseIdempotencyRecord(value: unknown): EditorSettingsIdempotencyRecord | undefined {
  if (!isRecord(value)) return undefined;
  return validIdempotencyRecord(value)
    ? (value as unknown as EditorSettingsIdempotencyRecord)
    : undefined;
}

function validIdempotencyRecord(value: UnknownRecord): boolean {
  return (
    hasOnlyKeys(value, ["keyHash", "requestHash", "resultKind", "changed", "revision"]) &&
    validSha(value.keyHash) &&
    validSha(value.requestHash) &&
    (value.resultKind === "ok" || value.resultKind === "invalid") &&
    typeof value.changed === "boolean" &&
    isRevision(value.revision)
  );
}

function validSha(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function parseIdempotency(value: unknown): readonly EditorSettingsIdempotencyRecord[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_IDEMPOTENCY_RECORDS) return undefined;
  const parsed = value.map(parseIdempotencyRecord);
  if (parsed.includes(undefined)) return undefined;
  return parsed as readonly EditorSettingsIdempotencyRecord[];
}

function parseEvent(value: unknown): EditorSettingsChangeEvent | undefined {
  if (!isRecord(value)) return undefined;
  return validEventRecord(value) ? (value as unknown as EditorSettingsChangeEvent) : undefined;
}

function validEventRecord(value: UnknownRecord): boolean {
  return (
    hasOnlyKeys(value, [
      "schemaVersion",
      "sequence",
      "scope",
      "action",
      "settingIds",
      "outcome",
      "reasonCode",
    ]) &&
    value.schemaVersion === EDITOR_M7_SCHEMA_VERSION &&
    isRevision(value.sequence) &&
    validEventScope(value.scope) &&
    validEventAction(value.action) &&
    validEventOutcome(value.outcome) &&
    Array.isArray(value.settingIds)
  );
}

function validEventScope(value: unknown): boolean {
  return value === "user" || value === "workspace" || value === "root";
}

function validEventAction(value: unknown): boolean {
  return value === "set" || value === "reset";
}

function validEventOutcome(value: unknown): boolean {
  return value === "accepted" || value === "noOp" || value === "rejected";
}

function parseEvents(value: unknown): readonly EditorSettingsChangeEvent[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_EVENTS) return undefined;
  const parsed = value.map(parseEvent);
  if (parsed.includes(undefined)) return undefined;
  return parsed as readonly EditorSettingsChangeEvent[];
}

function parseBase(
  value: UnknownRecord,
  scope: EditorM7SettingScope,
): EditorSettingsRecordBase | undefined {
  if (!isRevision(value.revision) || value.schemaVersion !== EDITOR_M7_SCHEMA_VERSION) {
    return undefined;
  }
  const values = parseEditorM7SettingPatch(scope, value.values);
  const idempotency = parseIdempotency(value.idempotency);
  const events = parseEvents(value.events);
  if (!values.ok || idempotency === undefined || events === undefined) return undefined;
  return {
    schemaVersion: EDITOR_M7_SCHEMA_VERSION,
    revision: value.revision,
    values: values.value.values,
    idempotency,
    events,
  };
}

function parseUserRecord(value: unknown): EditorSettingsUserRecord | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, recordKeys("user")) || value.kind !== "user") {
    return undefined;
  }
  const base = parseBase(value, "user");
  if (base === undefined) return undefined;
  if (value.windowsCommandsNoticeSeen === undefined) return { kind: "user", ...base };
  if (value.windowsCommandsNoticeSeen !== true) return undefined;
  return { kind: "user", ...base, windowsCommandsNoticeSeen: true };
}

function parseWorkspaceRecord(
  value: unknown,
  fingerprint: string,
): EditorSettingsWorkspaceRecord | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, recordKeys("workspace"))) return undefined;
  if (value.kind !== "workspace" || value.workspaceFingerprint !== fingerprint) return undefined;
  const rootIdentityDigest = parsedRootIdentityBinding(value.rootIdentityDigest);
  const rootObjectIdentityDigest = parsedRootIdentityBinding(value.rootObjectIdentityDigest);
  const base = parseBase(value, "workspace");
  return base === undefined ||
    rootIdentityDigest === undefined ||
    rootObjectIdentityDigest === undefined
    ? undefined
    : {
        kind: "workspace",
        workspaceFingerprint: fingerprint,
        rootIdentityDigest,
        rootObjectIdentityDigest,
        ...base,
      };
}

/**
 * The identity a stored record claims. Claiming none — a record written before the binding existed,
 * or one written for a root whose identity was unreadable — is the empty string, and readiness
 * requires a READABLE live identity, so a claim of none can never match one. Only a present but
 * malformed binding is a structural defect, and that rejects the whole record.
 */
function parsedRootIdentityBinding(value: unknown): string | undefined {
  if (value === undefined || value === "") return "";
  return validSha(value) ? value : undefined;
}

function parseRootRecord(
  value: unknown,
  fingerprint: string,
): EditorSettingsRootRecord | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, recordKeys("root"))) return undefined;
  if (value.kind !== "root" || value.rootFingerprint !== fingerprint) return undefined;
  const rootIdentityDigest = parsedRootIdentityBinding(value.rootIdentityDigest);
  const rootObjectIdentityDigest = parsedRootIdentityBinding(value.rootObjectIdentityDigest);
  const base = parseBase(value, "workspace");
  return base === undefined ||
    rootIdentityDigest === undefined ||
    rootObjectIdentityDigest === undefined
    ? undefined
    : {
        kind: "root",
        rootFingerprint: fingerprint,
        rootIdentityDigest,
        rootObjectIdentityDigest,
        ...base,
      };
}

function recordKeys(kind: "user" | "workspace" | "root"): readonly string[] {
  const keys = ["kind", "schemaVersion", "revision", "values", "idempotency", "events"];
  if (kind === "workspace") {
    return [...keys, "workspaceFingerprint", "rootIdentityDigest", "rootObjectIdentityDigest"];
  }
  return kind === "root"
    ? [...keys, "rootFingerprint", "rootIdentityDigest", "rootObjectIdentityDigest"]
    : [...keys, "windowsCommandsNoticeSeen"];
}

function safeUserRecordPath(path: string): boolean {
  try {
    assertNoSymlinkedPathSegments(path);
    return true;
  } catch {
    return false;
  }
}

function safeWorkspaceRecordPath(path: string, stateDir: string, realRoot: string): boolean {
  if (containsPath(realRoot, stateDir)) return false;
  return safeUserRecordPath(path);
}

function loadJson(path: string, options: EditorSettingsStoreOptions): JsonLoadResult {
  if (!existsSync(path)) return { kind: "missing" };
  const size = options.size?.(path) ?? statSync(path).size;
  if (size > MAX_RECORD_BYTES) return { kind: "oversized" };
  return {
    kind: "value",
    value: JSON.parse(options.read?.(path) ?? readFileSync(path, "utf8")) as unknown,
  };
}

const SETTINGS_PUT_ASIDE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.settings.put-aside",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "editor.editorSettingsStore.recoverTruncatedEditorSettings",
  fields: {
    byteCount: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["ui-store-corruption"],
  proofIds: ["editor.settings.put-aside.line"],
  releaseImpact: "patch",
});

// Only proven syntax damage on the first read. A newer schema, an oversized record,
// or a refused read must continue to prevent writes.
// Returns the size of the file it put aside, or `undefined` when it left the file where it was.
function putTruncatedSettingsAside(path: string): number | undefined {
  if (!safeUserRecordPath(path) || !existsSync(path)) return undefined;
  const before = lstatSync(path);
  if (!before.isFile() || before.size > MAX_RECORD_BYTES) return undefined;
  const bytes = readFileSync(path);
  try {
    JSON.parse(bytes.toString("utf8"));
    return undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const stamp = new Date().toISOString().replaceAll(/[:.]/gu, "-");
  const backup = `${path}.corrupt.${stamp}`;
  backUpAndRemove(path, before, backup, bytes);
  return bytes.byteLength;
}

function backUpAndRemove(path: string, before: Stats, backup: string, bytes: Buffer): void {
  const descriptor = openSync(backup, "wx", 0o600);
  try {
    try {
      writeFileSync(descriptor, bytes);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    removeSavedSource(path, before);
  } catch (error) {
    unlinkSync(backup);
    throw error;
  }
}

function removeSavedSource(path: string, before: Stats): void {
  assertNoSymlinkedPathSegments(path);
  const current = lstatSync(path);
  if (
    before.ino !== current.ino ||
    before.dev !== current.dev ||
    before.ctimeMs !== current.ctimeMs
  )
    throw new Error("Editor settings changed while the backup was being created.");
  unlinkSync(path);
}

export function recoverTruncatedEditorSettings(
  stateDir: string,
  activityLog?: ServerLogSink,
): void {
  try {
    const byteCount = putTruncatedSettingsAside(editorSettingsUserRecordPath(stateDir));
    if (byteCount === undefined) return;
    (activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        SETTINGS_PUT_ASIDE_OPERATION,
        { correlationId: newCorrelationId() },
        { byteCount, completeness: "complete", loss: "none" },
      ),
    );
  } catch (error) {
    emitServerDiagnostic(
      undefined,
      serverDiagnosticFromError({
        correlationId: newCorrelationId(),
        operation: "editor.settings.recover",
        source: "editor-settings.user",
        error,
        redact: (): string => "editor-settings-recovery-failed",
      }),
    );
  }
}

function loadUserRecord(
  options: EditorSettingsStoreOptions,
): EditorSettingsLoadResult<EditorSettingsUserRecord> {
  const empty = emptyEditorSettingsUserRecord();
  const path = editorSettingsUserRecordPath(options.stateDir);
  if (!safeUserRecordPath(path)) return { state: "unavailable", record: empty };
  try {
    const raw = loadJson(path, options);
    if (raw.kind === "missing") return { state: "absent", record: empty };
    if (raw.kind === "oversized") return { state: "unavailable", record: empty };
    const record = parseUserRecord(raw.value);
    return record === undefined
      ? { state: "unavailable", record: empty }
      : { state: "ready", record };
  } catch {
    return { state: "unavailable", record: empty };
  }
}

type RootBoundSettingsRecord = EditorSettingsWorkspaceRecord | EditorSettingsRootRecord;

function reconcileRootBinding<T extends RootBoundSettingsRecord>(
  record: T,
  empty: T,
  realRoot: string,
  path: string,
  options: EditorSettingsStoreOptions,
): EditorSettingsLoadResult<T> {
  // Readiness requires both public and private live identity. A mismatch is absent rather than
  // unavailable so the next valid write can replace stale or legacy state instead of permanently
  // locking every settings scope that shares this root.
  const live = editorSettingsRootIdentity(realRoot);
  if (
    live?.objectIdentityDigest === undefined ||
    record.rootIdentityDigest !== live.identityDigest
  ) {
    return { state: "absent", record: empty };
  }
  if (record.rootObjectIdentityDigest === live.objectIdentityDigest) {
    return { state: "ready", record };
  }
  if (record.rootObjectIdentityDigest !== "") return { state: "absent", record: empty };
  const adopted: T = { ...record, rootObjectIdentityDigest: live.objectIdentityDigest };
  (options.save ?? savePrivateJson)(path, recordForWrite(adopted));
  return { state: "ready", record: adopted };
}

function loadWorkspaceRecord(
  realRoot: string,
  options: EditorSettingsStoreOptions,
): EditorSettingsLoadResult<EditorSettingsWorkspaceRecord> {
  const empty = emptyEditorSettingsWorkspaceRecord(realRoot);
  const path = editorSettingsWorkspaceRecordPath(options.stateDir, realRoot);
  if (!safeWorkspaceRecordPath(path, options.stateDir, realRoot)) {
    return { state: "unavailable", record: empty };
  }
  try {
    const raw = loadJson(path, options);
    if (raw.kind === "missing") return { state: "absent", record: empty };
    if (raw.kind === "oversized") return { state: "unavailable", record: empty };
    const record = parseWorkspaceRecord(raw.value, empty.workspaceFingerprint);
    if (record === undefined) return { state: "unavailable", record: empty };
    return reconcileRootBinding(record, empty, realRoot, path, options);
  } catch {
    return { state: "unavailable", record: empty };
  }
}

function loadRootRecord(
  realRoot: string,
  options: EditorSettingsStoreOptions,
): EditorSettingsLoadResult<EditorSettingsRootRecord> {
  const empty = emptyEditorSettingsRootRecord(realRoot);
  const path = editorSettingsRootRecordPath(options.stateDir, realRoot);
  if (!safeWorkspaceRecordPath(path, options.stateDir, realRoot)) {
    return { state: "unavailable", record: empty };
  }
  try {
    const raw = loadJson(path, options);
    if (raw.kind === "missing") return { state: "absent", record: empty };
    if (raw.kind === "oversized") return { state: "unavailable", record: empty };
    const record = parseRootRecord(raw.value, empty.rootFingerprint);
    if (record === undefined) return { state: "unavailable", record: empty };
    return reconcileRootBinding(record, empty, realRoot, path, options);
  } catch {
    return { state: "unavailable", record: empty };
  }
}

function recordForWrite(
  record: EditorSettingsUserRecord | EditorSettingsWorkspaceRecord | EditorSettingsRootRecord,
): Record<string, unknown> {
  return {
    kind: record.kind,
    ...(record.kind === "user" && record.windowsCommandsNoticeSeen === true
      ? { windowsCommandsNoticeSeen: true }
      : {}),
    schemaVersion: record.schemaVersion,
    revision: record.revision,
    values: record.values,
    idempotency: record.idempotency,
    events: record.events,
    ...(record.kind === "workspace"
      ? {
          workspaceFingerprint: record.workspaceFingerprint,
          rootIdentityDigest: record.rootIdentityDigest,
          rootObjectIdentityDigest: record.rootObjectIdentityDigest,
        }
      : {}),
    ...(record.kind === "root"
      ? {
          rootFingerprint: record.rootFingerprint,
          rootIdentityDigest: record.rootIdentityDigest,
          rootObjectIdentityDigest: record.rootObjectIdentityDigest,
        }
      : {}),
  };
}

export function createEditorSettingsStore(
  options: EditorSettingsStoreOptions,
): EditorSettingsStore {
  const save = options.save ?? savePrivateJson;
  return {
    stateDir: options.stateDir,
    loadUser: (): EditorSettingsLoadResult<EditorSettingsUserRecord> => loadUserRecord(options),
    loadWorkspace: (realRoot): EditorSettingsLoadResult<EditorSettingsWorkspaceRecord> =>
      loadWorkspaceRecord(realRoot, options),
    loadRoot: (realRoot): EditorSettingsLoadResult<EditorSettingsRootRecord> =>
      loadRootRecord(realRoot, options),
    commitUser: (record): void => {
      save(editorSettingsUserRecordPath(options.stateDir), recordForWrite(record));
    },
    commitWorkspace: (realRoot, record): void => {
      if (record.workspaceFingerprint !== editorSettingsWorkspaceFingerprint(realRoot)) {
        throw new Error("editor settings workspace identity mismatch");
      }
      // Same refusal as commitRoot: a mutation racing a root replacement must not write the new
      // directory's file carrying the old directory's binding.
      if (!recordMatchesLiveRoot(realRoot, record)) {
        throw new EditorSettingsRootIdentityError();
      }
      if (containsPath(realRoot, options.stateDir)) {
        throw new Error("editor settings state directory must remain outside the workspace");
      }
      save(editorSettingsWorkspaceRecordPath(options.stateDir, realRoot), recordForWrite(record));
    },
    commitRoot: (realRoot, record): void => {
      if (record.rootFingerprint !== editorSettingsWorkspaceFingerprint(realRoot)) {
        throw new Error("editor settings root identity mismatch");
      }
      // Refuse to persist a record bound to a root that is no longer the one on disk. Without this
      // a mutation racing a root replacement would write the new directory's file with the old
      // directory's binding, re-creating the very carry-over the binding exists to prevent.
      //
      // Both sides fall back to the same unreadable sentinel, so clearing the record of a root that
      // has left the disk stays possible. That sentinel is inert on load: readiness demands a
      // READABLE live identity, so a record carrying it applies to nothing.
      if (!recordMatchesLiveRoot(realRoot, record)) {
        throw new EditorSettingsRootIdentityError();
      }
      if (containsPath(realRoot, options.stateDir)) {
        throw new Error("editor settings state directory must remain outside the workspace");
      }
      save(editorSettingsRootRecordPath(options.stateDir, realRoot), recordForWrite(record));
    },
  };
}
