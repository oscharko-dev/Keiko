import { resolve } from "node:path";
import { isGitHubConnectionId } from "@oscharko-dev/keiko-connectors";
import {
  GITHUB_CONNECTION_FAILURE_REASONS,
  MAX_GITHUB_POD_REPOSITORIES,
  GITHUB_REPOSITORY_PERMISSIONS,
  isGitHubPodId,
  type GitHubConnectionFailure,
  type GitHubConnectionIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { connectorCredentialDirectory } from "../connector-credential-vault.js";
import { isGitHubPodOwner, podRecord, positivePodInteger } from "./podData.js";
import { createGitHubMetadataFile, MAX_GITHUB_PODS } from "./podStore.js";

/** What became of one Pod a rotation admitted. */
export type GitHubRotationPodOutcome = "pending" | "moved" | "kept";

export interface GitHubRotationPod {
  readonly id: string;
  /** The revision the Pod had when the rotation admitted it. */
  readonly revision: number;
  readonly outcome: GitHubRotationPodOutcome;
}

/**
 * The durable record of one token replacement. It names the exact two connections with the
 * generation the rotation owns, the Pods it admitted when it started, and what became of each.
 * `running` is written before the new token is stored. `paused` stopped before every Pod was
 * decided and can go on. `finished` is terminal: a repeat is answered from it and changes nothing.
 */
export interface GitHubRotationRecord {
  readonly key: string;
  readonly ownerDigest: string;
  readonly source: GitHubConnectionIdentity;
  readonly candidate: GitHubConnectionIdentity;
  readonly state: "running" | "paused" | "finished";
  /** The store was full when the rotation started: every admitted Pod moves, or none does. */
  readonly atomic: boolean;
  readonly pods: readonly GitHubRotationPod[];
  /** Why the rotation paused, or why the first Pod that stayed did. */
  readonly refusal?: GitHubConnectionFailure;
  /**
   * The process that runs it, only while it is `running`. Another runtime on the same state
   * settles a running rotation only once that process is gone; one without a process is settled.
   */
  readonly owner?: GitHubRotationOwner;
  /**
   * The repositories a rotation of a full store proved so far, in the batches GitHub proved them
   * in, each with its own time. It moves every Pod or none, so it keeps them across a pause and
   * goes on after the last step it proved, while each batch is recent enough to stand for what
   * GitHub answers now.
   */
  readonly proven?: readonly GitHubRotationProofs[];
  /**
   * A full store's rotation asked GitHub again for proofs that had grown too old. It does that
   * once: when proofs grow too old a second time, it cannot move its Pods inside the time a proof
   * stands for, and every Pod stays on its working token.
   */
  readonly renewed?: true;
}

export interface GitHubRotationProofs {
  /** When GitHub was asked for this batch, in milliseconds since the epoch. */
  readonly at: number;
  readonly ids: readonly number[];
}

export interface GitHubRotationOwner {
  readonly pid: number;
}

export interface GitHubRotationStore {
  readonly list: () => readonly GitHubRotationRecord[];
  /** Replaces every record; the caller holds the Pod write lease. */
  readonly write: (records: readonly GitHubRotationRecord[]) => void;
}

export const MAX_GITHUB_ROTATION_RECORDS = 64;
const MAX_ROTATION_STORE_BYTES = 2_000_000;
const KEY = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const STATES: ReadonlySet<unknown> = new Set(["running", "paused", "finished"]);
const OUTCOMES: ReadonlySet<unknown> = new Set(["pending", "moved", "kept"]);
const REASONS: ReadonlySet<unknown> = new Set(GITHUB_CONNECTION_FAILURE_REASONS);
const PERMISSIONS: ReadonlySet<unknown> = new Set(GITHUB_REPOSITORY_PERMISSIONS);
const RECORD_FIELDS = new Set([
  "key",
  "ownerDigest",
  "source",
  "candidate",
  "state",
  "atomic",
  "pods",
  "refusal",
  "owner",
  "proven",
  "renewed",
]);

/** A key names one attempt; it has the shape of a random UUID. */
export function isGitHubTokenRotationKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

function hasOnly(row: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
  return Object.keys(row).every((field) => fields.has(field));
}

function isIdentity(value: unknown): value is GitHubConnectionIdentity {
  const row = podRecord(value);
  return (
    row !== undefined &&
    Object.keys(row).length === 2 &&
    isGitHubConnectionId(row.id) &&
    positivePodInteger(row.generation)
  );
}

function isRotationPod(value: unknown): value is GitHubRotationPod {
  const row = podRecord(value);
  return (
    row !== undefined &&
    Object.keys(row).length === 3 &&
    isGitHubPodId(row.id) &&
    positivePodInteger(row.revision) &&
    OUTCOMES.has(row.outcome)
  );
}

const optionalCount = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

// A stored refusal carries only what a refusal may carry: a closed reason and the bounded facts
// GitHub reported with it.
function isRefusal(value: unknown): value is GitHubConnectionFailure {
  const row = podRecord(value);
  if (row?.status !== "failed" || !REASONS.has(row.reason)) return false;
  const facts = new Set(["status", "reason", "permissions", "resetAt", "retryAfterSeconds"]);
  const permissions: unknown = row.permissions;
  return (
    hasOnly(row, facts) &&
    optionalCount(row.resetAt) &&
    optionalCount(row.retryAfterSeconds) &&
    (permissions === undefined ||
      (Array.isArray(permissions) && permissions.every((entry) => PERMISSIONS.has(entry))))
  );
}

function hasValidPods(pods: unknown): pods is readonly GitHubRotationPod[] {
  return (
    Array.isArray(pods) &&
    pods.length <= MAX_GITHUB_PODS &&
    pods.every(isRotationPod) &&
    new Set(pods.map(({ id }) => id)).size === pods.length
  );
}

/** Whose rotation it is and which exact two connections it owns. */
function hasValidOwnership(row: Record<string, unknown>): boolean {
  return (
    isGitHubTokenRotationKey(row.key) &&
    isGitHubPodOwner(row.ownerDigest) &&
    isIdentity(row.source) &&
    isIdentity(row.candidate)
  );
}

function isOwner(value: unknown): value is GitHubRotationOwner {
  const row = podRecord(value);
  return row !== undefined && Object.keys(row).length === 1 && positivePodInteger(row.pid);
}

/** A known state; only a running record names the process that runs it. */
function hasValidState(row: Record<string, unknown>): boolean {
  if (!STATES.has(row.state)) return false;
  if (row.owner === undefined) return true;
  return row.state === "running" && isOwner(row.owner);
}

const PROOF_FIELDS = new Set(["at", "ids"]);
/** The most repositories the Pods a rotation can admit can name. */
const MAX_PROVEN_REPOSITORIES = MAX_GITHUB_PODS * MAX_GITHUB_POD_REPOSITORIES;

function isProofBatch(value: unknown): value is GitHubRotationProofs {
  const row = podRecord(value);
  if (row === undefined || !hasOnly(row, PROOF_FIELDS) || !positivePodInteger(row.at)) return false;
  const { ids } = row;
  return Array.isArray(ids) && ids.length > 0 && ids.every(positivePodInteger);
}

/** Batches with a time each and repository ids that are distinct across them, within the bound. */
function isProven(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > MAX_PROVEN_REPOSITORIES) return false;
  if (!value.every(isProofBatch)) return false;
  const ids = value.flatMap((batch) => batch.ids);
  return ids.length <= MAX_PROVEN_REPOSITORIES && new Set(ids).size === ids.length;
}

