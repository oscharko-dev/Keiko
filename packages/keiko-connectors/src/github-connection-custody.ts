import { randomUUID } from "node:crypto";
import type {
  GitHubConnectionVerificationFailure,
  GitHubConnectionSaveResponse,
  GitHubConnectionView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  connectorCredentialIsCurrent,
  createConnectorCredentialRetirement,
  replaceConnectorCredential,
  resolveConnectorSecret,
  retireConnectorSecret,
  withConnectorCredentialLease,
  type ConnectorCredentialRetirement,
  type ConnectorCredentialRetirementJournal,
} from "./connectorCredentialCore.js";
import { isSafeConnectorToken } from "./connectorToken.js";
import type { ConnectorTargetAdmission } from "./connectorTargetAdmission.js";
import {
  githubConnectionEndpoints,
  githubConnectionInputUrl,
  type GitHubConnectionEndpoints,
} from "./github-connection-url.js";
import type { GitHubConnectionVerification } from "./github-connection-verification.js";

type AddressClass = "public" | "private";
export type GitHubTargetAdmission = ConnectorTargetAdmission<
  { endpoints: GitHubConnectionEndpoints },
  AddressClass
>;

export type GitHubVerifiedCandidate =
  | GitHubConnectionVerificationFailure
  | (Extract<GitHubConnectionVerification, { status: "verified" }> & {
      readonly target: GitHubTargetAdmission;
    });

export interface GitHubStoredConnection {
  readonly view: GitHubConnectionView;
  readonly secretRef: string;
  readonly accountId: number;
  readonly addressClass: AddressClass;
  /**
   * The new token of a token replacement that found the store full: the one connection more than
   * the store keeps. Only that replacement reads it; no listing shows it and no Pod can be bound to
   * it until the replacement promotes it, together with every Pod it moves.
   */
  readonly staged?: true;
}

interface GitHubConnectionStore {
  readonly list: () => readonly GitHubStoredConnection[];
  readonly snapshot: () => readonly GitHubStoredConnection[] | undefined;
  readonly readSecretReferences: () => readonly string[] | undefined;
  readonly write: (connections: readonly GitHubStoredConnection[]) => void;
}

interface GitHubConnectionCustodyOptions {
  readonly metadata: GitHubConnectionStore;
  readonly vault: Pick<LocalSecretVault, "get" | "set" | "delete" | "list" | "acquireLease">;
  readonly verify: (
    baseUrl: string,
    resolveToken: () => string | undefined,
    expectedAddressClass: AddressClass | undefined,
    signal: AbortSignal | undefined,
    correlationId: string,
  ) => Promise<GitHubVerifiedCandidate>;
  readonly recordCleanupFailure: (correlationId: string, error: unknown) => void;
  readonly recordCleanupCompleted?: (correlationId: string, recoveredCount: number) => void;
  readonly retirementJournal?: ConnectorCredentialRetirementJournal;
  readonly now?: () => number;
}

interface EditIdentity {
  readonly id: string;
  readonly generation: number;
}

type CustodyErrorCode = "changed" | "credential-limit" | "storage-busy" | "authorization-changed";
export class GitHubConnectionCustodyError extends Error {
  constructor(readonly code: CustodyErrorCode) {
    super(`GitHub connection custody failed (${code})`);
  }
}

export class GitHubConnectionStorageError extends Error {
  constructor(
    readonly phase: "read" | "write",
    readonly kind: ActivityLogErrorKind,
    cause: unknown,
  ) {
    super("GitHub connection storage failed.", { cause });
    this.name = "GitHubConnectionStorageError";
  }
}

const MAX_CONNECTIONS = 32;
/** The number of GitHub connections the store keeps. */
export const GITHUB_CONNECTION_LIMIT = MAX_CONNECTIONS;
const CONNECTION_ID = /^github:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const SECRET_REF = /^github-pat:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const CUSTODY_LEASE = "github-connection-custody";

export function isGitHubConnectionId(value: unknown): value is string {
  return typeof value === "string" && CONNECTION_ID.test(value);
}

