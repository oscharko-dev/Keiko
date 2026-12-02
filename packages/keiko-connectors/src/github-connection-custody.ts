import { randomUUID } from "node:crypto";
import type {
  GitHubConnectionFailure,
  GitHubConnectionSaveResponse,
  GitHubConnectionView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import { isSafeConnectorToken } from "./connectorToken.js";
import {
  githubConnectionEndpoints,
  type GitHubConnectionEndpoints,
} from "./github-connection-url.js";
import type { GitHubConnectionVerification } from "./github-connection-verification.js";

type AddressClass = "public" | "private";
export interface GitHubTargetAdmission {
  readonly endpoints: GitHubConnectionEndpoints;
  readonly addressClass: AddressClass;
}

export type GitHubVerifiedCandidate =
  | GitHubConnectionFailure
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
  readonly write: (connections: readonly GitHubStoredConnection[]) => void;
}

interface GitHubConnectionCustodyOptions {
  readonly metadata: GitHubConnectionStore;
  readonly vault: Pick<LocalSecretVault, "get" | "set" | "delete" | "acquireLease">;
  readonly verify: (
    baseUrl: string,
    resolveToken: () => string | undefined,
    expectedAddressClass: AddressClass | undefined,
    signal: AbortSignal | undefined,
    correlationId: string,
  ) => Promise<GitHubVerifiedCandidate>;
  readonly recordCleanupFailure: (correlationId: string) => void;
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

const MAX_CONNECTIONS = 32;
const CONNECTION_ID = /^github:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const SECRET_REF = /^github-pat:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const CUSTODY_LEASE = "github-connection-custody";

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
  return options.metadata
    .list()
    .find(({ view }) => view.id === identity.id && view.generation === identity.generation);
}

function withCustodyLease<T>(options: GitHubConnectionCustodyOptions, operation: () => T): T {
  const release = options.vault.acquireLease?.(CUSTODY_LEASE, "collection");
  if (release === undefined) throw new GitHubConnectionCustodyError("storage-busy");
  try {
    return operation();
  } finally {
    release();
  }
}

function retireSecret(
  { vault, recordCleanupFailure }: GitHubConnectionCustodyOptions,
  ref: string,
  correlationId: string,
): void {
  try {
    vault.delete(ref);
  } catch {
    recordCleanupFailure(correlationId);
  }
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
  options.vault.set(record.secretRef, token);
  try {
    options.metadata.write([...records.filter(({ view }) => view.id !== record.view.id), record]);
  } catch (error) {
    retireSecret(options, record.secretRef, correlationId);
    throw error;
  }
  if (prior !== undefined) retireSecret(options, prior.secretRef, correlationId);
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
  const prior = records.find(
    ({ view }) => view.id === edit.id && view.generation === edit.generation,
  );
  if (prior === undefined) throw new GitHubConnectionCustodyError("changed");
  return prior;
}

function commitCandidate(
  options: GitHubConnectionCustodyOptions,
  verification: Extract<GitHubVerifiedCandidate, { status: "verified" }>,
  token: string,
  edit: EditIdentity | undefined,
  correlationId: string,
): GitHubConnectionView {
  return withCustodyLease(options, () => {
    const records = options.metadata.list();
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

function resolver(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
): string | undefined {
  const live = liveRecord(options, identity);
  return live === undefined ? undefined : options.vault.get(live.secretRef);
}

export interface GitHubConnectionCustody {
  readonly list: () => readonly GitHubConnectionView[];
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
  readonly resolveForExecution: (identity: EditIdentity) => string | undefined;
}

async function save(
  options: GitHubConnectionCustodyOptions,
  baseUrl: unknown,
  token: unknown,
  edit: EditIdentity | undefined,
  context: GitHubConnectionWriteContext,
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
  return {
    status: "saved",
    connection: commitCandidate(options, verified, token, edit, context.correlationId),
  };
}

async function verifySaved(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
  context: GitHubConnectionWriteContext,
): Promise<GitHubConnectionSaveResponse> {
  const live = liveRecord(options, identity);
  assertWriteAuthority(context);
  if (live === undefined) throw new GitHubConnectionCustodyError("changed");
  const verified = await options.verify(
    live.view.baseUrl,
    () => {
      assertWriteAuthority(context);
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
    const current = liveRecord(options, identity);
    if (current?.accountId !== verified.account.id)
      throw new GitHubConnectionCustodyError("changed");
    const view = createView(verified, identity, (options.now ?? Date.now)());
    options.metadata.write(
      options.metadata
        .list()
        .map((entry) => (entry.view.id === view.id ? { ...current, view } : entry)),
    );
    return { status: "saved", connection: view };
  });
}

function remove(
  options: GitHubConnectionCustodyOptions,
  identity: EditIdentity,
  context: GitHubConnectionWriteContext,
): void {
  assertWriteAuthority(context);
  withCustodyLease(options, () => {
    const live = liveRecord(options, identity);
    if (live === undefined) throw new GitHubConnectionCustodyError("changed");
    options.metadata.write(options.metadata.list().filter(({ view }) => view.id !== identity.id));
    retireSecret(options, live.secretRef, context.correlationId);
  });
}

export function createGitHubConnectionCustody(options: GitHubConnectionCustodyOptions): {
  readonly custody: GitHubConnectionCustody;
  readonly execution: GitHubConnectionExecution;
} {
  return {
    custody: {
      list: () => options.metadata.list().map(({ view }) => view),
      save: (url, token, edit, context) => save(options, url, token, edit, context),
      verify: (identity, context) => verifySaved(options, identity, context),
      remove: (identity, context): void => {
        remove(options, identity, context);
      },
    },
    execution: {
      withCustodyLease: (operation) => withCustodyLease(options, operation),
      read: (identity) => liveRecord(options, identity),
      resolveForExecution: (identity) => resolver(options, identity),
    },
  };
}
