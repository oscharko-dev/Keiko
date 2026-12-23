// Local secret vault — encrypted-at-rest, multi-entry storage for local runtime credentials
// (Issue #1320, Epic #1319).
//
// This is the generalised sibling of the single-value Figma PAT vault (figmaTokenStore.ts) and the
// MemoriaViva memory vault (ADR-0035): all three seal their secrets at rest with the shared
// AES-256-GCM secretbox primitive and resolve a 32-byte key with the same env -> OS-keychain ->
// keyfile precedence. The difference here is cardinality: a model gateway can carry several provider
// credentials, so this store keeps a sealed map of `reference -> sealed(secret)` rather than one
// sealed value. References are opaque, NON-SECRET identifiers held alongside the sealed material; the
// plaintext secret NEVER touches disk, an error message, a log line, or a return value other than
// get().
//
// Key precedence (resolveLocalVaultKey), namespaced per domain so it never collides with another
// vault's key:
//   1. <envVarName>     — base64 of exactly 32 bytes. Explicit operator override; key lives outside
//                         the vault directory entirely (strongest tier).
//   2. macOS Keychain   — generic password under <keychainService>. The OS protects the key.
//   3. Keyfile          — <vaultDir>/<keyfileName>, mode 0600. Weakest tier (key next to store).
//
// Replay across vaults is prevented by key separation, not by the AAD: every vault resolves a
// DISTINCT key (distinct env var, keychain service, and keyfile), so a ciphertext sealed for one
// vault fails GCM authentication when opened with another vault's key regardless of the shared AAD.

import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { isSealed, openString, sealString } from "./secretbox.js";
import { atomicPublishRename } from "./fs-atomic-rename.js";
import { serializedSecretVault } from "./secret-vault-serialization.js";
// Shared fs-hardening owner [GEN-MAINT-COUPLING-005]: this package now owns the 0o700/0o600 hardening
// pair; import it from the sibling module (relative — we ARE keiko-security).
import { chmodIfPresent, ensureDirHardened, FILE_MODE } from "./fs-hardening.js";
// Shared keychain-spawn bound [GEN-MAINT-COUPLING-006], so the three surfaces cannot drift apart.
// `emitKeychainFallback` is the shared `security.keychain.fallback` reporter so this file's own
// keychain reader (below) reports the identical shape as `readMacosKeychainSecret`'s.
import {
  createKeychainSecretMemo,
  emitKeychainFallback,
  KEYCHAIN_SPAWN_TIMEOUT_MS,
  emitKeychainWithheld,
  KEYCHAIN_SPAWN_WITHOUT_TERMINAL,
  keychainItemNotFound,
  keychainWithheldReason,
  MACOS_SECURITY_EXECUTABLE,
  processKeychainSecretMemo,
  realKeychainWithheld,
  type KeychainSecretMemo,
} from "./macos-keychain.js";
// Independent activity-log seam (ADR-0019, w4a-security-log-port).
import {
  emitSecurityLogEvent,
  securityErrorKind,
  startSecurityLogTimer,
  type SecurityLogSink,
} from "./log-port.js";
import {
  attestWindowsVaultCustody,
  secureWindowsVaultDirectory,
  type WindowsVaultCustodyPorts,
} from "./windows-vault-custody.js";

const KEY_BYTES = 32;
const STORE_VERSION = 1;
const MAX_VAULT_STACK_CHARS = 16 * 1024;
const MAX_VAULT_STACK_LINES = 64;
const MAX_VAULT_FRAMES = 8;
const MAX_VAULT_CAUSES = 5;
const VAULT_FRAME_ANCHOR = "/packages/keiko-security/";
const VAULT_FRAME_RELATIVE_PATTERN = /^(?:dist|src)\/[A-Za-z0-9_./-]{1,160}\.(?:js|ts)$/u;
const LINE_OR_COLUMN_PATTERN = /^\d{1,6}$/u;

interface VaultFailureEvidence {
  readonly failureKind: string;
  readonly frames?: readonly string[];
  readonly causeChain?: readonly string[];
}

class SecretVaultUnsafeTargetError extends Error {
  public override readonly name = "SecretVaultUnsafeTargetError";
  public readonly code = "unsafe-target";
}

function vaultEnvelopeErrorKind(
  error: unknown,
  fallback: ActivityLogErrorKind,
): ActivityLogErrorKind {
  const failureKind = securityErrorKind(error);
  if (failureKind === "unsafe-target") return "unsafe-target";
  if (failureKind === "EACCES" || failureKind === "EPERM" || failureKind === "EROFS") {
    return "permission-denied";
  }
  return fallback;
}

function safeErrorProperty(error: unknown, property: string): unknown {
  if ((typeof error !== "object" || error === null) && typeof error !== "function") {
    return undefined;
  }
  try {
    return Reflect.get(error, property);
  } catch {
    return undefined;
  }
}

function frameLocation(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("at ")) return undefined;
  const value = trimmed.slice(3);
  if (!value.endsWith(")")) return value;
  const openIndex = value.lastIndexOf("(");
  return openIndex === -1 ? undefined : value.slice(openIndex + 1, -1);
}

function anchoredVaultFrame(line: string): string | undefined {
  const location = frameLocation(line)
    ?.replaceAll("\\", "/")
    .replace(/^file:\/\//u, "");
  if (location === undefined) return undefined;
  const columnSeparator = location.lastIndexOf(":");
  const lineSeparator = location.lastIndexOf(":", columnSeparator - 1);
  if (columnSeparator <= 0 || lineSeparator <= 0) return undefined;
  const lineNumber = location.slice(lineSeparator + 1, columnSeparator);
  const column = location.slice(columnSeparator + 1);
  if (!LINE_OR_COLUMN_PATTERN.test(lineNumber) || !LINE_OR_COLUMN_PATTERN.test(column)) {
    return undefined;
  }
  const path = location.slice(0, lineSeparator);
  const anchorIndex = path.lastIndexOf(VAULT_FRAME_ANCHOR);
  if (anchorIndex === -1) return undefined;
  const relative = path.slice(anchorIndex + VAULT_FRAME_ANCHOR.length);
  if (!VAULT_FRAME_RELATIVE_PATTERN.test(relative) || relative.includes("../")) return undefined;
  return `packages/keiko-security/${relative}:${lineNumber}:${column}`;
}

function vaultStackFrames(error: unknown): readonly string[] {
  const stack = safeErrorProperty(error, "stack");
  if (typeof stack !== "string") return [];
  const bounded = stack.slice(0, MAX_VAULT_STACK_CHARS);
  return bounded
    .split("\n")
    .slice(1, MAX_VAULT_STACK_LINES + 1)
    .map(anchoredVaultFrame)
    .filter((frame): frame is string => frame !== undefined)
    .slice(0, MAX_VAULT_FRAMES);
}

function vaultCauseChain(error: unknown): readonly string[] {
  const classes: string[] = [];
  const seen = new WeakSet();
  if (typeof error === "object" && error !== null) seen.add(error);
  let current = error;
  for (let depth = 0; depth < MAX_VAULT_CAUSES; depth += 1) {
    const cause = safeErrorProperty(current, "cause");
    if (typeof cause !== "object" || cause === null || seen.has(cause)) break;
    seen.add(cause);
    classes.push(securityErrorKind(cause));
    current = cause;
  }
  return classes;
}

function vaultFailureEvidence(error: unknown): VaultFailureEvidence {
  const frames = vaultStackFrames(error);
  const chain = vaultCauseChain(error);
  return {
    failureKind: securityErrorKind(error),
    ...(frames.length === 0 ? {} : { frames }),
    ...(chain.length === 0 ? {} : { causeChain: chain }),
  };
}

const SECURITY_VAULT_FAILURE_REGISTRATION = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "security",
  owner: "keiko-security",
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  releaseImpact: "patch",
} as const;

