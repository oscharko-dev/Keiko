import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { createActivityLogSink } from "../../packages/keiko-activity-log/dist/index.js";
import { ACTIVITY_LOG_UNKNOWN_CORRELATION_ID } from "../../packages/keiko-contracts/dist/observability.js";
import { logRuntimeShutdown } from "../../packages/keiko-server/dist/deps-activity.js";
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
  qualificationProvenanceArguments,
  qualify,
  sign,
  verify,
  verifyQualificationProvenance,
} from "../opencode-runtime-approval.mjs";
import {
  probeCandidate,
  readWindowsCandidateSource,
} from "../testing/qualify-opencode-windows-candidate.mjs";

const roots = [];
const [MAJOR, MINOR, PATCH] = OPENCODE_PINNED_VERSION.split(".").map(Number);
const NEWER = `${MAJOR}.${MINOR}.${PATCH + 1}`;
const EXECUTABLE = "#!/bin/sh\necho opencode newer\n";
const PINNED_EXECUTABLE = "#!/bin/sh\necho opencode pinned\n";
const HELPER = "helper-binary";
const LICENSE = "MIT\n";
const SBOM = "{}\n";
const PACKAGE_NAME = "@oscharko-dev/keiko-coding-runtime-darwin-arm64";
const WINDOWS_PACKAGE = "@oscharko-dev/keiko-coding-runtime-win32-x64";
const WINDOWS_SUPERVISOR = "reviewed-supervisor";
const WINDOWS_SUITES = [
  "opencodeNativeSessionCrossRoot.real.test.ts",
  "opencodeNativeSessionResume.real.test.ts",
  "opencodeServiceInventory.real.test.ts",
];
const REAL_SUITE_ROOT = fileURLToPath(
  new URL("../../packages/keiko-server/src/coding-runtime/", import.meta.url),
);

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
  const binary = name === WINDOWS_PACKAGE ? "opencode.exe" : "opencode";
  write(join(payload, "bin", binary), EXECUTABLE, 0o755);
  if (name === WINDOWS_PACKAGE)
    write(join(root, "runtime", "native", "keiko-runtime-supervisor.exe"), WINDOWS_SUPERVISOR);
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
    readNativeHost: () => MAC_HOST,
    runRealSuites: ({ suites }) => suiteReport(suites),
    verifyQualificationProvenance: () => true,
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
const MAC_HOST = { platform: "darwin", arch: "arm64", machine: "arm64", hardware: "Apple M4" };
const INTEL_HOST = {
  platform: "darwin",
  arch: "x64",
  machine: "x86_64",
  hardware: "Intel processor",
};
const MAC_SUITES = readdirSync(REAL_SUITE_ROOT)
  .filter((name) => /^opencode.*\.real\.test\.ts$/u.test(name))
  .toSorted();
const WINDOWS_HOST = { platform: "win32", arch: "x64", hardware: "9" };
const WINDOWS_PIN = {
  sha256: sha256(WINDOWS_SUPERVISOR),
  sizeBytes: WINDOWS_SUPERVISOR.length,
};

function suiteReport(suites, skippedFile) {
  return {
    exitCode: 0,
    report: {
      success: true,
      testResults: suites.map((name) => {
        const status = name === skippedFile ? "skipped" : "passed";
        const title = "candidate proof";
        return {
          name: join(REAL_SUITE_ROOT, name),
          status: "passed",
          assertionResults: [{ status, title, fullName: title }],
        };
      }),
    },
  };
}

function windowsOwner(overrides = {}) {
  return deps({
    compiledApprovals: { "windows-x64": { runtimeSupervisor: WINDOWS_PIN } },
    readNativeHost: () => WINDOWS_HOST,
    runRealSuites: ({ suites }) => suiteReport(suites),
    runWindowsConfinement: () => true,
    runWindowsCandidate: ({ body, supervisorSha256 }) => ({
      candidateExecutableTreeSha256: body.payload.executableTreeSha256,
      supervisorSha256,
      readiness: "ready",
      turn: "succeeded",
    }),
    ...overrides,
  });
}

const receiptBytes = (receipt) => Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");

