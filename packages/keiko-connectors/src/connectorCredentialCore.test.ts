import { describe, expect, it, vi } from "vitest";
import {
  CONNECTOR_RETIREMENT_RETRY_FIRST_MS,
  CONNECTOR_RETIREMENT_RETRY_LONGEST_MS,
  connectorCredentialIsCurrent,
  createConnectorCredentialRetirement,
  replaceConnectorCredential,
  resolveConnectorSecret,
  retireConnectorSecret,
  withConnectorCredentialLease,
} from "./connectorCredentialCore.js";

describe("connector credential core", () => {
  it("releases a held lease after both a completed and a failed operation", () => {
    const release = vi.fn();
    const vault = { acquireLease: vi.fn(() => release) };
    const unavailable = vi.fn((): string => "busy");
    const fault = new Error("synthetic transaction failure");
    expect(
      withConnectorCredentialLease(vault, "record", undefined, unavailable, () => "done"),
    ).toBe("done");
    expect(vault.acquireLease).toHaveBeenNthCalledWith(1, "record");
    expect(() =>
      withConnectorCredentialLease(vault, "record", "collection", unavailable, () => {
        throw fault;
      }),
    ).toThrow(fault);
    expect(vault.acquireLease).toHaveBeenNthCalledWith(2, "record", "collection");
    expect(release).toHaveBeenCalledTimes(2);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("does not enter a transaction without the requested lease", () => {
    const work = vi.fn((): string => "done");
    const busy = (): string => "busy";
    expect(withConnectorCredentialLease({}, "record", "record", busy, work)).toBe("busy");
    expect(
      withConnectorCredentialLease({ acquireLease: () => undefined }, "ref", "record", busy, work),
    ).toBe("busy");
    expect(work).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 1, true],
    [undefined, 2, false],
    [3, 3, true],
    [3, 2, false],
  ] as const)("checks generation %s against %s exactly", (generation, expected, current) => {
    expect(connectorCredentialIsCurrent(generation, expected)).toBe(current);
  });

  it("does not look up a secret unless the adapter has current metadata", () => {
    const get = vi.fn((): string => "synthetic-secret");
    const reference = vi.fn((row: { ref: string }): string => row.ref);
    expect(resolveConnectorSecret({ get }, undefined, reference)).toBeUndefined();
    expect(reference).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(resolveConnectorSecret({ get }, { ref: "ref" }, reference)).toBe("synthetic-secret");
    expect(get).toHaveBeenCalledExactlyOnceWith("ref");
  });

  it("keeps successful retirement silent and reports failed best-effort retirement once", () => {
    const fault = new Error("synthetic vault-delete failure");
    const remove = vi.fn<(reference: string) => void>().mockImplementationOnce(() => {
      throw fault;
    });
    const report = vi.fn();
    expect(retireConnectorSecret({ delete: remove }, "ref", report)).toBe(false);
    expect(report).toHaveBeenCalledExactlyOnceWith(fault);
    expect(retireConnectorSecret({ delete: remove }, "ref", report)).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
    remove.mockImplementationOnce(() => {
      throw fault;
    });
    expect(() => retireConnectorSecret({ delete: remove }, "ref")).toThrow(fault);
  });

  it("retires only journaled entries and cancels a positively restored reference", () => {
    const pending = new Set(["retired", "restored", "last-retired"]);
    const deleteSecret = vi.fn();
    const readSecretReferences = vi.fn(() => ["restored"]);
    const release = vi.fn();
    const acquireLease = vi.fn(() => release);
    const completed = vi.fn();
    const refused = vi.fn();
    const retirement = createConnectorCredentialRetirement({
      vault: { delete: deleteSecret, acquireLease },
      leaseReference: "fixture",
      journal: {
        list: () => [...pending],
        add: () => false,
        remove: (reference): void => {
          pending.delete(reference);
        },
      },
      readSecretReferences,
      refused,
      completed,
    });
    retirement.recover("first-retirement-fixture");
    retirement.recover("later-read-fixture");
    expect(deleteSecret.mock.calls).toEqual([["retired"], ["last-retired"]]);
    expect(pending.size).toBe(0);
    expect(readSecretReferences).toHaveBeenCalledTimes(3);
    expect(acquireLease).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
    expect(completed).toHaveBeenCalledExactlyOnceWith("first-retirement-fixture", 2);
    expect(refused).not.toHaveBeenCalled();
  });

  it("keeps a journaled secret and its intent when metadata is missing", () => {
    const deleteSecret = vi.fn();
    const remove = vi.fn();
    const refused = vi.fn();
    const retirement = createConnectorCredentialRetirement({
      vault: { delete: deleteSecret, acquireLease: () => (): undefined => undefined },
      leaseReference: "fixture",
      journal: { list: () => ["retired-ref"], add: () => false, remove },
      readSecretReferences: () => undefined,
      refused,
    });
    retirement.recover("missing-metadata-fixture");
    retirement.recover("ordinary-read-fixture");
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(refused).toHaveBeenCalledExactlyOnceWith(
      "missing-metadata-fixture",
      expect.objectContaining({ code: "metadata-missing" }),
    );
  });

  it("retires a later entry after one failed deletion and keeps only the failed entry pending", () => {
    const pending = new Set(["refused-ref", "completed-ref"]);
    const fault = new Error("Synthetic cannot delete");
    const deleteSecret = vi.fn<(reference: string) => void>().mockImplementationOnce(() => {
      throw fault;
    });
    const refused = vi.fn();
    const completed = vi.fn();
    const retirement = createConnectorCredentialRetirement({
      vault: { delete: deleteSecret, acquireLease: () => (): undefined => undefined },
      leaseReference: "fixture",
      journal: {
        list: () => [...pending],
        add: () => false,
        remove: (reference): void => {
          pending.delete(reference);
        },
      },
      readSecretReferences: () => [],
      refused,
      completed,
    });
    retirement.recover("retirement-fixture");
    retirement.recover("ordinary-read-fixture");
    expect(pending).toEqual(new Set(["refused-ref"]));
    expect(deleteSecret.mock.calls).toEqual([["refused-ref"], ["completed-ref"]]);
    expect(refused).toHaveBeenCalledExactlyOnceWith("retirement-fixture", fault);
    expect(completed).toHaveBeenCalledExactlyOnceWith("retirement-fixture", 1);
  });

  it("retries only after a new pending entry and leaves a failed deletion recorded", () => {
    const pending = new Set(["old-ref"]);
    const fault = new Error("Synthetic cannot delete");
    const deleteSecret = vi.fn<(reference: string) => void>().mockImplementationOnce(() => {
      throw fault;
    });
    const list = vi.fn(() => [...pending]);
    const refused = vi.fn();
    const completed = vi.fn();
    const retirement = createConnectorCredentialRetirement({
      vault: { delete: deleteSecret, acquireLease: () => (): undefined => undefined },
      leaseReference: "fixture",
      journal: {
        list,
        add: (reference) => !pending.has(reference) && pending.add(reference).has(reference),
        remove: (reference): void => {
          pending.delete(reference);
        },
      },
      readSecretReferences: () => [],
      refused,
      completed,
    });
    retirement.recover();
    retirement.recover("ordinary-read-fixture");
    expect(pending).toEqual(new Set(["old-ref"]));
    expect(deleteSecret).toHaveBeenCalledExactlyOnceWith("old-ref");
    expect(refused).toHaveBeenCalledExactlyOnceWith("unknown-correlation-id", fault);
    retirement.defer("new-ref", "failed-retirement-fixture");
    expect(deleteSecret).toHaveBeenCalledTimes(1);
    retirement.recover("next-custody-fixture");
    expect(deleteSecret.mock.calls).toEqual([["old-ref"], ["old-ref"], ["new-ref"]]);
    expect(pending.size).toBe(0);
    expect(completed).toHaveBeenCalledExactlyOnceWith("next-custody-fixture", 2);
  });

  it("leaves a busy journal entry pending and reports only once for ordinary reads", () => {
    const list = vi.fn(() => ["retired-ref", "later-retired-ref"]);
    const deleteSecret = vi.fn();
    const acquireLease = vi.fn(() => undefined);
    const refused = vi.fn();
    const remove = vi.fn();
    const retirement = createConnectorCredentialRetirement({
      vault: { delete: deleteSecret, acquireLease },
      leaseReference: "fixture",
      journal: { list, add: () => false, remove },
      readSecretReferences: () => [],
      refused,
    });
    retirement.recover("busy-retirement-fixture");
    retirement.recover("ordinary-read-fixture");
    expect(list).toHaveBeenCalledOnce();
    expect(acquireLease).toHaveBeenCalledExactlyOnceWith("fixture", "connector-custody");
    expect(refused).toHaveBeenCalledExactlyOnceWith(
      "busy-retirement-fixture",
      expect.objectContaining({ code: "storage-busy" }),
    );
    expect(deleteSecret).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("tries a replay a fault interrupted again after a wait that doubles up to a bound", () => {
    const pending = new Set(["retired-ref"]);
    let clock = 1_000;
    let leaseFree = false;
    const acquireLease = vi.fn(() => (leaseFree ? (): undefined => undefined : undefined));
    const deleteSecret = vi.fn();
    const refused = vi.fn();
    const completed = vi.fn();
    const retirement = createConnectorCredentialRetirement({
      vault: { delete: deleteSecret, acquireLease },
      leaseReference: "fixture",
      journal: {
        list: () => [...pending],
        add: () => false,
        remove: (reference): void => {
          pending.delete(reference);
        },
      },
      readSecretReferences: () => [],
      refused,
      completed,
      now: () => clock,
    });
    // Busy at the start: ordinary reads within the wait leave the journal alone.
    retirement.recover("busy-fixture");
    retirement.recover("read-within-wait-fixture");
    clock += CONNECTOR_RETIREMENT_RETRY_FIRST_MS - 1;
    retirement.recover("read-just-before-wait-fixture");
    expect(acquireLease).toHaveBeenCalledOnce();
    // Busy again once the wait passed: the next wait is twice as long.
    clock += 1;
    retirement.recover("first-retry-fixture");
    expect(acquireLease).toHaveBeenCalledTimes(2);
    clock += CONNECTOR_RETIREMENT_RETRY_FIRST_MS;
    retirement.recover("read-within-longer-wait-fixture");
    expect(acquireLease).toHaveBeenCalledTimes(2);
    // The lease is free when the longer wait passed: the secret goes, and nothing is retried.
    leaseFree = true;
    clock += CONNECTOR_RETIREMENT_RETRY_FIRST_MS;
    retirement.recover("second-retry-fixture");
    expect(deleteSecret).toHaveBeenCalledExactlyOnceWith("retired-ref");
    expect(pending.size).toBe(0);
    expect(completed).toHaveBeenCalledExactlyOnceWith("second-retry-fixture", 1);
    clock += CONNECTOR_RETIREMENT_RETRY_LONGEST_MS;
    retirement.recover("read-after-success-fixture");
    expect(acquireLease).toHaveBeenCalledTimes(3);
    expect(refused.mock.calls.map((call): unknown => call[0])).toEqual([
      "busy-fixture",
      "first-retry-fixture",
    ]);
  });

  it("never waits longer than the bound between replays that keep failing", () => {
    let clock = 0;
    const acquireLease = vi.fn(() => undefined);
    const retirement = createConnectorCredentialRetirement({
      vault: { delete: vi.fn(), acquireLease },
      leaseReference: "fixture",
      journal: { list: () => ["retired-ref"], add: () => false, remove: vi.fn() },
      readSecretReferences: () => [],
      refused: vi.fn(),
      now: () => clock,
    });
    retirement.recover("start-fixture");
    for (let attempt = 0; attempt < 12; attempt += 1) {
      clock += CONNECTOR_RETIREMENT_RETRY_LONGEST_MS;
      retirement.recover(`retry-${String(attempt)}-fixture`);
    }
    expect(acquireLease).toHaveBeenCalledTimes(13);
  });

  it("retires the prior secret only after the new secret and metadata are committed", () => {
    const writeSecret = vi.fn();
    const commitMetadata = vi.fn((): string => "committed");
    const rollbackSecret = vi.fn();
    const retirePrior = vi.fn();
    expect(
      replaceConnectorCredential({ writeSecret, commitMetadata, rollbackSecret, retirePrior }),
    ).toBe("committed");
    expect(writeSecret).toHaveBeenCalledBefore(commitMetadata);
    expect(commitMetadata).toHaveBeenCalledBefore(retirePrior);
    expect(rollbackSecret).not.toHaveBeenCalled();
  });

  it("rolls back only a written replacement and rethrows the metadata exception", () => {
    const fault = new Error("synthetic metadata failure");
    const writeSecret = vi.fn();
    const commitMetadata = vi.fn<() => string>(() => {
      throw fault;
    });
    const rollbackSecret = vi.fn();
    const retirePrior = vi.fn();
    const transaction = { writeSecret, commitMetadata, rollbackSecret, retirePrior };
    expect(() => replaceConnectorCredential(transaction)).toThrow(fault);
    expect(commitMetadata).toHaveBeenCalledBefore(rollbackSecret);
    expect(rollbackSecret).toHaveBeenCalledTimes(1);
    expect(retirePrior).not.toHaveBeenCalled();
    commitMetadata.mockClear();
    rollbackSecret.mockClear();
    writeSecret.mockImplementationOnce(() => {
      throw new Error("synthetic vault-write failure");
    });
    expect(() => replaceConnectorCredential(transaction)).toThrow("synthetic vault-write failure");
    expect(commitMetadata).not.toHaveBeenCalled();
    expect(rollbackSecret).not.toHaveBeenCalled();
  });
});