const SECURITY_VAULT_FAILURE_FIELDS = {
  failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  frames: {
    type: "string-array",
    dataClass: "safe-platform-class",
    required: false,
    maxLength: 512,
    maxItems: 8,
  },
  causeChain: {
    type: "string-array",
    dataClass: "error-kind",
    required: false,
    maxLength: 128,
    maxItems: 5,
  },
} as const;

const SECURITY_VAULT_KEY_RESOLVED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.vault.key-resolved",
  category: "security",
  owner: "keiko-security",
  emitter: "secret-vault.resolveLocalVaultKey",
  fields: {
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["env", "keychain", "keyfile"],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "capability",
  failureClasses: ["security-vault-key-resolution"],
  proofIds: ["security.vault.key-resolved.source"],
  releaseImpact: "patch",
});

const SECURITY_VAULT_KEY_RESOLUTION_FAILED_OPERATION = defineActivityLogOperation({
  ...SECURITY_VAULT_FAILURE_REGISTRATION,
  op: "security.vault.key-resolution-failed",
  emitter: "secret-vault.emitKeyResolutionFailed",
  fields: { ...SECURITY_VAULT_FAILURE_FIELDS },
  failureClasses: ["security-vault-key-resolution"],
  proofIds: ["security.vault.key-resolution-failed.evidence"],
});

const SECURITY_VAULT_ENTRIES_MERGED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.vault.entries-merged",
  category: "security",
  owner: "keiko-security",
  emitter: "secret-vault.emitEntriesMerged",
  fields: { count: { type: "integer", dataClass: "count", required: true } },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["security-vault-write"],
  proofIds: ["security.vault.entries-merged.count"],
  releaseImpact: "patch",
});

const SECURITY_VAULT_ENTRIES_DELETED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.vault.entries-deleted",
  category: "security",
  owner: "keiko-security",
  emitter: "secret-vault.emitEntriesDeleted",
  fields: {
    count: { type: "integer", dataClass: "count", required: true },
    // Entries of other owners the caller left untouched on purpose (a seal prunes only what its own
    // previous version named); present only when the caller reports it. Count only.
    foreignRetainedCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["security-vault-delete"],
  proofIds: ["security.vault.entries-deleted.count"],
  releaseImpact: "patch",
});

const SECURITY_VAULT_ENTRIES_DELETE_FAILED_OPERATION = defineActivityLogOperation({
  ...SECURITY_VAULT_FAILURE_REGISTRATION,
  op: "security.vault.entries-delete-failed",
  emitter: "secret-vault.deleteManyWithLog",
  fields: {
    count: { type: "integer", dataClass: "count", required: true },
    ...SECURITY_VAULT_FAILURE_FIELDS,
  },
  failureClasses: ["security-vault-delete"],
  proofIds: ["security.vault.entries-delete-failed.count"],
});

const SECURITY_VAULT_ENTRIES_MERGE_FAILED_OPERATION = defineActivityLogOperation({
  ...SECURITY_VAULT_FAILURE_REGISTRATION,
  op: "security.vault.entries-merge-failed",
  emitter: "secret-vault.setManyWithLog",
  fields: {
    count: { type: "integer", dataClass: "count", required: true },
    ...SECURITY_VAULT_FAILURE_FIELDS,
  },
  failureClasses: ["security-vault-write"],
  proofIds: ["security.vault.entries-merge-failed.count"],
});

const SECURITY_VAULT_SHARD_UNREADABLE_OPERATION = defineActivityLogOperation({
  ...SECURITY_VAULT_FAILURE_REGISTRATION,
  op: "security.vault.shard-unreadable",
  emitter: "secret-vault.emitShardUnreadable",
  fields: {
    count: { type: "integer", dataClass: "count", required: true },
    ...SECURITY_VAULT_FAILURE_FIELDS,
  },
  failureClasses: ["security-vault-read"],
  proofIds: ["security.vault.shard-unreadable.count"],
});

const SECURITY_VAULT_ENTRIES_ROLLBACK_FAILED_OPERATION = defineActivityLogOperation({
  ...SECURITY_VAULT_FAILURE_REGISTRATION,
  op: "security.vault.entries-rollback-failed",
  emitter: "secret-vault.rollbackCommittedShards",
  fields: {
    count: { type: "integer", dataClass: "count", required: true },
    ...SECURITY_VAULT_FAILURE_FIELDS,
  },
  failureClasses: ["security-vault-rollback"],
  proofIds: ["security.vault.entries-rollback-failed.count"],
});

export type SecretVaultStoreErrorCode =
  "SECRET_VAULT_STORE_INVALID_JSON" | "SECRET_VAULT_STORE_INVALID_SCHEMA";

export class SecretVaultStoreError extends Error {
  readonly code: SecretVaultStoreErrorCode;
  readonly storePath: string;

  constructor(
    code: SecretVaultStoreErrorCode,
    storePath: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SecretVaultStoreError";
    this.code = code;
    this.storePath = storePath;
  }
}

export type LocalVaultKeySource = "env" | "keychain" | "keyfile";

export interface ResolvedLocalVaultKey {
  readonly key: Buffer;
  readonly source: LocalVaultKeySource;
}

// Injectable so tests (and CI, and any non-darwin host) can force the keyfile tier deterministically
// without touching the real login keychain. `undefined` means "this tier is unavailable, fall
// through". Mirrors the Figma vault's keychain seam.
export type LocalVaultKeychainAccess = () => Buffer | undefined;

export const NO_LOCAL_VAULT_KEYCHAIN: LocalVaultKeychainAccess = () => undefined;

export interface ResolveLocalVaultKeyOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly vaultDir: string;
  // Operator override env var, e.g. "KEIKO_PROVIDER_CREDENTIALS_KEY".
  readonly envVarName: string;
  // macOS Keychain generic-password service, e.g. "keiko-provider-credentials-vault".
  readonly keychainService: string;
  // Keyfile basename written under vaultDir, e.g. "provider-credentials-vault.key".
  readonly keyfileName: string;
  // Test/non-darwin seam. Defaults to the real `security` CLI reader scoped to keychainService.
  readonly keychainAccess?: LocalVaultKeychainAccess | undefined;
  /**
   * Optional activity-log seam (ADR-0019; see `log-port.ts`), mirroring
   * {@link ShardedLocalSecretVaultDeps.sink}. When wired:
   *   - one `security.vault.key-resolved` event fires every time a key tier resolves, carrying
   *     which tier won (`extra.source`) — visible even on the ordinary path where no fallback
   *     ever happens (gap g18);
   *   - a keychain read that fails for a reason other than "no such item" additionally emits
   *     `security.keychain.fallback`, the same shape `readMacosKeychainSecret` reports for its
   *     own read tier.
   * Omitted or `undefined` keeps this resolver exactly as silent as before.
   */
  readonly sink?: SecurityLogSink | undefined;
  /**
   * Test seam for the Windows custody attestation of the keyfile tier (#4358). On Windows the key
   * file and its directory are attested as private to the current principal before the key is
   * used (windows-vault-custody.ts); `platform` lets a test on another host exercise that path
   * with injected inspection and protection. Production callers pass none.
   */
  readonly windowsCustody?:
    (WindowsVaultCustodyPorts & { readonly platform?: NodeJS.Platform | undefined }) | undefined;
}

export type LocalSecretVaultLeaseScope = "record" | "collection" | "connector-custody";

export interface LocalSecretVault {
  /** Atomic across all writers of this vault, including other processes. No implicit retry. */
  readonly compareAndSet?: (
    reference: string,
    expected: string | undefined,
    next: string | undefined,
  ) => boolean;
  /** Private asynchronous-use lease. Kernel-owned until release/process exit, no stored payload. */
  readonly acquireLease?: (
    reference: string,
    scope?: LocalSecretVaultLeaseScope,
  ) => (() => void) | undefined;
  // Returns the decrypted secret for `reference`, or undefined when no entry exists. Throws a
  // SecretboxError when an entry exists but cannot be opened (wrong key or tampered store).
  readonly get: (reference: string) => string | undefined;
  // Seals `secret` under `reference`, replacing any existing entry. Atomic and crash-safe.
  readonly set: (reference: string, secret: string) => void;
  // Seals each entry, replacing any existing value for the same reference and leaving every other
  // stored reference untouched. Empty maps are a no-op (unlike replaceAll, which would wipe the
  // store). Atomic and crash-safe. The single-file layout commits the whole file once; the sharded
  // layout writes one file per supplied reference and does not delete siblings. A later shard
  // write that fails rolls back earlier writes in the same batch.
  readonly setMany: (entries: ReadonlyMap<string, string>) => void;
  // Replaces the ENTIRE entry set with the supplied references, sealing each value. Removes any
  // reference not present in `entries`. Atomic and crash-safe. Callers that must add or overwrite a
  // batch without dropping siblings use setMany instead.
  readonly replaceAll: (entries: ReadonlyMap<string, string>) => void;
  // Removes the entry for `reference` if present. Atomic and crash-safe.
  readonly delete: (reference: string) => void;
  // Removes every named reference in one read-merge-write (single-file) or after preflighting
  // every shard path (sharded). Empty lists are a no-op.
  readonly deleteMany: (references: readonly string[], options?: VaultDeleteOptions) => void;
  readonly has: (reference: string) => boolean;
  // Lists the stored references (NON-SECRET identifiers only; never decrypts).
  readonly list: () => readonly string[];
}

/** What a caller that prunes by ownership can report on the one deletion line. */
export interface VaultDeleteOptions {
  /** Stored entries the caller does not own and therefore left in place; a count, never a name. */
  readonly foreignRetainedCount?: number;
}

export interface LocalSecretVaultDeps {
  readonly key: Buffer;
  readonly storePath: string;
  /**
   * Optional activity-log seam (ADR-0019; see `log-port.ts`). When wired, {@link LocalSecretVault.setMany}
   * emits one `security.vault.entries-merged` event with the sealed entry count. Omitted or
   * `undefined` keeps this layout exactly as silent as before.
   */
  readonly sink?: SecurityLogSink | undefined;
}

function decodeKeyOrThrow(raw: string): Buffer {
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length !== KEY_BYTES) {
    // Secret-free message: never echo the (possibly partial) key material.
    throw new Error("secret vault key must be base64 of exactly 32 bytes");
  }
  return decoded;
}

function keyFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  envVarName: string,
): Buffer | undefined {
  const raw = env[envVarName];
  if (raw === undefined || raw.length === 0) return undefined;
  return decodeKeyOrThrow(raw);
}

// The macOS `security` CLI invocation, isolated behind a one-line seam so the keychain reader logic
// (read-hit, read-miss-then-generate, generate-failure) is unit-testable with a fake runner. `input`
// is written to the command's stdin; a key travels there, never in the argument vector.
export type KeychainCommandRunner = (args: readonly string[], input?: string) => string;

