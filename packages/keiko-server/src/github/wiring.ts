import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { errorKindOf, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  requestGatewayGitHubRead,
  verifyGatewayGitHubConnection,
  type GitHubGatewayHttpOptions,
} from "@oscharko-dev/keiko-connector-runtime";
import {
  createGitHubConnectionCustody,
  githubConnectionEndpoints,
  type GitHubConnectionCustody,
  type GitHubConnectionExecution,
  type GitHubStoredConnection,
} from "@oscharko-dev/keiko-connectors";
import type {
  GitHubHttpReadResult,
  GitHubOperationRequest,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import {
  activityLogErrorKindOr,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  connectorCredentialDirectory,
  openConnectorCredentialVault,
  type OpenConnectorCredentialVaultOptions,
} from "../connector-credential-vault.js";
import { createGitHubConnectionMetadataStore } from "./connectionStore.js";
import { recordGitHubConnectionActivity } from "./connectionActivity.js";

type Identity = Pick<GitHubStoredConnection["view"], "id" | "generation">;
interface ReadContext {
  readonly correlationId: string;
  readonly signal: AbortSignal;
  readonly current: () => boolean;
}

export interface GitHubConnectionRuntime {
  readonly withPodWriteLease: <T>(operation: () => T) => T;
  readonly custody: GitHubConnectionCustody;
  readonly activityLog: ServerLogSink;
  readonly read: (identity: Identity) => GitHubStoredConnection | undefined;
  readonly request: (
    identity: Identity,
    operation: GitHubOperationRequest,
    context: ReadContext,
  ) => Promise<GitHubHttpReadResult>;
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
    get: (reference) => vault().get(reference),
    list: () => vault().list(),
    set: (reference, secret): void => {
      vault().set(reference, secret);
    },
    delete: (reference): void => {
      vault().delete(reference);
    },
    acquireLease: (reference, scope) => vault().acquireLease?.(reference, scope),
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

function cleanupErrorKind(error: unknown): ActivityLogErrorKind {
  const kind = errorKindOf(error);
  if (kind === "EACCES" || kind === "EPERM" || kind === "EROFS") return "permission-denied";
  return activityLogErrorKindOr(kind, "write-failed");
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

export function createGitHubConnectionRuntime(
  options: GitHubRuntimeOptions,
): GitHubConnectionRuntime {
  const { custody, execution } = createGitHubConnectionCustody({
    metadata: createGitHubConnectionMetadataStore(options.configPath),
    vault: lazyVault(options),
    hasExistingVault: () =>
      existsSync(
        resolve(connectorCredentialDirectory(options.configPath), GITHUB_VAULT_DOMAIN.storeFile),
      ),
    verify: (baseUrl, resolveToken, expectedAddressClass, signal, correlationId) =>
      verifyGatewayGitHubConnection({
        ...gatewayOptions(options, resolveToken, signal, correlationId),
        baseUrl,
        expectedAddressClass,
      }),
    recordCleanupFailure: (correlationId, error) => {
      recordGitHubConnectionActivity(
        options.activityLog,
        correlationId,
        "cleanup",
        "refused",
        "storage-unavailable",
        cleanupErrorKind(error),
      );
    },
  });
  return {
    custody,
    activityLog: options.activityLog,
    read: execution.read,
    withPodWriteLease: execution.withCustodyLease,
    request: createConnectionRequest(options, execution),
  };
}
