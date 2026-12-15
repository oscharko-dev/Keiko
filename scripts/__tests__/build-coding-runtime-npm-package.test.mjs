import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Buffer } from "node:buffer";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import * as builder from "../build-coding-runtime-npm-package.mjs";

import {
  buildCodingRuntimeNpmPackage,
  codingRuntimePackageManifest,
  codingRuntimePackageName,
  main,
  NPM_RUNTIME_PACKAGE_TARGETS,
  normalizeWindowsPackageModes,
  packCodingRuntimeNpmCandidate,
  packRuntimeCandidate,
  verifyCodingRuntimeNpmCandidate,
} from "../build-coding-runtime-npm-package.mjs";
import { computePortableSidecarPayloadTreeDigest } from "../../packages/keiko-server/dist/coding-runtime/devLanePortableCodingRuntime.js";
import { ripgrepRuntimeApproval } from "../../packages/keiko-server/src/coding-runtime/ripgrepRuntime.ts";
import { portableTargetByName } from "../portable-runtime.mjs";
import { stageRipgrepTool } from "../stage-portable-runtime.mjs";
import { hashHelperSourceTree } from "../stage-dev-coding-runtime.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { compiledPinIdentity } from "../lib/coding-runtime-releases.mjs";
import { approvalCompiledPinIdentity } from "../lib/coding-runtime-compiled-pins.mjs";
import {
  receiptAssetName,
  verifyCodingRuntimePackages,
} from "../publish-coding-runtime-npm-packages.mjs";

// #3577. The runtime packages are what lets an npm-installed Keiko run the Coding Workbench. The
// server verifies their content against digests compiled into it, so the builder's two promises are
// what these tests pin: the package carries exactly the approved payload plus the built helper in
// the layout the npm lane reads, and its manifest is one the main package's supply-chain gates and
// npm's platform selection accept.

const roots = [];

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-runtime-package-")));
  roots.push(root);
  return root;
}

function write(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

const HELPER = "built-helper";
const RIPGREP = "pinned-upstream-ripgrep";
const RIPGREP_MIT = "MIT license text shipped with ripgrep";
const sha256Of = (value) => createHash("sha256").update(value).digest("hex");

it("packs a local candidate with literal host paths and without executing package scripts", () => {
  const root = scratch();
  const packageDir = join(root, "package space & %PATH% ü");
  const artifacts = join(root, "artifacts space & %PATH% ü");
  mkdirSync(artifacts);
  write(
    join(packageDir, "package.json"),
    JSON.stringify({
      name: "keiko-windows-pack-fixture",
      version: "1.0.0",
      files: ["index.js"],
      scripts: { prepack: 'node -e "process.exit(99)"' },
    }),
  );
  write(join(packageDir, "index.js"), "export const fixture = true;\n");

  const packed = packRuntimeCandidate(packageDir, artifacts);

  expect(packed.filename).toBe("keiko-windows-pack-fixture-1.0.0.tgz");
  expect(packed.files.map(({ path }) => path).sort()).toEqual(["index.js", "package.json"]);
  expect(statSync(join(artifacts, packed.filename)).size).toBe(packed.size);
  expect(packed.integrity).toBe(
    `sha512-${createHash("sha512")
      .update(readFileSync(join(artifacts, packed.filename)))
      .digest("base64")}`,
  );
});

// The pinned ripgrep release is data the server owns (ripgrepRuntime.ts); the builder stages and
// verifies against it. These tests substitute a manifest whose digests bind their own fixture bytes.
function fixtureRipgrepApproval(targetKey = "darwin-arm64") {
  return ripgrepRuntimeApproval(targetKey, {
    version: "0.0.0-test",
    sourceCommit: "a".repeat(40),
    licenseExpression: "Unlicense OR MIT",
    licenseFileName: "LICENSE-MIT",
    targets: {
      [targetKey]: {
        archiveKind: "tar.gz",
        archiveUrl: "https://example.test/ripgrep-0.0.0-test.tar.gz",
        archiveSha256: "b".repeat(64),
        archiveSizeBytes: 10,
        binaryMember: targetKey === "win32-x64" ? "ripgrep/rg.exe" : "ripgrep/rg",
        binarySha256: sha256Of(RIPGREP),
        binarySizeBytes: RIPGREP.length,
        licenseMember: "ripgrep/LICENSE-MIT",
        licenseSha256: sha256Of(RIPGREP_MIT),
      },
    },
  });
}

function catalogUpstreamVersion() {
  const catalog = JSON.parse(
    readFileSync(join(process.cwd(), "portable-runtime-approvals.json"), "utf8"),
  );
  return catalog.sidecarRuntimes.find((runtime) => runtime.name === "opencode-compatible").upstream
    .version;
}

const STEP_NODE = "patched-step-node-bytes";

/** The Windows build: `.exe` names, the pinned supervisor and the win32 ripgrep (#4068). */
function windowsDeps() {
  const { deps } = fakeDeps();
  return {
    ...deps,
    prepareSidecars: async (argv) => {
      const payload = join(argv[3], argv[1], "opencode-compatible", "payload");
      write(join(payload, "bin", "opencode.exe"), "approved-executable");
      write(join(payload, "evidence", "LICENSE"), "MIT");
      write(join(payload, "evidence", "sbom.cdx.json"), "{}");
    },
    runSupervisorBuild: async ({ argv }) => {
      write(argv[3], "built-supervisor");
      return 0;
    },
    runStepNodeStage: async ({ argv }) => {
      write(argv[2], STEP_NODE);
      return 0;
    },
    stageRipgrep: async (_target, packageRoot) => {
      write(join(packageRoot, "runtime/native/rg.exe"), RIPGREP);
      write(join(packageRoot, "runtime/licenses/ripgrep/LICENSE-MIT"), RIPGREP_MIT);
      return fixtureRipgrepApproval("win32-x64");
    },
  };
}

async function releaseFixture(target = "macos-arm64") {
  const root = scratch();
  const packageDir = join(root, "package");
  const artifactDir = join(root, "artifacts");
  const windows = target === "windows-x64";
  const built = await buildCodingRuntimeNpmPackage({
    target,
    version: "1.2.3",
    outDir: packageDir,
    deps: windows ? windowsDeps() : fakeDeps().deps,
  });
  const layout = builder.runtimePackageLayout(target);
  const payload = join(packageDir, "runtime/opencode-compatible/payload");
  // A Windows package carries no executable bit; the macOS package must keep its bits.
  const executableMode = windows ? 0o644 : 0o755;
  chmodSync(join(packageDir, layout.executablePath), executableMode);
  chmodSync(join(packageDir, layout.helperPath), executableMode);
  chmodSync(
    join(packageDir, windows ? "runtime/native/rg.exe" : "runtime/native/rg"),
    executableMode,
  );
  const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const approval = {
    packageName: built.name,
    // The receipt binds the approval to the OpenCode version the repository's portable catalog
    // currently approves; a restated version would drift from the producer on every upgrade.
    upstreamVersion: catalogUpstreamVersion(),
    helperSha256: built.helperSha256,
    helperSizeBytes: built.helperSizeBytes,
    helperSourceCommit: "a".repeat(40),
    helperSourceTreeSha256: hashHelperSourceTree(
      join(process.cwd(), "native/secure-workspace-read"),
    ),
    helperMaxBytes: 1_048_576,
    executableTreeSha256: computePortableSidecarPayloadTreeDigest([
      {
        relativePath: layout.executableRelativePath,
        sha256: digest(join(packageDir, layout.executablePath)),
      },
    ]),
    licenseSha256: digest(join(payload, "evidence/LICENSE")),
    sbomSha256: digest(join(payload, "evidence/sbom.cdx.json")),
    ripgrep: fixtureRipgrepApproval(windows ? "win32-x64" : "darwin-arm64"),
    ...(built.runtimeSupervisor === undefined
      ? {}
      : { runtimeSupervisor: built.runtimeSupervisor }),
    ...(built.stepNode === undefined
      ? {}
      : {
          stepNode: {
            ...built.stepNode,
            sourceSha256: "c".repeat(64),
            patchSha256s: ["d".repeat(64), "e".repeat(64)],
          },
        }),
  };
  const calls = [];
  const deps = {
    loadApproval: async () => approval,
    verifySourceCommit: (commit) => calls.push(commit),
    verifyPackedContents: () => calls.push("packed-content-verification"),
    pack: (packageDir, output) => {
      const filename = `${built.name.slice(1).replace("/", "-")}-1.2.3.tgz`;
      write(join(output, filename), "immutable packed candidate");
      const files = readdirSync(packageDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const full = join(entry.parentPath, entry.name);
          const status = statSync(full);
          return {
            path: relative(packageDir, full).split("\\").join("/"),
            size: status.size,
            mode: builder.packedFileMode(status.mode),
          };
        })
        .sort((left, right) => left.path.localeCompare(right.path));
      return { name: built.name, version: "1.2.3", filename, files };
    },
  };
  return { packageDir, artifactDir, target, approval, calls, deps };
}