/** The id a new connection will take: reserved before the save that creates it. */
export function newGitHubConnectionId(): string {
  return `github:${randomUUID()}`;
}

export function isGitHubSecretRef(value: unknown): value is string {
  return typeof value === "string" && SECRET_REF.test(value);
}

// A staged connection belongs to the replacement that stored it: only its own execution path
// asks for it.
function liveRecord(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
  staged = false,
): GitHubStoredConnection | undefined {
  const record = findRecord(options.metadata.list(), identity);
  return record?.staged === true && !staged ? undefined : record;
}

function findRecord(
  rows: readonly GitHubStoredConnection[],
  identity: EditIdentity,
): GitHubStoredConnection | undefined {
  return rows.find(
    ({ view }) =>
      view.id === identity.id && connectorCredentialIsCurrent(view.generation, identity.generation),
  );
}

function withCustodyLease<T>(options: GitHubConnectionCustodyOptions, operation: () => T): T {
  return withConnectorCredentialLease(
    options.vault,
    CUSTODY_LEASE,
    "connector-custody",
    () => {
      throw new GitHubConnectionCustodyError("storage-busy");
    },
    operation,
  );
}

function cleanupSecret(
  { vault, recordCleanupFailure }: GitHubConnectionCustodyOptions,
  ref: string,
  correlationId: string,
  retirement: ConnectorCredentialRetirement | undefined,
): boolean {
  const retired = retireConnectorSecret(vault, ref, (error) => {
    retirement?.defer(ref, correlationId);
    recordCleanupFailure(correlationId, error);
  });
  if (retired) retirement?.settle(ref, correlationId);
  return retired;
}

function recoverRetiredSecrets(
  options: GitHubConnectionCustodyOptions,
): ConnectorCredentialRetirement | undefined {
  const { retirementJournal, recordCleanupCompleted } = options;
  if (retirementJournal === undefined) return undefined;
  return createConnectorCredentialRetirement({
    vault: options.vault,
    leaseReference: CUSTODY_LEASE,
    journal: retirementJournal,
    readSecretReferences: options.metadata.readSecretReferences,
    refused: options.recordCleanupFailure,
    ...(recordCleanupCompleted === undefined ? {} : { completed: recordCleanupCompleted }),
  });
}

function createView(
  verification: Extract<GitHubVerifiedCandidate, { status: "verified" }>,
  identity: EditIdentity,
  now: number,
): GitHubConnectionView {
  return {
    id: identity.id,
    generation: identity.generation,
    baseUrl: verification.target.endpoints.webUrl,
    deployment: verification.target.endpoints.deployment,
    accountLogin: verification.account.login,
    permissions: verification.permissions,
    verifiedAt: now,
    ...(verification.expiresAt === undefined ? {} : { expiresAt: verification.expiresAt }),
    ...(verification.serverVersion === undefined
      ? {}
      : { serverVersion: verification.serverVersion }),
  };
}

function replaceStoredSecret(
  options: GitHubConnectionCustodyOptions,
  token: string,
  record: GitHubStoredConnection,
  records: readonly GitHubStoredConnection[],
  prior: GitHubStoredConnection | undefined,
  correlationId: string,
  retirement: ConnectorCredentialRetirement | undefined,
): void {
  // Both references are journaled before anything changes. Whichever of them the metadata does not
  // name after an interruption is the one replay deletes; the one it names is kept.
  replaceConnectorCredential({
    writeSecret: () => {
      retirement?.intend(record.secretRef);
      if (prior !== undefined) retirement?.intend(prior.secretRef);
      options.vault.set(record.secretRef, token);
    },
    commitMetadata: () => {
      options.metadata.write([...records.filter(({ view }) => view.id !== record.view.id), record]);
      retirement?.settle(record.secretRef, correlationId);
    },
    rollbackSecret: () => {
      cleanupSecret(options, record.secretRef, correlationId, retirement);
    },
    retirePrior: () => {
      if (prior !== undefined) cleanupSecret(options, prior.secretRef, correlationId, retirement);
    },
  });
}