/** What a full store's rotation proved and whether it asked again for proofs that grew old. */
function hasValidProgress(row: Record<string, unknown>): boolean {
  return isProven(row.proven) && (row.renewed === undefined || row.renewed === true);
}

function isRotationRecord(value: unknown): value is GitHubRotationRecord {
  const row = podRecord(value);
  if (row === undefined || !hasOnly(row, RECORD_FIELDS)) return false;
  return (
    hasValidOwnership(row) &&
    hasValidState(row) &&
    typeof row.atomic === "boolean" &&
    hasValidPods(row.pods) &&
    hasValidProgress(row) &&
    (row.refusal === undefined || isRefusal(row.refusal))
  );
}

function validateRecords(value: unknown): readonly GitHubRotationRecord[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_GITHUB_ROTATION_RECORDS ||
    !value.every(isRotationRecord)
  )
    throw new TypeError("GitHub token rotation metadata is invalid.");
  if (new Set(value.map(({ key }) => key)).size !== value.length)
    throw new TypeError("GitHub token rotation metadata contains duplicate records.");
  return value;
}

function decodeRecords(content: unknown): readonly GitHubRotationRecord[] {
  const value = podRecord(content);
  if (value?.version !== 1 || Object.keys(value).length !== 2)
    throw new TypeError("GitHub token rotation metadata has an unsupported version.");
  return validateRecords(value.rotations);
}

export function createGitHubRotationStore(configPath: string): GitHubRotationStore {
  const file = createGitHubMetadataFile<readonly GitHubRotationRecord[]>({
    path: resolve(connectorCredentialDirectory(configPath), "github-token-rotations.metadata.json"),
    maxBytes: MAX_ROTATION_STORE_BYTES,
    empty: [],
    decode: decodeRecords,
    encode: (records) => ({ version: 1, rotations: validateRecords(records) }),
  });
  return { list: file.load, write: file.save };
}