/** The sign options with a receipt of the package as it is now, qualified in the shipping build. */
function qualified(packageDir, owner, options = OPTIONS) {
  return { ...options, qualification: receiptBytes(qualify(packageDir, options, owner)) };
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
        return suiteReport(input.suites);
      },
    });
    keygen(owner);
    const packageDir = runtimePackage();
    const compatible = join(packageDir, "runtime", "opencode-compatible");
    const receipt = qualify(packageDir, OPTIONS, owner);
    expect(runs).toEqual([
      {
        target: "macos-arm64",
        suites: MAC_SUITES,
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
      schemaVersion: 3,
      hostTarget: "macos-arm64",
      suites: MAC_SUITES.map((name) => ({ name, passed: 1, skipped: [] })),
      qualifiedAgainst: {
        version: OPENCODE_PINNED_VERSION,
        protocolSurfaceSha256: OPENCODE_PINNED_PROTOCOL_SURFACE_SHA256,
        keikoContractSha256: admission.OPENCODE_KEIKO_RUNTIME_CONTRACT_SHA256,
      },
    });
    // Body-free: no path of the operator's machine.
    expect(JSON.stringify(receipt)).not.toContain(packageDir);
    const approval = join(packageDir, "runtime", "opencode-runtime-approval.json");
    const withReceipt = { ...OPTIONS, qualification: receiptBytes(receipt) };
    expect(() => sign(packageDir, OPTIONS, owner)).toThrow(/not a qualification receipt/u);
    expect(() =>
      sign(
        packageDir,
        { ...withReceipt, qualification: receiptBytes({ ...receipt, kind: "other" }) },
        owner,
      ),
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
    expect(
      refused({
        runRealSuites: ({ suites }) => {
          const result = suiteReport(suites);
          result.report.testResults[0].assertionResults[0].status = "failed";
          return result;
        },
      }),
    ).toThrow(/did not qualify/u);
    expect(
      refused({ runRealSuites: ({ suites }) => ({ ...suiteReport(suites), exitCode: 1 }) }),
    ).toThrow(/did not qualify/u);
    expect(refused({ runRealSuites: ({ suites }) => suiteReport(suites.slice(1)) })).toThrow(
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
      runRealSuites: ({ suites }) => {
        write(executable, "#!/bin/sh\necho swapped\n", 0o755);
        return suiteReport(suites);
      },
    };
    expect(refused(swapped)).toThrow(/changed while it was qualified/u);
  });

  it("refuses a Windows x64 process on ARM hardware before launching qualification", () => {
    const owner = windowsOwner({
      readNativeHost: () => ({ ...WINDOWS_HOST, hardware: "12" }),
      runRealSuites: () => {
        throw new Error("the selected suites must not launch");
      },
    });
    expect(() => qualify(runtimePackage(WINDOWS_PACKAGE), OPTIONS, owner)).toThrow(
      /native Windows x64/u,
    );
  });

  it("rejects a fully skipped required suite even when tests pass in other files", () => {
    const owner = windowsOwner({
      runRealSuites: ({ suites }) => suiteReport(suites, WINDOWS_SUITES[1]),
    });
    expect(() => qualify(runtimePackage(WINDOWS_PACKAGE), OPTIONS, owner)).toThrow(
      /did not qualify/u,
    );
  });

  it("recognizes the previous-binary control when the Vitest reporter marks it skipped", () => {
    const optional =
      "starts under the current profile, answers info and exits cleanly on stdin EOF";
    const file = join(REAL_SUITE_ROOT, "opencodeRuntime.real.test.ts");
    const run = (status) =>
      deps({
        runRealSuites: ({ suites }) => {
          const result = suiteReport(suites);
          result.report.testResults
            .find(({ name }) => name === file)
            .assertionResults.push({
              title: optional,
              status,
            });
          return result;
        },
      });
    const packageDir = runtimePackage();
    const receipt = qualify(packageDir, OPTIONS, run("skipped"));
    expect(receipt.suites).toContainEqual({
      name: "opencodeRuntime.real.test.ts",
      passed: 1,
      skipped: [optional],
    });
    expect(() => qualify(packageDir, OPTIONS, run("pending"))).toThrow(/did not qualify/u);
  });

  it("requires the shipped Windows supervisor's native boundary proof", () => {
    const owner = windowsOwner({ runWindowsConfinement: () => false });
    expect(() => qualify(runtimePackage(WINDOWS_PACKAGE), OPTIONS, owner)).toThrow(
      /did not pass Windows confinement/u,
    );
  });

  it("qualifies Intel macOS with the same boundary suites as Apple silicon", () => {
    const packageDir = runtimePackage("@oscharko-dev/keiko-coding-runtime-darwin-x64");
    const runs = [];
    const owner = deps({
      readNativeHost: () => INTEL_HOST,
      runRealSuites: (input) => {
        runs.push(input);
        return suiteReport(input.suites);
      },
    });
    const translated = {
      ...owner,
      readNativeHost: () => ({ ...INTEL_HOST, hardware: "Apple M4" }),
    };
    expect(() => qualify(packageDir, OPTIONS, translated)).toThrow(/on native macos-x64/u);
    expect(runs).toEqual([]);

    const receipt = qualify(packageDir, OPTIONS, owner);
    expect(receipt.hostTarget).toBe("macos-x64");
    expect(runs[0].suites).toEqual(MAC_SUITES);
    expect(receipt.suites.map(({ name }) => name)).toEqual(MAC_SUITES);
    expect(receipt.windowsConfinement).toBeUndefined();
  });

  it("refuses Windows qualification when the exact candidate never reaches readiness through the shipping supervisor", () => {
    const owner = windowsOwner({
      runWindowsCandidate: () => undefined,
    });
    expect(() => qualify(runtimePackage(WINDOWS_PACKAGE), OPTIONS, owner)).toThrow(
      /candidate did not complete the supervised Windows turn/u,
    );
  });

  it("binds the Windows suite set and shipped relay proof when signing on macOS", () => {
    const packageDir = runtimePackage(WINDOWS_PACKAGE);
    const runs = [];
    const probes = [];
    const owner = windowsOwner({
      runRealSuites: (input) => {
        runs.push(input);
        return suiteReport(input.suites);
      },
      runWindowsConfinement: (snapshot) => {
        probes.push(snapshot);
        expect(readFileSync(snapshot, "utf8")).toBe(WINDOWS_SUPERVISOR);
        expect(snapshot.startsWith(packageDir)).toBe(false);
        return true;
      },
    });
    const receipt = qualify(packageDir, OPTIONS, owner);
    expect(runs).toEqual([
      expect.objectContaining({
        target: "windows-x64",
        binary: join(
          packageDir,
          "runtime",
          "opencode-compatible",
          "payload",
          "bin",
          "opencode.exe",
        ),
        suites: WINDOWS_SUITES,
      }),
    ]);
    expect(probes).toHaveLength(1);
    expect(() => readFileSync(probes[0])).toThrow();
    expect(receipt).toMatchObject({
      schemaVersion: 3,
      hostTarget: "windows-x64",
      target: "windows-x64",
      suites: WINDOWS_SUITES.map((name) => ({ name, passed: 1, skipped: [] })),
      windowsConfinement: {
        probe: "windows-relay-confinement",
        supervisorSha256: WINDOWS_PIN.sha256,
      },
      windowsCandidateExecution: {
        candidateExecutableTreeSha256: receipt.payload.executableTreeSha256,
        supervisorSha256: WINDOWS_PIN.sha256,
        readiness: "ready",
        turn: "succeeded",
      },
    });
    expect(JSON.stringify(receipt)).not.toContain(packageDir);

    const signer = { ...owner, readNativeHost: () => MAC_HOST };
    keygen(signer);
    for (const patch of [
      { hostTarget: "macos-arm64" },
      { suites: receipt.suites.slice(1) },
      { suites: [receipt.suites[0], receipt.suites[0], receipt.suites[2]] },
      {
        suites: [
          { ...receipt.suites[0], skipped: ["required child boundary"] },
          ...receipt.suites.slice(1),
        ],
      },
      { windowsConfinement: { ...receipt.windowsConfinement, supervisorSha256: "f".repeat(64) } },
      { windowsConfinement: undefined },
      { windowsCandidateExecution: undefined },
      {
        windowsCandidateExecution: {
          ...receipt.windowsCandidateExecution,
          candidateExecutableTreeSha256: "f".repeat(64),
        },
      },
      {
        windowsCandidateExecution: {
          ...receipt.windowsCandidateExecution,
          supervisorSha256: "f".repeat(64),
        },
      },
    ]) {
      expect(() =>
        sign(
          packageDir,
          { ...OPTIONS, qualification: receiptBytes({ ...receipt, ...patch }) },
          signer,
        ),
      ).toThrow(/missing required native target or suite evidence/u);
    }
    const legacy = { ...receipt, schemaVersion: 1 };
    expect(() =>
      sign(packageDir, { ...OPTIONS, qualification: receiptBytes(legacy) }, signer),
    ).toThrow(/not a qualification receipt/u);
    const supervisor = join(packageDir, "runtime", "native", "keiko-runtime-supervisor.exe");
    write(supervisor, "x".repeat(WINDOWS_SUPERVISOR.length));
    expect(() =>
      sign(packageDir, { ...OPTIONS, qualification: receiptBytes(receipt) }, signer),
    ).toThrow(/shipping Windows runtime supervisor/u);
    write(supervisor, WINDOWS_SUPERVISOR);
    expect(
      sign(packageDir, { ...OPTIONS, qualification: receiptBytes(receipt) }, signer).version,
    ).toBe(NEWER);
    expect(probes).toHaveLength(1);
  });

  it("refuses a locally declared receipt before opening the owner key", () => {
    const owner = deps();
    keygen(owner);
    const packageDir = runtimePackage();
    const options = qualified(packageDir, owner);
    let read = false;
    const signer = {
      ...owner,
      verifyQualificationProvenance: () => false,
      readKey: () => {
        read = true;
        return owner.readKey();
      },
    };
    expect(() => sign(packageDir, options, signer)).toThrow(/trusted qualification provenance/u);
    expect(read).toBe(false);
  });

  it("checks attestation of the exact transferred bytes before reading the owner key", () => {
    const owner = deps();
    keygen(owner);
    const packageDir = runtimePackage();
    const attested = qualified(packageDir, owner);
    const otherCandidate = qualified(packageDir, owner, { ...OPTIONS, commit: "a".repeat(40) });
    const differentlyEncoded = {
      ...attested,
      qualification: Buffer.from(
        JSON.stringify(JSON.parse(attested.qualification.toString("utf8"))),
      ),
    };
    const seen = [];
    let opened = 0;
    const signer = {
      ...owner,
      verifyQualificationProvenance: (snapshot, shippingCommit) => {
        const bytes = readFileSync(snapshot);
        seen.push({ path: snapshot, bytes, shippingCommit });
        return bytes.equals(attested.qualification);
      },
      readKey: () => {
        opened += 1;
        return owner.readKey();
      },
    };
    expect(() => sign(packageDir, otherCandidate, signer)).toThrow(
      /trusted qualification provenance/u,
    );
    expect(() => sign(packageDir, differentlyEncoded, signer)).toThrow(
      /trusted qualification provenance/u,
    );
    expect(opened).toBe(0);
    expect(sign(packageDir, attested, signer).version).toBe(NEWER);
    expect(opened).toBe(1);
    expect(seen).toHaveLength(3);
    for (const proof of seen) {
      expect(proof.shippingCommit).toBe(CHECKOUT.commit);
      expect(() => readFileSync(proof.path)).toThrow();
    }
    expect(seen[2].bytes).toEqual(attested.qualification);
  });

  it.each([
    { label: "the last unpatched release", version: "2.101.0", status: 0, supported: false },
    { label: "the patched minimum", version: "2.102.0", status: 0, supported: true },
    { label: "a later stable release", version: "2.103.1", status: 0, supported: true },
    { label: "a prerelease banner", version: "2.102.0-rc.1", status: 0, supported: false },
    { label: "an unknown version banner", version: "unknown", status: 0, supported: false },
    { label: "a failed version probe", version: "2.102.0", status: 1, supported: false },
  ])("checks $label before trusting the verifier or opening the owner key", async (fixture) => {
    const owner = deps();
    keygen(owner);
    const packageDir = runtimePackage();
    const receipt = join(packageDir, "qualification.json");
    write(receipt, qualified(packageDir, owner).qualification);
    const executable = "/trusted/tools/gh";
    const events = [];
    const signer = {
      ...owner,
      verifyQualificationProvenance: (snapshot, shippingCommit) =>
        verifyQualificationProvenance(snapshot, shippingCommit, {
          resolveExecutable: (name) => {
            expect(name).toBe("gh");
            return executable;
          },
          run: (path, args) => {
            expect(path).toBe(executable);
            if (args[0] === "--version") {
              events.push("version");
              return {
                status: fixture.status,
                stdout: "gh version " + fixture.version + " (2026-09-30)\n",
              };
            }
            events.push("attestation");
            expect(args).toContain(
              "oscharko-dev/Keiko/.github/workflows/opencode-runtime-qualification.yml",
            );
            return { status: 0 };
          },
        }),
      readKey: () => {
        events.push("owner key");
        return owner.readKey();
      },
    };
    const argv = [
      "sign",
      packageDir,
      "--upstream-version",
      OPTIONS.upstreamVersion,
      "--commit",
      OPTIONS.commit,
      "--raw-schema-sha256",
      OPTIONS.rawSchemaSha256,
      "--protocol-surface-sha256",
      OPTIONS.protocolSurfaceSha256,
      "--qualification",
      receipt,
    ];
    const signPackage = () => main(argv, signer, () => undefined);
    if (fixture.supported) {
      await expect(signPackage()).resolves.toBe(0);
      expect(events).toEqual(["version", "attestation", "owner key"]);
    } else {
      await expect(signPackage()).rejects.toThrow(/GitHub CLI 2\.102\.0/u);
      expect(events).toEqual(["version"]);
    }
  });

  it("trusts only the hosted qualification workflow at the exact shipping revision", () => {
    const path = "/private/qualification.json";
    const sourceRef = "refs/tags/v1.5.15";
    expect(qualificationProvenanceArguments(path, CHECKOUT.commit, sourceRef)).toEqual([
      "attestation",
      "verify",
      path,
      "--hostname",
      "github.com",
      "--repo",
      "oscharko-dev/Keiko",
      "--signer-workflow",
      "oscharko-dev/Keiko/.github/workflows/opencode-runtime-qualification.yml",
      "--signer-digest",
      CHECKOUT.commit,
      "--source-digest",
      CHECKOUT.commit,
      "--source-ref",
      sourceRef,
      "--deny-self-hosted-runners",
      "--predicate-type",
      "https://slsa.dev/provenance/v1",
    ]);
  });

  it("issues provenance only from the isolated job gated on the native receipt artifact", () => {
    const path = new URL(
      "../../.github/workflows/opencode-runtime-qualification.yml",
      import.meta.url,
    );
    const workflow = parse(readFileSync(path, "utf8"));
    const { qualify, attest } = workflow.jobs;
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(workflow.permissions).toEqual({});
    expect(qualify.if).toContain("github.ref_type == 'tag'");
    expect(qualify.permissions).toEqual({ contents: "read", actions: "read" });
    expect(qualify["continue-on-error"]).toBeUndefined();
    const [download, run, upload] = [
      qualify.steps.findIndex(({ uses }) => uses?.startsWith("actions/download-artifact@")),
      qualify.steps.findIndex(
        ({ name }) => name === "Qualify the exact candidate on the native host",
      ),
      qualify.steps.findIndex(({ id }) => id === "receipt"),
    ];
    expect(download).toBeGreaterThan(0);
    expect(run).toBeGreaterThan(download);
    expect(upload).toBeGreaterThan(run);
    expect(qualify.steps[run].run).toContain("Get-FileHash -LiteralPath $candidateTarball");
    expect(qualify.steps[run].run).toContain("opencode-runtime-approval.mjs qualify");
    expect(qualify.steps[upload].with.path).toBe("${{ runner.temp }}/qualification.json");
    expect(qualify.outputs["receipt-artifact-id"]).toBe("${{ steps.receipt.outputs.artifact-id }}");
    expect(qualify.steps.some(({ uses }) => uses?.startsWith("actions/attest@"))).toBe(false);

    expect(attest.needs).toBe("qualify");
    expect(attest.if).toBeUndefined();
    expect(attest.permissions["id-token"]).toBe("write");
    expect(attest.permissions.attestations).toBe("write");
    expect(attest.steps).toHaveLength(2);
    expect(attest.steps[0].with["artifact-ids"]).toBe(
      "${{ needs.qualify.outputs.receipt-artifact-id }}",
    );
    expect(attest.steps[1].uses).toMatch(/^actions\/attest@[a-f0-9]{40}$/u);
    expect(attest.steps[1].with["subject-path"]).toBe(
      "${{ runner.temp }}/attested-opencode-qualification/qualification.json",
    );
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
    expect(printed.join("\n")).toContain(
      `Qualified OpenCode ${NEWER} for macos-arm64: ${String(MAC_SUITES.length)} tests passed`,
    );
  });

  it("prints usage for an unknown command", async () => {
    const printed = [];
    expect(await main(["publish"], deps(), (line) => printed.push(line))).toBe(2);
    expect(printed[0]).toMatch(/^usage:/u);
  });
});