// The connections the store counts against its bound; a staged one is a replacement's own.
function ordinaryCount(records: readonly GitHubStoredConnection[]): number {
  return records.filter(({ staged }) => staged !== true).length;
}

// A connection saved under a reserved id is the new token of a token replacement: it may be the
// one connection more than the store keeps, because the replacement removes one again or itself.
// That one is staged, and the store holds at most one. Whether it is is decided here, under the
// lease that stores it, so a store that filled while the token was verified is counted as it is now.
function priorRecord(
  records: readonly GitHubStoredConnection[],
  edit: EditIdentity | undefined,
  reserved: boolean,
): GitHubStoredConnection | undefined {
  if (edit === undefined) {
    const full = ordinaryCount(records) >= MAX_CONNECTIONS;
    if (full && (!reserved || records.some(({ staged }) => staged === true)))
      throw new GitHubConnectionCustodyError("credential-limit");
    return undefined;
  }
  const prior = findRecord(records, edit);
  if (prior?.staged === true || prior === undefined)
    throw new GitHubConnectionCustodyError("changed");
  return prior;
}

// A new connection takes the id its caller reserved, so an intent written before the save can
// name it. A reserved id that is already stored is no new connection.
function newConnectionId(
  records: readonly GitHubStoredConnection[],
  reserved: string | undefined,
): string {
  if (reserved === undefined) return newGitHubConnectionId();
  if (!isGitHubConnectionId(reserved) || records.some(({ view }) => view.id === reserved))
    throw new GitHubConnectionCustodyError("changed");
  return reserved;
}

interface CommittedCandidate {
  readonly view: GitHubConnectionView;
  /** Stored as the one connection more than the store keeps. */
  readonly staged: boolean;
}

function commitCandidate(
  options: GitHubConnectionCustodyOptions,
  verification: Extract<GitHubVerifiedCandidate, { status: "verified" }>,
  token: string,
  target: { readonly edit: EditIdentity | undefined; readonly reservedId: string | undefined },
  correlationId: string,
  retirement: ConnectorCredentialRetirement | undefined,
): CommittedCandidate {
  return withCustodyLease(options, () => {
    const records = options.metadata.snapshot() ?? [];
    const prior = priorRecord(records, target.edit, target.reservedId !== undefined);
    const id = prior?.view.id ?? newConnectionId(records, target.reservedId);
    const view = createView(
      verification,
      { id, generation: (prior?.view.generation ?? 0) + 1 },
      (options.now ?? Date.now)(),
    );
    const staged = prior === undefined && ordinaryCount(records) >= MAX_CONNECTIONS;
    const stored: GitHubStoredConnection = {
      view,
      secretRef: `github-pat:${randomUUID()}`,
      accountId: verification.account.id,
      addressClass: verification.target.addressClass,
      ...(staged ? { staged: true } : {}),
    };
    replaceStoredSecret(options, token, stored, records, prior, correlationId, retirement);
    return { view, staged };
  });
}

function resolver(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
): string | undefined {
  const live = liveRecord(options, identity, true);
  return resolveConnectorSecret(options.vault, live, ({ secretRef }) => secretRef);
}

export interface GitHubConnectionCustody {
  readonly list: (correlationId?: string) => readonly GitHubConnectionView[];
  /** Stores a verified token. Without `edit` it becomes a new connection. */
  readonly save: (
    baseUrl: unknown,
    token: unknown,
    edit: EditIdentity | undefined,
    context: GitHubConnectionWriteContext,
  ) => Promise<GitHubConnectionSaveResponse>;
  /**
   * Stores the new token of a replacement as a connection of its own, under the id the caller
   * reserved with `newGitHubConnectionId`, and only when it is the given account's token.
   */
  readonly saveReplacement: (
    baseUrl: unknown,
    token: unknown,
    context: GitHubConnectionWriteContext,
    candidate: GitHubReplacementCandidate,
  ) => Promise<GitHubReplacementSaveResponse>;
  readonly verify: (
    identity: EditIdentity,
    context: GitHubConnectionWriteContext,
  ) => Promise<GitHubConnectionSaveResponse>;
  readonly remove: (identity: EditIdentity, context: GitHubConnectionWriteContext) => void;
}

