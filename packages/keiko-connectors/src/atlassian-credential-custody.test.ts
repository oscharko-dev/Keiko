// Issue #2241 — custody unit + redaction tests. Hermetic: fake ports for the behavioural matrix,
// plus keiko-security's REAL vault (temp-dir store, in-memory key) for the ciphertext-on-disk
// acceptance criterion. Secrets are synthetic and assembled at runtime by concatenation so no
// committed byte sequence resembles a live credential.

import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { isAtlassianConnectorAuthRef } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { createLocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import {
  AtlassianCredentialCustodyError,
  ATLASSIAN_CREDENTIAL_CUSTODY_MAX_ENTRIES,
  atlassianAuthorizationHeaderValue,
  compareAtlassianCredentialMetadata,
  createAtlassianCredentialCustody,
  isAtlassianCredentialMetadata,
  type AtlassianCredentialMetadata,
  type AtlassianCredentialMetadataStore,
  type AtlassianCredentialVaultPort,
} from "./atlassian-credential-custody.js";

// Runtime-assembled synthetic secret material (never a committed literal token shape).
const SYNTHETIC_TOKEN = ["ATATT", "syn", "thetic", "0123456789", "abcdefghij", "KLMNOPQRST"].join(
  "",
);
const SYNTHETIC_EMAIL = ["custody-tester", "@", "example", ".", "com"].join("");

function createInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: "jira",
    displayName: "Team Jira",
    baseUrl: "https://acme.example",
    authScheme: "basic-api-token",
    accountEmail: SYNTHETIC_EMAIL,
    apiToken: SYNTHETIC_TOKEN,
    ...overrides,
  };
}

function inMemoryMetadataStore(): AtlassianCredentialMetadataStore & {
  readonly rows: Map<string, AtlassianCredentialMetadata>;
} {
  const rows = new Map<string, AtlassianCredentialMetadata>();
  return {
    rows,
    insert: (metadata): void => {
      rows.set(metadata.authRef, metadata);
    },
    get: (authRef): AtlassianCredentialMetadata | undefined => rows.get(authRef),
    list: (): readonly AtlassianCredentialMetadata[] => [...rows.values()],
    delete: (authRef): boolean => rows.delete(authRef),
  };
}

function inMemoryVault(): AtlassianCredentialVaultPort & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    get: (reference): string | undefined => entries.get(reference),
    set: (reference, secret): void => {
      entries.set(reference, secret);
    },
    delete: (reference): void => {
      entries.delete(reference);
    },
  };
}

function custodyOverFakes(
  onLivePodInvalidated?: (podId: string, authenticationGeneration: number | null) => void,
): {
  readonly custody: ReturnType<typeof createAtlassianCredentialCustody>["custody"];
  readonly executionResolver: ReturnType<
    typeof createAtlassianCredentialCustody
  >["executionResolver"];
  readonly vault: ReturnType<typeof inMemoryVault>;
  readonly metadataStore: ReturnType<typeof inMemoryMetadataStore>;
} {
  const vault = inMemoryVault();
  const metadataStore = inMemoryMetadataStore();
  const { custody, executionResolver } = createAtlassianCredentialCustody({
    vault,
    metadataStore,
    now: () => 1_700_000_000_000,
    ...(onLivePodInvalidated === undefined ? {} : { onLivePodInvalidated }),
  });
  return { custody, executionResolver, vault, metadataStore };
}

function custodyErrorCode(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(AtlassianCredentialCustodyError);
    return (error as AtlassianCredentialCustodyError).code;
  }
  throw new Error("expected an AtlassianCredentialCustodyError");
}

function livePodInput(): Record<string, unknown> {
  return {
    provider: "jira",
    displayName: "Live Jira",
    baseUrl: "https://jira.example.invalid/context",
    authScheme: "bearer-pat",
    deployment: "data-center",
    apiToken: SYNTHETIC_TOKEN,
    livePodCreationRequestId: "7765d9e4-fc9a-46d5-aea4-24880fec5e1e",
  };
}

const COMPATIBILITY = {
  schemaVersion: 1,
  deploymentType: "Data Center",
  versionNumbers: [11, 3, 13],
  restApi: "v2",
  agileApi: "unverified",
} as const;

function verifiedCompatibility(): ReturnType<typeof custodyOverFakes> & {
  readonly authRef: string;
  readonly revision: number;
} {
  const f = custodyOverFakes();
  const created = f.custody.create(livePodInput(), "a".repeat(64));
  const ticket = f.custody.beginVerification(created.authRef, 1);
  assert(ticket);
  expect(
    f.custody.finishVerification(
      created.authRef,
      1,
      ticket.revision,
      "ok",
      undefined,
      COMPATIBILITY,
    ),
  ).toBe(true);
  expect(f.custody.getMetadata(created.authRef)).toMatchObject({
    livePod: { compatibility: COMPATIBILITY },
  });
  return { ...f, authRef: created.authRef, revision: ticket.revision };
}

