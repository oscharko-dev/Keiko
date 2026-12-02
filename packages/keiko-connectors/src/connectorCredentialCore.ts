import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";

type VaultLease = Pick<LocalSecretVault, "acquireLease">;
type VaultDeletion = Pick<LocalSecretVault, "delete">;

/** Hold the same kernel-backed lease across a metadata and vault transaction. */
export function withConnectorCredentialLease<T>(
  vault: VaultLease,
  reference: string,
  scope: "record" | "collection" | undefined,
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
  liveReferences: readonly string[],
  owns: (reference: string) => boolean,
  limit: number,
  remove: (reference: string) => boolean,
): { readonly complete: boolean; readonly recoveredCount: number } {
  const live = new Set(liveReferences);
  const orphans = vault.list().filter((reference) => owns(reference) && !live.has(reference));
  const recoveredCount = orphans.slice(0, limit).filter((reference) => remove(reference)).length;
  return { complete: recoveredCount === orphans.length, recoveredCount };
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
