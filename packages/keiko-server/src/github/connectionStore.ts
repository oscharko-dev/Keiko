import { resolve } from "node:path";
import { errorKindOf } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogErrorKindOr,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  GITHUB_CONNECTION_LIMIT,
  GitHubConnectionStorageError,
  githubConnectionEndpoints,
  isGitHubConnectionId,
  isGitHubSecretRef,
  type GitHubStoredConnection,
} from "@oscharko-dev/keiko-connectors";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import { connectorCredentialDirectory } from "../connector-credential-vault.js";
import { createKeyedConnectorMetadataFile } from "../connector-credential-metadata.js";
import { assertNoSymlinkedPathSegments } from "../private-json.js";

const VIEW_KEYS = new Set([
  "id",
  "generation",
  "baseUrl",
  "deployment",
  "accountLogin",
  "permissions",
  "verifiedAt",
  "expiresAt",
  "serverVersion",
]);
const ROW_KEYS = new Set(["view", "secretRef", "accountId", "addressClass", "staged"]);

class InvalidGitHubConnectionMetadata extends Error {}

function storageErrorKind(error: unknown, phase: "read" | "write"): ActivityLogErrorKind {
  if (error instanceof InvalidGitHubConnectionMetadata || error instanceof SyntaxError)
    return "validation-failed";
  const kind = errorKindOf(error);
  if (kind === "EACCES" || kind === "EPERM" || kind === "EROFS") return "permission-denied";
  return activityLogErrorKindOr(kind, phase === "read" ? "read-failed" : "write-failed");
}

export function withGitHubConnectionStorage<T>(phase: "read" | "write", work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new GitHubConnectionStorageError(phase, storageErrorKind(error, phase), error);
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function positive(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function readPermissions(value: unknown): boolean {
  const permissions = record(value);
  if (permissions?.state === "not-yet-verified") return Object.keys(permissions).length === 1;
  return (
    permissions?.state === "classic-scopes-observed" &&
    Object.keys(permissions).length === 2 &&
    Array.isArray(permissions.scopes) &&
    permissions.scopes.length <= 60 &&
    permissions.scopes.every(
      (scope: unknown) => typeof scope === "string" && /^[a-z_:]{1,40}$/u.test(scope),
    )
  );
}

function validVerification(view: Record<string, unknown>): boolean {
  const { accountLogin, expiresAt, serverVersion } = view;
  return (
    typeof accountLogin === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/u.test(accountLogin) &&
    redactCredentialShapes(accountLogin) === accountLogin &&
    (expiresAt === undefined ||
      (typeof expiresAt === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/u.test(expiresAt))) &&
    (serverVersion === undefined ||
      (typeof serverVersion === "string" && /^\d{1,2}\.\d{1,3}\.\d{1,4}$/u.test(serverVersion)))
  );
}

function validView(view: Record<string, unknown>, deployment: unknown): boolean {
  return (
    Object.keys(view).every((key) => VIEW_KEYS.has(key)) &&
    isGitHubConnectionId(view.id) &&
    positive(view.generation) &&
    view.deployment === deployment &&
    positive(view.verifiedAt) &&
    readPermissions(view.permissions) &&
    validVerification(view)
  );
}

function validAddressClass(address: unknown, deployment: string): boolean {
  return address === "public" || (address === "private" && deployment === "enterprise-server");
}

function validConnection(value: unknown): value is GitHubStoredConnection {
  const connection = record(value);
  if (connection === undefined || !Object.keys(connection).every((key) => ROW_KEYS.has(key)))
    return false;
  const view = record(connection.view);
  const endpoints = githubConnectionEndpoints(view?.baseUrl);
  if (view === undefined || endpoints === undefined || endpoints.webUrl !== view.baseUrl)
    return false;
  return (
    validAddressClass(connection.addressClass, endpoints.deployment) &&
    validCustody(connection) &&
    validView(view, endpoints.deployment)
  );
}

/** The token reference, its account, and whether it is a replacement's staged token. */
function validCustody(connection: Record<string, unknown>): boolean {
  return (
    isGitHubSecretRef(connection.secretRef) &&
    positive(connection.accountId) &&
    (connection.staged === undefined || connection.staged === true)
  );
}

// The custody keeps at most its limit of connections, and one more while a token replacement
// holds its new token beside the one it replaces: that one is staged.
function withinLimit(connections: readonly GitHubStoredConnection[]): boolean {
  const staged = connections.filter(({ staged }) => staged === true).length;
  return staged <= 1 && connections.length - staged <= GITHUB_CONNECTION_LIMIT;
}

function checkRecords(value: unknown): readonly GitHubStoredConnection[] {
  if (
    !Array.isArray(value) ||
    value.length > GITHUB_CONNECTION_LIMIT + 1 ||
    !value.every(validConnection) ||
    !withinLimit(value)
  )
    throw new InvalidGitHubConnectionMetadata("GitHub connection metadata is invalid");
  if (
    new Set(value.map(({ view }) => view.id)).size !== value.length ||
    new Set(value.map(({ secretRef }) => secretRef)).size !== value.length
  )
    throw new InvalidGitHubConnectionMetadata(
      "GitHub connection metadata contains duplicate records",
    );
  return value;
}

interface GitHubConnectionFile {
  readonly version: 1;
  readonly connections: readonly GitHubStoredConnection[];
}

function validateFile(value: unknown): GitHubConnectionFile {
  const store = record(value);
  if (store?.version !== 1 || Object.keys(store).length !== 2)
    throw new InvalidGitHubConnectionMetadata(
      "GitHub connection metadata has an unsupported version",
    );
  return { version: 1, connections: checkRecords(store.connections) };
}

export function createGitHubConnectionMetadataStore(configPath: string): {
  readonly list: () => readonly GitHubStoredConnection[];
  readonly snapshot: () => readonly GitHubStoredConnection[] | undefined;
  readonly readSecretReferences: () => readonly string[] | undefined;
  readonly write: (records: readonly GitHubStoredConnection[]) => void;
} {
  const path = resolve(
    connectorCredentialDirectory(configPath),
    "github-connections.metadata.json",
  );
  const file = createKeyedConnectorMetadataFile<GitHubConnectionFile, GitHubStoredConnection>({
    path,
    empty: () => ({ version: 1, connections: [] }),
    validate: validateFile,
    entries: ({ connections }) => connections.map((row) => [row.view.id, row]),
    secretReference: ({ secretRef }) => secretRef,
    beforeRead: () => {
      assertNoSymlinkedPathSegments(path);
    },
    storage: withGitHubConnectionStorage,
  });
  return {
    list: () => file.read().connections,
    snapshot: () => file.snapshot()?.connections,
    readSecretReferences: file.readSecretReferences,
    write: (connections): void => {
      file.write({ version: 1, connections });
    },
  };
}