describe("Jira compatibility custody", () => {
  it.each([
    { ...COMPATIBILITY, schemaVersion: "1" },
    { ...COMPATIBILITY, deploymentType: "Cloud" },
    { ...COMPATIBILITY, restApi: "v3" },
    { ...COMPATIBILITY, agileApi: "verified" },
    { ...COMPATIBILITY, versionNumbers: [11, 3] },
    { ...COMPATIBILITY, versionNumbers: Object.assign(new Array<number>(3), { 0: 11 }) },
    { ...COMPATIBILITY, versionNumbers: Object.assign([11, 3, 13], { unexpected: "refused" }) },
    { ...COMPATIBILITY, versionNumbers: [11, -3, 13] },
    { ...COMPATIBILITY, versionNumbers: [11, 3, Number.MAX_SAFE_INTEGER + 1] },
    { ...COMPATIBILITY, unexpected: "not admitted" },
    null,
    [],
  ])("refuses malformed persisted compatibility %j", (compatibility) => {
    const f = verifiedCompatibility();
    const metadata = f.custody.getMetadata(f.authRef);
    assert(metadata?.deployment === "data-center");
    expect(
      isAtlassianCredentialMetadata({
        ...metadata,
        livePod: { ...metadata.livePod, compatibility },
      }),
    ).toBe(false);
  });

  it("refuses unrecognized compatibility fields before committing verification", () => {
    const f = verifiedCompatibility();
    const ticket = f.custody.beginVerification(f.authRef, 1);
    assert(ticket);
    const hostile = { ...COMPATIBILITY, unexpected: "refused" };
    expect(() =>
      f.custody.finishVerification(f.authRef, 1, ticket.revision, "ok", undefined, hostile),
    ).toThrow(AtlassianCredentialCustodyError);
    expect(f.custody.getMetadata(f.authRef)).not.toHaveProperty("livePod.compatibility");
  });

  it("rejects compatibility evidence attached to a failed verification", () => {
    const f = verifiedCompatibility();
    const ticket = f.custody.beginVerification(f.authRef, 1);
    assert(ticket);
    expect(() =>
      f.custody.finishVerification(
        f.authRef,
        1,
        ticket.revision,
        "auth-failed",
        undefined,
        COMPATIBILITY,
      ),
    ).toThrow(AtlassianCredentialCustodyError);
    expect(f.custody.getMetadata(f.authRef)).not.toHaveProperty("livePod.compatibility");
  });

  it("retains validated facts only with the current verification ticket", () => {
    const f = verifiedCompatibility();
    expect(f.custody.getMetadata(f.authRef)).toMatchObject({
      livePod: { compatibility: COMPATIBILITY, verificationStatus: "ok" },
    });
    const reopened = createAtlassianCredentialCustody(f);
    expect(reopened.custody.getMetadata(f.authRef)).toEqual(f.custody.getMetadata(f.authRef));
  });

  it("discards previous facts before rechecking and refuses stale success", () => {
    const f = verifiedCompatibility();
    const next = f.custody.beginVerification(f.authRef, 1);
    assert(next);
    expect(f.custody.getMetadata(f.authRef)).not.toHaveProperty("livePod.compatibility");
    expect(
      f.custody.finishVerification(f.authRef, 1, f.revision, "ok", undefined, COMPATIBILITY),
    ).toBe(false);
    expect(f.custody.getMetadata(f.authRef)).not.toHaveProperty("livePod.compatibility");
    expect(f.custody.finishVerification(f.authRef, 1, next.revision, "auth-failed")).toBe(true);
    expect(f.custody.getMetadata(f.authRef)).not.toHaveProperty("livePod.compatibility");
  });

  it("clears facts after authenticated failure", () => {
    const f = verifiedCompatibility();
    expect(f.custody.observeAuthenticationFailure(f.authRef, 1, f.revision)).toBe(true);
    expect(f.custody.getMetadata(f.authRef)).not.toHaveProperty("livePod.compatibility");
  });

  it("clears facts before replacing a credential", () => {
    const f = verifiedCompatibility();
    f.custody.updateLivePod(f.authRef, {
      expectedGeneration: 1,
      apiToken: "replacement-synthetic",
    });
    expect(f.custody.getMetadata(f.authRef)).not.toHaveProperty("livePod.compatibility");
    expect(
      f.custody.finishVerification(f.authRef, 1, f.revision, "ok", undefined, COMPATIBILITY),
    ).toBe(false);
  });

  it("does not fabricate capabilities for legacy status-only verification", () => {
    const f = verifiedCompatibility();
    const next = f.custody.beginVerification(f.authRef, 1);
    assert(next);
    expect(f.custody.finishVerification(f.authRef, 1, next.revision, "ok")).toBe(true);
    expect(f.custody.getMetadata(f.authRef)).not.toHaveProperty("livePod.compatibility");
  });
});

