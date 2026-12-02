import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  githubConnectionEndpoints,
  isGitHubConnectionId,
  isGitHubSecretRef,
  type GitHubStoredConnection,
} from "@oscharko-dev/keiko-connectors";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import { connectorCredentialDirectory } from "../connector-credential-vault.js";
import { assertNoSymlinkedPathSegments, savePrivateJson } from "../private-json.js";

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
const ROW_KEYS = new Set(["view", "secretRef", "accountId", "addressClass"]);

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
    isGitHubSecretRef(connection.secretRef) &&
    positive(connection.accountId) &&
    validView(view, endpoints.deployment)
  );
}

function checkRecords(value: unknown): readonly GitHubStoredConnection[] {
  if (!Array.isArray(value) || value.length > 32 || !value.every(validConnection))
    throw new TypeError("GitHub connection metadata is invalid");
  if (
    new Set(value.map(({ view }) => view.id)).size !== value.length ||
    new Set(value.map(({ secretRef }) => secretRef)).size !== value.length
  )
    throw new TypeError("GitHub connection metadata contains duplicate records");
  return value;
}

function readStore(path: string): readonly GitHubStoredConnection[] {
  assertNoSymlinkedPathSegments(path);
  if (!existsSync(path)) return [];
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new TypeError("GitHub connection metadata cannot be read");
  }
  const store = record(value);
  if (store?.version !== 1 || Object.keys(store).length !== 2)
    throw new TypeError("GitHub connection metadata has an unsupported version");
  return checkRecords(store.connections);
}

export function createGitHubConnectionMetadataStore(configPath: string): {
  readonly list: () => readonly GitHubStoredConnection[];
  readonly write: (records: readonly GitHubStoredConnection[]) => void;
} {
  const path = resolve(
    connectorCredentialDirectory(configPath),
    "github-connections.metadata.json",
  );
  return {
    list: () => readStore(path),
    write: (records): void => {
      savePrivateJson(path, { version: 1, connections: checkRecords(records) });
    },
  };
}
