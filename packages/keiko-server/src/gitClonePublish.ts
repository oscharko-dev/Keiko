// Publishing a finished clone: the private staging folder takes its place at the destination with
// one rename. On Windows a scanner or indexer holding a handle in a freshly written folder answers
// EPERM/EACCES/EBUSY for a moment, so those codes are retried with a short, growing backoff. A
// destination counts as taken only when something is really there (lstat succeeds); a rename that
// still fails leaves the staged clone in place for the caller to keep and name.

import { lstat, rename } from "node:fs/promises";
import { parse } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Codes a transient handle on the staged folder produces; they are retried, never final. */
const RETRYABLE_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

export const PUBLISH_MAX_ATTEMPTS = 6;
const PUBLISH_BASE_DELAY_MS = 50;

export type PublishFailureReason = "busy" | "other";

export type PublishResult =
  | { readonly kind: "published"; readonly attempts: number }
  | { readonly kind: "destination-taken"; readonly attempts: number }
  | {
      readonly kind: "failed";
      readonly reason: PublishFailureReason;
      readonly attempts: number;
      readonly error: unknown;
    };

export interface PublishPorts {
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly lstat: (target: string) => Promise<unknown>;
  readonly sleep: (ms: number) => Promise<void>;
}

const DEFAULT_PORTS: PublishPorts = {
  rename,
  lstat,
  sleep: (ms) => delay(ms),
};

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

// The answers of lstat that mean nothing is at the destination. Any other refusal is not proof of a
// free destination: it is rethrown to the clone's own failure path, which records it.
const ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);

/** Whether an lstat refusal says nothing is at the path (and only that). */
export function nothingIsAt(error: unknown): boolean {
  return ABSENT_CODES.has(errorCode(error) ?? "");
}

async function somethingIsAt(ports: PublishPorts, destination: string): Promise<boolean> {
  try {
    await ports.lstat(destination);
    return true;
  } catch (error) {
    if (nothingIsAt(error)) return false;
    throw error;
  }
}

export async function publishStagedClone(
  staging: string,
  destination: string,
  ports: PublishPorts = DEFAULT_PORTS,
): Promise<PublishResult> {
  for (let attempts = 1; ; attempts += 1) {
    // A refused move is carried, unchanged, in the result: `publishClone` records it with the
    // clone's correlation id and keeps the staged clone.
    const moved = await ports.rename(staging, destination).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (moved.ok) return { kind: "published", attempts };
    if (await somethingIsAt(ports, destination)) return { kind: "destination-taken", attempts };
    const code = errorCode(moved.error);
    const retryable = code !== undefined && RETRYABLE_CODES.has(code);
    if (!retryable || attempts >= PUBLISH_MAX_ATTEMPTS)
      return { kind: "failed", reason: retryable ? "busy" : "other", attempts, error: moved.error };
    await ports.sleep(PUBLISH_BASE_DELAY_MS * 2 ** (attempts - 1));
  }
}

/**
 * The destination without trailing separators, so `app/` is the same name as `app` for every
 * existence and link check (a trailing slash makes the OS follow a link instead of naming it). A
 * filesystem root keeps its separator.
 */
export function withoutTrailingSeparators(candidate: string): string {
  const root = parse(candidate).root;
  let end = candidate.length;
  while (end > root.length && /[\\/]/u.test(candidate.charAt(end - 1))) end -= 1;
  return candidate.slice(0, end);
}