describe("Jira Live Pod custody", () => {
  it("rejects a stale verification intent before changing the stored revision", () => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    expect(custodyErrorCode(() => f.custody.beginVerification(created.authRef, 2))).toBe(
      "credential-changed",
    );
    expect(f.custody.getMetadata(created.authRef)).toEqual(created);
  });

  it("notifies the lifecycle owner only after a current verification revokes its generation", () => {
    const invalidated = vi.fn();
    const f = custodyOverFakes(invalidated);
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    assert(created.deployment === "data-center" && created.livePod);
    const check = f.custody.beginVerification(created.authRef);
    assert(check);
    f.custody.finishVerification(created.authRef, 1, check.revision, "auth-failed");
    expect(invalidated).toHaveBeenCalledExactlyOnceWith(
      created.livePod.podId,
      2,
      undefined,
      "authentication-failed",
    );
    f.custody.finishVerification(created.authRef, 1, check.revision, "ok");
    expect(invalidated).toHaveBeenCalledTimes(1);
  });

  it("invalidates a deleted Pod even if metadata cleanup fails", () => {
    const invalidated = vi.fn();
    const f = custodyOverFakes(invalidated);
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    assert(created.deployment === "data-center" && created.livePod);
    vi.spyOn(f.metadataStore, "delete").mockImplementation(() => {
      throw new Error("Synthetic metadata write failure");
    });
    expect(() => f.custody.delete(created.authRef)).toThrow("Synthetic metadata write failure");
    expect(f.vault.entries.size).toBe(0);
    expect(invalidated).toHaveBeenCalledExactlyOnceWith(created.livePod.podId, null, undefined);
  });

  it("retains a durable revoked deletion intent when ciphertext removal fails", () => {
    const invalidated = vi.fn();
    const f = custodyOverFakes(invalidated);
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    vi.spyOn(f.vault, "delete").mockImplementation(() => {
      throw new Error("Synthetic vault write failure");
    });
    expect(() => f.custody.delete(created.authRef)).toThrow();
    expect(invalidated).toHaveBeenCalledTimes(1);
    expect(f.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 2,
      livePod: { credentialOperation: "delete", verificationStatus: "unverified" },
    });
    const reopened = createAtlassianCredentialCustody({
      vault: f.vault,
      metadataStore: f.metadataStore,
    });
    const read = vi.spyOn(f.vault, "get");
    expect(
      custodyErrorCode(() => reopened.executionResolver.resolveForExecution(created.authRef, 2)),
    ).toBe("credential-changed");
    expect(() => reopened.custody.beginVerification(created.authRef, 2)).toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it("releases a check that no process is left to finish, keeping what was known", () => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    const initial = f.custody.beginVerification(created.authRef, 1);
    assert(initial);
    expect(f.custody.finishVerification(created.authRef, 1, initial.revision, "ok")).toBe(true);
    assert(f.custody.beginVerification(created.authRef, 1));

    expect(f.custody.releaseInterruptedVerifications()).toEqual([created.authRef]);
    expect(f.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 1,
      livePod: { verificationStatus: "ok", verificationInProgress: false },
    });
    expect(f.custody.releaseInterruptedVerifications()).toEqual([]);
  });

  it("retires an aborted recheck with a new generation and unverified readiness", () => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    const initial = f.custody.beginVerification(created.authRef, 1);
    assert(initial);
    expect(f.custody.finishVerification(created.authRef, 1, initial.revision, "ok")).toBe(true);
    const recheck = f.custody.beginVerification(created.authRef, 1);
    assert(recheck);
    expect(f.custody.finishVerification(created.authRef, 1, recheck.revision, "unverified")).toBe(
      true,
    );
    expect(f.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 2,
      livePod: { verificationStatus: "unverified", verificationInProgress: false },
    });
  });
  it("rejects a stale execution generation before reading ciphertext", () => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    const read = vi.spyOn(f.vault, "get");
    f.metadataStore.rows.set(created.authRef, { ...created, generation: 2 });
    expect(
      custodyErrorCode(() => f.executionResolver.resolveForExecution(created.authRef, 1)),
    ).toBe("credential-changed");
    expect(read).not.toHaveBeenCalled();
  });
  it("requires a trusted owner and rejects duplicate creation before another vault write", () => {
    const f = custodyOverFakes();
    expect(() => f.custody.create(livePodInput())).toThrow();
    const first = f.custody.create(livePodInput(), "a".repeat(64));
    expect(first).toMatchObject({
      generation: 1,
      livePod: {
        ownerDigest: "a".repeat(64),
        verificationStatus: "unverified",
        verificationRevision: 0,
      },
    });
    expect(custodyErrorCode(() => f.custody.create(livePodInput(), "a".repeat(64)))).toBe(
      "creation-conflict",
    );
    expect(f.vault.entries.size).toBe(1);
    expect(f.metadataStore.rows.size).toBe(1);
  });

  it("accepts only the latest verification and cannot resurrect deleted metadata", () => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    const first = f.custody.beginVerification(created.authRef);
    const second = f.custody.beginVerification(created.authRef);
    assert(first && second);
    expect(f.custody.finishVerification(created.authRef, 1, first.revision, "ok")).toBe(false);
    expect(f.custody.finishVerification(created.authRef, 1, second.revision, "ok")).toBe(true);
    expect(f.custody.getMetadata(created.authRef)).toMatchObject({
      livePod: { verificationStatus: "ok" },
    });
    f.custody.delete(created.authRef);
    expect(f.custody.finishVerification(created.authRef, 1, second.revision, "ok")).toBe(false);
    expect(f.metadataStore.rows.size).toBe(0);
  });

  it("revokes a currently verified credential once after an observed authentication failure", () => {
    const invalidated = vi.fn();
    const f = custodyOverFakes(invalidated);
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    assert(created.deployment === "data-center" && created.livePod);
    const probe = f.custody.beginVerification(created.authRef);
    assert(probe);
    f.custody.finishVerification(created.authRef, 1, probe.revision, "ok");
    const secretRead = vi.spyOn(f.vault, "get");
    expect(
      f.custody.observeAuthenticationFailure(created.authRef, 1, probe.revision, "observed"),
    ).toBe(true);
    expect(f.custody.observeAuthenticationFailure(created.authRef, 1, probe.revision, "late")).toBe(
      false,
    );
    expect(f.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 2,
      livePod: { verificationStatus: "auth-failed", verificationInProgress: false },
    });
    expect(invalidated).toHaveBeenCalledExactlyOnceWith(
      created.livePod.podId,
      2,
      "observed",
      "authentication-failed",
    );
    expect(secretRead).not.toHaveBeenCalled();
    expect(
      custodyErrorCode(() => f.executionResolver.resolveForExecution(created.authRef, 1)),
    ).toBe("credential-changed");
  });

  it("does not revoke a newer, pending or deleted verification from a stale response", () => {
    const invalidated = vi.fn();
    const f = custodyOverFakes(invalidated);
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    expect(f.custody.observeAuthenticationFailure(created.authRef, 1, 0)).toBe(false);
    const first = f.custody.beginVerification(created.authRef);
    assert(first);
    expect(f.custody.observeAuthenticationFailure(created.authRef, 1, first.revision)).toBe(false);
    f.custody.finishVerification(created.authRef, 1, first.revision, "ok");
    const newer = f.custody.beginVerification(created.authRef);
    assert(newer);
    f.custody.finishVerification(created.authRef, 1, newer.revision, "ok");
    expect(f.custody.observeAuthenticationFailure(created.authRef, 1, first.revision)).toBe(false);
    expect(f.custody.observeAuthenticationFailure(created.authRef, 2, newer.revision)).toBe(false);
    expect(invalidated).not.toHaveBeenCalled();
    f.custody.delete(created.authRef);
    invalidated.mockClear();
    expect(f.custody.observeAuthenticationFailure(created.authRef, 1, newer.revision)).toBe(false);
    expect(invalidated).not.toHaveBeenCalled();
  });

  it("advances the authorization generation on failed verification and refuses stale success", () => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    const check = f.custody.beginVerification(created.authRef);
    assert(check);
    expect(f.custody.finishVerification(created.authRef, 1, check.revision, "auth-failed")).toBe(
      true,
    );
    expect(f.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 2,
      livePod: { verificationStatus: "auth-failed" },
    });
    expect(f.custody.finishVerification(created.authRef, 1, check.revision, "ok")).toBe(false);
  });
});