function registerEntry(opencodeVersion, pack = {}) {
  return {
    name: WINDOWS_PACKAGE,
    opencodeVersion,
    provenance: "compiled",
    compiledPinSha256: "a".repeat(64),
    tarball: "oscharko-dev-keiko-coding-runtime-win32-x64-9.9.9.tgz",
    sizeBytes: 1,
    sha256: "b".repeat(64),
    integrity: `sha512-${"A".repeat(86)}==`,
    ...pack,
  };
}
function writeRegister(checkout, versions) {
  const releases = Object.fromEntries(
    Object.entries(versions).map(([version, entry]) => [
      version,
      {
        "windows-x64": {
          ...entry,
          tarball: `oscharko-dev-keiko-coding-runtime-win32-x64-${version}.tgz`,
        },
      },
    ]),
  );
  write(
    join(checkout, "docs", "release", "coding-runtime-npm-packages.json"),
    JSON.stringify({ schemaVersion: 1, releases }),
  );
}
// A published package as npm packs it, with the facts the register records about its bytes.
function publishedRuntimePackage(version) {
  const root = runtimePackage(WINDOWS_PACKAGE);
  write(join(root, "package.json"), JSON.stringify({ name: WINDOWS_PACKAGE, version }));
  const holder = realpathSync(mkdtempSync(join(tmpdir(), "keiko-published-")));
  roots.push(holder);
  cpSync(root, join(holder, "package"), { recursive: true });
  const tarball = `oscharko-dev-keiko-coding-runtime-win32-x64-${version}.tgz`;
  expect(spawnSync("tar", ["-czf", tarball, "package"], { cwd: holder }).status).toBe(0);
  const bytes = readFileSync(join(holder, tarball));
  return {
    path: join(holder, tarball),
    facts: {
      tarball,
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    },
  };
}
// The installed package carries the previous OpenCode; the reviewed successor is served by `curl`.
function outdatedInstallFixture({ served = true, facts = {}, bytes } = {}) {
  const fixture = compiledPackageFixture();
  const published = publishedRuntimePackage("1.1.12");
  writeRegister(fixture.checkout, {
    "1.1.11": registerEntry("0.0.1"),
    "1.1.12": registerEntry(OPENCODE_PINNED_VERSION, { ...published.facts, ...facts }),
  });
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-candidate-work-")));
  roots.push(workDir);
  const requested = [];
  const download = (_command, args, options) => {
    requested.push(args.find((arg) => arg.startsWith("https://")));
    if (!served) return { status: 22, stderr: "404" };
    const destination = join(
      options.cwd,
      args.find((arg) => arg.startsWith("./")),
    );
    if (bytes === undefined) copyFileSync(published.path, destination);
    else writeFileSync(destination, bytes);
    return { status: 0 };
  };
  const source = () =>
    readWindowsCandidateSource(["--compiled-package", fixture.packageDir], {
      checkout: fixture.checkout,
      workDir,
      download,
      report: () => undefined,
    });
  return { ...fixture, requested, source };
}
function compiledPackageFixture(installedName = WINDOWS_PACKAGE, installedVersion = "1.1.11") {
  const packageDir = runtimePackage(installedName);
  const checkout = join(packageDir, "shipping");
  write(
    join(checkout, "package.json"),
    JSON.stringify({ optionalDependencies: { [WINDOWS_PACKAGE]: "1.1.11" } }),
  );
  writeRegister(checkout, { "1.1.11": registerEntry(OPENCODE_PINNED_VERSION) });
  write(
    join(packageDir, "package.json"),
    JSON.stringify({
      name: installedName,
      version: installedVersion,
    }),
  );
  return { checkout, packageDir };
}

