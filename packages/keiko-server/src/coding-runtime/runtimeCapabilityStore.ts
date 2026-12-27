import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  CodingWorkbenchRuntimeAdapterKind,
  ModelReasoningEffort,
} from "@oscharko-dev/keiko-contracts";
import { MODEL_REASONING_EFFORTS } from "@oscharko-dev/keiko-contracts/runtime/gateway";

export type RuntimeCapabilityAudience = "model-gateway" | "tool-facade";

export interface RuntimeCapabilityBinding {
  readonly runId: string;
  readonly workspaceRootDigest: string;
  readonly envelopeDigest: string;
  readonly adapterKind: CodingWorkbenchRuntimeAdapterKind;
  readonly modelProfileId?: string | undefined;
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
  readonly audience: RuntimeCapabilityAudience;
  readonly expiresAtMs: number;
}

export interface RuntimeCapabilityResolutionInput extends RuntimeCapabilityBinding {
  readonly capability: string;
  readonly nowMs: number;
}

export type RuntimeCapabilityIssue =
  | { readonly ok: true; readonly capability: string }
  | { readonly ok: false; readonly reason: "revoked" | "invalid" };

export type RuntimeCapabilityResolution =
  // `issuedAtMs` is when the run was admitted: a sidecar call judges the model's tool-calling proof
  // as of that instant, so a proof that ages out mid-run does not strand the run (F73).
  | { readonly ok: true; readonly binding: RuntimeCapabilityBinding; readonly issuedAtMs: number }
  | { readonly ok: false; readonly reason: "invalid" | "expired" | "revoked" };

export interface RuntimeCapabilityStore {
  /** Replaces the lifetime of a run\'s live capabilities, after a pause began or ended. */
  readonly renewRun: (runId: string, expiresAtMs: number) => void;
  issue(binding: RuntimeCapabilityBinding): RuntimeCapabilityIssue;
  authenticate(capability: string, nowMs: number): RuntimeCapabilityResolution;
  resolve(input: RuntimeCapabilityResolutionInput): RuntimeCapabilityResolution;
  revokeRun(runId: string): void;
}

export interface RuntimeCapabilityDirectory extends RuntimeCapabilityStore {
  /** Retire an admitted run's revoked credentials after its final reap. */
  forgetRun(runId: string): void;
}

export interface RuntimeCapabilityStoreOptions {
  readonly maxRecords?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly newCapability?: (() => string) | undefined;
}

interface StoredCapability {
  readonly capabilityHash: string;
  readonly binding: RuntimeCapabilityBinding;
  readonly issuedAtMs: number;
}

const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{32,256}$/u;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
const CAPABILITY_AUDIENCES: ReadonlySet<string> = new Set(["model-gateway", "tool-facade"]);
// Runtime capabilities cross a trust boundary; derive validation from the canonical wire values.
const REASONING_EFFORTS: ReadonlySet<string> = new Set(MODEL_REASONING_EFFORTS);
const DEFAULT_MAX_RECORDS = 64;

/**
 * Holds only capability hashes. Delegation budgets, replay, and live-fact decisions remain in the
 * editor authority registry; this store only authenticates the private runtime-to-server capability.
 */
export function createInMemoryRuntimeCapabilityStore(
  options: RuntimeCapabilityStoreOptions = {},
): RuntimeCapabilityDirectory {
  return new InMemoryRuntimeCapabilityStore(options);
}

class InMemoryRuntimeCapabilityStore implements RuntimeCapabilityDirectory {
  private readonly maxRecords: number;
  private readonly nowMs: () => number;
  private readonly newCapability: () => string;
  private readonly records = new Map<string, StoredCapability>();
  private readonly revokedRuns = new Map<string, number>();

  public constructor(options: RuntimeCapabilityStoreOptions) {
    this.maxRecords = options.maxRecords ?? DEFAULT_MAX_RECORDS;
    this.nowMs = options.nowMs ?? Date.now;
    this.newCapability = options.newCapability ?? defaultCapability;
  }

  public issue(binding: RuntimeCapabilityBinding): RuntimeCapabilityIssue {
    if (!validBinding(binding)) return { ok: false, reason: "invalid" };
    pruneExpired(this.records, this.revokedRuns, this.nowMs());
    if (this.revokedRuns.has(binding.runId)) return { ok: false, reason: "revoked" };
    if (this.records.size >= this.maxRecords) return { ok: false, reason: "invalid" };
    const capability = this.newCapability();
    if (!CAPABILITY_PATTERN.test(capability)) return { ok: false, reason: "invalid" };
    const hash = capabilityHash(capability);
    if (this.records.has(hash)) return { ok: false, reason: "invalid" };
    this.records.set(hash, { capabilityHash: hash, binding, issuedAtMs: this.nowMs() });
    return { ok: true, capability };
  }