// Serializes every reachable property of a thrown error (message, details, stack, cause chain)
// so the token-absence assertions cover the full diagnosable surface.
function describeThrown(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    const parts: string[] = [];
    let current: unknown = error;
    while (current !== undefined && current !== null) {
      if (current instanceof Error) {
        parts.push(current.name, current.message, current.stack ?? "");
        if (current instanceof AtlassianCredentialCustodyError) {
          parts.push(current.code, current.details.join("; "));
        }
        current = current.cause;
      } else {
        parts.push(JSON.stringify(current));
        current = undefined;
      }
    }
    return parts.join("\n");
  }
  throw new Error("expected the operation to throw");
}

describe("Live Pod credential updates", () => {
  it("rejects impossible pending-custody states in retained metadata", () => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    assert(created.deployment === "data-center" && created.livePod);
    for (const changed of [
      { credentialOperation: "unknown" },
      { credentialOperation: "replace-token", verificationStatus: "ok" },
      { credentialOperation: "delete", verificationInProgress: true },
    ])
      expect(
        isAtlassianCredentialMetadata({ ...created, livePod: { ...created.livePod, ...changed } }),
      ).toBe(false);
  });

  it.each([
    {},
    { expectedGeneration: 0, displayName: "Name" },
    { expectedGeneration: 1, displayName: "" },
    { expectedGeneration: 1, apiToken: "short" },
    { expectedGeneration: 1, apiToken: SYNTHETIC_TOKEN, baseUrl: "https://other.invalid" },
    { expectedGeneration: 1, displayName: "Name", ownerDigest: "b".repeat(64) },
  ])("rejects invalid update fields before either store changes", (input) => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    const write = vi.spyOn(f.vault, "set");
    expect(custodyErrorCode(() => f.custody.updateLivePod(created.authRef, input))).toBe(
      "invalid-input",
    );
    expect(write).not.toHaveBeenCalled();
    expect(f.custody.getMetadata(created.authRef)).toEqual(created);
  });

  it("does not touch ciphertext when the pending generation cannot be persisted", () => {
    const f = custodyOverFakes();
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    const write = vi.spyOn(f.vault, "set");
    vi.spyOn(f.metadataStore, "insert").mockImplementation(() => {
      throw new Error("Synthetic metadata failure");
    });
    expect(() =>
      f.custody.updateLivePod(created.authRef, {
        expectedGeneration: 1,
        apiToken: SYNTHETIC_TOKEN + "next",
      }),
    ).toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(f.custody.getMetadata(created.authRef)).toEqual(created);
  });

  it("retries durable deletion without allowing rename, replacement or another verification", () => {
    const invalidated = vi.fn();
    const f = custodyOverFakes(invalidated);
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    vi.spyOn(f.metadataStore, "delete").mockImplementationOnce(() => {
      throw new Error("Synthetic cleanup failure");
    });
    expect(() => f.custody.delete(created.authRef)).toThrow();
    const pending = f.custody.getMetadata(created.authRef);
    expect(() =>
      f.custody.updateLivePod(created.authRef, { expectedGeneration: 2, displayName: "Restore" }),
    ).toThrow();
    expect(() =>
      f.custody.updateLivePod(created.authRef, {
        expectedGeneration: 2,
        apiToken: SYNTHETIC_TOKEN,
      }),
    ).toThrow();
    expect(() => f.custody.beginVerification(created.authRef)).toThrow();
    expect(f.custody.getMetadata(created.authRef)).toEqual(pending);
    expect(f.custody.delete(created.authRef)).toBe(true);
    expect(f.vault.entries.size).toBe(0);
    expect(f.custody.getMetadata(created.authRef)).toBeUndefined();
    expect(invalidated).toHaveBeenCalledTimes(2);
  });

  it("retains Pod identity on replacement, revokes old probes/transports and keeps rename authority stable", () => {
    const invalidated = vi.fn();
    const f = custodyOverFakes(invalidated);
    const created = f.custody.create(livePodInput(), "a".repeat(64));
    const probe = f.custody.beginVerification(created.authRef);
    assert(probe);
    const replaced = f.custody.updateLivePod(created.authRef, {
      expectedGeneration: 1,
      apiToken: SYNTHETIC_TOKEN + "replacement",
    });
    expect(replaced).toMatchObject({
      authRef: created.authRef,
      generation: 2,
      livePod: { verificationStatus: "unverified", verificationInProgress: false },
    });
    assert(created.deployment === "data-center" && created.livePod);
    assert(replaced.deployment === "data-center" && replaced.livePod);
    expect(replaced.livePod.podId).toBe(created.livePod.podId);
    expect(replaced.livePod.credentialOperation).toBeUndefined();
    expect(invalidated).toHaveBeenCalledExactlyOnceWith(created.livePod.podId, 2, undefined);
    expect(f.custody.finishVerification(created.authRef, 1, probe.revision, "ok")).toBe(false);
    expect(() => f.executionResolver.resolveForExecution(created.authRef, 1)).toThrow();
    expect(f.executionResolver.resolveForExecution(created.authRef, 2).apiToken).toBe(
      SYNTHETIC_TOKEN + "replacement",
    );
    const renamed = f.custody.updateLivePod(created.authRef, {
      expectedGeneration: 2,
      displayName: "Renamed Jira",
    });
    expect(renamed).toEqual({ ...replaced, displayName: "Renamed Jira" });
    expect(invalidated).toHaveBeenCalledTimes(1);
    expect(() =>
      f.custody.updateLivePod(created.authRef, {
        expectedGeneration: 1,
        apiToken: SYNTHETIC_TOKEN,
      }),
    ).toThrow();
  });

  it.each(["vault-write", "metadata-settlement"])(
    "fails closed across restart after %s failure",
    (failure) => {
      const f = custodyOverFakes();
      const created = f.custody.create(livePodInput(), "a".repeat(64));
      const realInsert = f.metadataStore.insert;
      const realSet = f.vault.set;
      if (failure === "vault-write")
        vi.spyOn(f.vault, "set").mockImplementation(() => {
          throw new Error("Synthetic storage failure");
        });
      else
        vi.spyOn(f.metadataStore, "insert").mockImplementation((row) => {
          if (row.deployment === "data-center" && row.livePod?.credentialOperation === undefined)
            throw new Error("Synthetic settlement failure");
          realInsert(row);
        });
      expect(() =>
        f.custody.updateLivePod(created.authRef, {
          expectedGeneration: 1,
          apiToken: SYNTHETIC_TOKEN + "new",
        }),
      ).toThrow();
      const reopened = createAtlassianCredentialCustody({
        vault: f.vault,
        metadataStore: f.metadataStore,
      });
      const read = vi.spyOn(f.vault, "get");
      expect(
        custodyErrorCode(() => reopened.executionResolver.resolveForExecution(created.authRef, 2)),
      ).toBe("credential-changed");
      expect(() => reopened.custody.beginVerification(created.authRef, 2)).toThrow();
      expect(read).not.toHaveBeenCalled();
      expect(reopened.custody.getMetadata(created.authRef)).toMatchObject({
        generation: 2,
        livePod: { credentialOperation: "replace-token", verificationStatus: "unverified" },
      });
      vi.spyOn(f.vault, "set").mockImplementation(realSet);
      vi.spyOn(f.metadataStore, "insert").mockImplementation(realInsert);
      const repaired = reopened.custody.updateLivePod(created.authRef, {
        expectedGeneration: 2,
        apiToken: SYNTHETIC_TOKEN + "repaired",
      });
      expect(repaired.generation).toBe(3);
      expect(reopened.executionResolver.resolveForExecution(created.authRef, 3).apiToken).toBe(
        SYNTHETIC_TOKEN + "repaired",
      );
    },
  );
});

