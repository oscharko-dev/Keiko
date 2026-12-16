import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import * as admission from "../../packages/keiko-server/dist/coding-runtime/opencodeRuntimeAdmission.js";
import * as runtime from "../../packages/keiko-server/dist/coding-runtime/devLanePortableCodingRuntime.js";
import {
  OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256,
  OPENCODE_PINNED_VERSION,
} from "../../packages/keiko-contracts/dist/opencode-runtime-pins.js";
import * as trust from "../../packages/keiko-security/dist/opencode-runtime-approval-trust.js";
import { computePortableSidecarPayloadTreeDigest } from "../../packages/keiko-security/dist/portable-tree-attestation.js";
import {
  keygen,
  main,
  QUALIFICATION_KIND,
  qualify,
  sign,
  verify,
} from "../opencode-runtime-approval.mjs";

const roots = [];
const [MAJOR, MINOR, PATCH] = OPENCODE_PINNED_VERSION.split(".").map(Number);
const NEWER = `${MAJOR}.${MINOR}.${PATCH + 1}`;
const EXECUTABLE = "#!/bin/sh\necho opencode newer\n";
const PINNED_EXECUTABLE = "#!/bin/sh\necho opencode pinned\n";
const HELPER = "helper-binary";
const LICENSE = "MIT\n";
const SBOM = "{}\n";
const PACKAGE_NAME = "@oscharko-dev/keiko-coding-runtime-darwin-arm64";

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// The shipping build's compiled approval for the target: its own (older) OpenCode and the exact
// helper bytes it was built with. A signed approval replaces only the OpenCode identity.
const COMPILED = {
  packageName: PACKAGE_NAME,
  upstreamVersion: OPENCODE_PINNED_VERSION,
  adapterName: "keiko-coding-sidecar",
  adapterVersion: "2",
  executableTreeSha256: computePortableSidecarPayloadTreeDigest([
    { relativePath: "bin/opencode", sha256: sha256(PINNED_EXECUTABLE) },
  ]),
  licenseSha256: sha256(LICENSE),
  protocolSchemaSha256: "a".repeat(64),
  sbomSha256: sha256(SBOM),
  helperSha256: sha256(HELPER),
  helperSizeBytes: HELPER.length,
  helperSourceCommit: "b".repeat(40),
  helperSourceTreeSha256: "c".repeat(64),
};

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(path, body, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, mode);
}

function runtimePackage(name = PACKAGE_NAME) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-approval-")));
  roots.push(root);
  write(join(root, "package.json"), JSON.stringify({ name }));
  const payload = join(root, "runtime", "opencode-compatible", "payload");
  write(join(payload, "bin", "opencode"), EXECUTABLE, 0o755);
  write(join(payload, "evidence", "LICENSE"), LICENSE);
  write(join(payload, "evidence", "sbom.cdx.json"), SBOM);
  write(join(root, "runtime", "native", "keiko-secure-workspace-read"), HELPER, 0o755);
  return root;
}

function trustedKey(publicKeyPem) {
  return { keyId: trust.openCodeRuntimeApprovalKeyId(publicKeyPem), publicKeyPem };
}

