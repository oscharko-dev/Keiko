import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import * as admission from "../../packages/keiko-server/dist/coding-runtime/opencodeRuntimeAdmission.js";
import {
  OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256,
  OPENCODE_PINNED_VERSION,
} from "../../packages/keiko-contracts/dist/opencode-runtime-pins.js";
import * as trust from "../../packages/keiko-security/dist/opencode-runtime-approval-trust.js";
import { computePortableSidecarPayloadTreeDigest } from "../../packages/keiko-security/dist/portable-tree-attestation.js";
import { keygen, main, sign, verify } from "../opencode-runtime-approval.mjs";

const roots = [];
const [MAJOR, MINOR, PATCH] = OPENCODE_PINNED_VERSION.split(".").map(Number);
const NEWER = `${MAJOR}.${MINOR}.${PATCH + 1}`;
const EXECUTABLE = "#!/bin/sh\necho opencode newer\n";

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function runtimePackage(name = "@oscharko-dev/keiko-coding-runtime-darwin-arm64") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-approval-")));
  roots.push(root);
  write(join(root, "package.json"), JSON.stringify({ name }));
  const payload = join(root, "runtime", "opencode-compatible", "payload");
  write(join(payload, "bin", "opencode"), EXECUTABLE);
  write(join(payload, "evidence", "LICENSE"), "MIT\n");
  write(join(payload, "evidence", "sbom.cdx.json"), "{}\n");
  return root;
}

function deps(overrides = {}) {
  let stored;
  return {
    trust,
    admission,
    pinnedVersion: OPENCODE_PINNED_VERSION,
    treeDigest: computePortableSidecarPayloadTreeDigest,
    platform: "darwin",
    now: () => new Date("2026-12-12T06:00:00.000Z"),
    readKey: () => (stored === undefined ? { kind: "absent" } : { kind: "found", secret: stored }),
    // Like the keychain's create-only add: an existing item is left alone.
    createKey: (secret) => {
      if (stored !== undefined) return "exists";
      stored = secret;
      return "created";
    },
    ...overrides,
  };
}

const OPTIONS = {
  upstreamVersion: NEWER,
  commit: "d".repeat(40),
  rawSchemaSha256: "e".repeat(64),
  protocolSurfaceSha256: OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256,
};