describe("createAtlassianCredentialCustody — create", () => {
  it("mints a contract-shaped authRef, seals the secret, and returns metadata only", () => {
    const { custody, vault } = custodyOverFakes();
    const metadata = custody.create(createInput());
    expect(isAtlassianConnectorAuthRef(metadata.authRef)).toBe(true);
    expect(isAtlassianCredentialMetadata(metadata)).toBe(true);
    expect(metadata.provider).toBe("jira");
    expect(metadata.displayName).toBe("Team Jira");
    expect(metadata.baseUrl).toBe("https://acme.example");
    expect(metadata.authScheme).toBe("basic-api-token");
    expect(metadata.createdAt).toBe(1_700_000_000_000);
    expect(vault.entries.get(metadata.authRef)).toContain("basic-api-token");
    // Write-only surface: the returned metadata never carries the secret or the account email.
    const serialized = JSON.stringify(metadata);
    expect(serialized).not.toContain(SYNTHETIC_TOKEN);
    expect(serialized).not.toContain(SYNTHETIC_EMAIL);
  });

  it("mints a distinct authRef per credential", () => {
    const { custody } = custodyOverFakes();
    const first = custody.create(createInput());
    const second = custody.create(createInput({ displayName: "Second Jira" }));
    expect(first.authRef).not.toBe(second.authRef);
  });

  it.each([
    ["non-object input", 42],
    ["missing provider", createInput({ provider: undefined })],
    ["unknown provider", createInput({ provider: "bitbucket" })],
    ["unsafe display name (URL marker)", createInput({ displayName: "see https://x" })],
    ["oversized display name", createInput({ displayName: "x".repeat(101) })],
    ["http base URL", createInput({ baseUrl: "http://acme.example" })],
    ["base URL with userinfo", createInput({ baseUrl: "https://user:pw@acme.example" })],
    ["base URL with query", createInput({ baseUrl: "https://acme.example?x=1" })],
    ["base URL with fragment", createInput({ baseUrl: "https://acme.example#x" })],
    ["oversized base URL", createInput({ baseUrl: `https://a.example/${"x".repeat(2048)}` })],
    ["email without @", createInput({ accountEmail: "not-an-email" })],
    ["email with whitespace", createInput({ accountEmail: "a b@example.com" })],
    ["oversized email", createInput({ accountEmail: `${"a".repeat(70)}@example.com` })],
    ["empty token", createInput({ apiToken: "" })],
    ["short token", createInput({ apiToken: "short" })],
    ["oversized token", createInput({ apiToken: "x".repeat(1025) })],
    ["token with CRLF (header injection)", createInput({ apiToken: "abcd1234\r\nX-Evil: 1" })],
    ["token with spaces", createInput({ apiToken: "abcd 1234 5678" })],
    ["non-string token", createInput({ apiToken: 12345678 })],
    ["unknown extra key", createInput({ tokenBackup: SYNTHETIC_TOKEN })],
    ["junk auth scheme", createInput({ authScheme: "oauth" })],
  ])("rejects %s with invalid-input and persists nothing", (_label, input) => {
    const { custody, vault, metadataStore } = custodyOverFakes();
    expect(
      custodyErrorCode(() => {
        custody.create(input);
      }),
    ).toBe("invalid-input");
    expect(vault.entries.size).toBe(0);
    expect(metadataStore.rows.size).toBe(0);
  });

  it("rejects bearer-pat without explicit Data Center selection", () => {
    const { custody, vault } = custodyOverFakes();
    expect(
      custodyErrorCode(() => {
        custody.create(createInput({ authScheme: "bearer-pat" }));
      }),
    ).toBe("unsupported-auth-scheme");
    expect(vault.entries.size).toBe(0);
  });

  it("resolves a Data Center PAT only through the execution resolver as a Bearer header", () => {
    const { custody, executionResolver, vault } = custodyOverFakes();
    const metadata = custody.create({
      provider: "jira",
      deployment: "data-center",
      authScheme: "bearer-pat",
      displayName: "Lab Jira",
      baseUrl: "https://jira.example/context",
      apiToken: SYNTHETIC_TOKEN,
    });
    expect(metadata).toMatchObject({
      deployment: "data-center",
      generation: 1,
      authScheme: "bearer-pat",
    });
    expect(JSON.stringify(metadata)).not.toContain(SYNTHETIC_TOKEN);
    const resolved = executionResolver.resolveForExecution(metadata.authRef);
    expect(resolved).toEqual({ scheme: "bearer-pat", apiToken: SYNTHETIC_TOKEN });
    expect(atlassianAuthorizationHeaderValue(resolved)).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
    expect(vault.entries.size).toBe(1);
  });

  it.each([
    { provider: "confluence" },
    { deployment: "cloud" },
    { accountEmail: SYNTHETIC_EMAIL },
    { authScheme: "basic-api-token", accountEmail: SYNTHETIC_EMAIL },
  ])("refuses a mismatched Data Center credential variant", (override) => {
    const { custody, vault } = custodyOverFakes();
    expect(() =>
      custody.create({
        provider: "jira",
        deployment: "data-center",
        authScheme: "bearer-pat",
        displayName: "Lab Jira",
        baseUrl: "https://jira.example",
        apiToken: SYNTHETIC_TOKEN,
        ...override,
      }),
    ).toThrow(AtlassianCredentialCustodyError);
    expect(vault.entries.size).toBe(0);
  });

  it("never echoes submitted values (token, email) through validation errors", () => {
    const { custody } = custodyOverFakes();
    const thrown = describeThrown(() => {
      custody.create(createInput({ provider: "bitbucket" }));
    });
    expect(thrown).not.toContain(SYNTHETIC_TOKEN);
    expect(thrown).not.toContain(SYNTHETIC_EMAIL);
  });

  it("never echoes a hostile field NAME (a potential secret carrier) through validation errors", () => {
    const { custody } = custodyOverFakes();
    const thrown = describeThrown(() => {
      custody.create(createInput({ [SYNTHETIC_TOKEN]: true }));
    });
    expect(thrown).toContain("invalid-input");
    expect(thrown).not.toContain(SYNTHETIC_TOKEN);
  });

  it("wraps a vault write failure as vault-unavailable without inserting metadata or leaking the token", () => {
    const vault = inMemoryVault();
    const metadataStore = inMemoryMetadataStore();
    const failingVault: AtlassianCredentialVaultPort = {
      ...vault,
      set: (): void => {
        throw new Error("disk full");
      },
    };
    const { custody } = createAtlassianCredentialCustody({ vault: failingVault, metadataStore });
    const thrown = describeThrown(() => custody.create(createInput()));
    expect(thrown).toContain("vault-unavailable");
    expect(thrown).not.toContain(SYNTHETIC_TOKEN);
    expect(metadataStore.rows.size).toBe(0);
  });

  it("removes the sealed secret again when the metadata insert fails", () => {
    const vault = inMemoryVault();
    const metadataStore = inMemoryMetadataStore();
    const failingStore: AtlassianCredentialMetadataStore = {
      ...metadataStore,
      insert: (): void => {
        throw new Error("metadata store unavailable");
      },
    };
    const { custody } = createAtlassianCredentialCustody({ vault, metadataStore: failingStore });
    expect(() => custody.create(createInput())).toThrow("metadata store unavailable");
    expect(vault.entries.size).toBe(0);
  });

  // KEIKO-0826: no cap previously existed on the number of stored credentials/connectors a caller
  // who can already reach the credential-creation route could create. The cap check reads only
  // deps.metadataStore.list().length, so a length-only stub (not schema-valid rows) is sufficient
  // and keeps these tests independent of the metadata shape.
  it("rejects create() once the storage cap is reached, without writing to the vault or metadata store", () => {
    const vault = inMemoryVault();
    const atCapStore: AtlassianCredentialMetadataStore = {
      insert: (): void => {
        throw new Error("create() must reject before ever calling insert() once at the cap");
      },
      get: (): undefined => undefined,
      list: (): readonly AtlassianCredentialMetadata[] =>
        Array.from(
          { length: ATLASSIAN_CREDENTIAL_CUSTODY_MAX_ENTRIES },
          () => ({}) as AtlassianCredentialMetadata,
        ),
      delete: (): boolean => false,
    };
    const { custody } = createAtlassianCredentialCustody({ vault, metadataStore: atCapStore });
    expect(
      custodyErrorCode(() => {
        custody.create(createInput());
      }),
    ).toBe("credential-limit-exceeded");
    expect(vault.entries.size).toBe(0);
  });

  it("allows create() one entry below the cap — boundary exact", () => {
    const vault = inMemoryVault();
    const belowCapStore: AtlassianCredentialMetadataStore = {
      insert: (): void => {
        /* accepted */
      },
      get: (): undefined => undefined,
      list: (): readonly AtlassianCredentialMetadata[] =>
        Array.from(
          { length: ATLASSIAN_CREDENTIAL_CUSTODY_MAX_ENTRIES - 1 },
          () => ({}) as AtlassianCredentialMetadata,
        ),
      delete: (): boolean => false,
    };
    const { custody } = createAtlassianCredentialCustody({ vault, metadataStore: belowCapStore });
    expect(() => custody.create(createInput())).not.toThrow();
    expect(vault.entries.size).toBe(1);
  });
});

