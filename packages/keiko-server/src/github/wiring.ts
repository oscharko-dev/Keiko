import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  requestGatewayGitHubRead,
  verifyGatewayGitHubConnection,
  type GitHubGatewayHttpOptions,
} from "@oscharko-dev/keiko-connector-runtime";
import {
  ConnectorCredentialMetadataMissingError,
  GitHubConnectionStorageError,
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
  connectorCredentialDirectory,
  openConnectorCredentialVault,
  type OpenConnectorCredentialVaultOptions,
} from "../connector-credential-vault.js";
import {
  createGitHubConnectionMetadataStore,
  withGitHubConnectionStorage,
} from "./connectionStore.js";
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
      const missing = error instanceof ConnectorCredentialMetadataMissingError;
      recordGitHubConnectionActivity(
        options.activityLog,
        correlationId,
        "cleanup",
        "refused",
        missing ? "metadata-missing" : "storage-unavailable",
        missing
          ? "read-failed"
          : error instanceof GitHubConnectionStorageError
            ? error.kind
            : "internal",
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
