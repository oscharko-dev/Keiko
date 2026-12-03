import { ACTIVITY_LOG_UNKNOWN_CORRELATION_ID } from "@oscharko-dev/keiko-contracts/runtime/observability";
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

export class ConnectorCredentialMetadataMissingError extends Error {
  readonly code = "metadata-missing";

  constructor() {
    super("Connector credential metadata is missing.");
    this.name = "ConnectorCredentialMetadataMissingError";
  }
}

export interface ConnectorCredentialRetirementJournal {
  readonly list: () => readonly string[];
  /** Writes under the owning connector's custody lease. Returns true for a new entry. */
  readonly add: (reference: string) => boolean;
  readonly remove: (reference: string) => void;
}

interface ConnectorCredentialRetirementOptions {
  readonly vault: Pick<LocalSecretVault, "delete" | "acquireLease">;
  readonly leaseReference: string;
  readonly journal: ConnectorCredentialRetirementJournal;
  readonly readSecretReferences: () => readonly string[] | undefined;
  readonly refused: (correlationId: string, error: unknown) => void;
  readonly completed?: (correlationId: string, recoveredCount: number) => void;
  /** The clock a failed replay waits on before it is tried again. */
  readonly now?: () => number;
}

/** The first wait after a replay that left entries behind for a fault; it doubles each time. */
export const CONNECTOR_RETIREMENT_RETRY_FIRST_MS = 5_000;
/** The longest wait between two replays that keep failing. */
export const CONNECTOR_RETIREMENT_RETRY_LONGEST_MS = 300_000;

export interface ConnectorCredentialRetirement {
  /**
   * Replays the journal when it is due: at the start, after a new entry, or once the wait after a
   * replay that a fault interrupted has passed. Otherwise it does nothing.
   */
  readonly recover: (correlationId?: string) => void;
  /** Called after an authentic delete failure, while the caller still owns the custody lease. */
  readonly defer: (reference: string, correlationId?: string) => void;
  /**
   * Persists the intent to retire a reference BEFORE the metadata that names it changes, while the
   * caller owns the custody lease. A process that stops between the metadata commit and the vault
   * deletion then leaves a journal entry for replay, not ciphertext nobody knows about. Throws when
   * the intent cannot be written, so the caller keeps the only durable reference instead.
   */
  readonly intend: (reference: string) => void;
  /** The reference was deleted, or stays active: its intent is no longer needed. */
  readonly settle: (reference: string, correlationId?: string) => void;
  /**
   * Makes the next `recover` replay the journal again. For the moment a valid metadata snapshot
   * first exists: a replay that had to keep its entries while the snapshot was unknown can now
   * decide them. Not for ordinary reads, which must not retry the journal every time.
   */
  readonly rearm: () => void;
}

class ConnectorCredentialRetirementBusyError extends Error {
  readonly code = "storage-busy";
}

function recoverRetirement(
  options: ConnectorCredentialRetirementOptions,
  reference: string,
): "busy" | boolean {
  const { vault, leaseReference, journal, readSecretReferences } = options;
  return withConnectorCredentialLease<"busy" | boolean>(
    vault,
    leaseReference,
    "connector-custody",
    () => "busy",
    () => {
      if (!journal.list().includes(reference)) return false;
      const currentReferences = readSecretReferences();
      if (currentReferences === undefined) throw new ConnectorCredentialMetadataMissingError();
      const active = currentReferences.includes(reference);
      if (!active) vault.delete(reference);
      journal.remove(reference);
      return !active;
    },
  );
}

/** Replays the journal; true when a fault left an entry behind that a later replay may decide. */
function recoverJournal(
  options: ConnectorCredentialRetirementOptions,
  correlationId: string,
): boolean {
  const { refused: recordRetirementRefusal } = options;
  let recoveredCount = 0;
  let faulted = false;
  for (const reference of options.journal.list()) {
    try {
      const recovered = recoverRetirement(options, reference);
      if (recovered === "busy") {
        recordRetirementRefusal(
          correlationId,
          new ConnectorCredentialRetirementBusyError("Retirement custody lease is busy."),
        );
        faulted = true;
        // All entries share this custody guard. Wait for it at most once in a busy pass.
        break;
      }
      if (recovered) recoveredCount += 1;
    } catch (error) {
      recordRetirementRefusal(correlationId, error);
      faulted = true;
    }
  }
  if (recoveredCount > 0) options.completed?.(correlationId, recoveredCount);
  return faulted;
}

/**
 * When the journal is replayed: once at the start, after each new entry, and after a replay a
 * fault interrupted, again once a wait has passed that doubles up to a bound. Ordinary reads
 * between replays never touch the journal.
 */
function createReplaySchedule(now: () => number): {
  readonly due: () => boolean;
  readonly arm: () => void;
  readonly started: () => void;
  readonly ended: (faulted: boolean) => void;
} {
  let armed = true;
  let retryAt: number | undefined;
  let wait = CONNECTOR_RETIREMENT_RETRY_FIRST_MS;
  return {
    due: () => armed || (retryAt !== undefined && now() >= retryAt),
    arm: (): void => {
      armed = true;
    },
    started: (): void => {
      armed = false;
      retryAt = undefined;
    },
    ended: (faulted): void => {
      if (!faulted) {
        wait = CONNECTOR_RETIREMENT_RETRY_FIRST_MS;
        return;
      }
      retryAt = now() + wait;
      wait = Math.min(wait * 2, CONNECTOR_RETIREMENT_RETRY_LONGEST_MS);
    },
  };
}

export function createConnectorCredentialRetirement(
  options: ConnectorCredentialRetirementOptions,
): ConnectorCredentialRetirement {
  const { refused: recordRetirementRefusal } = options;
  const schedule = createReplaySchedule(options.now ?? Date.now);
  return {
    recover: (correlationId = ACTIVITY_LOG_UNKNOWN_CORRELATION_ID): void => {
      if (!schedule.due()) return;
      schedule.started();
      let faulted = true;
      try {
        faulted = recoverJournal(options, correlationId);
      } catch (error) {
        recordRetirementRefusal(correlationId, error);
      } finally {
        schedule.ended(faulted);
      }
    },
    // The entry may already exist as an intent; a failed deletion is due for replay either way.
    defer: (reference, correlationId = ACTIVITY_LOG_UNKNOWN_CORRELATION_ID): void => {
      try {
        options.journal.add(reference);
        schedule.arm();
      } catch (error) {
        recordRetirementRefusal(correlationId, error);
      }
    },
    intend: (reference): void => {
      options.journal.add(reference);
    },
    rearm: schedule.arm,
    // An entry that cannot be removed is harmless: replay keeps an active reference and finds a
    // deleted one already gone.
    settle: (reference, correlationId = ACTIVITY_LOG_UNKNOWN_CORRELATION_ID): void => {
      try {
        options.journal.remove(reference);
      } catch (error) {
        recordRetirementRefusal(correlationId, error);
      }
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