const PRIVATE_OUTPUT = "Private candidate path, body, or stderr";
const QUALIFICATION_RUN_ID = "c50acb51-b041-4764-8375-5f684bf80bc7";
const UNRELATED_RUN_ID = "30d302cd-3b84-4d15-be37-23ca81ee93d8";

function windowsJourneyFixture(scratch, kind, outcome, progress, shutdown) {
  const logger = new URL("../../packages/keiko-activity-log/dist/index.js", import.meta.url).href;
  const sandbox = new URL(
    "../../packages/keiko-server/dist/coding-runtime/runtimeGatewayProcessSandbox.js",
    import.meta.url,
  ).href;
  const diagnostics = new URL(
    "../../packages/keiko-server/dist/diagnostics-log.js",
    import.meta.url,
  ).href;
  const shutdownLogger = new URL(
    "../../packages/keiko-server/dist/deps-activity.js",
    import.meta.url,
  ).href;
  const entry = join(scratch, "fixture-journey.mjs");
  write(
    entry,
    `import { readFileSync, writeFileSync } from "node:fs";
import { createActivityLogSink } from ${JSON.stringify(logger)};
import { recordWindowsTreeReaped } from ${JSON.stringify(sandbox)};
import { emitServerDiagnostic } from ${JSON.stringify(diagnostics)};
import { logRuntimeShutdown } from ${JSON.stringify(shutdownLogger)};
const input=JSON.parse(readFileSync(process.env.KEIKO_OPENCODE_WINDOWS_QUALIFICATION_INPUT, "utf8"));
if (input.kind !== ${JSON.stringify(kind)} || input.stateDir !== process.env.KEIKO_STATE_DIR) process.exit(2);
const outcome = ${JSON.stringify(outcome)};
const shutdown = ${JSON.stringify(shutdown)};
if (shutdown !== undefined) {
  const sink = createActivityLogSink(input.stateDir);
  const id = ${JSON.stringify(QUALIFICATION_RUN_ID)};
  const counts = { openSseStreamCount: 0, activeRunCount: 1 };
  logRuntimeShutdown(sink, id, { ...counts, state: "started" });
  logRuntimeShutdown(sink, id, {
    ...counts, state: "completed", durationMs: 2, runtimeShutdown: shutdown, cleanup: "completed",
  });
  sink.close?.();
}
if (outcome === "worker-deadline") {
  setInterval(() => {}, 1_000);
} else {
  console.log(${JSON.stringify(PRIVATE_OUTPUT)});
  console.error(${JSON.stringify(PRIVATE_OUTPUT)});
  if (outcome === "journey-failed") {
    const sink = createActivityLogSink(input.stateDir);
    recordWindowsTreeReaped(sink, ${JSON.stringify(QUALIFICATION_RUN_ID)}, 1);
    recordWindowsTreeReaped(sink, ${JSON.stringify(UNRELATED_RUN_ID)}, 13);
    sink.close?.();
    const startupExit = {
      timestamp: new Date().toISOString(),
      source: "coding-runtime-manager.exit",
      operation: "coding-runtime.exit",
      errorClass: "RuntimeUnexpectedExit",
      message: "runtime-start-failed",
      runtimeStartupFailure: "filesystem-access-denied",
      runtimeStartupPhase: "awaiting-sidecar-readiness",
      runtimeStartupErrno: "EPERM",
      runtimeStartupFsOperation: "realpath",
      runtimeStartupPathDisposition: "omitted",
      path: ${JSON.stringify(PRIVATE_OUTPUT)},
    };
    emitServerDiagnostic(undefined, { ...startupExit, correlationId: ${JSON.stringify(QUALIFICATION_RUN_ID)} });
    emitServerDiagnostic(undefined, {
      ...startupExit, correlationId: ${JSON.stringify(UNRELATED_RUN_ID)}, runtimeStartupErrno: "EACCES",
    });
    writeFileSync(input.progressPath, ${JSON.stringify(progress)});
  }
  if (outcome === "journey-failed" || outcome === "stream-missing") {
    const status = outcome === "journey-failed" ? "failed" : "passed";
    const reportPath = process.argv.find((argument) => argument.startsWith("--outputFile.json="))
      .slice("--outputFile.json=".length);
    const title = process.argv[process.argv.indexOf("--testNamePattern") + 1];
    writeFileSync(reportPath, JSON.stringify({
      success: status === "passed",
      testResults: [{
        name: process.argv[3], status,
        assertionResults: [{ title, status, failureMessages: [${JSON.stringify(
          `${PRIVATE_OUTPUT}\n    at ${PRIVATE_OUTPUT}/productionOpenCodeBackend.functional.test.ts:1431:63`,
        )}] }],
      }],
    }));
  }
  if (outcome === "assertion-missing" || outcome === "stream-missing") {
    writeFileSync(input.evidencePath, JSON.stringify({ readiness: "ready", turn: "succeeded" }));
  } else process.exitCode = 1;
}`,
  );
  return entry;
}