function releaseInput(fixture) {
  return {
    target: fixture.target,
    version: "1.2.3",
    packageDir: fixture.packageDir,
    artifactDir: fixture.artifactDir,
  };
}

function fakeDeps(overrides = {}) {
  const calls = { prepare: [], build: [], ripgrep: [] };
  return {
    calls,
    deps: {
      stageRipgrep: async (target, packageRoot) => {
        calls.ripgrep.push({ target, packageRoot });
        write(join(packageRoot, "runtime/native/rg"), RIPGREP);
        chmodSync(join(packageRoot, "runtime/native/rg"), 0o755);
        write(join(packageRoot, "runtime/licenses/ripgrep/LICENSE-MIT"), RIPGREP_MIT);
        return fixtureRipgrepApproval();
      },
      prepareSidecars: async (argv) => {
        calls.prepare.push(argv);
        const target = argv[1];
        const payload = join(argv[3], target, "opencode-compatible", "payload");
        write(join(payload, "bin", "opencode"), "approved-executable");
        write(join(payload, "evidence", "LICENSE"), "MIT");
        write(join(payload, "evidence", "sbom.cdx.json"), "{}");
        // The staging root also holds the downloaded archive and a spec; neither may ship.
        write(join(argv[3], target, "opencode-compatible", "opencode-darwin-arm64.zip"), "zip");
      },
      runBuild: async ({ argv }) => {
        calls.build.push(argv);
        write(argv[3], HELPER);
        return overrides.buildStatus ?? 0;
      },
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("coding runtime npm package", () => {
  it("packs the existing candidate and records its approved source rather than today's HEAD", async () => {
    const fixture = await releaseFixture();
    const lines = [];
    const errors = [];
    const result = await main(
      ["--pack", fixture.target, "1.2.3", fixture.packageDir, fixture.artifactDir],
      {
        releaseDeps: fixture.deps,
        write: { log: (line) => lines.push(line), error: (line) => errors.push(line) },
      },
    );
    expect(result).toBe(0);
    const receipt = JSON.parse(readFileSync(join(fixture.artifactDir, "receipt.json"), "utf8"));
    expect(receipt.helper.sourceCommit).toBe(fixture.approval.helperSourceCommit);
    expect(receipt.helper.sourceTreeSha256).toBe(fixture.approval.helperSourceTreeSha256);
    expect(receipt.tarball.integrity).toMatch(/^sha512-/u);
    // #4698 review: the pack output names the identity of the pins the receipt was built against,
    // the same one the release gate derives from the build's approval.
    const printed = JSON.parse(lines.join("\n"));
    expect(printed.compiledPinSha256).toBe(compiledPinIdentity(receipt));
    expect(printed.compiledPinSha256).toBe(approvalCompiledPinIdentity(fixture.approval));
    expect(existsSync(join(fixture.artifactDir, receipt.tarball.filename))).toBe(true);
    expect(JSON.parse(lines[0]).receipt).toStrictEqual(receipt);
    expect(fixture.calls).toContain(fixture.approval.helperSourceCommit);
    expect(errors).toHaveLength(0);
  });

  it.skipIf(process.platform === "win32")(
    "produces and rechecks an actual npm tarball without lifecycle scripts",
    async () => {
      const fixture = await releaseFixture();
      const deps = {
        loadApproval: fixture.deps.loadApproval,
        verifySourceCommit: fixture.deps.verifySourceCommit,
      };
      const prepared = await packCodingRuntimeNpmCandidate(releaseInput(fixture), deps);
      expect(
        (await verifyCodingRuntimeNpmCandidate(releaseInput(fixture), deps)).receipt,
      ).toStrictEqual(prepared.receipt);
      expect(readFileSync(prepared.tarballPath).subarray(0, 2)).toStrictEqual(
        Buffer.from([0x1f, 0x8b]),
      );
      expect(prepared.receipt.files).toHaveLength(9);
      expect(statSync(prepared.tarballPath).mode & 0o222).toBe(0);
      expect(statSync(prepared.receiptPath).mode & 0o222).toBe(0);
    },
  );

  it.each([
    ["version", { version: "1.1.3" }],
    ["architecture", { cpu: ["x64"] }],
    ["platform", { os: ["linux"] }],
    ["install hook", { scripts: { postinstall: "unapproved-hook" } }],
  ])("refuses a candidate with a mismatched %s before packing", async (_label, change) => {
    const fixture = await releaseFixture();
    const path = join(fixture.packageDir, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    write(path, JSON.stringify({ ...manifest, ...change }));
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
    ).rejects.toThrow("manifest, version or architecture mismatch");
    expect(existsSync(fixture.artifactDir)).toBe(false);
  });

  it.each([
    ["native helper", "runtime/native/keiko-secure-workspace-read", "BUILT-helper"],
    ["OpenCode", "runtime/opencode-compatible/payload/bin/opencode", "different-executable"],
    ["license", "runtime/opencode-compatible/payload/evidence/LICENSE", "different-license"],
    ["SBOM", "runtime/opencode-compatible/payload/evidence/sbom.cdx.json", "different-sbom"],
    ["ripgrep executable", "runtime/native/rg", "different-ripgrep"],
    ["ripgrep license", "runtime/licenses/ripgrep/LICENSE-MIT", "different-ripgrep-license"],
    ["ripgrep SBOM", "runtime/licenses/ripgrep/sbom.cdx.json", "different-ripgrep-sbom"],
  ])("refuses a stale %s against the independently approved pins", async (_label, path, body) => {
    const fixture = await releaseFixture();
    writeFileSync(join(fixture.packageDir, path), body);
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
    ).rejects.toThrow("digest mismatch");
    expect(existsSync(fixture.artifactDir)).toBe(false);
  });

  it("refuses a stale helper source binding and a commit that cannot bind that source", async () => {
    const fixture = await releaseFixture();
    const stale = { ...fixture.approval, helperSourceTreeSha256: "f".repeat(64) };
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), {
        ...fixture.deps,
        loadApproval: async () => stale,
      }),
    ).rejects.toThrow("helper source is stale");
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), {
        ...fixture.deps,
        verifySourceCommit: () => {
          throw new Error("source commit does not match");
        },
      }),
    ).rejects.toThrow("source commit does not match");
    expect(existsSync(fixture.artifactDir)).toBe(false);
  });

  // #4698 review: a package signed for a newer OpenCode release must reach npm through this
  // governed path, so --pack and --verify carry its approval and judge it with the shipping
  // build's own admission.
  describe("a signed candidate", () => {
    const NEWER_EXECUTABLE = "newer-approved-executable";

    function signedFixture(fixture, judgement) {
      const layout = builder.runtimePackageLayout(fixture.target);
      write(join(fixture.packageDir, layout.executablePath), NEWER_EXECUTABLE);
      chmodSync(join(fixture.packageDir, layout.executablePath), 0o755);
      write(join(fixture.packageDir, builder.SIGNED_APPROVAL_PATH), '{"signed":true}\n');
      const seen = [];
      const runtime = {
        judgeNpmLaneRuntimePackage: (input) => {
          seen.push(input);
          return judgement(layout);
        },
      };
      return { deps: { ...fixture.deps, runtime }, seen };
    }

    function admitted(layout) {
      return {
        signedPin: { version: "9.9.9", commit: "f".repeat(40) },
        signedKeyId: "owner-key",
        discovery: {
          outcome: "activated",
          runtime: {
            sidecar: {
              executableTreeSha256: computePortableSidecarPayloadTreeDigest([
                { relativePath: layout.executableRelativePath, sha256: sha256Of(NEWER_EXECUTABLE) },
              ]),
              licenseEvidenceSha256: sha256Of("MIT"),
              sbomEvidenceSha256: sha256Of("{}"),
            },
          },
        },
      };
    }

    it("packs the approval with the signed release and its key in the receipt, and verifies it", async () => {
      const fixture = await releaseFixture();
      const { deps, seen } = signedFixture(fixture, admitted);
      const { receipt } = await packCodingRuntimeNpmCandidate(releaseInput(fixture), deps);
      expect(seen[0]).toMatchObject({
        runtimeRoot: join(fixture.packageDir, "runtime"),
        target: fixture.target,
        compiled: fixture.approval,
      });
      expect(receipt.opencode).toMatchObject({ version: "9.9.9", sourceCommit: "f".repeat(40) });
      expect(receipt.signedApproval).toEqual({ keyId: "owner-key" });
      expect(receipt.files.map((file) => file.path)).toContain(builder.SIGNED_APPROVAL_PATH);
      // The helper pins stay the compiled ones.
      expect(receipt.helper.sha256).toBe(fixture.approval.helperSha256);
      await expect(
        verifyCodingRuntimeNpmCandidate(releaseInput(fixture), deps),
      ).resolves.toMatchObject({ receipt });
    });

    it("refuses a candidate whose approval does not hold or whose payload does not verify", async () => {
      const refusedApproval = await releaseFixture();
      await expect(
        packCodingRuntimeNpmCandidate(
          releaseInput(refusedApproval),
          signedFixture(refusedApproval, () => ({
            signedPin: undefined,
            approvalRefusal: "key-untrusted",
            discovery: { outcome: "activated" },
          })).deps,
        ),
      ).rejects.toThrow("runtime candidate approval refused: key-untrusted");
      const unverified = await releaseFixture();
      await expect(
        packCodingRuntimeNpmCandidate(
          releaseInput(unverified),
          signedFixture(unverified, (layout) => ({
            ...admitted(layout),
            discovery: { outcome: "refused", reason: "payload-tampered" },
          })).deps,
        ),
      ).rejects.toThrow("runtime candidate signed release refused: payload-tampered");
      expect(existsSync(join(unverified.artifactDir, "receipt.json"))).toBe(false);
    });

    it("refuses a payload that is not the one the signed approval admitted", async () => {
      const fixture = await releaseFixture();
      const { deps } = signedFixture(fixture, (layout) => {
        const judged = admitted(layout);
        judged.discovery.runtime.sidecar.executableTreeSha256 = "0".repeat(64);
        return judged;
      });
      await expect(packCodingRuntimeNpmCandidate(releaseInput(fixture), deps)).rejects.toThrow(
        "runtime candidate OpenCode digest mismatch",
      );
    });
  });

  it("requires the actual packed tarball and checks npm's returned integrity", async () => {
    const fixture = await releaseFixture();
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), {
        ...fixture.deps,
        pack: (...args) => {
          const result = fixture.deps.pack(...args);
          rmSync(join(args[1], result.filename));
          return result;
        },
      }),
    ).rejects.toThrow("ENOENT");
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), {
        ...fixture.deps,
        pack: (...args) => ({ ...fixture.deps.pack(...args), integrity: "sha512-wrong" }),
      }),
    ).rejects.toThrow("tarball integrity mismatch");
    expect(existsSync(join(fixture.artifactDir, "receipt.json"))).toBe(false);
  });

  // Every file's bytes are pinned before packing (LICENSE.md included), so a byte edit made during
  // pack is refused by the post-pack recheck's pin check; an attribute change is what only the
  // "changed during packing" comparison catches. Neither may certify a receipt.
  it("does not certify package bytes that change during npm pack", async () => {
    const fixture = await releaseFixture();
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), {
        ...fixture.deps,
        pack: (...args) => {
          const packed = fixture.deps.pack(...args);
          writeFileSync(join(fixture.packageDir, "runtime/native/rg"), "changed after packing");
          return packed;
        },
      }),
    ).rejects.toThrow(/digest mismatch|changed during packing/u);
    expect(existsSync(join(fixture.artifactDir, "receipt.json"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "does not certify a package whose permissions change during npm pack",
    async () => {
      const fixture = await releaseFixture();
      await expect(
        packCodingRuntimeNpmCandidate(releaseInput(fixture), {
          ...fixture.deps,
          pack: (...args) => {
            const packed = fixture.deps.pack(...args);
            chmodSync(join(fixture.packageDir, "LICENSE.md"), 0o600);
            return packed;
          },
        }),
      ).rejects.toThrow("changed during packing");
      expect(existsSync(join(fixture.artifactDir, "receipt.json"))).toBe(false);
    },
  );

  it.each(["receipt", "tarball", "missing-tarball"])(
    "rejects a changed %s on independent verification",
    async (changed) => {
      const fixture = await releaseFixture();
      const prepared = await packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps);
      if (changed === "receipt") {
        chmodSync(prepared.receiptPath, 0o644);
        writeFileSync(
          prepared.receiptPath,
          JSON.stringify({
            ...prepared.receipt,
            helper: { ...prepared.receipt.helper, sourceCommit: "b".repeat(40) },
          }),
        );
      } else if (changed === "tarball") {
        chmodSync(prepared.tarballPath, 0o644);
        writeFileSync(prepared.tarballPath, "different packed bytes");
      } else {
        rmSync(prepared.tarballPath);
      }
      await expect(
        verifyCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
      ).rejects.toThrow(changed === "missing-tarball" ? "ENOENT" : "receipt mismatch");
    },
  );

  it("does not overwrite an existing candidate receipt", async () => {
    const fixture = await releaseFixture();
    const prepared = await packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps);
    const receiptBytes = readFileSync(prepared.receiptPath);
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
    ).rejects.toThrow("artifactDir must not exist");
    expect(readFileSync(prepared.receiptPath)).toStrictEqual(receiptBytes);
  });

  it.skipIf(process.platform === "win32")(
    "refuses unapproved packed bytes even when their receipt integrity was recomputed",
    async () => {
      const fixture = await releaseFixture();
      const deps = {
        loadApproval: fixture.deps.loadApproval,
        verifySourceCommit: fixture.deps.verifySourceCommit,
      };
      const prepared = await packCodingRuntimeNpmCandidate(releaseInput(fixture), deps);
      const changedDir = join(scratch(), "changed-package");
      cpSync(fixture.packageDir, changedDir, { recursive: true });
      writeFileSync(join(changedDir, "runtime/native/keiko-secure-workspace-read"), "evil!-helper");
      const packed = JSON.parse(
        execFileSync(
          resolveHostExecutable("npm"),
          [
            "pack",
            changedDir,
            "--ignore-scripts",
            "--json",
            "--pack-destination",
            dirname(changedDir),
          ],
          { encoding: "utf8" },
        ),
      ).at(0);
      const changedBytes = readFileSync(join(dirname(changedDir), packed.filename));
      chmodSync(prepared.tarballPath, 0o644);
      writeFileSync(prepared.tarballPath, changedBytes);
      chmodSync(prepared.receiptPath, 0o644);
      writeFileSync(
        prepared.receiptPath,
        JSON.stringify({
          ...prepared.receipt,
          tarball: {
            ...prepared.receipt.tarball,
            sizeBytes: changedBytes.length,
            sha256: createHash("sha256").update(changedBytes).digest("hex"),
            integrity: packed.integrity,
          },
        }),
      );
      await expect(verifyCodingRuntimeNpmCandidate(releaseInput(fixture), deps)).rejects.toThrow(
        "packed contents",
      );
    },
  );

  it.each(Object.entries(NPM_RUNTIME_PACKAGE_TARGETS))(
    "%s declares the platform npm selects it by, a valid SPDX license and no install hook",
    (target, { cpu, os, suffix }) => {
      const manifest = codingRuntimePackageManifest(target, "1.2.3");
      expect(manifest).toMatchObject({
        name: `@oscharko-dev/keiko-coding-runtime-${suffix}`,
        version: "1.2.3",
        license: "Apache-2.0 AND MIT",
        os: [os],
        cpu: [cpu],
        files: ["runtime", "LICENSE.md"],
        publishConfig: { access: "public" },
      });
      expect(manifest.scripts).toBeUndefined();
      expect(manifest.dependencies).toBeUndefined();
      expect(codingRuntimePackageName(target)).toBe(manifest.name);
    },
  );

  it("refuses a target it has no platform mapping for", () => {
    expect(() => codingRuntimePackageName("linux-x64")).toThrow("unsupported npm runtime package");
  });

  it("stages exactly the approved payload and the built helper in the npm lane's layout", async () => {
    const outDir = join(scratch(), "package");
    const { calls, deps } = fakeDeps();

    const result = await buildCodingRuntimeNpmPackage({
      target: "macos-arm64",
      version: "1.2.3",
      outDir,
      deps,
    });

    expect(calls.prepare[0].slice(0, 3)).toStrictEqual([
      "--target",
      "macos-arm64",
      "--output-root",
    ]);
    expect(calls.build[0][2]).toBe("macos-arm64");
    const runtime = join(outDir, "runtime");
    expect(readFileSync(join(runtime, "opencode-compatible/payload/bin/opencode"), "utf8")).toBe(
      "approved-executable",
    );
    expect(existsSync(join(runtime, "opencode-compatible/payload/evidence/LICENSE"))).toBe(true);
    expect(existsSync(join(runtime, "opencode-compatible/payload/evidence/sbom.cdx.json"))).toBe(
      true,
    );
    expect(existsSync(join(runtime, "opencode-compatible/opencode-darwin-arm64.zip"))).toBe(false);
    expect(readFileSync(join(runtime, "native/keiko-secure-workspace-read"), "utf8")).toBe(HELPER);
    expect(JSON.parse(readFileSync(join(outDir, "package.json"), "utf8")).version).toBe("1.2.3");
    expect(readFileSync(join(outDir, "LICENSE.md"), "utf8")).toContain("MIT License");
    // The digests the server pins are the digests of what was staged.
    expect(result).toStrictEqual({
      helperSha256: createHash("sha256").update(HELPER).digest("hex"),
      helperSizeBytes: HELPER.length,
      name: "@oscharko-dev/keiko-coding-runtime-darwin-arm64",
      outDir,
      target: "macos-arm64",
    });
    // The staging directory with the downloaded archive is gone.
    expect(existsSync(calls.prepare[0][3])).toBe(false);
  });

  // #4068: a Windows host reports 0o666 for every writable file, but `npm pack` records 0o644, so
  // the candidate inventory compared against npm's must state the mode the tarball carries.
  it.each([
    ["win32", 0o100666, 0o644],
    ["win32", 0o100444, 0o444],
    ["darwin", 0o100755, 0o755],
    ["linux", 0o100644, 0o644],
  ])("records the %s mode %o as the packed mode %o", (platform, mode, packed) => {
    expect(builder.packedFileMode(mode, platform)).toBe(packed);
  });

  // #4068 (owner decision 2026-11-09): a Windows package names its executables with `.exe` and
  // carries the Job Object supervisor its runs launch through; the server pins that supervisor.
  it("stages a Windows package with its supervisor and reports the supervisor pin", async () => {
    const outDir = join(scratch(), "package");
    const { calls, deps } = fakeDeps();
    const supervisorBuilds = [];
    const windowsDeps = {
      ...deps,
      prepareSidecars: async (argv) => {
        const payload = join(argv[3], argv[1], "opencode-compatible", "payload");
        write(join(payload, "bin", "opencode.exe"), "approved-executable");
        write(join(payload, "evidence", "LICENSE"), "MIT");
        write(join(payload, "evidence", "sbom.cdx.json"), "{}");
      },
      runSupervisorBuild: async ({ argv }) => {
        supervisorBuilds.push(argv);
        write(argv[3], "built-supervisor");
        return 0;
      },
      runStepNodeStage: async ({ argv }) => {
        write(argv[2], STEP_NODE);
        return 0;
      },
    };

    const result = await buildCodingRuntimeNpmPackage({
      target: "windows-x64",
      version: "1.2.3",
      outDir,
      deps: windowsDeps,
    });

    const native = join(outDir, "runtime", "native");
    expect(calls.build[0][3]).toBe(join(native, "keiko-secure-workspace-read.exe"));
    expect(supervisorBuilds[0].slice(2)).toStrictEqual([
      "windows-x64",
      join(native, "keiko-runtime-supervisor.exe"),
    ]);
    expect(existsSync(join(outDir, "runtime/opencode-compatible/payload/bin/opencode.exe"))).toBe(
      true,
    );
    expect(result).toMatchObject({
      name: "@oscharko-dev/keiko-coding-runtime-win32-x64",
      runtimeSupervisor: {
        sha256: sha256Of("built-supervisor"),
        sizeBytes: "built-supervisor".length,
        sourceTreeSha256: hashHelperSourceTree(
          join(process.cwd(), "native/runtime-supervisor/windows"),
        ),
      },
    });
    const manifest = JSON.parse(readFileSync(join(outDir, "package.json"), "utf8"));
    expect(manifest).toMatchObject({ os: ["win32"], cpu: ["x64"] });
    expect(readFileSync(join(outDir, "LICENSE.md"), "utf8")).toContain(
      "`runtime/native/keiko-runtime-supervisor.exe`",
    );
    // #4492: the patched step Node.js ships beside the supervisor and is named in the notice.
    expect(readFileSync(join(outDir, "runtime/step-node/node.exe"), "utf8")).toBe(STEP_NODE);
    expect(result.stepNode).toStrictEqual({
      sha256: sha256Of(STEP_NODE),
      sizeBytes: STEP_NODE.length,
    });
    expect(readFileSync(join(outDir, "LICENSE.md"), "utf8")).toContain(
      "`runtime/step-node/node.exe`: Node.js 26.13.1, MIT License",
    );
  });

  it("carries no step Node.js in a macOS package", async () => {
    const outDir = join(scratch(), "package");
    const { deps } = fakeDeps();
    const result = await buildCodingRuntimeNpmPackage({
      target: "macos-arm64",
      version: "1.2.3",
      outDir,
      deps,
    });
    expect(result.stepNode).toBeUndefined();
    expect(existsSync(join(outDir, "runtime/step-node"))).toBe(false);
    expect(builder.runtimePackageLayout("macos-arm64").stepNodePath).toBeUndefined();
    expect(builder.runtimePackageLayout("windows-x64").stepNodePath).toBe(
      "runtime/step-node/node.exe",
    );
  });

  it("refuses a Windows package that has no step Node.js input", async () => {
    const outDir = join(scratch(), "package");
    await expect(
      buildCodingRuntimeNpmPackage({
        target: "windows-x64",
        version: "1.2.3",
        outDir,
        deps: { ...windowsDeps(), runStepNodeStage: undefined },
      }),
    ).rejects.toThrow("the Windows step Node.js needs a prebuilt input");
  });

  // The publisher verifies every target on Linux, so a Windows candidate without POSIX executable
  // bits must seal there; its supervisor pin travels into the receipt.
  it("seals a Windows candidate that carries no executable bit, with its supervisor pin", async () => {
    const fixture = await releaseFixture("windows-x64");
    const { receipt } = await packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps);
    expect(receipt.files).toHaveLength(11);
    expect(receipt.runtimeSupervisor).toStrictEqual(fixture.approval.runtimeSupervisor);
    expect(receipt.stepNode).toStrictEqual(fixture.approval.stepNode);
    expect(receipt.files.map(({ path }) => path)).toContain("runtime/step-node/node.exe");
    expect(receipt.files.map(({ path }) => path)).toContain(
      "runtime/native/keiko-runtime-supervisor.exe",
    );
  });

  it("refuses a Windows candidate whose supervisor is not the pinned binary", async () => {
    const fixture = await releaseFixture("windows-x64");
    write(
      join(fixture.packageDir, "runtime/native/keiko-runtime-supervisor.exe"),
      "built-supervisoR",
    );
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
    ).rejects.toThrow("runtime candidate digest mismatch");
    expect(existsSync(fixture.artifactDir)).toBe(false);
  });

  it("refuses a Windows candidate whose step Node.js is not the pinned binary", async () => {
    const fixture = await releaseFixture("windows-x64");
    write(join(fixture.packageDir, "runtime/step-node/node.exe"), "patched-step-node-bytez");
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
    ).rejects.toThrow("runtime candidate digest mismatch");
    expect(existsSync(fixture.artifactDir)).toBe(false);
  });

  it("refuses a Windows candidate whose approval names no step Node.js", async () => {
    const fixture = await releaseFixture("windows-x64");
    const { stepNode: _omitted, ...withoutStepNode } = fixture.approval;
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), {
        ...fixture.deps,
        loadApproval: async () => withoutStepNode,
      }),
    ).rejects.toThrow("runtime candidate step Node.js approval mismatch");
  });

  it("refuses a Windows candidate that lacks the step Node.js file", async () => {
    const fixture = await releaseFixture("windows-x64");
    rmSync(join(fixture.packageDir, "runtime/step-node"), { recursive: true });
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
    ).rejects.toThrow("exactly the approved package files");
  });

  it("refuses an extra file beside the step Node.js, in the candidate check and in --verify", async () => {
    const fixture = await releaseFixture("windows-x64");
    const prepared = await packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps);
    expect(prepared.receipt.files.map(({ path }) => path)).toContain("runtime/step-node/node.exe");
    write(join(fixture.packageDir, "runtime/step-node/payload.dll"), "unverified");
    await expect(
      packCodingRuntimeNpmCandidate(
        { ...releaseInput(fixture), artifactDir: join(scratch(), "again") },
        fixture.deps,
      ),
    ).rejects.toThrow("exactly the approved package files");
    await expect(
      verifyCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
    ).rejects.toThrow("exactly the approved package files");
  });

  it("fails when the Windows supervisor build fails", async () => {
    const outDir = join(scratch(), "package");
    const { deps } = fakeDeps();
    await expect(
      buildCodingRuntimeNpmPackage({
        target: "windows-x64",
        version: "1.2.3",
        outDir,
        deps: { ...deps, runSupervisorBuild: async () => 1 },
      }),
    ).rejects.toThrow("runtime supervisor build failed with status 1");
  });

  describe("pinned ripgrep (#4064)", () => {
    const RG = "runtime/native/rg";
    const RG_LICENSE = "runtime/licenses/ripgrep/LICENSE-MIT";
    const RG_SBOM = "runtime/licenses/ripgrep/sbom.cdx.json";

    it("stages the pinned executable, its MIT text and a component SBOM in the portable layout", async () => {
      const outDir = join(scratch(), "package");
      const { calls, deps } = fakeDeps();

      await buildCodingRuntimeNpmPackage({ target: "macos-arm64", version: "1.2.3", outDir, deps });

      expect(calls.ripgrep).toStrictEqual([{ target: "macos-arm64", packageRoot: outDir }]);
      expect(readFileSync(join(outDir, RG), "utf8")).toBe(RIPGREP);
      expect(readFileSync(join(outDir, RG_LICENSE), "utf8")).toBe(RIPGREP_MIT);
      const sbom = JSON.parse(readFileSync(join(outDir, RG_SBOM), "utf8"));
      expect(sbom.bomFormat).toBe("CycloneDX");
      expect(sbom.components).toHaveLength(1);
      expect(sbom.components[0]).toMatchObject({
        name: "ripgrep",
        version: "0.0.0-test",
        hashes: [{ alg: "SHA-256", content: sha256Of(RIPGREP) }],
        externalReferences: [
          {
            url: "https://example.test/ripgrep-0.0.0-test.tar.gz",
            hashes: [{ alg: "SHA-256", content: "b".repeat(64) }],
          },
        ],
      });
      // The component describes the bytes in the package, so a reproducible build is byte-identical.
      const again = join(scratch(), "package");
      await buildCodingRuntimeNpmPackage({
        target: "macos-arm64",
        version: "1.2.3",
        outDir: again,
        deps: fakeDeps().deps,
      });
      expect(readFileSync(join(again, RG_SBOM), "utf8")).toBe(
        readFileSync(join(outDir, RG_SBOM), "utf8"),
      );
    });

    it("names ripgrep, its license choice and its source in the shipped notice", async () => {
      const outDir = join(scratch(), "package");
      await buildCodingRuntimeNpmPackage({
        target: "macos-arm64",
        version: "1.2.3",
        outDir,
        deps: fakeDeps().deps,
      });
      const notice = readFileSync(join(outDir, "LICENSE.md"), "utf8");
      expect(notice).toContain("three components");
      expect(notice).toContain("`runtime/native/rg`");
      expect(notice).toContain("ripgrep 0.0.0-test");
      expect(notice).toContain("Unlicense OR MIT");
      expect(notice).toContain("`runtime/licenses/ripgrep/LICENSE-MIT`");
      expect(notice).toContain("https://example.test/ripgrep-0.0.0-test.tar.gz");
    });

    it("lists the three ripgrep files in the candidate and binds the pinned release in the receipt", async () => {
      const fixture = await releaseFixture();
      const { receipt } = await packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps);
      expect(receipt.files.map(({ path }) => path)).toStrictEqual(
        expect.arrayContaining([RG, RG_LICENSE, RG_SBOM]),
      );
      expect(receipt.files.find(({ path }) => path === RG)).toMatchObject({
        sha256: sha256Of(RIPGREP),
        sizeBytes: RIPGREP.length,
        // A Windows host has no POSIX executable bit to record (#4068); the packing host is macOS.
        ...(process.platform === "win32" ? {} : { mode: 0o755 }),
      });
      expect(receipt.ripgrep).toStrictEqual({
        version: "0.0.0-test",
        sourceCommit: "a".repeat(40),
        archiveSha256: "b".repeat(64),
        binarySha256: sha256Of(RIPGREP),
        licenseSha256: sha256Of(RIPGREP_MIT),
      });
    });

    it("refuses a package that does not carry ripgrep instead of sealing it", async () => {
      const fixture = await releaseFixture();
      rmSync(join(fixture.packageDir, RG));
      await expect(
        packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
      ).rejects.toThrow("exactly the approved package files");
      expect(existsSync(fixture.artifactDir)).toBe(false);
    });

    it.skipIf(process.platform === "win32")(
      "refuses a ripgrep executable that lost its executable permission",
      async () => {
        const fixture = await releaseFixture();
        chmodSync(join(fixture.packageDir, RG), 0o644);
        await expect(
          packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
        ).rejects.toThrow("executable permissions");
        expect(existsSync(fixture.artifactDir)).toBe(false);
      },
    );

    it("provisions and stages the target's own release through the shared portable staging", () => {
      const calls = [];
      const approval = builder.stagePinnedNpmRipgrep("macos-x64", "/package", {
        provision: (options) => calls.push(["provision", options]),
        stage: (target, root, options) => calls.push(["stage", target, root, options]),
      });
      // The target's release, never the build host's: one Mac builds both architectures.
      expect(approval).toStrictEqual(ripgrepRuntimeApproval("darwin-x64"));
      expect(calls.map(([kind]) => kind)).toStrictEqual(["provision", "stage"]);
      expect(calls[0][1]).toMatchObject({ hostPlatform: "darwin", hostArchitecture: "x64" });
      expect(calls[1].slice(1, 3)).toStrictEqual([portableTargetByName("macos-x64"), "/package"]);
      // Both stages fail closed by throwing: neither may exit the process mid-build.
      expect(() => calls[0][1].failWith("boom")).toThrow("boom");
      expect(() => calls[1][3].onFailure("boom")).toThrow("boom");
      expect(() => builder.stagePinnedNpmRipgrep("linux-x64", "/package")).toThrow(
        "unsupported npm runtime package target",
      );
    });

    it("stages the real shared function's output into the package layout with its executable bit", () => {
      const root = scratch();
      const sourceBinary = join(root, "source", "rg");
      const sourceLicense = join(root, "source", "LICENSE-MIT");
      write(sourceBinary, RIPGREP);
      write(sourceLicense, RIPGREP_MIT);
      const packageRoot = join(root, "package");
      builder.stagePinnedNpmRipgrep("macos-arm64", packageRoot, {
        provision: () => undefined,
        stage: (target, destination, options) =>
          stageRipgrepTool(target, destination, {
            ...options,
            resolveRuntime: () => ({
              approved: fixtureRipgrepApproval(),
              sourceBinary,
              sourceLicense,
            }),
          }),
      });
      expect(readFileSync(join(packageRoot, RG), "utf8")).toBe(RIPGREP);
      expect(readFileSync(join(packageRoot, RG_LICENSE), "utf8")).toBe(RIPGREP_MIT);
      if (process.platform !== "win32") {
        expect(statSync(join(packageRoot, RG)).mode & 0o111).not.toBe(0);
      }
    });
  });

  it("refuses a relative output directory", async () => {
    await expect(
      buildCodingRuntimeNpmPackage({
        target: "macos-arm64",
        version: "1.2.3",
        outDir: "relative/out",
        deps: fakeDeps().deps,
      }),
    ).rejects.toThrow("absolute path");
  });

  it("never deletes an output directory that already holds something", async () => {
    const outDir = join(scratch(), "package");
    write(join(outDir, "keep.txt"), "operator data");
    const { calls, deps } = fakeDeps();

    await expect(
      buildCodingRuntimeNpmPackage({ target: "macos-arm64", version: "1.2.3", outDir, deps }),
    ).rejects.toThrow("must not exist or must be empty");
    expect(readFileSync(join(outDir, "keep.txt"), "utf8")).toBe("operator data");
    expect(calls.prepare).toHaveLength(0);
  });

  it("fails when the helper build fails, and still removes its staging directory", async () => {
    const outDir = join(scratch(), "package");
    const { calls, deps } = fakeDeps({ buildStatus: 1 });

    await expect(
      buildCodingRuntimeNpmPackage({ target: "macos-x64", version: "1.2.3", outDir, deps }),
    ).rejects.toThrow("secure-workspace-read build failed with status 1");
    expect(existsSync(calls.prepare[0][3])).toBe(false);
  });

  it("prints the digests the server pins, and a usage line for a wrong argument count", async () => {
    const lines = { log: [], error: [] };
    const write = { log: (text) => lines.log.push(text), error: (text) => lines.error.push(text) };
    const built = [];
    const build = async (input) => {
      built.push(input);
      return { helperSha256: "a".repeat(64), target: input.target };
    };

    await expect(main(["macos-arm64", "1.2.3"], { build, write })).resolves.toBe(2);
    expect(lines.error[0]).toContain("usage:");
    expect(built).toHaveLength(0);

    const outDir = resolve("/abs/out");
    await expect(main(["macos-arm64", "1.2.3", outDir], { build, write })).resolves.toBe(0);
    expect(built).toStrictEqual([{ target: "macos-arm64", version: "1.2.3", outDir }]);
    expect(JSON.parse(lines.log[0])).toMatchObject({ target: "macos-arm64" });
  });
});