describe("createAtlassianCredentialCustody — list / getMetadata / delete", () => {
  it("lists metadata sorted by creation time and never the secret", () => {
    // KEIKO-0403/#2903 audit: a stepping-forward clock alone is still tautological — when every
    // create() call gets a LATER createdAt than the one before it, insertion order and
    // createdAt-sorted order are identical, so `[...metadataStore.list()]` (i.e. deleting `.sort()`
    // entirely) satisfies every assertion below just as well as a real sort does. The clock here
    // steps BACKWARD for the second create(), so the record inserted SECOND gets an EARLIER
    // createdAt than the record inserted FIRST: insertion order is [first, second] but the correct
    // sorted order is [second, first]. Only a comparator that genuinely sorts by createdAt can
    // produce that reversal.
    const vault = inMemoryVault();
    const metadataStore = inMemoryMetadataStore();
    const clockSequence = [1_700_000_002_000, 1_700_000_000_000];
    let callIndex = 0;
    const { custody } = createAtlassianCredentialCustody({
      vault,
      metadataStore,
      now: (): number => {
        const value = clockSequence[callIndex];
        callIndex += 1;
        return value ?? 1_700_000_004_000;
      },
    });
    const first = custody.create(createInput());
    const second = custody.create(
      createInput({ displayName: "Confluence Docs", provider: "confluence" }),
    );
    const listed = custody.list();
    expect(listed).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toContain(SYNTHETIC_TOKEN);
    expect(JSON.stringify(listed)).not.toContain(SYNTHETIC_EMAIL);
    expect(listed.every((entry) => isAtlassianCredentialMetadata(entry))).toBe(true);
    // second.createdAt < first.createdAt (asserted from the create() return values, never a
    // locally re-derived formula) — a real sort must therefore REVERSE insertion order.
    expect(second.createdAt).toBeLessThan(first.createdAt);
    expect(listed.map((entry) => entry.authRef)).toEqual([second.authRef, first.authRef]);
    expect(listed[0]?.createdAt).toBeLessThan(listed[1]?.createdAt ?? Number.POSITIVE_INFINITY);

    // Companion: the reversal is not an artifact of which provider is created first — swapping
    // which credential receives the earlier timestamp still yields ascending-createdAt output.
    const otherVault = inMemoryVault();
    const otherStore = inMemoryMetadataStore();
    const otherClockSequence = [1_800_000_002_000, 1_800_000_000_000];
    let otherCallIndex = 0;
    const { custody: otherCustody } = createAtlassianCredentialCustody({
      vault: otherVault,
      metadataStore: otherStore,
      now: (): number => {
        const value = otherClockSequence[otherCallIndex];
        otherCallIndex += 1;
        return value ?? 1_800_000_004_000;
      },
    });
    const insertedFirst = otherCustody.create(
      createInput({ displayName: "Confluence Docs", provider: "confluence" }),
    );
    const insertedSecond = otherCustody.create(createInput());
    const otherListed = otherCustody.list();
    expect(insertedSecond.createdAt).toBeLessThan(insertedFirst.createdAt);
    expect(otherListed.map((entry) => entry.authRef)).toEqual([
      insertedSecond.authRef,
      insertedFirst.authRef,
    ]);
  });

  it("getMetadata answers undefined for malformed and unknown refs", () => {
    const { custody } = custodyOverFakes();
    expect(custody.getMetadata("not-a-ref")).toBeUndefined();
    expect(custody.getMetadata(`atlassian-cred:${"A".repeat(22)}`)).toBeUndefined();
  });

  it("list's comparator reports a record equal to itself as 0, not 1 (KEIKO-0810)", () => {
    // The former two-way ternary tie-breaker (left.authRef < right.authRef ? -1 : 1) evaluated
    // compare(a, a) as 1 — "a is greater than itself" — which is not a valid total order and
    // risks an implementation-defined Array.prototype.sort outcome. Direct assertion on the
    // extracted comparator, since sorting a 2-element array of identical objects does not
    // reliably reproduce the defect under every engine's sort implementation (V8's TimSort in
    // particular tolerates the inconsistency at small sizes, per the finding's own analysis).
    const metadata = custodyOverFakes().custody.create(createInput());
    expect(compareAtlassianCredentialMetadata(metadata, metadata)).toBe(0);
    // Two independent, structurally-equal records (same createdAt and authRef by construction)
    // must also compare equal.
    const clone: AtlassianCredentialMetadata = { ...metadata };
    expect(compareAtlassianCredentialMetadata(metadata, clone)).toBe(0);
    expect(compareAtlassianCredentialMetadata(clone, metadata)).toBe(0);
  });

  it("delete removes ciphertext and metadata; the authRef is invalidated", () => {
    const { custody, executionResolver, vault, metadataStore } = custodyOverFakes();
    const metadata = custody.create(createInput());
    expect(custody.delete(metadata.authRef)).toBe(true);
    expect(vault.entries.has(metadata.authRef)).toBe(false);
    expect(metadataStore.rows.has(metadata.authRef)).toBe(false);
    expect(custody.delete(metadata.authRef)).toBe(false);
    // Subsequent resolution fails closed with a content-free reason.
    const thrown = describeThrown(() => executionResolver.resolveForExecution(metadata.authRef));
    expect(thrown).toContain("credential-not-found");
    expect(thrown).not.toContain(SYNTHETIC_TOKEN);
  });

  it("delete fails closed (metadata retained) when the vault delete throws", () => {
    const vault = inMemoryVault();
    const metadataStore = inMemoryMetadataStore();
    const { custody } = createAtlassianCredentialCustody({ vault, metadataStore });
    const metadata = custody.create(createInput());
    const brokenVault: AtlassianCredentialVaultPort = {
      ...vault,
      delete: (): void => {
        throw new Error("vault locked");
      },
    };
    const { custody: broken } = createAtlassianCredentialCustody({
      vault: brokenVault,
      metadataStore,
    });
    expect(
      custodyErrorCode(() => {
        broken.delete(metadata.authRef);
      }),
    ).toBe("vault-unavailable");
    expect(metadataStore.rows.has(metadata.authRef)).toBe(true);
  });

  it("delete rejects malformed refs without touching the vault", () => {
    const { custody, vault } = custodyOverFakes();
    custody.create(createInput());
    expect(custody.delete("atlassian-cred:short")).toBe(false);
    expect(vault.entries.size).toBe(1);
  });
});