export interface GitHubConnectionWriteContext {
  readonly correlationId: string;
  readonly signal?: AbortSignal | undefined;
  readonly current: () => boolean;
}

function assertWriteAuthority(context: GitHubConnectionWriteContext): void {
  context.signal?.throwIfAborted();
  if (!context.current()) throw new GitHubConnectionCustodyError("authorization-changed");
}

function assertCurrentEdit(
  options: GitHubConnectionCustodyOptions,
  edit: EditIdentity | undefined,
): void {
  if (edit !== undefined && liveRecord(options, edit) === undefined)
    throw new GitHubConnectionCustodyError("changed");
}

export interface GitHubConnectionExecution {
  readonly withCustodyLease: <T>(operation: () => T) => T;
  /**
   * Retires a connection whatever its generation. Only for a caller inside `withCustodyLease` that
   * has established, under that lease, that nothing uses the connection any more.
   */
  readonly retireWithinLease: (connectionId: string, correlationId: string) => boolean;
  /**
   * Inside `withCustodyLease` only: a staged connection becomes an ordinary one, listed and open
   * to Pods, and the connection `retiring` names goes with its token in the same write, so the
   * store never holds more connections than it keeps. Throws `changed` when that exact staged
   * connection is not stored; answers whether `retiring` was stored and went.
   */
  readonly promoteWithinLease: (
    identity: EditIdentity,
    retiring: EditIdentity | undefined,
    correlationId: string,
  ) => boolean;
  /** The stored connection, a staged one too: its replacement reads it through here. */
  readonly read: (identity: EditIdentity) => GitHubStoredConnection | undefined;
  readonly resolveForExecution: (
    identity: EditIdentity,
    correlationId?: string,
  ) => string | undefined;
}

/**
 * The new connection a token replacement stores: its reserved id, the account it must be and the
 * network class the replaced connection was admitted with. Only a change of the connection itself
 * may admit its host under another class.
 */
export interface GitHubReplacementCandidate {
  readonly id: string;
  readonly accountId: number;
  readonly addressClass: AddressClass;
}

/** The new token belongs to another GitHub account: nothing was stored. */
export interface GitHubReplacementRefusal {
  readonly status: "refused";
  readonly reason: "different-account";
}

/** What storing a replacement's new token came to; a stored one says whether it is staged. */
export type GitHubReplacementSaveResponse =
  | Exclude<GitHubConnectionSaveResponse, { readonly status: "saved" }>
  | GitHubReplacementRefusal
  | {
      readonly status: "saved";
      readonly connection: GitHubConnectionView;
      readonly staged: boolean;
    };

function save(
  options: GitHubConnectionCustodyOptions,
  baseUrl: unknown,
  token: unknown,
  edit: EditIdentity | undefined,
  context: GitHubConnectionWriteContext,
  retirement: ConnectorCredentialRetirement | undefined,
): Promise<GitHubConnectionSaveResponse>;
function save(
  options: GitHubConnectionCustodyOptions,
  baseUrl: unknown,
  token: unknown,
  edit: EditIdentity | undefined,
  context: GitHubConnectionWriteContext,
  retirement: ConnectorCredentialRetirement | undefined,
  candidate: GitHubReplacementCandidate,
): Promise<GitHubReplacementSaveResponse>;
async function save(
  options: GitHubConnectionCustodyOptions,
  baseUrl: unknown,
  token: unknown,
  edit: EditIdentity | undefined,
  context: GitHubConnectionWriteContext,
  retirement: ConnectorCredentialRetirement | undefined,
  candidate?: GitHubReplacementCandidate,
): Promise<GitHubConnectionSaveResponse | GitHubReplacementSaveResponse> {
  const endpoints = githubConnectionEndpoints(githubConnectionInputUrl(baseUrl));
  assertWriteAuthority(context);
  if (endpoints === undefined) return { status: "failed", reason: "target-refused" };
  if (!isSafeConnectorToken(token)) return { status: "failed", reason: "invalid-or-expired-token" };
  assertCurrentEdit(options, edit);
  const verified = await options.verify(
    endpoints.webUrl,
    () => {
      assertWriteAuthority(context);
      assertCurrentEdit(options, edit);
      return token;
    },
    // A replacement keeps the network class its connection was admitted with.
    candidate?.addressClass,
    context.signal,
    context.correlationId,
  );
  assertWriteAuthority(context);
  assertCurrentEdit(options, edit);
  if (verified.status === "failed") return verified;
  // A replacement keeps the account its Pods read as. The account is decided before anything is
  // stored, so a refused token never becomes a connection, not even for a moment.
  if (candidate !== undefined && verified.account.id !== candidate.accountId)
    return { status: "refused", reason: "different-account" };
  const target = { edit, reservedId: candidate?.id };
  const stored = storeVerified(options, verified, token, target, context, retirement);
  return candidate === undefined
    ? { status: "saved", connection: stored.view }
    : { status: "saved", connection: stored.view, staged: stored.staged };
}