// #4068 review of #4482: a Windows package must come out the same on every host.
describe("windows-x64 package reproducibility", () => {
  const WINDOWS_FILES = [
    "runtime/native/rg.exe",
    "runtime/opencode-compatible/payload/bin/opencode.exe",
    "runtime/native/keiko-secure-workspace-read.exe",
  ];

  it.skipIf(process.platform === "win32")(
    "records every file of a windows-x64 package as 0644 whatever mode the host staged",
    async () => {
      const fixture = await releaseFixture("windows-x64");
      for (const path of WINDOWS_FILES) chmodSync(join(fixture.packageDir, path), 0o755);
      const { receipt } = await packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps);
      expect(receipt.files.map(({ mode }) => mode)).toStrictEqual(receipt.files.map(() => 0o644));
      for (const path of WINDOWS_FILES) {
        expect(statSync(join(fixture.packageDir, path)).mode & 0o777).toBe(0o644);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves a macOS package's executable bits alone",
    async () => {
      const fixture = await releaseFixture("macos-arm64");
      const { receipt } = await packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps);
      const mode = receipt.files.find(({ path }) => path === "runtime/native/rg")?.mode ?? 0;
      expect(mode & 0o111).not.toBe(0);
    },
  );

  it.skipIf(process.platform === "win32")("normalizes by walking the package directory", () => {
    const dir = scratch();
    write(join(dir, "a/b.exe"), "x");
    chmodSync(join(dir, "a/b.exe"), 0o755);
    normalizeWindowsPackageModes(dir);
    expect(statSync(join(dir, "a/b.exe")).mode & 0o777).toBe(0o644);
  });

  it("refuses edited LICENSE.md text against the digest of the builder's own notice", async () => {
    const fixture = await releaseFixture("windows-x64");
    write(join(fixture.packageDir, "LICENSE.md"), "# edited license text\n");
    await expect(
      packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps),
    ).rejects.toThrow("runtime candidate digest mismatch");
    expect(existsSync(fixture.artifactDir)).toBe(false);
  });

  describe("prebuilt native executables", () => {
    const PREBUILT_HELPER = "prebuilt-helper-bytes";
    const PREBUILT_SUPERVISOR = "prebuilt-supervisor-bytes";
    const PREBUILT_STEP_NODE = "prebuilt-step-node-bytes";
    const approval = {
      helperSha256: sha256Of(PREBUILT_HELPER),
      helperSizeBytes: PREBUILT_HELPER.length,
      runtimeSupervisor: {
        sha256: sha256Of(PREBUILT_SUPERVISOR),
        sizeBytes: PREBUILT_SUPERVISOR.length,
      },
      stepNode: {
        sha256: sha256Of(PREBUILT_STEP_NODE),
        sizeBytes: PREBUILT_STEP_NODE.length,
      },
    };

    function nativeDir(
      helper = PREBUILT_HELPER,
      supervisor = PREBUILT_SUPERVISOR,
      stepNode = PREBUILT_STEP_NODE,
    ) {
      const dir = scratch();
      if (helper !== null) write(join(dir, "keiko-secure-workspace-read.exe"), helper);
      if (supervisor !== null) write(join(dir, "keiko-runtime-supervisor.exe"), supervisor);
      if (stepNode !== null) write(join(dir, "node.exe"), stepNode);
      return dir;
    }

    function failingBuilds() {
      const refuse = async () => {
        throw new Error("the compiler must not run");
      };
      return { runBuild: refuse, runSupervisorBuild: refuse };
    }

    it("stages verified prebuilt executables without compiling anything", async () => {
      const outDir = join(scratch(), "package");
      const result = await buildCodingRuntimeNpmPackage({
        target: "windows-x64",
        version: "1.2.3",
        outDir,
        prebuiltNativeDir: nativeDir(),
        deps: { ...windowsDeps(), ...failingBuilds(), loadApproval: async () => approval },
      });
      const native = join(outDir, "runtime", "native");
      expect(readFileSync(join(native, "keiko-secure-workspace-read.exe"), "utf8")).toBe(
        PREBUILT_HELPER,
      );
      expect(readFileSync(join(native, "keiko-runtime-supervisor.exe"), "utf8")).toBe(
        PREBUILT_SUPERVISOR,
      );
      expect(readFileSync(join(outDir, "runtime", "step-node", "node.exe"), "utf8")).toBe(
        PREBUILT_STEP_NODE,
      );
      expect(result.helperSha256).toBe(approval.helperSha256);
      expect(result.runtimeSupervisor.sha256).toBe(approval.runtimeSupervisor.sha256);
      expect(result.stepNode.sha256).toBe(approval.stepNode.sha256);
    });

    it.each([
      ["helper", ["tampered-helper-bytes!", PREBUILT_SUPERVISOR], "does not match the pinned"],
      ["supervisor", [PREBUILT_HELPER, "tampered-supervisor-bytes!!"], "does not match the pinned"],
      ["missing supervisor", [PREBUILT_HELPER, null], "missing or not an ordinary"],
      [
        "step Node.js",
        [PREBUILT_HELPER, PREBUILT_SUPERVISOR, "tampered-step-node-bytes"],
        "does not match the pinned",
      ],
      [
        "same-size step Node.js",
        [PREBUILT_HELPER, PREBUILT_SUPERVISOR, "prebuilt-step-node-bytez"],
        "does not match the pinned",
      ],
      [
        "missing step Node.js",
        [PREBUILT_HELPER, PREBUILT_SUPERVISOR, null],
        "missing or not an ordinary",
      ],
    ])(
      "refuses a %s that is not the pinned file before staging anything",
      async (_l, files, why) => {
        const dir = nativeDir(files[0], files[1], files[2]);
        const outDir = join(scratch(), "package");
        let prepared = false;
        await expect(
          buildCodingRuntimeNpmPackage({
            target: "windows-x64",
            version: "1.2.3",
            outDir,
            prebuiltNativeDir: dir,
            deps: {
              ...windowsDeps(),
              ...failingBuilds(),
              loadApproval: async () => approval,
              prepareSidecars: async () => {
                prepared = true;
              },
            },
          }),
        ).rejects.toThrow(why);
        expect(prepared).toBe(false);
        expect(existsSync(outDir)).toBe(false);
      },
    );

    it("refuses a relative directory and passes the option through the CLI", async () => {
      await expect(
        buildCodingRuntimeNpmPackage({
          target: "windows-x64",
          version: "1.2.3",
          outDir: join(scratch(), "package"),
          prebuiltNativeDir: "relative/native",
          deps: { loadApproval: async () => approval },
        }),
      ).rejects.toThrow("prebuiltNativeDir must be an absolute path");
      const built = [];
      const code = await main(
        ["windows-x64", "1.2.3", "/abs/out", "--prebuilt-native-dir", "/abs/native"],
        {
          build: async (input) => {
            built.push(input);
            return {};
          },
          write: { log: () => undefined, error: () => undefined },
        },
      );
      expect(code).toBe(0);
      expect(built[0].prebuiltNativeDir).toBe(resolve("/abs/native"));
    });
  });

  // The publisher's --verify-only runs its own pre-publish checks on local assets.
  describe("publisher --verify-only on local assets", () => {
    async function assets() {
      const fixture = await releaseFixture("windows-x64");
      const prepared = await packCodingRuntimeNpmCandidate(releaseInput(fixture), fixture.deps);
      const name = "@oscharko-dev/keiko-coding-runtime-win32-x64";
      const tarball = "oscharko-dev-keiko-coding-runtime-win32-x64-1.2.3.tgz";
      const assetDir = scratch();
      const bytes = readFileSync(prepared.tarballPath);
      write(join(assetDir, tarball), bytes);
      write(join(assetDir, receiptAssetName(tarball)), readFileSync(prepared.receiptPath));
      const root = scratch();
      write(
        join(root, "docs/release/coding-runtime-npm-packages.json"),
        JSON.stringify({
          schemaVersion: 1,
          releases: {
            "1.2.3": {
              "windows-x64": {
                name,
                opencodeVersion: catalogUpstreamVersion(),
                provenance: "compiled",
                compiledPinSha256: compiledPinIdentity(prepared.receipt),
                tarball,
                sizeBytes: bytes.length,
                sha256: sha256Of(bytes),
                integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
              },
            },
          },
        }),
      );
      const deps = {
        git: () => 0,
        loadApproval: async () => fixture.approval,
        run: () => undefined,
        verifyCandidate: (input) =>
          verifyCodingRuntimeNpmCandidate(
            { ...input, packageDir: fixture.packageDir },
            fixture.deps,
          ),
      };
      return { assetDir, root, tarball, deps };
    }

    it("passes on a good pair without any OIDC environment", async () => {
      const { assetDir, root, deps } = await assets();
      const result = await verifyCodingRuntimePackages({
        root,
        version: "1.2.3",
        assetDir,
        deps,
      });
      expect(result.entries).toHaveLength(1);
      expect(result.tarballs).toHaveLength(1);
    });

    it("rejects a flipped byte of the tarball", async () => {
      const { assetDir, root, tarball, deps } = await assets();
      const bytes = readFileSync(join(assetDir, tarball));
      bytes[0] ^= 0xff;
      writeFileSync(join(assetDir, tarball), bytes);
      await expect(
        verifyCodingRuntimePackages({ root, version: "1.2.3", assetDir, deps }),
      ).rejects.toThrow("is not pinned");
    });

    it("rejects an edited receipt", async () => {
      const { assetDir, root, tarball, deps } = await assets();
      const path = join(assetDir, receiptAssetName(tarball));
      const receipt = JSON.parse(readFileSync(path, "utf8"));
      receipt.helper.sourceCommit = "b".repeat(40);
      rmSync(path);
      writeFileSync(path, JSON.stringify(receipt));
      await expect(
        verifyCodingRuntimePackages({ root, version: "1.2.3", assetDir, deps }),
      ).rejects.toThrow("receipt mismatch");
    });
  });
});

