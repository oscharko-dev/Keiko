import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS,
  openCodeRuntimeApprovalKeyId,
  signOpenCodeRuntimeApproval,
  verifyOpenCodeRuntimeApproval,
  type OpenCodeRuntimeApprovalTrustedKey,
} from "./opencode-runtime-approval-trust.js";

const SIGNED_AT = "2026-12-12T06:00:00.000Z";

function keyPair(type: "ed25519" | "ed448" = "ed25519"): {
  readonly privateKeyPem: string;
  readonly trustedKey: OpenCodeRuntimeApprovalTrustedKey;
} {
  const { privateKey, publicKey } =
    type === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("ed448");
  const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }),
    trustedKey: {
      keyId: type === "ed25519" ? openCodeRuntimeApprovalKeyId(publicKeyPem) : "0".repeat(64),
      publicKeyPem,
    },
  };
}

const APPROVAL = { schemaVersion: 1, upstream: { version: "2.5.2" }, target: "macos-arm64" };

describe("OpenCode runtime approval trust", () => {
  it("trusts exactly the owner's key, whose id is its own SPKI digest", () => {
    expect(KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS).toHaveLength(1);
    for (const key of KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS) {
      expect(openCodeRuntimeApprovalKeyId(key.publicKeyPem)).toBe(key.keyId);
    }
  });

  it("refuses an approval signed by any other key under the shipped trust", () => {
    const owner = keyPair();
    const signed = signOpenCodeRuntimeApproval(APPROVAL, {
      privateKeyPem: owner.privateKeyPem,
      signedAt: SIGNED_AT,
    });
    expect(
      verifyOpenCodeRuntimeApproval(signed, KEIKO_OPENCODE_RUNTIME_APPROVAL_TRUSTED_KEYS),
    ).toEqual({ ok: false, reason: "key-untrusted" });
  });

  it("admits the exact approval its trusted key signed", () => {
    const owner = keyPair();
    const signed = JSON.parse(
      JSON.stringify(
        signOpenCodeRuntimeApproval(APPROVAL, {
          privateKeyPem: owner.privateKeyPem,
          signedAt: SIGNED_AT,
        }),
      ),
    ) as unknown;
    expect(verifyOpenCodeRuntimeApproval(signed, [owner.trustedKey])).toEqual({
      ok: true,
      keyId: owner.trustedKey.keyId,
      approval: APPROVAL,
    });
  });

  it("refuses a changed approval, a changed signing time and another key's signature", () => {
    const owner = keyPair();
    const stranger = keyPair();
    const signed = signOpenCodeRuntimeApproval(APPROVAL, {
      privateKeyPem: owner.privateKeyPem,
      signedAt: SIGNED_AT,
    });
    const changed = { ...signed, approval: { ...APPROVAL, target: "windows-x64" } };
    expect(verifyOpenCodeRuntimeApproval(changed, [owner.trustedKey])).toEqual({
      ok: false,
      reason: "signature-invalid",
    });
    const retimed = { ...signed, trust: { ...signed.trust, signedAt: "2026-12-13T06:00:00.000Z" } };
    expect(verifyOpenCodeRuntimeApproval(retimed, [owner.trustedKey])).toEqual({
      ok: false,
      reason: "signature-invalid",
    });
    const foreign = signOpenCodeRuntimeApproval(APPROVAL, {
      privateKeyPem: stranger.privateKeyPem,
      signedAt: SIGNED_AT,
    });
    expect(verifyOpenCodeRuntimeApproval(foreign, [owner.trustedKey])).toEqual({
      ok: false,
      reason: "key-untrusted",
    });
    // A trusted entry whose key id does not belong to its public key trusts nothing.
    const mislabelled = {
      keyId: stranger.trustedKey.keyId,
      publicKeyPem: owner.trustedKey.publicKeyPem,
    };
    expect(verifyOpenCodeRuntimeApproval(foreign, [mislabelled])).toEqual({
      ok: false,
      reason: "key-untrusted",
    });
  });

  it("refuses every malformed document before any key is consulted", () => {
    const owner = keyPair();
    const signed = signOpenCodeRuntimeApproval(APPROVAL, {
      privateKeyPem: owner.privateKeyPem,
      signedAt: SIGNED_AT,
    });
    const malformed: unknown[] = [
      undefined,
      null,
      [],
      "signed",
      { approval: APPROVAL },
      { ...signed, extra: true },
      { ...signed, approval: [APPROVAL] },
      { ...signed, trust: { ...signed.trust, role: "keiko-portable-release" } },
      { ...signed, trust: { ...signed.trust, algorithm: "rsa" } },
      { ...signed, trust: { ...signed.trust, schemaVersion: 2 } },
      { ...signed, trust: { ...signed.trust, keyId: "ABC" } },
      { ...signed, trust: { ...signed.trust, signedAt: "2026-12-12" } },
      { ...signed, trust: { ...signed.trust, signature: "not base64" } },
      { ...signed, trust: { ...signed.trust, expiresAt: SIGNED_AT } },
    ];
    for (const document of malformed) {
      expect(verifyOpenCodeRuntimeApproval(document, [owner.trustedKey])).toEqual({
        ok: false,
        reason: "document-malformed",
      });
    }
  });

  it("refuses, never throws on, an approval canonical JSON cannot hold", () => {
    const owner = keyPair();
    const signed = signOpenCodeRuntimeApproval(APPROVAL, {
      privateKeyPem: owner.privateKeyPem,
      signedAt: SIGNED_AT,
    });
    const parsed = JSON.parse(
      JSON.stringify(signed).replace('"approval":{', '"approval":{"extra":1e999,'),
    ) as unknown;
    expect(verifyOpenCodeRuntimeApproval(parsed, [owner.trustedKey])).toEqual({
      ok: false,
      reason: "document-malformed",
    });
  });

  it("signs only with an Ed25519 key at a canonical instant", () => {
    expect(() =>
      signOpenCodeRuntimeApproval(APPROVAL, {
        privateKeyPem: keyPair("ed448").privateKeyPem,
        signedAt: SIGNED_AT,
      }),
    ).toThrow(/Ed25519/u);
    expect(() =>
      signOpenCodeRuntimeApproval(APPROVAL, {
        privateKeyPem: keyPair().privateKeyPem,
        signedAt: "yesterday",
      }),
    ).toThrow(/canonical/u);
  });
});