function storeVerified(
  options: GitHubConnectionCustodyOptions,
  verified: Extract<GitHubVerifiedCandidate, { status: "verified" }>,
  token: string,
  target: { readonly edit: EditIdentity | undefined; readonly reservedId: string | undefined },
  context: GitHubConnectionWriteContext,
  retirement: ConnectorCredentialRetirement | undefined,
): CommittedCandidate {
  retirement?.recover(context.correlationId);
  // Without a snapshot the replay above had to keep every journaled reference. This save creates
  // the first valid one, so the journal is decided once more, in this process.
  const established = options.metadata.snapshot() === undefined;
  const connection = commitCandidate(
    options,
    verified,
    token,
    target,
    context.correlationId,
    retirement,
  );
  if (established) {
    retirement?.rearm();
    retirement?.recover(context.correlationId);
  }
  return connection;
}

async function verifySaved(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
  context: GitHubConnectionWriteContext,
  retirement: ConnectorCredentialRetirement | undefined,
): Promise<GitHubConnectionSaveResponse> {
  const live = liveRecord(options, identity);
  assertWriteAuthority(context);
  if (live === undefined) throw new GitHubConnectionCustodyError("changed");
  const verified = await options.verify(
    live.view.baseUrl,
    () => {
      assertWriteAuthority(context);
      retirement?.recover(context.correlationId);
      return resolver(options, identity);
    },
    live.addressClass,
    context.signal,
    context.correlationId,
  );
  assertWriteAuthority(context);
  assertCurrentEdit(options, identity);
  if (verified.status === "failed") return verified;
  return withCustodyLease(options, () => {
    const snapshot = options.metadata.snapshot() ?? [];
    const current = findRecord(snapshot, identity);
    if (current?.accountId !== verified.account.id)
      throw new GitHubConnectionCustodyError("changed");
    const view = createView(verified, identity, (options.now ?? Date.now)());
    options.metadata.write(
      snapshot.map((entry) => (entry.view.id === view.id ? { ...current, view } : entry)),
    );
    return { status: "saved", connection: view };
  });
}

// Call under the custody lease. The intent is durable before the row that names the token goes
// away, so an interruption leaves a journal entry for replay, not ciphertext nobody knows about.
function retireLocked(
  options: GitHubConnectionCustodyOptions,
  live: GitHubStoredConnection,
  snapshot: readonly GitHubStoredConnection[],
  correlationId: string,
  retirement: ConnectorCredentialRetirement | undefined,
): void {
  retirement?.intend(live.secretRef);
  options.metadata.write(snapshot.filter(({ view }) => view.id !== live.view.id));
  cleanupSecret(options, live.secretRef, correlationId, retirement);
}

function remove(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
  context: GitHubConnectionWriteContext,
  retirement: ConnectorCredentialRetirement | undefined,
): void {
  assertWriteAuthority(context);
  retirement?.recover(context.correlationId);
  withCustodyLease(options, () => {
    const snapshot = options.metadata.snapshot() ?? [];
    const live = findRecord(snapshot, identity);
    // A staged connection is its replacement's to settle.
    if (live === undefined || live.staged === true)
      throw new GitHubConnectionCustodyError("changed");
    retireLocked(options, live, snapshot, context.correlationId, retirement);
  });
}

