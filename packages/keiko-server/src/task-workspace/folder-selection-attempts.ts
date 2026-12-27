import { randomBytes } from "node:crypto";
import type { FolderWorkspaceSelectionIntent } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import type { CodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";

const ATTEMPT_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const ATTEMPT_TTL_MS = 120_000;
const MAX_ATTEMPTS = 256;

/** The channel is the paired installation authority. A replacement channel owns a new registry. */
export interface FolderSelectionScope {
  readonly installation: CodingAppSessionChannel;
  readonly sessionId: string;
  readonly slot: number;
}

type FolderSelectionAttempt =
  | {
      readonly kind: "issued";
      readonly slot: number;
      readonly sessionId: string;
      readonly expiresAt: number;
      readonly intentDigest: string;
    }
  | { readonly kind: "claimed"; readonly slot: number; retired: boolean }
  | { readonly kind: "settled"; readonly slot: number; readonly expiresAt: number };

type Registry = Map<string, FolderSelectionAttempt>;
const installations = new WeakMap<CodingAppSessionChannel, Registry>();

function intentDigest(intent: FolderWorkspaceSelectionIntent): string {
  const { root, requestedBy, placeChosen } = intent;
  return sha256Hex(JSON.stringify([root, requestedBy, placeChosen === true]));
}

function installationAttempts(installation: CodingAppSessionChannel): Registry {
  const existing = installations.get(installation);
  if (existing !== undefined) return existing;
  const attempts = new Map<string, FolderSelectionAttempt>();
  installations.set(installation, attempts);
  return attempts;
}

function discardExpired(attempts: Registry, now: number): void {
  for (const [digest, attempt] of attempts) {
    // A claimant can still affect the slot. Its record outlives token issuance expiry.
    if (attempt.kind !== "claimed" && attempt.expiresAt <= now) attempts.delete(digest);
  }
}

function settle(attempts: Registry, digest: string, slot: number): void {
  attempts.set(digest, { kind: "settled", slot, expiresAt: performance.now() + ATTEMPT_TTL_MS });
}

export function issueFolderSelectionAttempt(
  scope: FolderSelectionScope,
  intent: FolderWorkspaceSelectionIntent,
): string | undefined {
  const attempts = installationAttempts(scope.installation);
  const now = performance.now();
  discardExpired(attempts, now);
  if (attempts.size >= MAX_ATTEMPTS) return undefined;
  const token = randomBytes(32).toString("base64url");
  attempts.set(sha256Hex(token), {
    kind: "issued",
    slot: scope.slot,
    sessionId: scope.sessionId,
    expiresAt: now + ATTEMPT_TTL_MS,
    intentDigest: intentDigest(intent),
  });
  return token;
}

interface OwnedAttempt {
  readonly attempts: Registry;
  readonly digest: string;
  readonly attempt: FolderSelectionAttempt;
}

function findAttempt(scope: FolderSelectionScope, token: unknown): OwnedAttempt | undefined {
  if (typeof token !== "string" || !ATTEMPT_TOKEN.test(token)) return undefined;
  const attempts = installations.get(scope.installation);
  if (attempts === undefined) return undefined;
  discardExpired(attempts, performance.now());
  const digest = sha256Hex(token);
  const attempt = attempts.get(digest);
  if (attempt?.slot !== scope.slot) return undefined;
  return { attempts, digest, attempt };
}

interface FolderSelectionClaim {
  readonly isCurrent: () => boolean;
  readonly finish: () => void;
}

export function claimFolderSelectionAttempt(
  scope: FolderSelectionScope,
  token: unknown,
  intent: FolderWorkspaceSelectionIntent,
): FolderSelectionClaim | undefined {
  const owned = findAttempt(scope, token);
  if (owned?.attempt.kind !== "issued") return undefined;
  const { attempts, digest, attempt } = owned;
  if (attempt.sessionId !== scope.sessionId || attempt.intentDigest !== intentDigest(intent))
    return undefined;
  const active: Extract<FolderSelectionAttempt, { kind: "claimed" }> = {
    kind: "claimed",
    slot: attempt.slot,
    retired: false,
  };
  attempts.set(digest, active);
  const holdsClaim = (): boolean => attempts.get(digest) === active;
  return {
    isCurrent: () => holdsClaim() && !active.retired,
    finish: (): void => {
      if (holdsClaim()) settle(attempts, digest, scope.slot);
    },
  };
}

/** Close the exact attempt without reading the pointer. A claimed request still has to drain. */
export function reconcileFolderSelectionAttempt(
  scope: FolderSelectionScope,
  token: unknown,
): "settled" | "pending" | "unavailable" {
  const owned = findAttempt(scope, token);
  if (owned === undefined) return "unavailable";
  const { attempts, digest, attempt } = owned;
  if (attempt.kind === "claimed") {
    attempt.retired = true;
    return "pending";
  }
  if (attempt.kind === "issued") settle(attempts, digest, scope.slot);
  return "settled";
}
