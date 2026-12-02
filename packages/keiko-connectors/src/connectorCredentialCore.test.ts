import { describe, expect, it, vi } from "vitest";
import {
  connectorCredentialIsCurrent,
  createConnectorCredentialRecovery,
  recoverUnreferencedConnectorSecrets,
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

  it("recovers only bounded orphaned credentials in the selected domain", () => {
    const vault = {
      list: (): string[] => [
        "connector:live",
        "elsewhere:one",
        "connector:orphan",
        "connector:next",
      ],
    };
    const remove = vi
      .fn<(reference: string) => boolean>()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const reconcile = (limit: number): ReturnType<typeof recoverUnreferencedConnectorSecrets> =>
      recoverUnreferencedConnectorSecrets(
        vault,
        ["connector:live"],
        (ref) => ref.startsWith("connector:"),
        limit,
        remove,
      );
    expect(reconcile(1)).toEqual({ complete: false, recoveredCount: 0 });
    expect(remove).toHaveBeenCalledExactlyOnceWith("connector:orphan");
    remove.mockClear();
    expect(reconcile(2)).toEqual({ complete: true, recoveredCount: 2 });
    expect(remove.mock.calls).toEqual([["connector:orphan"], ["connector:next"]]);
  });

  it("retries a skipped busy sweep and continues an incomplete batch on the next access", () => {
    const stored = new Set(["live", "orphan-one", "orphan-two", "foreign"]);
    const readSecretReferences = vi.fn(() => ["live"]);
    const release = vi.fn();
    const acquireLease = vi
      .fn<() => (() => void) | undefined>()
      .mockReturnValueOnce(undefined)
      .mockReturnValue(release);
    const completed = vi.fn();
    const refused = vi.fn();
    const recovery = createConnectorCredentialRecovery({
      vault: { list: () => [...stored], acquireLease },
      leaseReference: "fixture",
      owns: (reference) => reference !== "foreign",
      readSecretReferences,
      limit: 1,
      remove: (reference) => stored.delete(reference),
      refused,
      completed,
    });
    recovery.recover("busy-recovery-fixture");
    expect(readSecretReferences).not.toHaveBeenCalled();
    expect(stored.size).toBe(4);
    recovery.recover("first-recovery-fixture");
    expect(stored).toEqual(new Set(["live", "orphan-two", "foreign"]));
    recovery.recover("next-recovery-fixture");
    expect(stored).toEqual(new Set(["live", "foreign"]));
    recovery.recover("complete-recovery-fixture");
    expect(completed.mock.calls).toEqual([
      ["first-recovery-fixture", 1],
      ["next-recovery-fixture", 1],
    ]);
    expect(readSecretReferences).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
    expect(refused).not.toHaveBeenCalled();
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
