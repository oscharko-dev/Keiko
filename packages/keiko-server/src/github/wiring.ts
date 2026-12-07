import { randomUUID } from "node:crypto";
import { errorKindOf, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogErrorKindOr,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  requestGatewayGitHubRead,
  requestGatewayGitHubWrite,
  verifyGatewayGitHubConnection,
  type GitHubGatewayHttpOptions,
} from "@oscharko-dev/keiko-connector-runtime";
import {
  GitHubConnectionStorageError,
  createGitHubConnectionCustody,
  githubConnectionEndpoints,
  isGitHubSecretRef,
  type GitHubConnectionCustody,
  type GitHubConnectionExecution,
  type GitHubStoredConnection,
} from "@oscharko-dev/keiko-connectors";
import {
  createGitHubSearchWindow,
  type GitHubHttpReadResult,
  type GitHubOperationRequest,
  type GitHubReviewWriteRequest,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import {
  openConnectorCredentialVault,
  type OpenConnectorCredentialVaultOptions,
} from "../connector-credential-vault.js";
import { createConnectorCredentialRetirementJournal } from "../connector-credential-retirement.js";
import {
  createGitHubConnectionMetadataStore,
  withGitHubConnectionStorage,
} from "./connectionStore.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { recordGitHubConnectionActivity } from "./connectionActivity.js";
import {
  createGitHubPushCredentialChannel,
  type GitHubPushCredentialChannel,
} from "./pushCredentialChannel.js";
import type { GitHubWorkspaceBinding } from "./workspaceBinding.js";
import { nativeFetchScratchRoot, sweepGitHubFetchScratch } from "./nativeFetchScratch.js";

type Identity = Pick<GitHubStoredConnection["view"], "id" | "generation">;
interface ReadContext {
  readonly correlationId: string;
  readonly signal: AbortSignal;
  readonly current: () => boolean;
}

export interface GitHubConnectionRuntime {
  readonly reserveSearch: ReturnType<typeof createGitHubSearchWindow>;
  readonly withPodWriteLease: <T>(operation: () => T) => T;
  /** Inside `withPodWriteLease` only: retires a connection that no Pod uses any more. */
  readonly retireWithinPodWriteLease: (connectionId: string, correlationId: string) => boolean;
  /**
   * Inside `withPodWriteLease` only: a replacement's staged token becomes an ordinary connection,
   * and the replaced connection `retiring` names goes in the same write; a token saved under it
   * since stays only while the store has room for it.
   */
  readonly promoteWithinPodWriteLease: (
    identity: Identity,
    retiring: Identity | undefined,
    correlationId: string,
  ) => boolean;
  readonly custody: GitHubConnectionCustody;
  readonly activityLog: ServerLogSink;
  readonly nativeFetchScratch?: string | undefined;
  readonly listNativeSyncWebUrls?:
    ((correlationId?: string) => readonly string[] | undefined) | undefined;
  readonly preparePushCredential?: (
    binding: GitHubWorkspaceBinding,
    context: ReadContext,
  ) => GitHubPushCredentialChannel;
  readonly prepareFetchCredential?: (
    binding: GitHubWorkspaceBinding,
    context: ReadContext,
  ) => GitHubPushCredentialChannel;
  readonly read: (identity: Identity) => GitHubStoredConnection | undefined;
  readonly request: (
    identity: Identity,
    operation: GitHubOperationRequest,
    context: ReadContext,
  ) => Promise<GitHubHttpReadResult>;
  readonly write?: (
    identity: Identity,
    operation: GitHubReviewWriteRequest,
    context: ReadContext,
  ) => Promise<GitHubReviewWriteResult>;
}

interface GitHubRuntimeOptions extends OpenConnectorCredentialVaultOptions {
  readonly activityLog: ServerLogSink;
  readonly egress: () => GitHubGatewayHttpOptions["egress"];
  readonly fetchImpl?: typeof fetch | undefined;
}

const GITHUB_VAULT_DOMAIN = {
  storeFile: "github-connector-credentials.vault",
  keyfileName: "github-connector-credentials-vault.key",
  envVarName: "KEIKO_GITHUB_CONNECTOR_CREDENTIALS_KEY",
  keychainService: "keiko-github-connector-credentials-vault",
};

function lazyVault(
  options: GitHubRuntimeOptions,
): Pick<LocalSecretVault, "get" | "set" | "delete" | "list" | "acquireLease"> {
  let opened: LocalSecretVault | undefined;
  const vault = (): LocalSecretVault =>
    (opened ??= openConnectorCredentialVault(options, GITHUB_VAULT_DOMAIN));
  return {
    get: (reference) => withGitHubConnectionStorage("read", () => vault().get(reference)),
    list: () => withGitHubConnectionStorage("read", () => vault().list()),
    set: (reference, secret): void => {
      withGitHubConnectionStorage("write", () => {
        vault().set(reference, secret);
      });
    },
    delete: (reference): void => {
      withGitHubConnectionStorage("write", () => {
        vault().delete(reference);
      });
    },
    acquireLease: (reference, scope) =>
      withGitHubConnectionStorage("write", () => vault().acquireLease?.(reference, scope)),
  };
}

function gatewayOptions(
  options: GitHubRuntimeOptions,
  resolveToken: () => string | undefined,
  signal: AbortSignal | undefined,
  correlationId: string,
): GitHubGatewayHttpOptions {
  const egress = options.egress();
  return {
    resolveToken,
    correlationId,
    gatewayLog: () => options.activityLog,
    ...(signal === undefined ? {} : { signal }),
    ...(egress === undefined ? {} : { egress }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  };
}

function createConnectionRequest(
  options: GitHubRuntimeOptions,
  execution: GitHubConnectionExecution,
): GitHubConnectionRuntime["request"] {
  return async (identity, operation, context): Promise<GitHubHttpReadResult> => {
    const current = execution.read(identity);
    if (current === undefined || !context.current()) return { kind: "stale-connection" };
    const endpoints = githubConnectionEndpoints(current.view.baseUrl);
    if (endpoints === undefined) return { kind: "transport-failure", reason: "target-refused" };
    const result = await requestGatewayGitHubRead(
      gatewayOptions(
        options,
        () =>
          context.current()
            ? execution.resolveForExecution(identity, context.correlationId)
            : undefined,
        context.signal,
        context.correlationId,
      ),
      { endpoints, addressClass: current.addressClass },
      operation,
    );
    if (!context.current() || execution.read(identity) === undefined)
      return { kind: "stale-connection" };
    return result;
  };
}

function createConnectionWrite(
  options: GitHubRuntimeOptions,
  execution: GitHubConnectionExecution,
): NonNullable<GitHubConnectionRuntime["write"]> {
  return async (identity, operation, context): Promise<GitHubReviewWriteResult> => {
    let connection: ReturnType<GitHubConnectionExecution["read"]>;
    try {
      connection = execution.read(identity);
    } catch (error) {
      if (error instanceof GitHubConnectionStorageError)
        return { kind: "storage-unavailable", error, notDispatched: true };
      throw error;
    }
    if (connection === undefined || !context.current())
      return { kind: "stale-connection", notDispatched: true };
    const endpoints = githubConnectionEndpoints(connection.view.baseUrl);
    if (endpoints === undefined)
      return { kind: "transport-failure", reason: "target-refused", notDispatched: true };
    return requestGatewayGitHubWrite(
      gatewayOptions(
        options,
        () =>
          context.current()
            ? execution.resolveForExecution(identity, context.correlationId)
            : undefined,
        context.signal,
        context.correlationId,
      ),
      { endpoints, addressClass: connection.addressClass },
      operation,
    );
  };
}

function nativeGitCredentialChannel(
  options: GitHubRuntimeOptions,
  execution: GitHubConnectionExecution,
  binding: GitHubWorkspaceBinding,
  context: ReadContext,
  action: "push-credential" | "fetch-credential",
): GitHubPushCredentialChannel {
  const { owner, name } = binding.repository;
  return createGitHubPushCredentialChannel({
    destination: new URL(`${binding.endpoints.webUrl}/${owner}/${name}.git`),
    current: () => context.current() && binding.current() && !context.signal.aborted,
    resolve: () => execution.resolveForExecution(binding.connection, context.correlationId),
    record: (outcome, channelError): void => {
      if (outcome === "redeemed") {
        recordGitHubConnectionActivity(
          options.activityLog,
          context.correlationId,
          action,
          "completed",
        );
      } else {
        recordGitHubConnectionActivity(
          options.activityLog,
          context.correlationId,
          action,
          "refused",
          outcome,
          outcome === "storage-unavailable" || outcome === "channel-unavailable"
            ? "unavailable"
            : "authority-denied",
          { channelError },
        );
      }
    },
  });
}

// A retirement intent is written before the metadata it protects, so a journal that cannot be
// written fails the request as connection storage, like the metadata write it precedes.
function retirementJournal(
  configPath: string,
): ReturnType<typeof createConnectorCredentialRetirementJournal> {
  const journal = createConnectorCredentialRetirementJournal(
    configPath,
    "github-connection-retirements.json",
    isGitHubSecretRef,
  );
  return {
    list: journal.list,
    remove: journal.remove,
    add: (reference) => withGitHubConnectionStorage("write", () => journal.add(reference)),
  };
}

function reportCleanupFailure(log: ServerLogSink, correlationId: string, error: unknown): void {
  const kind = errorKindOf(error);
  const reason =
    kind === "metadata-missing" || kind === "storage-busy" ? kind : "storage-unavailable";
  recordGitHubConnectionActivity(
    log,
    correlationId,
    "cleanup",
    "refused",
    reason,
    cleanupErrorKind(error),
  );
}

function readNativeSyncWebUrls(
  metadata: ReturnType<typeof createGitHubConnectionMetadataStore>,
  log: ServerLogSink,
  correlationId: string | undefined,
): readonly string[] | undefined {
  try {
    // Staged and expired credentials confer no authority. Their instances still must not
    // fall through to the account's Git helpers.
    return metadata.list().map(({ view }) => view.baseUrl);
  } catch (error) {
    recordGitHubConnectionActivity(
      log,
      correlationIdOrUnknown(correlationId),
      "list",
      "refused",
      "storage-unavailable",
      error instanceof GitHubConnectionStorageError ? error.kind : "read-failed",
    );
    return undefined;
  }
}

export function createGitHubConnectionRuntime(
  options: GitHubRuntimeOptions,
): GitHubConnectionRuntime {
  const metadata = createGitHubConnectionMetadataStore(options.configPath);
  const { custody, execution } = createGitHubConnectionCustody({
    metadata,
    vault: lazyVault(options),
    retirementJournal: retirementJournal(options.configPath),
    verify: (baseUrl, resolveToken, expectedAddressClass, signal, correlationId) =>
      verifyGatewayGitHubConnection({
        ...gatewayOptions(options, resolveToken, signal, correlationId),
        baseUrl,
        expectedAddressClass,
      }),
    recordCleanupFailure: (correlationId, error): void => {
      reportCleanupFailure(options.activityLog, correlationId, error);
    },
    recordCleanupCompleted: (correlationId, recoveredCount) => {
      recordGitHubConnectionActivity(
        options.activityLog,
        correlationId,
        "cleanup",
        "completed",
        undefined,
        undefined,
        { recoveredCount },
      );
    },
  });
  return {
    custody,
    reserveSearch: createGitHubSearchWindow(),
    activityLog: options.activityLog,
    nativeFetchScratch: openNativeFetchScratch(options),
    read: execution.read,
    listNativeSyncWebUrls: (correlationId): readonly string[] | undefined =>
      readNativeSyncWebUrls(metadata, options.activityLog, correlationId),
    preparePushCredential: (binding, context) =>
      nativeGitCredentialChannel(options, execution, binding, context, "push-credential"),
    prepareFetchCredential: (binding, context) =>
      nativeGitCredentialChannel(options, execution, binding, context, "fetch-credential"),
    withPodWriteLease: execution.withCustodyLease,
    retireWithinPodWriteLease: execution.retireWithinLease,
    promoteWithinPodWriteLease: execution.promoteWithinLease,
    request: createConnectionRequest(options, execution),
    write: createConnectionWrite(options, execution),
  };
}

function openNativeFetchScratch(options: GitHubRuntimeOptions): string {
  const root = nativeFetchScratchRoot(options.configPath);
  const correlationId = randomUUID();
  try {
    const removed = sweepGitHubFetchScratch(root, Date.now());
    if (removed > 0)
      recordGitHubConnectionActivity(
        options.activityLog,
        correlationId,
        "cleanup",
        "completed",
        undefined,
        undefined,
        { recoveredCount: removed },
      );
  } catch (error) {
    reportCleanupFailure(options.activityLog, correlationId, error);
  }
  return root;
}

function cleanupErrorKind(error: unknown): ActivityLogErrorKind {
  if (error instanceof GitHubConnectionStorageError) return error.kind;
  const kind = errorKindOf(error);
  if (kind === "metadata-missing") return "read-failed";
  if (kind === "EACCES" || kind === "EPERM" || kind === "EROFS") return "permission-denied";
  return activityLogErrorKindOr(kind, "write-failed");
}