function windowsWorkerJourneyFixture(scratch, expires) {
  const vitestCli = new URL("../../node_modules/vitest/vitest.mjs", import.meta.url).href;
  const vitest = new URL("../../node_modules/vitest/dist/index.js", import.meta.url).href;
  const suite = join(scratch, "fixture.test.mjs");
  const entry = join(scratch, "fixture-vitest.mjs");
  const readyPath = join(scratch, "fixture-listener.json");
  const runnerPath = join(scratch, "fixture-runner.json");
  write(
    suite,
    `import { createServer } from "node:net";
import { once } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { it } from ${JSON.stringify(vitest)};
it(JSON.parse(process.env.KEIKO_FIXTURE_TITLE), async () => {
  const server = createServer((socket) => socket.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const ready = ${JSON.stringify(readyPath)};
  writeFileSync(ready + ".next", JSON.stringify({ port: server.address().port, pid: process.pid, isMainThread }));
  renameSync(ready + ".next", ready);
  await once(server, "close");
});
`,
  );
  write(
    entry,
    `import { existsSync, writeFileSync } from "node:fs";
const title = process.argv[process.argv.indexOf("--testNamePattern") + 1];
process.env.KEIKO_FIXTURE_TITLE = JSON.stringify(title);
process.argv[3] = ${JSON.stringify(suite)};
process.argv.push("--root", ${JSON.stringify(scratch)});
writeFileSync(${JSON.stringify(runnerPath)}, JSON.stringify(process.pid));
if (!${expires}) {
  setInterval(() => {
    if (existsSync(${JSON.stringify(readyPath)})) process.exit(1);
  }, 20);
}
await import(${JSON.stringify(vitestCli)});
`,
  );
  return { entry, readyPath, runnerPath };
}

// A real Vitest worker whose journey records through the production writer and then fails.
function windowsLoggedJourneyFixture(scratch) {
  const url = (path) => JSON.stringify(new URL("../../" + path, import.meta.url).href);
  const suite = join(scratch, "fixture-logged.test.mjs");
  const entry = join(scratch, "fixture-logged-vitest.mjs");
  write(
    suite,
    `import { readFileSync, writeFileSync } from "node:fs";
import { createActivityLogSink } from ${url("packages/keiko-activity-log/dist/index.js")};
import { recordWindowsTreeReaped } from ${url("packages/keiko-server/dist/coding-runtime/runtimeGatewayProcessSandbox.js")};
import { it } from ${url("node_modules/vitest/dist/index.js")};
it(JSON.parse(process.env.KEIKO_FIXTURE_TITLE), () => {
  const input = JSON.parse(readFileSync(process.env.KEIKO_OPENCODE_WINDOWS_QUALIFICATION_INPUT, "utf8"));
  const runId = ${JSON.stringify(QUALIFICATION_RUN_ID)};
  writeFileSync(input.progressPath, JSON.stringify({ stage: "run-observation", runId, state: "failed" }));
  const sink = createActivityLogSink(process.env.KEIKO_STATE_DIR);
  recordWindowsTreeReaped(sink, runId, 1);
  sink.close?.();
  throw new Error(${JSON.stringify(PRIVATE_OUTPUT)});
});
`,
  );
  // The report names the fixture file; the runner accepts only the suite it asked for.
  write(
    entry,
    `import { readFileSync, writeFileSync } from "node:fs";
const title = process.argv[process.argv.indexOf("--testNamePattern") + 1];
const reportPath = process.argv.find((argument) => argument.startsWith("--outputFile.json="))
  .slice("--outputFile.json=".length);
const requested = process.argv[3];
process.env.KEIKO_FIXTURE_TITLE = JSON.stringify(title);
process.argv[3] = ${JSON.stringify(suite)};
process.argv.push("--root", ${JSON.stringify(scratch)});
process.once("exit", () => {
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  report.testResults[0].name = requested;
  writeFileSync(reportPath, JSON.stringify(report));
});
await import(${url("node_modules/vitest/vitest.mjs")});
`,
  );
  return entry;
}

