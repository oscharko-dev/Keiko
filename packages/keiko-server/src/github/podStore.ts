import { readFileSync, statSync, type BigIntStats } from "node:fs";
import { resolve } from "node:path";
import {
  isGitHubPodId,
  MAX_GITHUB_POD_REPOSITORIES,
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

/** Every stored row, and the ids of those whose removal was started but has not finished. */
interface StoredPods {
  readonly pods: readonly GitHubStoredPod[];
  readonly removing: readonly string[];
}

/** One parse of the file: the Pods a person has, and those whose removal must still be finished. */
export interface LoadedPods {
  readonly active: readonly GitHubStoredPod[];
  readonly removals: readonly GitHubStoredPod[];
}

function validateRemoving(value: unknown, pods: readonly GitHubStoredPod[]): readonly string[] {
  if (value === undefined) return [];
  const ids = new Set(pods.map(({ id }) => id));
  if (
    !Array.isArray(value) ||
    !value.every((id): id is string => typeof id === "string" && ids.has(id)) ||
    new Set(value).size !== value.length
  )
    throw new TypeError("GitHub Pod removal metadata is invalid.");
  return value;
}

function decodePods(content: unknown): LoadedPods {
  const value = podRecord(content);
  const fields = value === undefined ? 0 : Object.keys(value).length;
  if (value?.version !== 1 || fields !== (value.removing === undefined ? 2 : 3))
    throw new TypeError("GitHub Pod metadata has an unsupported version.");
  const pods = validatePods(value.pods);
  const removing = validateRemoving(value.removing, pods);
  if (removing.length === 0) return { active: pods, removals: [] };
  return {
    active: pods.filter(({ id }) => !removing.includes(id)),
    removals: pods.filter(({ id }) => removing.includes(id)),
  };
}

export class GitHubPodStorageError extends Error {
  constructor(
    readonly phase: "read" | "write",
    cause: unknown,
  ) {
    super("GitHub Pod metadata storage failed.", { cause });
    this.name = "GitHubPodStorageUnavailableError";
  }
}

function fileRevision(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function validateFile(path: string, maxBytes: number): BigIntStats | undefined {
  assertNoSymlinkedPathSegments(path);
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat !== undefined && (!stat.isFile() || stat.size > BigInt(maxBytes)))
    throw new TypeError("GitHub Pod metadata file is invalid.");
  return stat;
}

/**
 * One private JSON file of the GitHub Pod store: read through a cache that follows the file's
 * own revision, validated on every read, and replaced as a whole on every write. A file that
 * cannot be read or written is a storage failure of its phase, never an empty store.
 */
export function createGitHubMetadataFile<T>(options: {
  readonly path: string;
  readonly maxBytes: number;
  readonly empty: T;
  /** Validates the file's content; throws for anything it does not fully understand. */
  readonly decode: (content: unknown) => T;
  readonly encode: (value: T) => Record<string, unknown>;
}): { readonly load: () => T; readonly save: (value: T) => void } {
  const { path, maxBytes, empty, decode, encode } = options;
  let cached: { readonly revision: string; readonly value: T } | undefined;
  return {
    load: (): T => {
      try {
        const stat = validateFile(path, maxBytes);
        if (stat === undefined) {
          cached = undefined;
          return empty;
        }
        const revision = fileRevision(stat);
        if (cached?.revision === revision) return cached.value;
        const content = readFileSync(path);
        if (content.byteLength > maxBytes)
          throw new TypeError("GitHub Pod metadata file is invalid.");
        cached = { revision, value: decode(JSON.parse(content.toString("utf8")) as unknown) };
        return cached.value;
      } catch (error) {
        cached = undefined;
        throw new GitHubPodStorageError("read", error);
      }
    },
    save: (value): void => {
      cached = undefined;
      try {
        savePrivateJson(path, encode(value));
      } catch (error) {
        throw new GitHubPodStorageError("write", error);
      }
    },
  };
}

export interface GitHubPodStore {
  /** The Pods a person has. A Pod whose removal was started is no longer one of them. */
  readonly read: () => readonly GitHubStoredPod[];
  /** The Pods whose removal was started and must still be finished. */
  readonly removals: () => readonly GitHubStoredPod[];
  /** One validated parse of the file: what a replacing write must start from. */
  readonly snapshot: () => LoadedPods;
  /**
   * Replaces the file. The caller passes the started removals of the snapshot it changed, so a
   * write never has to guess them and never drops one because a second read failed.
   */
  readonly write: (
    active: readonly GitHubStoredPod[],
    removals?: readonly GitHubStoredPod[],
  ) => void;
  /** Makes the intent to remove a Pod durable before anything outside this file changes. */
  readonly startRemoval: (podId: string) => void;
  readonly finishRemoval: (podId: string) => void;
}

const EMPTY: LoadedPods = { active: [], removals: [] };

function encodePods({ active, removals }: LoadedPods): Record<string, unknown> {
  const stored: StoredPods = {
    pods: validatePods([...active, ...removals]),
    removing: removals.map(({ id }) => id),
  };
  return {
    version: 1,
    pods: stored.pods,
    ...(stored.removing.length === 0 ? {} : { removing: stored.removing }),
  };
}

export function createGitHubPodStore(configPath: string): GitHubPodStore {
  const file = createGitHubMetadataFile<LoadedPods>({
    path: resolve(connectorCredentialDirectory(configPath), "github-pods.metadata.json"),
    maxBytes: MAX_POD_STORE_BYTES,
    empty: EMPTY,
    decode: decodePods,
    encode: encodePods,
  });
  return {
    read: (): readonly GitHubStoredPod[] => file.load().active,
    removals: (): readonly GitHubStoredPod[] => file.load().removals,
    snapshot: (): LoadedPods => file.load(),
    write: (active, removals = []): void => {
      file.save({ active, removals });
    },
    startRemoval: (podId): void => {
      const { active, removals } = file.load();
      const pod = active.find(({ id }) => id === podId);
      if (pod === undefined) return;
      file.save({ active: active.filter(({ id }) => id !== podId), removals: [...removals, pod] });
    },
    finishRemoval: (podId): void => {
      const { active, removals } = file.load();
      file.save({ active, removals: removals.filter(({ id }) => id !== podId) });
    },
  };
}
