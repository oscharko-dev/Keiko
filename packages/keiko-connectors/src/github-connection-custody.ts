import { randomUUID } from "node:crypto";
import type {
  GitHubConnectionVerificationFailure,
  GitHubConnectionSaveResponse,
  GitHubConnectionView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  ConnectorCredentialMetadataMissingError,
  connectorCredentialIsCurrent,
  createConnectorCredentialRecovery,
  replaceConnectorCredential,
  resolveConnectorSecret,
  retireConnectorSecret,
  withConnectorCredentialLease,
  type ConnectorCredentialRecovery,
} from "./connectorCredentialCore.js";
import { isSafeConnectorToken } from "./connectorToken.js";
import type { ConnectorTargetAdmission } from "./connectorTargetAdmission.js";
import {
  githubConnectionEndpoints,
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
  readonly hasExistingVault?: () => boolean;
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
const CONNECTION_ID = /^github:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const SECRET_REF = /^github-pat:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const CUSTODY_LEASE = "github-connection-custody";
const MAX_STALE_SECRETS_PER_SWEEP = 32;

export function isGitHubConnectionId(value: unknown): value is string {
  return typeof value === "string" && CONNECTION_ID.test(value);
}

export function isGitHubSecretRef(value: unknown): value is string {
  return typeof value === "string" && SECRET_REF.test(value);
}

function liveRecord(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
): GitHubStoredConnection | undefined {
  return findRecord(options.metadata.list(), identity);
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
): boolean {
  return retireConnectorSecret(vault, ref, (error) => {
    recordCleanupFailure(correlationId, error);
  });
}

function recoverRetiredSecrets(
  options: GitHubConnectionCustodyOptions,
): ConnectorCredentialRecovery {
  return createConnectorCredentialRecovery({
    vault: options.vault,
    leaseReference: CUSTODY_LEASE,
    owns: isGitHubSecretRef,
    readSecretReferences: options.metadata.readSecretReferences,
    limit: MAX_STALE_SECRETS_PER_SWEEP,
    remove: (reference, correlationId) => cleanupSecret(options, reference, correlationId),
    refused: options.recordCleanupFailure,
    ...(options.hasExistingVault === undefined
      ? {}
      : { hasExistingVault: options.hasExistingVault }),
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
): void {
  replaceConnectorCredential({
    writeSecret: () => {
      options.vault.set(record.secretRef, token);
    },
    commitMetadata: () => {
      options.metadata.write([...records.filter(({ view }) => view.id !== record.view.id), record]);
    },
    rollbackSecret: () => {
      cleanupSecret(options, record.secretRef, correlationId);
    },
    retirePrior: () => {
      if (prior !== undefined) cleanupSecret(options, prior.secretRef, correlationId);
    },
  });
}

function priorRecord(
  records: readonly GitHubStoredConnection[],
  edit: EditIdentity | undefined,
): GitHubStoredConnection | undefined {
  if (edit === undefined) {
    if (records.length >= MAX_CONNECTIONS)
      throw new GitHubConnectionCustodyError("credential-limit");
    return undefined;
  }
  const prior = findRecord(records, edit);
  if (prior === undefined) throw new GitHubConnectionCustodyError("changed");
  return prior;
}

function commitCandidate(
  options: GitHubConnectionCustodyOptions,
  verification: Extract<GitHubVerifiedCandidate, { status: "verified" }>,
  token: string,
  edit: EditIdentity | undefined,
  correlationId: string,
  recovery: ConnectorCredentialRecovery,
): GitHubConnectionView {
  return withCustodyLease(options, () => {
    const snapshot = options.metadata.snapshot();
    assertGitHubMetadataWritable(recovery, correlationId, snapshot === undefined);
    const records = snapshot ?? [];
    const prior = priorRecord(records, edit);
    const id = prior?.view.id ?? `github:${randomUUID()}`;
    const view = createView(
      verification,
      { id, generation: (prior?.view.generation ?? 0) + 1 },
      (options.now ?? Date.now)(),
    );
    const secretRef = `github-pat:${randomUUID()}`;
    const stored = {
      view,
      secretRef,
      accountId: verification.account.id,
      addressClass: verification.target.addressClass,
    };
    replaceStoredSecret(options, token, stored, records, prior, correlationId);
    return view;
  });
}

function assertGitHubMetadataWritable(
  recovery: ConnectorCredentialRecovery,
  correlationId: string,
  snapshotMissing: boolean,
): void {
  try {
    recovery.assertWritable(correlationId, snapshotMissing);
  } catch (error) {
    if (!(error instanceof ConnectorCredentialMetadataMissingError)) throw error;
    throw new GitHubConnectionStorageError("write", "read-failed", error);
  }
}

function resolver(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
): string | undefined {
  const live = liveRecord(options, identity);
  return resolveConnectorSecret(options.vault, live, ({ secretRef }) => secretRef);
}

export interface GitHubConnectionCustody {
  readonly list: (correlationId?: string) => readonly GitHubConnectionView[];
  readonly save: (
    baseUrl: unknown,
    token: unknown,
    edit: EditIdentity | undefined,
    context: GitHubConnectionWriteContext,
  ) => Promise<GitHubConnectionSaveResponse>;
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
  readonly read: (identity: EditIdentity) => GitHubStoredConnection | undefined;
  readonly resolveForExecution: (
    identity: EditIdentity,
    correlationId?: string,
  ) => string | undefined;
}

async function save(
  options: GitHubConnectionCustodyOptions,
  baseUrl: unknown,
  token: unknown,
  edit: EditIdentity | undefined,
  context: GitHubConnectionWriteContext,
  recovery: ConnectorCredentialRecovery,
): Promise<GitHubConnectionSaveResponse> {
  const endpoints = githubConnectionEndpoints(baseUrl);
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
    undefined,
    context.signal,
    context.correlationId,
  );
  assertWriteAuthority(context);
  assertCurrentEdit(options, edit);
  if (verified.status === "failed") return verified;
  recovery.recover(context.correlationId);
  return {
    status: "saved",
    connection: commitCandidate(options, verified, token, edit, context.correlationId, recovery),
  };
}

async function verifySaved(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
  context: GitHubConnectionWriteContext,
  recover: ConnectorCredentialRecovery["recover"],
): Promise<GitHubConnectionSaveResponse> {
  const live = liveRecord(options, identity);
  assertWriteAuthority(context);
  if (live === undefined) throw new GitHubConnectionCustodyError("changed");
  const verified = await options.verify(
    live.view.baseUrl,
    () => {
      assertWriteAuthority(context);
      recover(context.correlationId);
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

function remove(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
  context: GitHubConnectionWriteContext,
  recover: ConnectorCredentialRecovery["recover"],
): void {
  assertWriteAuthority(context);
  recover(context.correlationId);
  withCustodyLease(options, () => {
    const snapshot = options.metadata.snapshot() ?? [];
    const live = findRecord(snapshot, identity);
    if (live === undefined) throw new GitHubConnectionCustodyError("changed");
    options.metadata.write(snapshot.filter(({ view }) => view.id !== identity.id));
    cleanupSecret(options, live.secretRef, context.correlationId);
  });
}

export function createGitHubConnectionCustody(options: GitHubConnectionCustodyOptions): {
  readonly custody: GitHubConnectionCustody;
  readonly execution: GitHubConnectionExecution;
} {
  const recovery = recoverRetiredSecrets(options);
  const { recover } = recovery;
  return {
    custody: {
      list: (correlationId): readonly GitHubConnectionView[] => {
        recover(correlationId);
        return options.metadata.list().map(({ view }) => view);
      },
      save: (url, token, edit, context) => save(options, url, token, edit, context, recovery),
      verify: (identity, context) => verifySaved(options, identity, context, recover),
      remove: (identity, context): void => {
        remove(options, identity, context, recover);
      },
    },
    execution: {
      withCustodyLease: (operation) => withCustodyLease(options, operation),
      read: (identity) => liveRecord(options, identity),
      resolveForExecution: (identity, correlationId): string | undefined => {
        recover(correlationId);
        return resolver(options, identity);
      },
    },
  };
}