async function workerStillListens(port) {
  const connection = createConnection({ port, host: "127.0.0.1" });
  try {
    await once(connection, "connect");
    return true;
  } catch (error) {
    if (error?.code !== "ECONNREFUSED") throw error;
    return false;
  } finally {
    connection.destroy();
  }
}

function sourceForFailedWindowsProof(kind) {
  const { checkout, packageDir } = compiledPackageFixture();
  return kind === "compiled-pin"
    ? readWindowsCandidateSource(["--compiled-package", packageDir], { checkout })
    : readWindowsCandidateSource([], {
        readStdin: () =>
          JSON.stringify({
            packageDir,
            body: { target: "windows-x64" },
            supervisorSha256: sha256(WINDOWS_SUPERVISOR),
          }),
      });
}

describe("Windows candidate journey failure evidence", () => {
  it.each([
    ["stream-missing", "ended", true],
    ["journey-failed", "ended", true],
    ["journey-failed", "refused", false],
  ])(
    "reclaims only proven private state after %s with %s shutdown",
    async (outcome, shutdown, removed) => {
      const scratch = runtimePackage(WINDOWS_PACKAGE);
      const separateProbe = runtimePackage(WINDOWS_PACKAGE);
      const reports = [];
      const twin = { baseUrl: "http://127.0.0.1:1983", requests: [] };
      const progress = JSON.stringify({ stage: "run-observation", runId: QUALIFICATION_RUN_ID });
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      await expect(
        probeCandidate(scratch, twin, sourceForFailedWindowsProof("compiled-pin"), {
          vitestEntry: windowsJourneyFixture(scratch, "compiled-pin", outcome, progress, shutdown),
          report: (line) => reports.push(line),
          reclaimScratch: true,
        }),
      ).rejects.toThrow("Windows candidate journey failed");
      expect(reports.join("\n")).toContain('"status":"failed"');
      expect(reports.join("\n")).not.toContain(scratch);
      expect(existsSync(separateProbe)).toBe(true);
      expect(existsSync(scratch)).toBe(!removed);
      const notes = stderr.mock.calls.map(([text]) => text).join("");
      stderr.mockRestore();
      expect(notes).toBe(
        removed
          ? ""
          : "Windows candidate journey kept its private state: no proof of a completed shutdown\n",
      );
    },
  );

  const STARTED = { state: "started" };
  const ENDED = {
    state: "completed",
    durationMs: 2,
    runtimeShutdown: "ended",
    cleanup: "completed",
  };

  // The proof stands before the worker starts, so only the named guard can keep the state.
  it.each([
    ["nothing is missing", "journey-failed", [STARTED, ENDED], true],
    ["the worker was stopped at its deadline", "worker-deadline", [STARTED, ENDED], false],
    ["the worker failed on its own", "worker-failed", [STARTED, ENDED], false],
    [
      "the runtime did not finish shutting down",
      "journey-failed",
      [STARTED, { ...ENDED, runtimeShutdown: "faulted" }],
      false,
    ],
    ["the cleanup faulted", "journey-failed", [STARTED, { ...ENDED, cleanup: "faulted" }], false],
    ["the shutdown only started", "journey-failed", [STARTED], false],
    ["the shutdown has no start", "journey-failed", [ENDED, ENDED], false],
    ["the shutdown has no end", "journey-failed", [STARTED, STARTED], false],
    ["a second shutdown followed", "journey-failed", [STARTED, ENDED, STARTED], false],
    [
      "the end is of another shutdown",
      "journey-failed",
      [STARTED, { ...ENDED, id: UNRELATED_RUN_ID }],
      false,
    ],
    [
      "the shutdown names no request",
      "journey-failed",
      [STARTED, ENDED].map((line) => ({ ...line, id: ACTIVITY_LOG_UNKNOWN_CORRELATION_ID })),
      false,
    ],
  ])("decides on the private state when %s", async (_name, outcome, lines, removed) => {
    const scratch = runtimePackage(WINDOWS_PACKAGE);
    const sink = createActivityLogSink(join(scratch, "state"));
    for (const { id = QUALIFICATION_RUN_ID, ...line } of lines)
      logRuntimeShutdown(sink, id, { openSseStreamCount: 0, activeRunCount: 1, ...line });
    sink.close?.();
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const progress = JSON.stringify({ stage: "run-observation", runId: QUALIFICATION_RUN_ID });
      const twin = { baseUrl: "http://127.0.0.1:1983", requests: [] };
      await expect(
        probeCandidate(scratch, twin, sourceForFailedWindowsProof("compiled-pin"), {
          vitestEntry: windowsJourneyFixture(scratch, "compiled-pin", outcome, progress),
          deadlineMs: outcome === "worker-deadline" ? 350 : undefined,
          report: () => undefined,
          reclaimScratch: true,
        }),
      ).rejects.toThrow("Windows candidate journey failed");
    } finally {
      stderr.mockRestore();
    }
    expect(existsSync(scratch)).toBe(!removed);
  });

  it("does not reclaim a new probe at a path whose previous owner verified shutdown", async () => {
    const scratch = runtimePackage(WINDOWS_PACKAGE);
    const replacement = runtimePackage(WINDOWS_PACKAGE);
    const retained = `${scratch}-retained`;
    roots.push(retained);
    const twin = { baseUrl: "http://127.0.0.1:1983", requests: [] };
    const progress = JSON.stringify({ stage: "run-observation", runId: QUALIFICATION_RUN_ID });
    write(join(replacement, "new-probe"), "new probe");
    await expect(
      probeCandidate(scratch, twin, sourceForFailedWindowsProof("compiled-pin"), {
        vitestEntry: windowsJourneyFixture(
          scratch,
          "compiled-pin",
          "journey-failed",
          progress,
          "ended",
        ),
        reclaimScratch: true,
        report: () => {
          renameSync(scratch, retained);
          renameSync(replacement, scratch);
        },
      }),
    ).rejects.toThrow("Windows candidate journey failed");
    expect(readFileSync(join(scratch, "new-probe"), "utf8")).toBe("new probe");
  });

  async function failingProbe(kind, outcome, progress) {
    const scratch = runtimePackage(WINDOWS_PACKAGE);
    const reports = [];
    const twin = { baseUrl: "http://127.0.0.1:1983", requests: [] };
    await expect(
      probeCandidate(scratch, twin, sourceForFailedWindowsProof(kind), {
        vitestEntry: windowsJourneyFixture(scratch, kind, outcome, progress),
        deadlineMs: outcome === "worker-deadline" ? 350 : undefined,
        report: (line) => reports.push(line),
      }),
    ).rejects.toThrow("Windows candidate journey failed");
    expect(reports.join("\n")).not.toContain(PRIVATE_OUTPUT);
    expect(reports.join("\n")).not.toContain(QUALIFICATION_RUN_ID);
    expect(reports.join("\n")).not.toContain(UNRELATED_RUN_ID);
    expect(reports.join("\n")).not.toContain(scratch);
    const evidence = JSON.parse(readFileSync(join(scratch, "npm-runtime-failure.json"), "utf8"));
    expect(reports).toEqual([`npm runtime qualification failure: ${JSON.stringify(evidence)}`]);
    return evidence;
  }

  describe.each(["compiled-pin", "signed-candidate"])("%s Start failure evidence", (kind) => {
    it.each([
      { kind: "http-rejection", status: 409, code: "CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH" },
      { kind: "invalid-snapshot", status: 200 },
      { kind: "no-response" },
    ])(
      "passes only closed $kind evidence from the worker into the failure receipt",
      async (failure) => {
        const hasResponse = failure.kind !== "no-response";
        const evidence = await failingProbe(
          kind,
          "journey-failed",
          JSON.stringify({
            stage: "run-start",
            ...(hasResponse ? { startRequestId: QUALIFICATION_RUN_ID } : {}),
            runStartFailure: { ...failure, private: PRIVATE_OUTPUT },
          }),
        );
        expect(evidence).toMatchObject({
          stage: "run-start",
          workerOutcome: "journey-failed",
          runState: "unobserved",
          runStartFailure: failure,
        });
        expect(evidence.runStartFailure).not.toHaveProperty("private");
        expect(evidence.timeline.map(({ op }) => op)).toEqual(
          hasResponse ? ["runtime.confinement.tree-reaped", "server.diagnostic.failure"] : [],
        );
        if (hasResponse) expect(evidence.timeline[0]).not.toHaveProperty("rootExitCode");
      },
    );
  });

  it.each(["compiled-pin", "signed-candidate"])(
    "reports closed evidence for the exact failed %s journey while withholding raw child output",
    async (kind) => {
      const evidence = await failingProbe(
        kind,
        "journey-failed",
        JSON.stringify({
          stage: "run-observation",
          runId: QUALIFICATION_RUN_ID,
          state: "failed",
          failureCode: "runtime-failed",
          path: PRIVATE_OUTPUT,
        }),
      );
      expect(evidence).toMatchObject({
        target: "windows-x64",
        status: "failed",
        stage: "run-observation",
        workerOutcome: "journey-failed",
        failedAtLine: 1431,
        runState: "failed",
        failureCode: "runtime-failed",
        activityLog: "read",
      });
      const reaps = evidence.timeline.filter(({ op }) => op === "runtime.confinement.tree-reaped");
      expect(reaps).toEqual([
        { op: "runtime.confinement.tree-reaped", runRelated: true, rootExitCode: 1 },
        { op: "runtime.confinement.tree-reaped", runRelated: false },
      ]);
      const selectedExit = {
        op: "server.diagnostic.failure",
        diagnosticOperation: "coding-runtime.exit",
        errorKind: "internal",
      };
      expect(evidence.timeline.filter(({ op }) => op === selectedExit.op)).toEqual([
        {
          ...selectedExit,
          runRelated: true,
          runtimeStartupFailure: "filesystem-access-denied",
          runtimeStartupPhase: "awaiting-sidecar-readiness",
          runtimeStartupErrno: "EPERM",
          runtimeStartupFsOperation: "realpath",
          runtimeStartupPathDisposition: "omitted",
        },
        { ...selectedExit, runRelated: false },
      ]);
    },
  );

  it.each(["compiled-pin", "signed-candidate"])(
    "reports a worker failure before the %s journey",
    async (kind) => {
      const evidence = await failingProbe(kind, "worker-failed");
      expect(evidence).toMatchObject({
        stage: "server-start",
        workerOutcome: "worker-failed",
        runState: "unobserved",
        activityLog: "unavailable",
      });
    },
  );

  it.each([
    ["compiled-pin", "worker-deadline"],
    ["compiled-pin", "worker-failed"],
    ["signed-candidate", "worker-deadline"],
    ["signed-candidate", "worker-failed"],
  ])(
    "closes the live %s Vitest worker and listener before reporting %s",
    async (kind, outcome) => {
      const scratch = runtimePackage(WINDOWS_PACKAGE);
      const expires = outcome === "worker-deadline";
      const { entry, readyPath, runnerPath } = windowsWorkerJourneyFixture(scratch, expires);
      const reports = [];
      const twin = { baseUrl: "http://127.0.0.1:1983", requests: [] };
      await expect(
        probeCandidate(scratch, twin, sourceForFailedWindowsProof(kind), {
          vitestEntry: entry,
          deadlineMs: 5_000,
          report: (line) => reports.push(line),
        }),
      ).rejects.toThrow("Windows candidate journey failed");
      const { port, pid, isMainThread } = JSON.parse(readFileSync(readyPath, "utf8"));
      const listening = await workerStillListens(port);
      if (listening) process.kill(pid, "SIGKILL");
      expect(pid).not.toBe(JSON.parse(readFileSync(runnerPath, "utf8")));
      expect(isMainThread).toBe(true);
      expect(listening).toBe(false);
      const evidence = JSON.parse(readFileSync(join(scratch, "npm-runtime-failure.json"), "utf8"));
      expect(evidence.workerOutcome).toBe(outcome);
      expect(reports).toEqual([`npm runtime qualification failure: ${JSON.stringify(evidence)}`]);
    },
    15_000,
  );

  it.each(["compiled-pin", "signed-candidate"])(
    "reports a %s worker that connects and never registers within its bound",
    async (kind) => {
      const scratch = runtimePackage(WINDOWS_PACKAGE);
      const twin = { baseUrl: "http://127.0.0.1:1983", requests: [] };
      await expect(
        probeCandidate(scratch, twin, sourceForFailedWindowsProof(kind), {
          vitestEntry: fileURLToPath(import.meta.resolve("./fixtures/silent-journey-worker.mjs")),
          report: () => undefined,
        }),
      ).rejects.toThrow("Windows candidate journey failed");
      const evidence = JSON.parse(readFileSync(join(scratch, "npm-runtime-failure.json"), "utf8"));
      expect(evidence).toMatchObject({
        stage: "server-start",
        workerOutcome: "worker-failed",
        runState: "unobserved",
      });
    },
    15_000,
  );

  it.each(["compiled-pin", "signed-candidate"])(
    "reads the events the production writer recorded inside the real %s Vitest worker",
    async (kind) => {
      const scratch = runtimePackage(WINDOWS_PACKAGE);
      const twin = { baseUrl: "http://127.0.0.1:1983", requests: [] };
      await expect(
        probeCandidate(scratch, twin, sourceForFailedWindowsProof(kind), {
          vitestEntry: windowsLoggedJourneyFixture(scratch),
          report: () => undefined,
        }),
      ).rejects.toThrow("Windows candidate journey failed");
      const evidence = JSON.parse(readFileSync(join(scratch, "npm-runtime-failure.json"), "utf8"));
      expect(evidence).toMatchObject({
        stage: "run-observation",
        workerOutcome: "journey-failed",
        activityLog: "read",
        timeline: [{ op: "runtime.confinement.tree-reaped", runRelated: true, rootExitCode: 1 }],
      });
    },
    30_000,
  );

  it("terminates a deadline-expired worker before reading its evidence", async () => {
    const evidence = await failingProbe("signed-candidate", "worker-deadline");
    expect(evidence).toMatchObject({
      stage: "server-start",
      workerOutcome: "worker-deadline",
      runState: "unobserved",
    });
  });

  it("leaves a run unobserved when the child progress exceeds its private bound", async () => {
    const evidence = await failingProbe(
      "compiled-pin",
      "journey-failed",
      JSON.stringify({
        stage: "run-observation",
        runId: QUALIFICATION_RUN_ID,
        unrelatedText: PRIVATE_OUTPUT.repeat(100),
      }),
    );
    expect(evidence).toMatchObject({
      stage: "server-start",
      workerOutcome: "journey-failed",
      runState: "unobserved",
    });
    expect(evidence.timeline.every((line) => line.runRelated === undefined)).toBe(true);
    expect(evidence.timeline.every((line) => line.rootExitCode === undefined)).toBe(true);
  });

  it.each(["assertion-missing", "stream-missing"])(
    "does not accept a zero-exit worker with %s",
    async (outcome) => {
      const evidence = await failingProbe("compiled-pin", outcome);
      expect(evidence).toMatchObject({ stage: "admission-evidence", runState: "unobserved" });
      expect(evidence.workerOutcome).toBeUndefined();
    },
  );
});