describe("createAtlassianCredentialCustody — resolveForExecution", () => {
  it("resolves the sealed credential for the execution path only", () => {
    const { custody, executionResolver } = custodyOverFakes();
    const metadata = custody.create(createInput());
    const resolved = executionResolver.resolveForExecution(metadata.authRef);
    assert(resolved.scheme === "basic-api-token");
    expect(resolved.accountEmail).toBe(SYNTHETIC_EMAIL);
    expect(resolved.apiToken).toBe(SYNTHETIC_TOKEN);
  });

  it("fails closed on malformed refs, unknown refs, and metadata-without-ciphertext", () => {
    const { custody, executionResolver, vault } = custodyOverFakes();
    expect(custodyErrorCode(() => executionResolver.resolveForExecution("junk"))).toBe(
      "credential-not-found",
    );
    expect(
      custodyErrorCode(() =>
        executionResolver.resolveForExecution(`atlassian-cred:${"B".repeat(22)}`),
      ),
    ).toBe("credential-not-found");
    const metadata = custody.create(createInput());
    vault.entries.delete(metadata.authRef);
    expect(custodyErrorCode(() => executionResolver.resolveForExecution(metadata.authRef))).toBe(
      "credential-not-found",
    );
  });

  it("fails closed with credential-unreadable on a corrupt or mismatched envelope", () => {
    const { custody, executionResolver, vault } = custodyOverFakes();
    const metadata = custody.create(createInput());
    vault.entries.set(metadata.authRef, "not json");
    expect(custodyErrorCode(() => executionResolver.resolveForExecution(metadata.authRef))).toBe(
      "credential-unreadable",
    );
    vault.entries.set(metadata.authRef, JSON.stringify({ schemaVersion: "1", scheme: "other" }));
    expect(custodyErrorCode(() => executionResolver.resolveForExecution(metadata.authRef))).toBe(
      "credential-unreadable",
    );
  });
});