// The spawn is bounded for the reason the shared owner documents [GEN-MAINT-COUPLING-006]: a locked,
// absent, or policy-withheld keychain makes `security` raise a modal dialog instead of returning, and
// an unbounded call then waits for a human forever. The bound is imported rather than restated so
// all three keychain surfaces share one number. `executable` and `timeoutMs` are test seams only.
export function createKeychainCommandRunner(
  executable = MACOS_SECURITY_EXECUTABLE,
  timeoutMs = KEYCHAIN_SPAWN_TIMEOUT_MS,
): KeychainCommandRunner {
  return (args: readonly string[], input?: string): string => {
    if (executable === MACOS_SECURITY_EXECUTABLE && realKeychainWithheld()) {
      throw new Error("The real keychain is withheld from this process.");
    }
    return execFileSync(executable, args, {
      encoding: "utf8",
      ...(input === undefined ? {} : { input }),
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      // Without a controlling terminal: `getpass` would otherwise read a foreground launch's
      // terminal instead of the piped key (see the constant).
      ...KEYCHAIN_SPAWN_WITHOUT_TERMINAL,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
  };
}

const defaultKeychainCommandRunner = createKeychainCommandRunner();

// The production runner shares the process memo with `readMacosKeychainSecret`; an injected runner
// gets a memo of its own, so a test proves the reuse without the real keychain.
const injectedRunnerMemos = new WeakMap<KeychainCommandRunner, KeychainSecretMemo>();

function keychainMemoFor(runCommand: KeychainCommandRunner): KeychainSecretMemo {
  if (runCommand === defaultKeychainCommandRunner) return processKeychainSecretMemo;
  let memo = injectedRunnerMemos.get(runCommand);
  if (memo === undefined) {
    memo = createKeychainSecretMemo();
    injectedRunnerMemos.set(runCommand, memo);
  }
  return memo;
}

// Builds the default keychain-backed key access for a service. Exported with an injectable runner so
// the reader/generate branches are deterministically testable without the real login keychain.
export function createKeychainVaultKeyAccess(
  keychainService: string,
  runCommand: KeychainCommandRunner = defaultKeychainCommandRunner,
  sink?: SecurityLogSink,
  env?: Readonly<Record<string, string | undefined>>,
): LocalVaultKeychainAccess {
  return (): Buffer | undefined => {
    if (process.platform !== "darwin") return undefined;
    const withheld =
      runCommand === defaultKeychainCommandRunner ? keychainWithheldReason(env) : undefined;
    if (withheld !== undefined) {
      emitKeychainWithheld(sink, withheld);
      return undefined;
    }
    const account = userInfo().username;
    const memo = keychainMemoFor(runCommand);
    const remembered = memo.get(keychainService, account);
    if (remembered !== undefined) return Buffer.from(remembered, "base64");
    const elapsedMs = startSecurityLogTimer();
    let found: string;
    try {
      found = runCommand([
        "find-generic-password",
        "-s",
        keychainService,
        "-a",
        account,
        "-w",
      ]).trim();
    } catch (error) {
      // Only "the item is not there" invites a write. A read that timed out, or a keychain that
      // refused outright, means a store attempt would meet the same wall and spend a SECOND bounded
      // wait — on a path a caller may be blocking on. Same rule, same predicate, as the shared owner.
      if (keychainItemNotFound(error)) {
        return generateKeychainKey(keychainService, account, runCommand);
      }
      emitKeychainFallback(sink, error, elapsedMs);
      return undefined;
    }
    let key: Buffer;
    try {
      key = decodeKeyOrThrow(found);
    } catch {
      // A stored value we cannot decode is replaced, as before.
      return generateKeychainKey(keychainService, account, runCommand);
    }
    memo.remember(keychainService, account, found);
    return key;
  };
}

function generateKeychainKey(
  keychainService: string,
  account: string,
  runCommand: KeychainCommandRunner,
): Buffer | undefined {
  const key = randomBytes(KEY_BYTES);
  // Not remembered: the next read asks the keychain which key won (see `KeychainSecretMemo`).
  keychainMemoFor(runCommand).forget(keychainService, account);
  const encoded = key.toString("base64");
  try {
    // The key goes over stdin, never in the argument vector, which every process of the same user
    // can read; bare `-w` makes `security` read it twice, as `writeMacosKeychainSecret` documents.
    // `-U` updates an existing item; without it `security` rejects a duplicate (status 45) and
    // the "replace an undecodable stored key" path above would never actually replace anything.
    runCommand(
      ["add-generic-password", "-U", "-s", keychainService, "-a", account, "-w"],
      `${encoded}\n${encoded}\n`,
    );
    return key;
  } catch {
    return undefined;
  }
}

function keyFromKeyfile(options: ResolveLocalVaultKeyOptions): Buffer {
  const keyfile = resolve(options.vaultDir, options.keyfileName);
  // Refuse to read or write the key through a symlinked path segment so a hostile symlink cannot
  // redirect key material outside the hardened vault directory.
  assertNoSymlinkedPathSegments(keyfile);
  ensureDirHardened(dirname(keyfile));
  assertNoSymlinkedPathSegments(keyfile);
  const windows = (options.windowsCustody?.platform ?? process.platform) === "win32";
  let created: Buffer | undefined;
  if (!existsSync(keyfile)) {
    // A new file inherits its directory's permissions on Windows: the directory is made private
    // and verified first, so the key is never readable by another principal (#4358).
    if (windows) {
      secureWindowsVaultDirectory(
        { directory: dirname(keyfile), sink: options.sink },
        options.windowsCustody,
      );
    }
    created = randomBytes(KEY_BYTES);
    writeDurableTextFile(keyfile, created.toString("base64"), FILE_MODE);
    chmodIfPresent(keyfile, FILE_MODE);
  }
  if (windows) return readWindowsAttestedKey(keyfile, options);
  return created ?? decodeKeyOrThrow(readFileSync(keyfile, "utf8").trim());
}

// Windows has no mode bits: 0o700/0o600 above change nothing there. The key is therefore read
// from ONE open descriptor whose identity the attestation is bound to, after the key file and its
// directory were attested (and, when needed, made) private to the current principal (#4358). A
// refusal throws before the key is read. The outcome is recorded by the custody owner, on the
// Activity Log and in the process summary that `/api/health` and `keiko status` show: what
// an inspection cannot prove stays `unattested` there and is never read as attested.
function readWindowsAttestedKey(keyfile: string, options: ResolveLocalVaultKeyOptions): Buffer {
  const fd = openSync(keyfile, "r");
  try {
    const stat = fstatSync(fd, { bigint: true });
    attestWindowsVaultCustody(
      {
        directory: dirname(keyfile),
        keyfile,
        keyfileIdentity: { dev: stat.dev, ino: stat.ino },
        sink: options.sink,
      },
      options.windowsCustody,
    );
    return decodeKeyOrThrow(readFileSync(fd, "utf8").trim());
  } finally {
    closeSync(fd);
  }
}

function emitKeyResolutionFailed(sink: SecurityLogSink | undefined, error: unknown): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      SECURITY_VAULT_KEY_RESOLUTION_FAILED_OPERATION,
      { level: "error", errorKind: vaultEnvelopeErrorKind(error, "unavailable") },
      vaultFailureEvidence(error),
    ),
  );
}

export function resolveLocalVaultKey(options: ResolveLocalVaultKeyOptions): ResolvedLocalVaultKey {
  let resolved: ResolvedLocalVaultKey;
  try {
    resolved = computeLocalVaultKey(options);
  } catch (error) {
    emitKeyResolutionFailed(options.sink, error);
    throw error;
  }
  emitKeyResolved(options.sink, resolved.source);
  return resolved;
}

function emitKeyResolved(sink: SecurityLogSink | undefined, source: LocalVaultKeySource): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(SECURITY_VAULT_KEY_RESOLVED_OPERATION, { level: "info" }, { source }),
  );
}

function computeLocalVaultKey(options: ResolveLocalVaultKeyOptions): ResolvedLocalVaultKey {
  const fromEnv = keyFromEnv(options.env, options.envVarName);
  if (fromEnv !== undefined) return { key: fromEnv, source: "env" };
  const keychainAccess =
    options.keychainAccess ??
    createKeychainVaultKeyAccess(options.keychainService, undefined, options.sink, options.env);
  const fromKeychain = keychainAccess();
  if (fromKeychain !== undefined) return { key: fromKeychain, source: "keychain" };
  return { key: keyFromKeyfile(options), source: "keyfile" };
}

