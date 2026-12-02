import { randomUUID } from "node:crypto";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";

type VaultLease = Pick<LocalSecretVault, "acquireLease">;
type VaultDeletion = Pick<LocalSecretVault, "delete">;

/** Hold the same kernel-backed lease across a metadata and vault transaction. */
export function withConnectorCredentialLease<T>(
  vault: VaultLease,
  reference: string,
  scope: Parameters<NonNullable<LocalSecretVault["acquireLease"]>>[1],
  unavailable: () => T,
  operation: () => T,
): T {
  const release =
    scope === undefined ? vault.acquireLease?.(reference) : vault.acquireLease?.(reference, scope);
  if (release === undefined) return unavailable();
  try {
    return operation();
  } finally {
    release();
  }
}

export function connectorCredentialIsCurrent(
  generation: number | undefined,
  expectedGeneration: number,
): boolean {
  return expectedGeneration === (generation ?? 1);
}

/** Resolve ciphertext only after the adapter establishes a current metadata record. */
export function resolveConnectorSecret<Metadata>(
  vault: Pick<LocalSecretVault, "get">,
  current: Metadata | undefined,
  reference: (metadata: Metadata) => string,
): string | undefined {
  return current === undefined ? undefined : vault.get(reference(current));
}

export function retireConnectorSecret(
  vault: VaultDeletion,
  reference: string,
  recordCleanupFailure?: (error: unknown) => void,
): boolean {
  if (recordCleanupFailure === undefined) {
    vault.delete(reference);
    return true;
  }
  try {
    vault.delete(reference);
    return true;
  } catch (error) {
    recordCleanupFailure(error);
    return false;
  }
}

export function recoverUnreferencedConnectorSecrets(
  vault: Pick<LocalSecretVault, "list">,
  liveReferences: readonly string[] | undefined,
  owns: (reference: string) => boolean,
  limit: number,
  remove: (reference: string) => boolean,
): { readonly complete: boolean; readonly recoveredCount: number } {
  const owned = vault.list().filter(owns);
  if (liveReferences === undefined && owned.length > 0) {
    throw new ConnectorCredentialMetadataMissingError();
  }
  const live = new Set(liveReferences);
  const orphans = owned.filter((reference) => !live.has(reference));
  const recoveredCount = orphans.slice(0, limit).filter((reference) => remove(reference)).length;
  return { complete: recoveredCount === orphans.length, recoveredCount };
}

export class ConnectorCredentialMetadataMissingError extends Error {
  readonly code = "metadata-missing";

  constructor() {
    super("Connector credential metadata is missing while the vault contains credentials.");
    this.name = "ConnectorCredentialMetadataMissingError";
  }
}

interface ConnectorCredentialRecoveryOptions {
  readonly vault: Pick<LocalSecretVault, "list" | "acquireLease">;
  readonly leaseReference: string;
  readonly owns: (reference: string) => boolean;
  readonly readSecretReferences: () => readonly string[] | undefined;
  readonly limit: number;
  readonly remove: (reference: string, correlationId: string) => boolean;
  readonly refused: (correlationId: string, error: unknown) => void;
  readonly completed?: (correlationId: string, recoveredCount: number) => void;
  readonly hasExistingVault?: () => boolean;
}

export interface ConnectorCredentialRecovery {
  readonly recover: (correlationId?: string) => void;
  /** Check again under the write lease so a missing file cannot be repopulated over old secrets. */
  readonly assertWritable: (correlationId?: string, snapshotMissing?: boolean) => boolean;
}

function recoverConnectorBatch(
  options: ConnectorCredentialRecoveryOptions,
  correlationId: string,
): boolean {
  const { vault, readSecretReferences, owns, limit, remove, completed } = options;
  const result = recoverUnreferencedConnectorSecrets(
    vault,
    readSecretReferences(),
    owns,
    limit,
    (reference) => remove(reference, correlationId),
  );
  if (result.recoveredCount > 0) completed?.(correlationId, result.recoveredCount);
  return result.complete;
}

export function createConnectorCredentialRecovery(
  options: ConnectorCredentialRecoveryOptions,
): ConnectorCredentialRecovery {
  const { vault, leaseReference, readSecretReferences, owns } = options;
  let reconciled = false;
  let recovering = false;
  let missingReported = false;
  const recordRecoveryRefusal = (correlationId: string, error: unknown): void => {
    if (error instanceof ConnectorCredentialMetadataMissingError) {
      if (missingReported) return;
      missingReported = true;
    }
    options.refused(correlationId, error);
  };
  return {
    recover: (correlationId = randomUUID()): void => {
      if (reconciled || recovering || options.hasExistingVault?.() === false) return;
      recovering = true;
      try {
        reconciled = withConnectorCredentialLease(
          vault,
          leaseReference,
          "connector-custody",
          () => false,
          () => {
            const complete = recoverConnectorBatch(options, correlationId);
            missingReported = false;
            return complete;
          },
        );
      } catch (error) {
        recordRecoveryRefusal(correlationId, error);
      } finally {
        recovering = false;
      }
    },
    assertWritable: (correlationId = randomUUID(), snapshotMissing = false): boolean => {
      if (!snapshotMissing && readSecretReferences() !== undefined) return true;
      if (!vault.list().some(owns)) return false;
      reconciled = false;
      const error = new ConnectorCredentialMetadataMissingError();
      recordRecoveryRefusal(correlationId, error);
      throw error;
    },
  };
}

interface ConnectorCredentialReplacement<T> {
  readonly writeSecret: () => void;
  readonly commitMetadata: () => T;
  /** An independent new reference is safe to remove when metadata did not commit. */
  readonly rollbackSecret?: () => void;
  /** The prior reference is retired only after the new metadata is durable. */
  readonly retirePrior?: () => void;
}

export function replaceConnectorCredential<T>({
  writeSecret,
  commitMetadata,
  rollbackSecret,
  retirePrior,
}: ConnectorCredentialReplacement<T>): T {
  writeSecret();
  let result: T;
  try {
    result = commitMetadata();
  } catch (error) {
    rollbackSecret?.();
    throw error;
  }
  retirePrior?.();
  return result;
}
