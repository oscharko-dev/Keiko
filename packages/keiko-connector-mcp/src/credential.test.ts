import { expect, it, vi } from "vitest";
import * as keychain from "@oscharko-dev/keiko-security/macos-keychain";
import { connectorCredential } from "./credential.js";

vi.mock("@oscharko-dev/keiko-security/macos-keychain", { spy: true });

it.each(["absent", "unavailable"] as const)(
  "fails closed when the keychain result is %s",
  (kind) => {
    const read = vi.spyOn(keychain, "readMacosKeychainSecret").mockReturnValueOnce({ kind });
    try {
      expect(() =>
        connectorCredential(
          { kind: "keychain", service: "synthetic-connector", account: "fixture" },
          { write: vi.fn() },
        ),
      ).toThrow(/usable token/u);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      read.mockRestore();
    }
  },
);

it.each(["short", "has spaces", "x".repeat(4097)])(
  "discards an invalid environment credential",
  (secret) => {
    const name = "KEIKO_STANDALONE_INVALID_CREDENTIAL";
    vi.stubEnv(name, secret);
    try {
      expect(() => connectorCredential({ kind: "environment", name }, { write: vi.fn() })).toThrow(
        /usable token/u,
      );
      expect(process.env[name]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