function shellQuotedPath(path) {
  return "'" + path.replaceAll("'", "'\"'\"'") + "'";
}

describe("trusted archive tool in actual npm candidate verification", () => {
  it.skipIf(process.platform === "win32")(
    "ignores a workspace tar canary during real npm pack and default content verification",
    async () => {
      const fixture = await releaseFixture();
      const workspace = mkdtempSync(join(process.cwd(), ".keiko-tar-canary-"));
      const marker = join(workspace, "invocations");
      const tar = resolveHostExecutable("tar");
      writeFileSync(
        join(workspace, "tar"),
        `#!/bin/sh\nprintf 'called\n' >> ${shellQuotedPath(marker)}\nexec ${shellQuotedPath(tar)} "$@"\n`,
        { mode: 0o755 },
      );
      const previousPath = process.env.PATH;
      process.env.PATH = workspace + delimiter + (previousPath ?? "");
      try {
        expect(resolveHostExecutable("tar")).toBe(tar);
        const deps = {
          loadApproval: fixture.deps.loadApproval,
          verifySourceCommit: fixture.deps.verifySourceCommit,
        };
        const prepared = await packCodingRuntimeNpmCandidate(releaseInput(fixture), deps);
        const verified = await verifyCodingRuntimeNpmCandidate(releaseInput(fixture), deps);
        expect(prepared.receipt.files).toHaveLength(9);
        expect(verified.receipt).toStrictEqual(prepared.receipt);
        expect(existsSync(marker)).toBe(false);
      } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );
});