function assertNoSymlinkedPathSegments(resolvedPath: string): void {
  let current = resolvedPath;
  while (current !== dirname(current)) {
    if (isSymlink(current)) {
      throw new SecretVaultUnsafeTargetError(
        "refusing to write secret vault through a symlinked path",
      );
    }
    current = dirname(current);
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

interface StoreFile {
  readonly version: number;
  readonly entries: Record<string, string>;
}

function emptyVaultEntries(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function isStoreFile(value: unknown): value is StoreFile {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== STORE_VERSION) return false;
  const entries = record.entries;
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) return false;
  return Object.values(entries).every((entry) => typeof entry === "string");
}

function storeUnreadableError(
  code: SecretVaultStoreErrorCode,
  storePath: string,
  cause?: unknown,
): SecretVaultStoreError {
  const reason =
    code === "SECRET_VAULT_STORE_INVALID_JSON"
      ? "not valid JSON"
      : "not a supported secret vault store";
  return new SecretVaultStoreError(
    code,
    storePath,
    `secret vault store is unreadable (${reason}); refusing to treat it as empty`,
    cause,
  );
}

function readStore(storePath: string): Record<string, string> {
  const resolvedPath = resolve(storePath);
  assertNoSymlinkedPathSegments(resolvedPath);
  if (!existsSync(resolvedPath)) return emptyVaultEntries();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedPath, "utf8"));
  } catch (error) {
    throw storeUnreadableError("SECRET_VAULT_STORE_INVALID_JSON", resolvedPath, error);
  }
  if (!isStoreFile(parsed)) {
    throw storeUnreadableError("SECRET_VAULT_STORE_INVALID_SCHEMA", resolvedPath);
  }
  return Object.assign(emptyVaultEntries(), parsed.entries);
}

// Lists the references held in a sealed store WITHOUT resolving a vault key — a pure read over the
// non-secret index. Used by callers that must reconcile config references against vaulted secrets
// (e.g. preserve-existing persistence and `keiko repair`) without triggering key generation or
// decryption. Returns an empty array only when the store is missing; corrupt/unsupported stores fail
// closed so callers cannot rewrite config from an empty reference set.
export function readLocalVaultReferences(storePath: string): readonly string[] {
  return Object.keys(readStore(storePath));
}

function writeDurableTextFile(path: string, content: string, mode: number): void {
  const fd = openSync(path, "wx", mode);
  try {
    writeSync(fd, content, 0, "utf8");
    fsyncSync(fd);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Best-effort close after a write/fsync failure.
    }
  }
}

function fsyncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Directory fsync is not available on every filesystem; temp-file fsync remains the key guard.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close only.
      }
    }
  }
}