describe("Windows candidate journey inputs", () => {
  it("uses only the runtime selected by the checkout for the compiled-pin proof", () => {
    const { checkout, packageDir } = compiledPackageFixture();
    const readStdin = () => {
      throw new Error("compiled pin mode must not consume stdin");
    };
    expect(
      readWindowsCandidateSource(["--compiled-package", packageDir], { checkout, readStdin }),
    ).toEqual({ kind: "compiled-pin", packageDir });
  });

  it.each([
    [WINDOWS_PACKAGE, "1.1.10"],
    [PACKAGE_NAME, "1.1.11"],
  ])("refuses a different selected runtime identity", (name, version) => {
    const { checkout, packageDir } = compiledPackageFixture(name, version);
    expect(() =>
      readWindowsCandidateSource(["--compiled-package", packageDir], { checkout }),
    ).toThrow("Windows candidate journey requires the Windows runtime selected by this checkout");
  });

  it("checks the reviewed package of the approved OpenCode when the installed one carries another", () => {
    const fixture = outdatedInstallFixture();

    const source = fixture.source();

    expect(source.kind).toBe("compiled-pin");
    expect(source.packageDir).not.toBe(fixture.packageDir);
    expect(JSON.parse(readFileSync(join(source.packageDir, "package.json"), "utf8"))).toMatchObject(
      {
        name: WINDOWS_PACKAGE,
        version: "1.1.12",
      },
    );
    expect(fixture.requested).toEqual([
      "https://github.com/oscharko-dev/Keiko/releases/download/coding-runtime-1.1.12/oscharko-dev-keiko-coding-runtime-win32-x64-1.1.12.tgz",
    ]);
  });

  it.each([
    ["the prerelease is missing", { served: false }],
    ["the size differs", { facts: { sizeBytes: 7 } }],
    ["the SHA-256 differs", { facts: { sha256: "c".repeat(64) } }],
    ["the integrity differs", { facts: { integrity: `sha512-${"B".repeat(86)}==` } }],
  ])("fails, never falls back to the outdated package, when %s", (_label, fixtureOptions) => {
    const fixture = outdatedInstallFixture(fixtureOptions);

    expect(fixture.source).toThrow("Windows candidate journey");
  });

  it("names the missing prerelease when the reviewed package cannot be downloaded", () => {
    const fixture = outdatedInstallFixture({ served: false });

    expect(fixture.source).toThrow("from the prerelease coding-runtime-1.1.12");
  });

  it("fails when verified bytes are no package archive", () => {
    const bytes = Buffer.from("not an archive");
    const fixture = outdatedInstallFixture({
      bytes,
      facts: {
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      },
    });

    expect(fixture.source).toThrow("it could not be unpacked");
  });

  it("fails when no reviewed package carries the approved OpenCode", () => {
    const { checkout, packageDir } = compiledPackageFixture();
    writeRegister(checkout, { "1.1.11": registerEntry("0.0.1") });

    expect(() =>
      readWindowsCandidateSource(["--compiled-package", packageDir], { checkout }),
    ).toThrow("Windows candidate journey found no reviewed package");
  });

  it("keeps stdin input in the official signed-candidate proof path", () => {
    const candidate = {
      packageDir: runtimePackage(),
      body: { target: "windows-x64" },
      supervisorSha256: sha256(WINDOWS_SUPERVISOR),
    };
    const source = readWindowsCandidateSource([], {
      readStdin: () => JSON.stringify({ ...candidate, kind: "compiled-pin" }),
    });
    expect(source).toEqual({ ...candidate, kind: "signed-candidate" });
  });
});