  public authenticate(capability: string, resolutionNowMs: number): RuntimeCapabilityResolution {
    if (!CAPABILITY_PATTERN.test(capability) || !Number.isSafeInteger(resolutionNowMs)) {
      return { ok: false, reason: "invalid" };
    }
    const hash = capabilityHash(capability);
    pruneExpired(this.records, this.revokedRuns, resolutionNowMs, hash);
    const record = this.records.get(hash);
    if (record === undefined || !constantTimeEqual(record.capabilityHash, hash)) {
      return { ok: false, reason: "invalid" };
    }
    if (this.revokedRuns.has(record.binding.runId)) return { ok: false, reason: "revoked" };
    if (record.binding.expiresAtMs <= resolutionNowMs) {
      this.records.delete(hash);
      return { ok: false, reason: "expired" };
    }
    return { ok: true, binding: record.binding, issuedAtMs: record.issuedAtMs };
  }

  public resolve(input: RuntimeCapabilityResolutionInput): RuntimeCapabilityResolution {
    if (!validResolutionInput(input)) return { ok: false, reason: "invalid" };
    const authenticated = this.authenticate(input.capability, input.nowMs);
    if (!authenticated.ok) return authenticated;
    return bindingsEqual(authenticated.binding, input)
      ? authenticated
      : { ok: false, reason: "invalid" };
  }

  public renewRun(runId: string, expiresAtMs: number): void {
    if (this.revokedRuns.has(runId) || !Number.isSafeInteger(expiresAtMs)) return;
    for (const [hash, record] of this.records) {
      if (record.binding.runId !== runId) continue;
      const binding = Object.freeze({ ...record.binding, expiresAtMs });
      this.records.set(hash, { ...record, binding });
    }
  }

  public revokeRun(runId: string): void {
    if (runId.length === 0) return;
    const expiry = [...this.records.values()]
      .filter((record) => record.binding.runId === runId)
      .reduce((latest, record) => Math.max(latest, record.binding.expiresAtMs), 0);
    if (expiry > this.nowMs()) this.revokedRuns.set(runId, expiry);
  }

  public forgetRun(runId: string): void {
    for (const [hash, record] of this.records) {
      if (record.binding.runId === runId) this.records.delete(hash);
    }
    this.revokedRuns.delete(runId);
  }
}

/** Limit an individual supervisor's credential lookup and revocation to that supervisor's run. */
export function capabilitiesForRun(
  directory: RuntimeCapabilityStore,
  runId: string,
): RuntimeCapabilityStore {
  return {
    issue: (binding) =>
      binding.runId === runId ? directory.issue(binding) : { ok: false, reason: "invalid" },
    authenticate: (capability, nowMs): RuntimeCapabilityResolution => {
      const result = directory.authenticate(capability, nowMs);
      return result.ok && result.binding.runId !== runId
        ? { ok: false, reason: "invalid" }
        : result;
    },
    resolve: (input) =>
      input.runId === runId ? directory.resolve(input) : { ok: false, reason: "invalid" },
    renewRun: (id, expiresAtMs): void => {
      if (id === runId) directory.renewRun(id, expiresAtMs);
    },
    revokeRun: (id): void => {
      if (id === runId) directory.revokeRun(id);
    },
  };
}

function defaultCapability(): string {
  return randomBytes(32).toString("base64url");
}

function pruneExpired(
  records: Map<string, StoredCapability>,
  revokedRuns: Map<string, number>,
  nowMs: number,
  retainedHash?: string,
): void {
  for (const [hash, record] of records) {
    if (hash !== retainedHash && record.binding.expiresAtMs <= nowMs) records.delete(hash);
  }
  for (const [runId, expiresAtMs] of revokedRuns) {
    if (expiresAtMs <= nowMs) revokedRuns.delete(runId);
  }
}

function validResolutionInput(input: RuntimeCapabilityResolutionInput): boolean {
  return (
    validBinding(input) &&
    CAPABILITY_PATTERN.test(input.capability) &&
    Number.isSafeInteger(input.nowMs)
  );
}

function validBinding(binding: RuntimeCapabilityBinding): boolean {
  return (
    binding.runId.length > 0 &&
    DIGEST_PATTERN.test(binding.workspaceRootDigest) &&
    DIGEST_PATTERN.test(binding.envelopeDigest) &&
    ["model-gateway-sidecar", "codex-cli-adapter"].includes(binding.adapterKind) &&
    validModelBinding(binding) &&
    CAPABILITY_AUDIENCES.has(binding.audience) &&
    Number.isSafeInteger(binding.expiresAtMs) &&
    binding.expiresAtMs > 0
  );
}

function validModelBinding(binding: RuntimeCapabilityBinding): boolean {
  const profileValid = binding.modelProfileId === undefined || binding.modelProfileId.length > 0;
  const effortValid =
    binding.reasoningEffort === undefined || REASONING_EFFORTS.has(binding.reasoningEffort);
  return profileValid && effortValid;
}

function bindingsEqual(
  expected: RuntimeCapabilityBinding,
  actual: RuntimeCapabilityBinding,
): boolean {
  return (
    expected.runId === actual.runId &&
    expected.workspaceRootDigest === actual.workspaceRootDigest &&
    expected.envelopeDigest === actual.envelopeDigest &&
    expected.adapterKind === actual.adapterKind &&
    expected.modelProfileId === actual.modelProfileId &&
    expected.reasoningEffort === actual.reasoningEffort &&
    expected.audience === actual.audience &&
    expected.expiresAtMs === actual.expiresAtMs
  );
}

function capabilityHash(capability: string): string {
  return createHash("sha256").update(capability, "utf8").digest("hex");
}

function constantTimeEqual(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