// The replaced connection goes with the promotion at the generation it was replaced from. A token
// saved under it since stays while the store has room for it beside the promoted one; a full store
// keeps no 33rd connection, so then that token goes too: no Pod uses it, and every Pod it served
// is already on the replacement.
function retiredByPromotion(
  snapshot: readonly GitHubStoredConnection[],
  staged: GitHubStoredConnection,
  retiring: EditIdentity | undefined,
): GitHubStoredConnection | undefined {
  if (retiring === undefined || retiring.id === staged.view.id) return undefined;
  const live = snapshot.find(({ view }) => view.id === retiring.id);
  if (live === undefined || live.staged === true) return undefined;
  if (live.view.generation === retiring.generation) return live;
  return ordinaryCount(snapshot) >= MAX_CONNECTIONS ? live : undefined;
}

/**
 * For a caller that already holds the custody lease. `retiring` is the replaced connection, which
 * no Pod uses any more. The retired token's intent is durable before the one metadata write that
 * drops its row and promotes the staged one, so the store never lists more than its bound.
 */
function promoteWithinLease(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
  retiring: EditIdentity | undefined,
  context: {
    readonly correlationId: string;
    readonly retirement: ConnectorCredentialRetirement | undefined;
  },
): boolean {
  const snapshot = options.metadata.snapshot() ?? [];
  const staged = findRecord(snapshot, identity);
  if (staged?.staged !== true) throw new GitHubConnectionCustodyError("changed");
  const { staged: _staged, ...promoted } = staged;
  const retired = retiredByPromotion(snapshot, staged, retiring);
  if (retired !== undefined) context.retirement?.intend(retired.secretRef);
  options.metadata.write(
    snapshot
      .filter((entry) => entry !== retired)
      .map((entry) => (entry === staged ? promoted : entry)),
  );
  if (retired === undefined) return false;
  cleanupSecret(options, retired.secretRef, context.correlationId, context.retirement);
  return true;
}

/** For a caller that already holds the custody lease; false when the connection is already gone. */
function retireWithinLease(
  options: GitHubConnectionCustodyOptions,
  connectionId: string,
  correlationId: string,
  retirement: ConnectorCredentialRetirement | undefined,
): boolean {
  const snapshot = options.metadata.snapshot() ?? [];
  const live = snapshot.find(({ view }) => view.id === connectionId);
  if (live === undefined) return false;
  retireLocked(options, live, snapshot, correlationId, retirement);
  return true;
}

export function createGitHubConnectionCustody(options: GitHubConnectionCustodyOptions): {
  readonly custody: GitHubConnectionCustody;
  readonly execution: GitHubConnectionExecution;
} {
  const retirement = recoverRetiredSecrets(options);
  return {
    custody: {
      list: (correlationId): readonly GitHubConnectionView[] => {
        retirement?.recover(correlationId);
        return options.metadata
          .list()
          .filter(({ staged }) => staged !== true)
          .map(({ view }) => view);
      },
      save: (url, token, edit, context) => save(options, url, token, edit, context, retirement),
      saveReplacement: (url, token, context, candidate) =>
        save(options, url, token, undefined, context, retirement, candidate),
      verify: (identity, context) => verifySaved(options, identity, context, retirement),
      remove: (identity, context): void => {
        remove(options, identity, context, retirement);
      },
    },
    execution: {
      withCustodyLease: (operation) => withCustodyLease(options, operation),
      retireWithinLease: (connectionId, correlationId) =>
        retireWithinLease(options, connectionId, correlationId, retirement),
      promoteWithinLease: (identity, retiring, correlationId) =>
        promoteWithinLease(options, identity, retiring, { correlationId, retirement }),
      read: (identity) => liveRecord(options, identity, true),
      resolveForExecution: (identity, correlationId): string | undefined => {
        retirement?.recover(correlationId);
        return resolver(options, identity);
      },
    },
  };
}