// Atomic, crash-safe write: a fresh temp file in the same directory is written with 0600 and renamed
// over the target so a reader never observes a partially written store. Mirrors savePrivateJson.
function writeStore(
  storePath: string,
  entries: Record<string, string>,
  sink?: SecurityLogSink,
): void {
  const resolvedPath = resolve(storePath);
  const dir = dirname(resolvedPath);
  // Check both before and after directory creation (mirrors private-json.ts): the first guards an
  // already-symlinked path, the second narrows the window where a parent could be swapped between
  // dir creation and the atomic rename. The atomic temp-then-rename below remains the real guarantee.
  assertNoSymlinkedPathSegments(resolvedPath);
  ensureDirHardened(dir);
  assertNoSymlinkedPathSegments(resolvedPath);
  const payload: StoreFile = { version: STORE_VERSION, entries };
  const tempPath = join(
    dir,
    `.secret-vault.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    writeDurableTextFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, FILE_MODE);
    chmodIfPresent(tempPath, FILE_MODE);
    atomicPublishRename(tempPath, resolvedPath, {
      rename: renameSync,
      ...(sink === undefined ? {} : { securityLogSink: sink }),
    });
    chmodIfPresent(resolvedPath, FILE_MODE);
    fsyncDirectory(dir);
  } finally {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}

// Sharded layout (#2616): one sealed file per reference instead of one JSON map for the whole
// vault. Same key, same AES-256-GCM envelope, same namespace — only the placement differs, so a
// caller writing one entry pays for that entry rather than for every entry it has ever written.
// The single-file layout above stays the default: it is right for a handful of long-lived
// credentials, and wrong for an append-heavy store on an interactive path.
const SHARD_PREFIX = "entry-";
const SHARD_EXTENSION = ".sealed";
// Keeps the encoded filename inside the 255-byte limit every supported filesystem guarantees.
const SHARD_REFERENCE_MAX_BYTES = 96;

export interface ShardedLocalSecretVaultDeps {
  readonly key: Buffer;
  // Directory that holds this vault's sealed entry files. It is created hardened on first write.
  readonly storeDir: string;
  /**
   * Optional activity-log seam (ADR-0019; see `log-port.ts`). When wired:
   *   - a shard file that fails to read for a reason other than the symlink guarantee (EACCES,
   *     EISDIR, EIO — previously collapsed to `undefined`, indistinguishable from "never set")
   *     emits one `security.vault.shard-unreadable` event instead of failing silently;
   *   - {@link LocalSecretVault.setMany} emits one `security.vault.entries-merged` event with the
   *     sealed entry count.
   * Omitted or `undefined` keeps this layout exactly as silent as before.
   */
  readonly sink?: SecurityLogSink | undefined;
}

// References are opaque, NON-SECRET identifiers, so the filename may carry one — the single-file
// layout already stores them as plaintext JSON keys. Hex makes a separator or traversal segment
// unrepresentable and lets list() recover the reference.
//
// `undefined` means "no file can represent this reference", which is exactly the set of references
// this vault refuses to store. Both rejections are load-bearing:
//   - over the byte bound, the encoded name would exceed what a filesystem accepts;
//   - not UTF-8 round-trippable (a lone surrogate), `Buffer.from` substitutes U+FFFD, so two
//     DISTINCT references would map onto ONE file and silently serve each other's secret.
// Rejecting on the way in is what keeps the mapping injective, and therefore keeps a stored secret
// reachable only under the reference it was stored with.
function shardFileName(reference: string): string | undefined {
  const encoded = Buffer.from(reference, "utf8");
  if (encoded.length > SHARD_REFERENCE_MAX_BYTES) return undefined;
  const hex = encoded.toString("hex");
  return Buffer.from(hex, "hex").toString("utf8") === reference
    ? `${SHARD_PREFIX}${hex}${SHARD_EXTENSION}`
    : undefined;
}

function optionalShardPath(storeDir: string, reference: string): string | undefined {
  const name = shardFileName(reference);
  return name === undefined ? undefined : join(storeDir, name);
}

function requiredShardPath(storeDir: string, reference: string): string {
  const filePath = optionalShardPath(storeDir, reference);
  if (filePath === undefined) {
    throw new Error("secret vault reference cannot be stored as a sharded entry");
  }
  return filePath;
}

function removeShard(storeDir: string, reference: string): void {
  const filePath = optionalShardPath(storeDir, reference);
  if (filePath === undefined) return;
  assertNoSymlinkedPathSegments(filePath);
  rmSync(filePath, { force: true });
}

// Only a filename this vault could itself have written yields a reference, and `shardFileName` is
// the single authority on that. Deciding both directions with one encoder is what keeps `list`,
// `get` and `delete` agreeing: a name that decodes to a reference the vault would store elsewhere —
// or would refuse outright, being over the byte bound or not UTF-8 round-trippable — must not be
// reported, or a caller reconciling against `list()` would name bodies it can never reclaim.
function shardReference(fileName: string): string | undefined {
  if (!fileName.startsWith(SHARD_PREFIX) || !fileName.endsWith(SHARD_EXTENSION)) return undefined;
  const hex = fileName.slice(SHARD_PREFIX.length, fileName.length - SHARD_EXTENSION.length);
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/u.test(hex)) return undefined;
  const reference = Buffer.from(hex, "hex").toString("utf8");
  return shardFileName(reference) === fileName ? reference : undefined;
}

// Atomic, crash-safe single-entry write. Mirrors writeStore's temp-then-rename discipline; the
// difference is that the temp file holds ONE envelope, so the cost does not grow with the vault.
function writeShard(dir: string, filePath: string, envelope: string, sink?: SecurityLogSink): void {
  // Checked twice on purpose, exactly as writeStore does: the first call guards an already
  // symlinked path, the second narrows the window where a parent could be swapped between
  // directory creation and the rename. The atomic temp-then-rename below remains the real
  // guarantee — neither call is redundant.
  assertNoSymlinkedPathSegments(filePath);
  ensureDirHardened(dir);
  assertNoSymlinkedPathSegments(filePath);
  const tempPath = join(
    dir,
    `.secret-vault-shard.${String(process.pid)}.${randomBytes(8).toString("hex")}.tmp`,
  );
  try {
    writeDurableTextFile(tempPath, envelope, FILE_MODE);
    chmodIfPresent(tempPath, FILE_MODE);
    atomicPublishRename(tempPath, filePath, {
      rename: renameSync,
      ...(sink === undefined ? {} : { securityLogSink: sink }),
    });
    chmodIfPresent(filePath, FILE_MODE);
    fsyncDirectory(dir);
  } finally {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}

function emitEntriesMerged(
  sink: SecurityLogSink | undefined,
  count: number,
  elapsedMs: () => number,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      SECURITY_VAULT_ENTRIES_MERGED_OPERATION,
      { durationMs: elapsedMs() },
      { count },
    ),
  );
}

function emitEntriesDeleted(
  sink: SecurityLogSink | undefined,
  count: number,
  elapsedMs: () => number,
  options: VaultDeleteOptions | undefined,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      SECURITY_VAULT_ENTRIES_DELETED_OPERATION,
      { durationMs: elapsedMs() },
      {
        count,
        ...(options?.foreignRetainedCount === undefined
          ? {}
          : { foreignRetainedCount: options.foreignRetainedCount }),
      },
    ),
  );
}

function deleteManyWithLog(
  sink: SecurityLogSink | undefined,
  references: readonly string[],
  run: () => void,
  options?: VaultDeleteOptions,
): void {
  // Nothing to delete is no storage work, but a caller that left foreign entries alone says so.
  if (references.length === 0 && (options?.foreignRetainedCount ?? 0) === 0) return;
  const elapsedMs = startSecurityLogTimer();
  try {
    if (references.length > 0) run();
  } catch (error) {
    emitSecurityLogEvent(
      sink,
      activityLogEvent(
        SECURITY_VAULT_ENTRIES_DELETE_FAILED_OPERATION,
        {
          level: "error",
          errorKind: vaultEnvelopeErrorKind(error, "write-failed"),
          durationMs: elapsedMs(),
        },
        { count: references.length, ...vaultFailureEvidence(error) },
      ),
    );
    throw error;
  }
  emitEntriesDeleted(sink, references.length, elapsedMs, options);
}

function setManyWithLog(
  sink: SecurityLogSink | undefined,
  next: ReadonlyMap<string, string>,
  merge: (entries: ReadonlyMap<string, string>) => void,
): void {
  if (next.size === 0) return;
  const elapsedMs = startSecurityLogTimer();
  try {
    merge(next);
  } catch (error) {
    emitSecurityLogEvent(
      sink,
      activityLogEvent(
        SECURITY_VAULT_ENTRIES_MERGE_FAILED_OPERATION,
        {
          level: "error",
          errorKind: vaultEnvelopeErrorKind(error, "write-failed"),
          durationMs: elapsedMs(),
        },
        { count: next.size, ...vaultFailureEvidence(error) },
      ),
    );
    throw error;
  }
  emitEntriesMerged(sink, next.size, elapsedMs);
}

function mergeStoreEntries(
  storePath: string,
  key: Buffer,
  next: ReadonlyMap<string, string>,
  sink?: SecurityLogSink,
): void {
  if (next.size === 0) return;
  const entries = readStore(storePath);
  for (const [reference, secret] of next) {
    entries[reference] = sealString(key, secret);
  }
  writeStore(storePath, entries, sink);
}

function replaceStoreEntries(
  storePath: string,
  key: Buffer,
  next: ReadonlyMap<string, string>,
  sink?: SecurityLogSink,
): void {
  if (existsSync(storePath)) {
    readStore(storePath);
  }
  const entries = emptyVaultEntries();
  for (const [reference, secret] of next) {
    entries[reference] = sealString(key, secret);
  }
  if (Object.keys(entries).length === 0) {
    assertNoSymlinkedPathSegments(storePath);
    rmSync(storePath, { force: true });
    return;
  }
  writeStore(storePath, entries, sink);
}

function deleteStoreEntries(
  storePath: string,
  references: readonly string[],
  sink?: SecurityLogSink,
): void {
  if (references.length === 0) return;
  const drop = new Set(references);
  const entries = readStore(storePath);
  let changed = false;
  const next = emptyVaultEntries();
  for (const [storedRef, sealed] of Object.entries(entries)) {
    if (drop.has(storedRef)) {
      changed = true;
      continue;
    }
    next[storedRef] = sealed;
  }
  if (!changed) return;
  if (Object.keys(next).length === 0) {
    assertNoSymlinkedPathSegments(storePath);
    rmSync(storePath, { force: true });
    return;
  }
  writeStore(storePath, next, sink);
}

function deleteStoreEntry(storePath: string, reference: string, sink?: SecurityLogSink): void {
  deleteStoreEntries(storePath, [reference], sink);
}

// ENOENT is the ORDINARY case — no such shard file, no such store directory yet, exactly what
// every never-set reference looks like — and must never itself produce a log line, or every plain
// miss on a fresh vault would emit one. Only a read that fails for a reason OTHER than "not there"
// (EISDIR, EACCES, EIO) is the genuine unreadable-entry case this event exists to surface.
function isEnoent(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/** `count` is the entry files that could not be read; 0 means the shard directory itself. */
function emitShardUnreadable(
  sink: SecurityLogSink | undefined,
  cause: unknown,
  count: 0 | 1 = 1,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      SECURITY_VAULT_SHARD_UNREADABLE_OPERATION,
      { level: "warn", errorKind: "read-failed" },
      // Never the filename (it decodes to the reference) or the read error's message (it can carry
      // the resolved path).
      { count, ...vaultFailureEvidence(cause) },
    ),
  );
}

function readShardEnvelope(filePath: string, sink?: SecurityLogSink): string | undefined {
  // The symlink refusal is a guarantee and still throws. A read that fails for any other reason
  // (EISDIR, EACCES, EIO) is one unreadable entry, which says nothing about the others — reporting
  // it as absent is what this layout documents, and what `get`/`has` promise their callers.
  assertNoSymlinkedPathSegments(filePath);
  let envelope: string;
  try {
    envelope = readFileSync(filePath, "utf8");
  } catch (cause) {
    if (!isEnoent(cause)) emitShardUnreadable(sink, cause);
    return undefined;
  }
  return isSealed(envelope) ? envelope : undefined;
}

function listShardReferences(dir: string, sink?: SecurityLogSink): readonly string[] {
  // The single-file layout's list() reads through readStore, which refuses a symlinked path; the
  // sharded one asserts here so the same hostile redirect cannot make it enumerate a foreign
  // directory's references.
  assertNoSymlinkedPathSegments(dir);
  let names: readonly string[];
  try {
    names = readdirSync(dir);
  } catch (cause) {
    // A directory that was never created holds no references; a listing that failed for any other
    // reason (permission, I/O) is not an empty vault, and a caller purging by listing must not read
    // it as one.
    if (isEnoent(cause)) return [];
    emitShardUnreadable(sink, cause, 0);
    throw cause;
  }
  const references: string[] = [];
  for (const name of names) {
    const reference = shardReference(name);
    if (reference !== undefined) references.push(reference);
  }
  return references;
}

interface PreparedShardWrite {
  readonly path: string;
  readonly envelope: string;
  readonly previous: string | undefined;
}

function snapshotShardEnvelope(filePath: string): string | undefined {
  assertNoSymlinkedPathSegments(filePath);
  try {
    return readFileSync(filePath, "utf8");
  } catch (cause) {
    if (isEnoent(cause)) return undefined;
    throw cause;
  }
}

function restorePreparedShard(
  storeDir: string,
  item: PreparedShardWrite,
  sink?: SecurityLogSink,
): void {
  if (item.previous === undefined) {
    rmSync(item.path, { force: true });
    return;
  }
  writeShard(storeDir, item.path, item.previous, sink);
}

function rollbackCommittedShards(
  storeDir: string,
  committed: readonly PreparedShardWrite[],
  sink?: SecurityLogSink,
): void {
  for (let index = committed.length - 1; index >= 0; index -= 1) {
    const item = committed[index];
    if (item === undefined) continue;
    try {
      restorePreparedShard(storeDir, item, sink);
    } catch (cause) {
      emitSecurityLogEvent(
        sink,
        activityLogEvent(
          SECURITY_VAULT_ENTRIES_ROLLBACK_FAILED_OPERATION,
          { level: "error", errorKind: "durability-failed" },
          { count: 1, ...vaultFailureEvidence(cause) },
        ),
      );
    }
  }
}

function commitShardWrites(
  storeDir: string,
  prepared: readonly PreparedShardWrite[],
  sink?: SecurityLogSink,
): void {
  const committed: PreparedShardWrite[] = [];
  try {
    for (const item of prepared) {
      writeShard(storeDir, item.path, item.envelope, sink);
      committed.push(item);
    }
  } catch (error) {
    rollbackCommittedShards(storeDir, committed, sink);
    throw error;
  }
}

function mergeShardEntries(
  storeDir: string,
  writePath: (reference: string) => string,
  key: Buffer,
  next: ReadonlyMap<string, string>,
  sink?: SecurityLogSink,
): void {
  const prepared: PreparedShardWrite[] = [];
  for (const [reference, secret] of next) {
    const path = writePath(reference);
    prepared.push({
      path,
      envelope: sealString(key, secret),
      previous: snapshotShardEnvelope(path),
    });
  }
  commitShardWrites(storeDir, prepared, sink);
}

function deleteShardEntries(storeDir: string, references: readonly string[]): void {
  const prepared: string[] = [];
  for (const reference of references) {
    const filePath = optionalShardPath(storeDir, reference);
    if (filePath !== undefined) prepared.push(filePath);
  }
  for (const filePath of prepared) {
    assertNoSymlinkedPathSegments(filePath);
  }
  for (const filePath of prepared) {
    rmSync(filePath, { force: true });
  }
}

function replaceAllShards(
  storeDir: string,
  key: Buffer,
  next: ReadonlyMap<string, string>,
  sink?: SecurityLogSink,
): void {
  // Listed before anything is written: a listing that fails must stop the call with the vault
  // unchanged, never after the new entries are in and the stale ones are not out.
  const stale = listShardReferences(storeDir, sink).filter((reference) => !next.has(reference));
  mergeShardEntries(
    storeDir,
    (reference) => requiredShardPath(storeDir, reference),
    key,
    next,
    sink,
  );
  for (const reference of stale) removeShard(storeDir, reference);
}

/**
 * A {@link LocalSecretVault} whose entries live in one sealed file each, under `storeDir`.
 *
 * Carries {@link createLocalSecretVault}'s protective guarantees unchanged — AES-256-GCM per entry,
 * 0600 files in a 0700 directory, atomic temp-then-rename, symlink-refusing paths, plaintext only
 * ever returned by `get`. The reason to choose it is write cost: `set` and `delete` touch a single
 * entry file, so an append-heavy store stops paying for its own history on every write.
 *
 * Two behaviours deliberately differ, and a caller storing credentials should weigh them:
 *   - an entry the layout cannot read reports ABSENT (`get` returns `undefined`) where the
 *     single-file layout raises `SecretVaultStoreError` rather than treat a damaged store as empty.
 *     Per entry there is nothing to conflate — one unreadable file says nothing about the others —
 *     but a caller that rewrites its own config from `list` must not adopt this layout. A directory
 *     that was never created lists as `[]`; one that cannot be read raises, because a caller that
 *     purges by listing must not take an unreadable vault for an empty one;
 *   - a reference no filename can represent is refused by `set`, where the single-file layout
 *     accepts any string as a JSON key.
 *
 * `list` reads only filenames and never decrypts, which is what lets a caller reconcile stored
 * bodies against its own index.
 */

type VaultGuard = <T>(operation: () => T) => T;

function guardedSetMany(
  guarded: VaultGuard,
  sink: SecurityLogSink | undefined,
  next: ReadonlyMap<string, string>,
  merge: (entries: ReadonlyMap<string, string>) => void,
): void {
  setManyWithLog(sink, next, (entries) => {
    guarded(() => {
      merge(entries);
    });
  });
}

function guardedDeleteMany(
  guarded: VaultGuard,
  sink: SecurityLogSink | undefined,
  references: readonly string[],
  remove: () => void,
  options?: VaultDeleteOptions,
): void {
  deleteManyWithLog(
    sink,
    references,
    () => {
      guarded(remove);
    },
    options,
  );
}

export function createShardedLocalSecretVault(deps: ShardedLocalSecretVaultDeps): LocalSecretVault {
  const { key, sink } = deps;
  const storeDir = resolve(deps.storeDir);
  // A reference with no representable filename can hold no entry, so reads and deletes report
  // "absent" rather than throwing — matching the single-file layout, where an unknown reference is
  // never an error. Only storing one is refused, and loudly.

  const envelopeFor = (reference: string): string | undefined => {
    const filePath = optionalShardPath(storeDir, reference);
    return filePath === undefined ? undefined : readShardEnvelope(filePath, sink);
  };
  const shardPathFor = (reference: string): string => requiredShardPath(storeDir, reference);

  return serializedSecretVault(storeDir, assertNoSymlinkedPathSegments, (guarded) => ({
    get: (reference): string | undefined => {
      const envelope = envelopeFor(reference);
      return envelope === undefined ? undefined : openString(key, envelope);
    },
    set: (reference, secret): void => {
      writeShard(storeDir, requiredShardPath(storeDir, reference), sealString(key, secret), sink);
    },
    setMany: (next): void => {
      guardedSetMany(guarded, sink, next, (entries) => {
        mergeShardEntries(storeDir, shardPathFor, key, entries, sink);
      });
    },
    replaceAll: (next): void => {
      replaceAllShards(storeDir, key, next, sink);
    },
    delete: (reference): void => {
      removeShard(storeDir, reference);
    },
    deleteMany: (references, options): void => {
      guardedDeleteMany(
        guarded,
        sink,
        references,
        () => {
          deleteShardEntries(storeDir, references);
        },
        options,
      );
    },
    has: (reference): boolean => envelopeFor(reference) !== undefined,
    list: (): readonly string[] => listShardReferences(storeDir, sink),
  }));
}

export function createLocalSecretVault(deps: LocalSecretVaultDeps): LocalSecretVault {
  const { key, sink } = deps;
  const resolvedStorePath = resolve(deps.storePath);

  return serializedSecretVault(resolvedStorePath, assertNoSymlinkedPathSegments, (guarded) => ({
    get: (reference): string | undefined => {
      const envelope = readStore(resolvedStorePath)[reference];
      if (envelope === undefined || !isSealed(envelope)) return undefined;
      return openString(key, envelope);
    },
    set: (reference, secret): void => {
      mergeStoreEntries(resolvedStorePath, key, new Map([[reference, secret]]), sink);
    },
    setMany: (next): void => {
      guardedSetMany(guarded, sink, next, (entries) => {
        mergeStoreEntries(resolvedStorePath, key, entries, sink);
      });
    },
    replaceAll: (next): void => {
      replaceStoreEntries(resolvedStorePath, key, next, sink);
    },
    delete: (reference): void => {
      deleteStoreEntry(resolvedStorePath, reference, sink);
    },
    deleteMany: (references, options): void => {
      guardedDeleteMany(
        guarded,
        sink,
        references,
        () => {
          deleteStoreEntries(resolvedStorePath, references, sink);
        },
        options,
      );
    },
    has: (reference): boolean => reference in readStore(resolvedStorePath),
    list: (): readonly string[] => Object.keys(readStore(resolvedStorePath)),
  }));
}

interface RememberedKey {
  readonly key: Buffer;
  readonly source: LocalVaultKeySource;
  /** Sinks that already received this key's `security.vault.key-resolved` line. */
  readonly announcedTo: WeakSet<object>;
}

const resolvedKeyCache = new Map<string, RememberedKey>();
const keychainAccessIds = new WeakMap<LocalVaultKeychainAccess, number>();
let nextKeychainAccessId = 1;

function keychainAccessCacheId(access: LocalVaultKeychainAccess | undefined): string {
  if (access === undefined) return "default";
  let id = keychainAccessIds.get(access);
  if (id === undefined) {
    id = nextKeychainAccessId;
    nextKeychainAccessId += 1;
    keychainAccessIds.set(access, id);
  }
  return String(id);
}

function resolvedKeyCacheKey(options: ResolveLocalVaultKeyOptions): string {
  // The operator override value only enters as a digest, so no key material is held as a map key.
  const envDigest = createHash("sha256")
    .update(options.env[options.envVarName] ?? "")
    .digest("hex");
  return JSON.stringify([
    resolve(options.vaultDir),
    options.envVarName,
    options.keychainService,
    options.keyfileName,
    keychainAccessCacheId(options.keychainAccess),
    // Whether the real keychain is reachable at all changes which tier answers.
    keychainWithheldReason(options.env) ?? "",
    envDigest,
  ]);
}

/**
 * A keyfile answer is provisional when the real keychain was asked and gave none: a locked or slow
 * keychain may answer next time, and the key must then return to it. A withheld keychain, another
 * platform or an injected seam answers the same way every time and is remembered.
 */
export function resolvedKeyIsFinal(
  options: ResolveLocalVaultKeyOptions,
  resolved: ResolvedLocalVaultKey,
): boolean {
  if (resolved.source !== "keyfile") return true;
  return (
    options.keychainAccess !== undefined ||
    process.platform !== "darwin" ||
    keychainWithheldReason(options.env) !== undefined
  );
}

function rememberedKeyIsCurrent(
  options: ResolveLocalVaultKeyOptions,
  remembered: RememberedKey,
): boolean {
  // A wiped state directory must not leave a key in use that no file holds any more.
  return (
    remembered.source !== "keyfile" || existsSync(resolve(options.vaultDir, options.keyfileName))
  );
}

function announceOnce(remembered: RememberedKey, sink: SecurityLogSink | undefined): void {
  if (sink === undefined || remembered.announcedTo.has(sink)) return;
  remembered.announcedTo.add(sink);
  emitKeyResolved(sink, remembered.source);
}

/**
 * Resolves a vault key once per process, vault directory and key namespace, and reuses it on every
 * later call. A key does not change while the process runs, and each uncached resolution can run a
 * synchronous `security` child process on the event loop, which a per-request caller must not pay
 * on every request. `security.vault.key-resolved` is written once per key and sink, so the winning
 * tier stays visible once. A failed resolution is not cached and is retried by the next call, and
 * so is a keyfile answer given while the real keychain was reachable but silent.
 */
export function resolveLocalVaultKeyOnce(
  options: ResolveLocalVaultKeyOptions,
): ResolvedLocalVaultKey {
  const cacheKey = resolvedKeyCacheKey(options);
  const remembered = resolvedKeyCache.get(cacheKey);
  if (remembered !== undefined) {
    if (rememberedKeyIsCurrent(options, remembered)) {
      announceOnce(remembered, options.sink);
      return { key: Buffer.from(remembered.key), source: remembered.source };
    }
    resolvedKeyCache.delete(cacheKey);
  }
  const resolved = resolveLocalVaultKey(options);
  if (resolvedKeyIsFinal(options, resolved)) {
    const entry: RememberedKey = {
      key: Buffer.from(resolved.key),
      source: resolved.source,
      announcedTo: new WeakSet(),
    };
    if (options.sink !== undefined) entry.announcedTo.add(options.sink);
    resolvedKeyCache.set(cacheKey, entry);
  }
  return resolved;
}

/** Test seam: forgets every remembered key so a test starts from a cold process. */
export function resetResolvedLocalVaultKeysForTest(): void {
  resolvedKeyCache.clear();
}