function deps(overrides = {}) {
  let stored;
  return {
    trust,
    admission,
    runtime,
    compiledApprovals: { "macos-arm64": COMPILED },
    trustedKeys: undefined,
    pinnedVersion: OPENCODE_PINNED_VERSION,
    treeDigest: computePortableSidecarPayloadTreeDigest,
    platform: "darwin",
    shippingCheckout: () => CHECKOUT,
    runRealSuites: () => PASSED,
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

const CHECKOUT = { commit: "f".repeat(40), clean: true };
const PASSED = { exitCode: 0, suites: 15, passed: 120, failed: 0, skipped: 2 };

/** The sign options with a receipt of the package as it is now, qualified in the shipping build. */
function qualified(packageDir, owner, options = OPTIONS) {
  return { ...options, qualification: qualify(packageDir, options, owner) };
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
    sign(packageDir, qualified(packageDir, owner), owner);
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
    const build = { ...owner, trustedKeys: [trustedKey(publicKeyPem)] };
    resign(signed);
    expect(verify(packageDir, {}, build)).toMatchObject({ ok: true });
    // Qualified against an earlier pin with the same surface: an installed build refuses it.
    resign({
      ...signed,
      qualifiedAgainst: { ...signed.qualifiedAgainst, version: `${MAJOR}.${MINOR}.${PATCH - 1}` },
    });
    expect(verify(packageDir, {}, build)).toEqual({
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
    expect(verify(packageDir, {}, build)).toEqual({
      ok: false,
      reason: "not-newer",
    });
  });

  it("signs a package that the shipping build's own admission then admits", () => {
    const owner = deps();
    const { publicKeyPem, keyId } = keygen(owner);
    const build = { ...owner, trustedKeys: [trustedKey(publicKeyPem)] };
    const packageDir = runtimePackage();
    expect(sign(packageDir, qualified(packageDir, owner), owner)).toMatchObject({
      keyId,
      version: NEWER,
    });
    expect(verify(packageDir, {}, build)).toEqual({ ok: true, keyId, version: NEWER });
    // The shipped trust holds only the owner key, so a stranger's signature is refused.
    expect(verify(packageDir, {}, owner)).toEqual({ ok: false, reason: "key-untrusted" });
    const document = JSON.parse(
      readFileSync(join(packageDir, "runtime", "opencode-runtime-approval.json"), "utf8"),
    );
    expect(document.approval.payload.executableTreeSha256).toBe(
      computePortableSidecarPayloadTreeDigest([
        { relativePath: "bin/opencode", sha256: sha256(EXECUTABLE) },
      ]),
    );
    expect(() => sign(packageDir, qualified(packageDir, owner), owner)).toThrow(/already carries/u);
    write(join(packageDir, "runtime", "opencode-compatible", "payload", "bin", "opencode"), "x");
    expect(verify(packageDir, {}, build)).toMatchObject({ ok: false });
  });

  it("passes publication only with the shipping build's keys; --public-key is a diagnostic", async () => {
    const owner = deps();
    const { publicKeyPem } = keygen(owner);
    const packageDir = runtimePackage();
    sign(packageDir, qualified(packageDir, owner), owner);
    // A key the shipping build does not trust yet: the named key's signature holds, the check fails.
    expect(verify(packageDir, { publicKeyPem }, owner)).toEqual({
      ok: false,
      reason: "key-untrusted",
      diagnostic: "signature-holds",
    });
    const keyFile = join(packageDir, "owner.pem");
    write(keyFile, publicKeyPem);
    const printed = [];
    expect(
      await main(["verify", packageDir, "--public-key", keyFile], owner, (line) =>
        printed.push(line),
      ),
    ).toBe(1);
    expect(printed).toEqual([
      "Approval refused by the shipping build: key-untrusted",
      "Diagnostic only (not a publication check): --public-key signature-holds",
    ]);
  });

  // #4698 review: the key id comes from the admission that held, never a second read of a file a
  // package refresh may have removed or replaced in between.
  it("reports the key id of the admission that held, though the file then changes", () => {
    const owner = deps();
    const { publicKeyPem, keyId } = keygen(owner);
    const packageDir = runtimePackage();
    sign(packageDir, qualified(packageDir, owner), owner);
    const approvalFile = join(packageDir, "runtime", "opencode-runtime-approval.json");
    const build = {
      ...owner,
      trustedKeys: [trustedKey(publicKeyPem)],
      runtime: {
        ...runtime,
        judgeNpmLaneRuntimePackage: (input) => {
          const judged = runtime.judgeNpmLaneRuntimePackage(input);
          rmSync(approvalFile);
          return judged;
        },
      },
    };
    expect(verify(packageDir, {}, build)).toEqual({ ok: true, keyId, version: NEWER });
  });

  it("reads the --public-key diagnostic's document through the admission's bounded reader", () => {
    const owner = deps();
    const { publicKeyPem } = keygen(owner);
    const packageDir = runtimePackage();
    sign(packageDir, qualified(packageDir, owner), owner);
    const approvalFile = join(packageDir, "runtime", "opencode-runtime-approval.json");
    const moved = join(packageDir, "elsewhere.json");
    writeFileSync(moved, readFileSync(approvalFile));
    rmSync(approvalFile);
    symlinkSync(moved, approvalFile);
    // A linked approval is never followed: refused by the admission and by the diagnostic alike.
    expect(verify(packageDir, { publicKeyPem }, owner)).toMatchObject({
      ok: false,
      diagnostic: expect.stringMatching(/^approval-unreadable \(/u),
    });
    rmSync(approvalFile);
    expect(verify(packageDir, { publicKeyPem }, owner)).toMatchObject({
      diagnostic: "approval-absent",
    });
  });

  // #4698 review: the diagnostic judges the document through the admission's own check, so a
  // malformed nested body is the admission's refusal, never an exception from canonicalization.
  it("names a malformed nested approval body in the --public-key diagnostic instead of throwing", () => {
    const owner = deps();
    const { publicKeyPem } = keygen(owner);
    const packageDir = runtimePackage();
    sign(packageDir, qualified(packageDir, owner), owner);
    const approvalFile = join(packageDir, "runtime", "opencode-runtime-approval.json");
    const document = JSON.parse(readFileSync(approvalFile, "utf8"));
    let nested = {};
    for (let depth = 0; depth < 64; depth += 1) nested = { nested };
    document.approval.payload = nested;
    writeFileSync(approvalFile, JSON.stringify(document));
    expect(verify(packageDir, { publicKeyPem }, owner)).toMatchObject({
      ok: false,
      diagnostic: "approval-malformed",
    });
  });

  it("refuses a package whose helper is not the shipping build's, though its signature holds", () => {
    const owner = deps();
    const { publicKeyPem } = keygen(owner);
    const build = { ...owner, trustedKeys: [trustedKey(publicKeyPem)] };
    const rebuilt = runtimePackage();
    sign(rebuilt, qualified(rebuilt, owner), owner);
    write(join(rebuilt, "runtime", "native", "keiko-secure-workspace-read"), "rebuilt", 0o755);
    expect(verify(rebuilt, {}, build)).toMatchObject({ ok: false });
    const missing = runtimePackage();
    sign(missing, qualified(missing, owner), owner);
    rmSync(join(missing, "runtime", "native", "keiko-secure-workspace-read"));
    expect(verify(missing, {}, build)).toMatchObject({ ok: false });
    // A package without any approval is not publishable through this command.
    const unsigned = runtimePackage();
    expect(verify(unsigned, {}, build)).toEqual({ ok: false, reason: "approval-absent" });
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
    expect(() => sign(packageDir, qualified(packageDir, deps()), deps())).toThrow(
      /run keygen first/u,
    );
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
    expect(sign(packageDir, qualified(packageDir, owner), owner)).toMatchObject({ version: NEWER });
    const build = { ...owner, trustedKeys: [trustedKey(publicKeyPem)] };
    expect(verify(packageDir, {}, build)).toMatchObject({ ok: true, version: NEWER });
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

  // #4698 review: the signed candidate is bound to the executable bytes that were qualified.
  it("qualifies the package's own bytes and signs only those bytes, in that checkout", () => {
    const runs = [];
    const owner = deps({
      runRealSuites: (input) => {
        runs.push(input);
        return PASSED;
      },
    });
    keygen(owner);
    const packageDir = runtimePackage();
    const compatible = join(packageDir, "runtime", "opencode-compatible");
    const receipt = qualify(packageDir, OPTIONS, owner);
    expect(runs).toEqual([
      {
        binary: join(compatible, "payload", "bin", "opencode"),
        resourceRoot: compatible,
        candidate: {
          version: NEWER,
          commit: OPTIONS.commit,
          rawSchemaSha256: OPTIONS.rawSchemaSha256,
        },
      },
    ]);
    expect(receipt).toMatchObject({
      kind: QUALIFICATION_KIND,
      target: "macos-arm64",
      packageName: PACKAGE_NAME,
      shippingCommit: CHECKOUT.commit,
      suites: { files: 15, passed: 120, skipped: 2 },
      qualifiedAgainst: {
        version: OPENCODE_PINNED_VERSION,
        protocolSurfaceSha256: OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256,
        keikoContractSha256: admission.OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256,
      },
    });
    // Body-free: no path of the operator's machine.
    expect(JSON.stringify(receipt)).not.toContain(packageDir);
    const approval = join(packageDir, "runtime", "opencode-runtime-approval.json");
    const withReceipt = { ...OPTIONS, qualification: receipt };
    expect(() => sign(packageDir, OPTIONS, owner)).toThrow(/not a qualification receipt/u);
    expect(() =>
      sign(packageDir, { ...withReceipt, qualification: { ...receipt, kind: "other" } }, owner),
    ).toThrow(/not a qualification receipt/u);
    expect(() => sign(packageDir, { ...withReceipt, commit: "9".repeat(40) }, owner)).toThrow(
      /not the one that was qualified/u,
    );
    const elsewhere = {
      ...owner,
      shippingCheckout: () => ({ commit: "1".repeat(40), clean: true }),
    };
    expect(() => sign(packageDir, withReceipt, elsewhere)).toThrow(/another Keiko checkout/u);
    // The same version rebuilt after qualification is not the qualified build.
    write(join(compatible, "payload", "bin", "opencode"), "#!/bin/sh\necho rebuilt\n", 0o755);
    expect(() => sign(packageDir, withReceipt, owner)).toThrow(/not the one that was qualified/u);
    expect(() => readFileSync(approval)).toThrow();
    write(join(compatible, "payload", "bin", "opencode"), EXECUTABLE, 0o755);
    expect(sign(packageDir, withReceipt, owner)).toMatchObject({ version: NEWER });
  });

  it("qualifies nothing unless every suite ran green on unchanged bytes in a clean checkout", () => {
    const packageDir = runtimePackage();
    const refused = (overrides) => () => qualify(packageDir, OPTIONS, deps(overrides));
    expect(refused({ runRealSuites: () => ({ ...PASSED, failed: 1 }) })).toThrow(
      /did not qualify/u,
    );
    expect(refused({ runRealSuites: () => ({ ...PASSED, exitCode: 1 }) })).toThrow(
      /did not qualify/u,
    );
    expect(refused({ runRealSuites: () => ({ ...PASSED, passed: 0 }) })).toThrow(
      /did not qualify/u,
    );
    expect(refused({ shippingCheckout: () => ({ ...CHECKOUT, clean: false }) })).toThrow(
      /unmodified checkout/u,
    );
    expect(refused({ shippingCheckout: () => ({ commit: "", clean: true }) })).toThrow(
      /unmodified checkout/u,
    );
    const executable = join(
      packageDir,
      "runtime",
      "opencode-compatible",
      "payload",
      "bin",
      "opencode",
    );
    const swapped = {
      runRealSuites: () => {
        write(executable, "#!/bin/sh\necho swapped\n", 0o755);
        return PASSED;
      },
    };
    expect(refused(swapped)).toThrow(/changed while it was qualified/u);
  });

  it("writes the receipt from the command line and requires it to sign", async () => {
    const owner = deps();
    keygen(owner);
    const packageDir = runtimePackage();
    const receiptFile = join(roots[0], "qualification.json");
    const candidate = [
      "--upstream-version",
      NEWER,
      "--commit",
      OPTIONS.commit,
      "--raw-schema-sha256",
      OPTIONS.rawSchemaSha256,
      "--protocol-surface-sha256",
      OPTIONS.protocolSurfaceSha256,
    ];
    const printed = [];
    const print = (line) => printed.push(line);
    await expect(main(["qualify", packageDir, ...candidate], owner, print)).rejects.toThrow(
      /--receipt/u,
    );
    await expect(main(["sign", packageDir, ...candidate], owner, print)).rejects.toThrow(
      /--qualification/u,
    );
    expect(
      await main(["qualify", packageDir, ...candidate, "--receipt", receiptFile], owner, print),
    ).toBe(0);
    expect(JSON.parse(readFileSync(receiptFile, "utf8")).kind).toBe(QUALIFICATION_KIND);
    expect(
      await main(["sign", packageDir, ...candidate, "--qualification", receiptFile], owner, print),
    ).toBe(0);
    expect(printed.join("\n")).toMatch(/Qualified OpenCode .* 120 tests passed/u);
  });

  it("prints usage for an unknown command", async () => {
    const printed = [];
    expect(await main(["publish"], deps(), (line) => printed.push(line))).toBe(2);
    expect(printed[0]).toMatch(/^usage:/u);
  });
});