describe("opencode-runtime-approval", () => {
  it("creates the key once and prints only its public half", async () => {
    const owner = deps();
    const printed = [];
    expect(await main(["keygen"], owner, (line) => printed.push(line))).toBe(0);
    expect(printed.join("\n")).toContain("BEGIN PUBLIC KEY");
    expect(printed.join("\n")).not.toContain("PRIVATE");
    const stored = owner.readKey();
    expect(printed.join("\n")).not.toContain(stored.secret);
    expect(() => keygen(owner)).toThrow(/already exists/u);
    expect(() => keygen(deps({ platform: "linux" }))).toThrow(/macOS keychain/u);
    let written = false;
    const locked = deps({
      readKey: () => ({ kind: "unavailable" }),
      createKey: () => {
        written = true;
        return "created";
      },
    });
    expect(() => keygen(locked)).toThrow(/did not answer/u);
    expect(written).toBe(false);
  });

  it("never replaces or prints over a key another keygen stored between the read and the write", async () => {
    const other = deps();
    keygen(other);
    const theirs = other.readKey().secret;
    // This run read "absent", then another run's key appeared before its create-only write.
    let reads = 0;
    const racing = deps({
      readKey: () => (reads++ === 0 ? { kind: "absent" } : { kind: "found", secret: theirs }),
      createKey: () => "exists",
    });
    const printed = [];
    await expect(main(["keygen"], racing, (line) => printed.push(line))).rejects.toThrow(
      /appeared in the keychain meanwhile/u,
    );
    expect(printed).toEqual([]);
    // A keychain that reports success yet holds another key prints nothing either.
    let lies = 0;
    const replaced = deps({
      readKey: () => (lies++ === 0 ? { kind: "absent" } : { kind: "found", secret: theirs }),
      createKey: () => "created",
    });
    expect(() => keygen(replaced)).toThrow(/holds a different key/u);
  });

  it("verifies only what a build of this pin admits: its qualification and a newer release", () => {
    const owner = deps();
    keygen(owner);
    const packageDir = runtimePackage();
    sign(packageDir, OPTIONS, owner);
    const approvalPath = join(packageDir, "runtime", "opencode-runtime-approval.json");
    const signed = JSON.parse(readFileSync(approvalPath, "utf8")).approval;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" });
    const publicKeyPem = publicKey.export({ format: "pem", type: "spki" });
    const resign = (body) => {
      const document = trust.signOpenCodeRuntimeApproval(body, {
        privateKeyPem,
        signedAt: "2026-12-12T06:00:00.000Z",
      });
      writeFileSync(approvalPath, JSON.stringify(document));
    };
    resign(signed);
    expect(verify(packageDir, { publicKeyPem }, owner)).toMatchObject({ ok: true });
    // Qualified against an earlier pin with the same surface: an installed build refuses it.
    resign({
      ...signed,
      qualifiedAgainst: { ...signed.qualifiedAgainst, version: `${MAJOR}.${MINOR}.${PATCH - 1}` },
    });
    expect(verify(packageDir, { publicKeyPem }, owner)).toEqual({
      ok: false,
      reason: "qualification-mismatch",
    });
    // Not newer than this build's pin.
    resign({
      ...signed,
      upstream: {
        ...signed.upstream,
        version: OPENCODE_PINNED_VERSION,
        tag: `v${OPENCODE_PINNED_VERSION}`,
      },
    });
    expect(verify(packageDir, { publicKeyPem }, owner)).toEqual({
      ok: false,
      reason: "not-newer",
    });
  });

  it("signs a package that Keiko then admits with the owner's public key", () => {
    const owner = deps();
    const { publicKeyPem, keyId } = keygen(owner);
    const packageDir = runtimePackage();
    expect(sign(packageDir, OPTIONS, owner)).toMatchObject({ keyId, version: NEWER });
    expect(verify(packageDir, { publicKeyPem }, owner)).toEqual({
      ok: true,
      keyId,
      version: NEWER,
    });
    // The shipped trust holds only the owner key, so a stranger's signature is refused.
    expect(verify(packageDir, {}, owner)).toEqual({ ok: false, reason: "key-untrusted" });
    const document = JSON.parse(
      readFileSync(join(packageDir, "runtime", "opencode-runtime-approval.json"), "utf8"),
    );
    expect(document.approval.payload.executableTreeSha256).toBe(
      computePortableSidecarPayloadTreeDigest([
        {
          relativePath: "bin/opencode",
          sha256: createHash("sha256").update(EXECUTABLE).digest("hex"),
        },
      ]),
    );
    expect(() => sign(packageDir, OPTIONS, owner)).toThrow(/already carries/u);
    write(join(packageDir, "runtime", "opencode-compatible", "payload", "bin", "opencode"), "x");
    expect(verify(packageDir, { publicKeyPem }, owner)).toEqual({
      ok: false,
      reason: "payload-mismatch",
    });
  });

  it("refuses to sign what Keiko would refuse", () => {
    const owner = deps();
    keygen(owner);
    const packageDir = runtimePackage();
    expect(() =>
      sign(packageDir, { ...OPTIONS, protocolSurfaceSha256: "0".repeat(64) }, owner),
    ).toThrow(/needs a Keiko release/u);
    expect(() =>
      sign(packageDir, { ...OPTIONS, upstreamVersion: OPENCODE_PINNED_VERSION }, owner),
    ).toThrow(/newer than/u);
    expect(() => sign(packageDir, { ...OPTIONS, commit: "abc" }, owner)).toThrow(/--commit/u);
    expect(() => sign(runtimePackage("other-package"), OPTIONS, owner)).toThrow(/not a Keiko/u);
    expect(() => sign(packageDir, OPTIONS, deps())).toThrow(/run keygen first/u);
  });

  it("signs the next release from the shipping pin's build, which the scratch build cannot", () => {
    // The scratch checkout that staged the next release already pins it, so its build refuses to
    // sign it; the build of the shipping pin signs it and an installation of that pin admits it.
    const owner = deps();
    const { publicKeyPem } = keygen(owner);
    const packageDir = runtimePackage();
    expect(() =>
      sign(packageDir, { ...OPTIONS, upstreamVersion: OPENCODE_PINNED_VERSION }, owner),
    ).toThrow(/sign from a build of the shipping Keiko version/u);
    expect(sign(packageDir, OPTIONS, owner)).toMatchObject({ version: NEWER });
    expect(verify(packageDir, { publicKeyPem }, owner)).toMatchObject({ ok: true, version: NEWER });
  });

  it("prints the key a failed-looking write did store, and nothing for one it did not", () => {
    let stored;
    const landed = deps({
      readKey: () =>
        stored === undefined ? { kind: "absent" } : { kind: "found", secret: stored },
      createKey: (secret) => {
        stored = secret;
        return "failed";
      },
    });
    expect(keygen(landed).publicKeyPem).toMatch(/BEGIN PUBLIC KEY/u);
    const lost = deps({ readKey: () => ({ kind: "absent" }), createKey: () => "failed" });
    expect(() => keygen(lost)).toThrow(/did not store the key/u);
  });

  it("prints usage for an unknown command", async () => {
    const printed = [];
    expect(await main(["publish"], deps(), (line) => printed.push(line))).toBe(2);
    expect(printed[0]).toMatch(/^usage:/u);
  });
});