describe("createAtlassianCredentialCustody — metadata re-validation on read (KEIKO-0894)", () => {
  it("never lets a tainted stored metadata record (extra key) through getMetadata, list, or resolveForExecution", () => {
    // The vault side (parseSecretEnvelope) already re-validates the sealed envelope on every read;
    // the metadata side previously trusted deps.metadataStore unconditionally. Simulates a
    // corrupted, hand-edited, or non-conforming store by directly writing a record carrying an
    // extra key that fails isAtlassianCredentialMetadata's fail-closed key allowlist — the exact
    // carrier class the allowlist exists to stop.
    const { custody, executionResolver, vault, metadataStore } = custodyOverFakes();
    const metadata = custody.create(createInput());
    const tainted = {
      ...metadata,
      apiToken: "should-never-reach-a-metadata-projection",
    };
    metadataStore.rows.set(metadata.authRef, tainted);

    expect(custody.getMetadata(metadata.authRef)).toBeUndefined();
    // list() silently drops the tainted row rather than failing every other credential closed
    // too (the documented choice for this UI-facing surface — see the list() comment in source).
    expect(custody.list()).toHaveLength(0);
    expect(custodyErrorCode(() => executionResolver.resolveForExecution(metadata.authRef))).toBe(
      "credential-not-found",
    );
    // The vault/secret side is untouched by this corruption and never leaks through the failure.
    expect(vault.entries.has(metadata.authRef)).toBe(true);
  });

  it("still returns a well-formed stored record unchanged (no false positive)", () => {
    const { custody, executionResolver } = custodyOverFakes();
    const metadata = custody.create(createInput());
    expect(custody.getMetadata(metadata.authRef)).toStrictEqual(metadata);
    expect(custody.list()).toStrictEqual([metadata]);
    expect(executionResolver.resolveForExecution(metadata.authRef).scheme).toBe("basic-api-token");
  });
});

describe("atlassianAuthorizationHeaderValue", () => {
  it("builds the Basic header from email:token", () => {
    const value = atlassianAuthorizationHeaderValue({
      scheme: "basic-api-token",
      accountEmail: SYNTHETIC_EMAIL,
      apiToken: SYNTHETIC_TOKEN,
    });
    const decoded = Buffer.from(value.replace("Basic ", ""), "base64").toString("utf8");
    expect(value.startsWith("Basic ")).toBe(true);
    expect(decoded).toBe(`${SYNTHETIC_EMAIL}:${SYNTHETIC_TOKEN}`);
  });
});

describe("ciphertext on disk — real keiko-security vault", () => {
  let tempDir: string;

  beforeEach(() => {
    // realpath: on macOS tmpdir() lives under the /var -> /private/var symlink, which the vault's
    // symlink-refusing write path correctly rejects.
    tempDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-atlassian-custody-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists no token or email plaintext in the vault store bytes", () => {
    const storePath = join(tempDir, "atlassian-connector-credentials.vault");
    const vault = createLocalSecretVault({ key: randomBytes(32), storePath });
    const metadataStore = inMemoryMetadataStore();
    const { custody, executionResolver } = createAtlassianCredentialCustody({
      vault,
      metadataStore,
    });

    const metadata = custody.create(createInput());
    const persistedBytes = readFileSync(storePath, "utf8");
    expect(persistedBytes).not.toContain(SYNTHETIC_TOKEN);
    expect(persistedBytes).not.toContain(SYNTHETIC_EMAIL);
    expect(persistedBytes).toContain(metadata.authRef);

    // The sealed entry round-trips through the execution resolver only.
    const resolved = executionResolver.resolveForExecution(metadata.authRef);
    expect(resolved.apiToken).toBe(SYNTHETIC_TOKEN);

    // Deletion removes the ciphertext from disk (empty vault stores are removed entirely).
    custody.delete(metadata.authRef);
    expect(vault.get(metadata.authRef)).toBeUndefined();
  });
});
