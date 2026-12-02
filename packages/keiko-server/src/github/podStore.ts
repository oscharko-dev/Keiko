import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  isGitHubPodId,
  type GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { connectorCredentialDirectory } from "../connector-credential-vault.js";
import { assertNoSymlinkedPathSegments, savePrivateJson } from "../private-json.js";
import {
  gitHubPodDisplayName,
  gitHubTemplateSource,
  hasValidGitHubScope,
  isGitHubPodConnection,
  isGitHubPodOwner,
  isVerifiedGitHubRepository,
  MAX_GITHUB_POD_REPOSITORIES,
  podRecord,
  positivePodInteger,
} from "./podData.js";

export type GitHubStoredPod = Omit<GitHubPodView, "connectionCurrent"> & {
  readonly ownerDigest: string;
};

const POD_FIELDS = new Set([
  "id",
  "ownerDigest",
  "displayName",
  "generation",
  "revision",
  "connection",
  "repositories",
  "defaultRepositoryId",
  "templateSource",
]);

export const MAX_GITHUB_PODS = 128;
const MAX_POD_STORE_BYTES = 5_000_000;

function validPodIdentity(row: Record<string, unknown>): boolean {
  return (
    Object.keys(row).length === POD_FIELDS.size &&
    Object.keys(row).every((key) => POD_FIELDS.has(key)) &&
    isGitHubPodId(row.id) &&
    isGitHubPodOwner(row.ownerDigest) &&
    typeof row.displayName === "string" &&
    gitHubPodDisplayName(row.displayName) === row.displayName &&
    positivePodInteger(row.revision) &&
    positivePodInteger(row.generation) &&
    row.generation <= row.revision
  );
}

function isStoredPod(value: unknown): value is GitHubStoredPod {
  const row = podRecord(value);
  if (row === undefined || !validPodIdentity(row)) return false;
  const { repositories, connection, defaultRepositoryId } = row;
  const template = gitHubTemplateSource(row.templateSource);
  return (
    Array.isArray(repositories) &&
    repositories.length <= MAX_GITHUB_POD_REPOSITORIES &&
    repositories.every(isVerifiedGitHubRepository) &&
    isGitHubPodConnection(connection) &&
    positivePodInteger(defaultRepositoryId) &&
    template !== undefined &&
    hasValidGitHubScope(repositories, defaultRepositoryId, template)
  );
}

function validatePods(value: unknown): readonly GitHubStoredPod[] {
  if (!Array.isArray(value) || value.length > MAX_GITHUB_PODS || !value.every(isStoredPod))
    throw new TypeError("GitHub Pod metadata is invalid.");
  if (new Set(value.map(({ id }) => id)).size !== value.length)
    throw new TypeError("GitHub Pod metadata contains duplicate records.");
  return value;
}

function readPods(path: string): readonly GitHubStoredPod[] {
  assertNoSymlinkedPathSegments(path);
  if (!existsSync(path)) return [];
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > MAX_POD_STORE_BYTES)
    throw new TypeError("GitHub Pod metadata file is invalid.");
  const value = podRecord(JSON.parse(readFileSync(path, "utf8")) as unknown);
  if (value?.version !== 1 || Object.keys(value).length !== 2)
    throw new TypeError("GitHub Pod metadata has an unsupported version.");
  return validatePods(value.pods);
}

export interface GitHubPodStore {
  readonly read: () => readonly GitHubStoredPod[];
  readonly write: (pods: readonly GitHubStoredPod[]) => void;
}

export function createGitHubPodStore(configPath: string): GitHubPodStore {
  const path = resolve(connectorCredentialDirectory(configPath), "github-pods.metadata.json");
  return {
    read: () => readPods(path),
    write: (pods): void => {
      savePrivateJson(path, { version: 1, pods: validatePods(pods) });
    },
  };
}
