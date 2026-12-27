import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  APPROVED_SIDECAR_ARCHIVE_HOSTS,
  loadPortableRuntimeApprovals,
  validatePortableRuntimeApprovals,
} from "../portable-runtime-approvals.mjs";
import { checkPortableRuntimeApprovals } from "../check-portable-runtime-approvals.mjs";
import {
  createPortableTarAdapter,
  extractApprovedExecutable,
  sidecarSbomDocument,
  sidecarSpecDocument,
  validateProtocolSchemaBytes,
} from "../prepare-approved-sidecar-payloads.mjs";
import {
  updatedOpencodeRuntime,
  updatePortableRuntimeApprovals,
} from "../update-portable-runtime-approvals.mjs";
import { hashDirectoryTree } from "../portable-runtime.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const tempRoots = [];

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "keiko-approvals-test-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop(), { recursive: true, force: true });
  }
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function gzippedTar(entries) {
  const blocks = [];
  for (const [name, content] of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0, "utf8");
    header.write("000644 \0", 100, "utf8");
    header.write("000000 \0", 108, "utf8");
    header.write("000000 \0", 116, "utf8");
    header.write(`${content.length.toString(8).padStart(11, "0")} `, 124, "utf8");
    header.write("00000000000 ", 136, "utf8");
    header.write("0", 156, "utf8");
    header.write("ustar\0" + "00", 257, "utf8");
    header.write("        ", 148, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "utf8");
    blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function storeOnlyZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const checksum = crc32(data);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function executableTreeSha256(executableName, binary) {
  return sha256Hex(Buffer.from(`bin/${executableName}\0${sha256Hex(binary)}\0`, "utf8"));
}

function committedFixture(overrides = {}) {
  const base = JSON.parse(readFileSync(join(repoRoot, "portable-runtime-approvals.json"), "utf8"));
  return { ...base, ...overrides };
}

function schemaV2Fixture() {
  const approvals = committedFixture();
  const runtime = approvals.sidecarRuntimes[0];
  for (const archive of Object.values(runtime.archives)) {
    archive.executableTreeSha256 = "a".repeat(64);
    archive.sbomSha256 = "b".repeat(64);
  }
  return approvals;
}

function approvedFixture(overrides = {}) {
  return { ...schemaV2Fixture(), ...overrides };
}

function fixtureRepoRoot(approvals) {
  const root = tempRoot();
  writeFileSync(
    join(root, "portable-runtime-approvals.json"),
    `${JSON.stringify(approvals, null, 2)}\n`,
  );
  return root;
}

describe("approved sidecar archive redirect hosts", () => {
  it("allows the GitHub release-asset content host so real downloads (which 302-redirect) pass", () => {
    // Regression: GitHub release-asset downloads redirect from github.com to
    // release-assets.githubusercontent.com; the download validates the FINAL response host, so
    // omitting it makes every CI sidecar download fail with "redirect target host is not approved".
    expect(APPROVED_SIDECAR_ARCHIVE_HOSTS).toContain("release-assets.githubusercontent.com");
    expect(APPROVED_SIDECAR_ARCHIVE_HOSTS).toContain("github.com");
    expect(APPROVED_SIDECAR_ARCHIVE_HOSTS).toContain("raw.githubusercontent.com");
  });
});

describe("portable runtime approvals validation", () => {
  it("accepts closed schema v2 OpenCode provenance and release approvals", () => {
    const approvals = validatePortableRuntimeApprovals(schemaV2Fixture());
    const runtime = approvals.sidecarRuntimes[0];
    expect(approvals.schemaVersion).toBe(2);
    expect(runtime.upstream.commit).toBe(committedFixture().sidecarRuntimes[0].upstream.commit);
    expect(runtime.protocolSchema.digestInput).toBe("upstream-raw-bytes");
    expect(runtime.releaseApproval.redistribution.status).toBe("approved");
    expect(runtime.releaseApproval.subscriptionAuth.status).toBe("not-applicable");
  });

  it("rejects unknown keys and all self-update metadata", () => {
    const unknown = approvedFixture();
    unknown.sidecarRuntimes[0].selfUpdate = { enabled: false };
    expect(() => validatePortableRuntimeApprovals(unknown)).toThrow(/unknown key selfUpdate/u);

    const nested = approvedFixture();
    nested.sidecarRuntimes[0].archives["windows-x64"].updateUrl =
      "https://github.com/anomalyco/opencode/releases/latest";
    expect(() => validatePortableRuntimeApprovals(nested)).toThrow(/unknown key updateUrl/u);

    const license = approvedFixture();
    license.sidecarRuntimes[0].license.sourceText = "forbidden content";
    expect(() => validatePortableRuntimeApprovals(license)).toThrow(/unknown key sourceText/u);
  });

  it("rejects provenance drift and mutable source URLs", () => {
    const owner = approvedFixture();
    owner.sidecarRuntimes[0].upstream.owner = "lookalike";
    expect(() => validatePortableRuntimeApprovals(owner)).toThrow(/upstream.owner/u);

    const commit = approvedFixture();
    commit.sidecarRuntimes[0].upstream.commit = "b".repeat(40);
    expect(() => validatePortableRuntimeApprovals(commit)).toThrow(/upstream.commit/u);

    const schemaPath = approvedFixture();
    schemaPath.sidecarRuntimes[0].protocolSchema.path = "openapi.json";
    expect(() => validatePortableRuntimeApprovals(schemaPath)).toThrow(/protocolSchema.path/u);

    const mutable = approvedFixture();
    mutable.sidecarRuntimes[0].protocolSchema.url =
      "https://raw.githubusercontent.com/anomalyco/opencode/main/packages/sdk/openapi.json";
    expect(() => validatePortableRuntimeApprovals(mutable)).toThrow(/protocolSchema.url/u);
  });

  it("rejects schema digest semantics and release approval drift", () => {
    for (const [key, value] of [
      ["hashAlgorithm", "sha512"],
      ["hashEncoding", "base64"],
      ["digestInput", "canonical-json"],
      ["transport", "stdio-jsonl"],
    ]) {
      const approvals = approvedFixture();
      approvals.sidecarRuntimes[0].protocolSchema[key] = value;
      expect(() => validatePortableRuntimeApprovals(approvals)).toThrow(
        new RegExp(`protocolSchema\\.${key}`, "u"),
      );
    }
    const redistribution = approvedFixture();
    redistribution.sidecarRuntimes[0].releaseApproval.redistribution.status = "pending";
    expect(() => validatePortableRuntimeApprovals(redistribution)).toThrow(
      /redistribution.status/u,
    );
  });

  it("accepts the committed approvals file", () => {
    const approvals = loadPortableRuntimeApprovals(repoRoot);
    expect(approvals.node.version).toBe("26.13.1");
    expect(approvals.sidecarRuntimes.map((runtime) => runtime.name)).toContain(
      "opencode-compatible",
    );
    const summary = checkPortableRuntimeApprovals(repoRoot);
    expect(summary.sidecarRuntimes).toContain("opencode-compatible");
  });

  it("anchors the generated sidecar SBOM for every supported target", () => {
    const approvals = loadPortableRuntimeApprovals(repoRoot);
    const runtime = approvals.sidecarRuntimes[0];
    for (const archive of Object.values(runtime.archives)) {
      expect(archive.sbomSha256).toMatch(/^[a-f0-9]{64}$/u);
    }
  });

  it("rejects non-https and unapproved hosts", () => {
    const approvals = approvedFixture();
    approvals.node.archives["windows-x64"].url =
      "http://nodejs.org/dist/v26.13.1/node-v26.13.1-win-x64.zip";
    expect(() => validatePortableRuntimeApprovals(approvals)).toThrow(/must use https/u);
    const hostile = approvedFixture();
    hostile.sidecarRuntimes[0].archives["windows-x64"].url =
      "https://evil.example.com/opencode-windows-x64.zip";
    expect(() => validatePortableRuntimeApprovals(hostile)).toThrow(/host is not approved/u);
  });

  it("rejects missing targets, bad digests, and embedded credentials", () => {
    const missing = approvedFixture();
    delete missing.node.archives["macos-arm64"];
    expect(() => validatePortableRuntimeApprovals(missing)).toThrow(/missing key macos-arm64/u);
    const badDigest = approvedFixture();
    badDigest.sidecarRuntimes[0].archives["macos-x64"].sha256 = "not-hex";
    expect(() => validatePortableRuntimeApprovals(badDigest)).toThrow(/sha256/u);
    const credentials = approvedFixture();
    credentials.node.archives["macos-x64"].url =
      "https://user:pass@nodejs.org/dist/v26.13.1/node-v26.13.1-darwin-x64.tar.gz";
    expect(() => validatePortableRuntimeApprovals(credentials)).toThrow(/embed credentials/u);
  });

  it("rejects mismatched node version, unknown targets, and unsafe executable names", () => {
    const drift = approvedFixture();
    drift.node.version = "24.99.0";
    expect(() => validatePortableRuntimeApprovals(drift)).toThrow(/v24\.99\.0/u);
    const unknown = approvedFixture();
    unknown.node.archives["freebsd-x64"] = unknown.node.archives["windows-x64"];
    expect(() => validatePortableRuntimeApprovals(unknown)).toThrow(/unknown key freebsd-x64/u);
    const traversal = approvedFixture();
    traversal.sidecarRuntimes[0].archives["windows-x64"].executableName = "../opencode.exe";
    expect(() => validatePortableRuntimeApprovals(traversal)).toThrow(/plain file name/u);
  });
});

describe("prepare approved sidecar payloads", () => {
  it("hashes upstream raw schema bytes before attempting to parse JSON", () => {
    const rawBytes = Buffer.from("not-json", "utf8");
    const schema = { sha256: "0".repeat(64) };
    expect(() => validateProtocolSchemaBytes(rawBytes, schema)).toThrow(
      /protocol schema digest mismatch/u,
    );
    schema.sha256 = sha256Hex(rawBytes);
    expect(() => validateProtocolSchemaBytes(rawBytes, schema)).toThrow(
      /protocol schema is not valid JSON/u,
    );
  });

  function localInputs(binaryContent = "#!/bin/sh\nexit 0\n") {
    const inputRoot = tempRoot();
    const binary = Buffer.from(binaryContent, "utf8");
    const zip = storeOnlyZip([["opencode", binary]]);
    const archivePath = join(inputRoot, "opencode-darwin-arm64.zip");
    writeFileSync(archivePath, zip);
    const license = Buffer.from("MIT License\n", "utf8");
    const licensePath = join(inputRoot, "LICENSE");
    writeFileSync(licensePath, license);
    return { archivePath, binary, licensePath, zip, license };
  }

  function approvalsForLocal(zip, license, binary) {
    const approvals = approvedFixture();
    const runtime = approvals.sidecarRuntimes[0];
    runtime.archives["macos-arm64"] = {
      ...runtime.archives["macos-arm64"],
      sha256: sha256Hex(zip),
      sizeBytes: zip.length,
      executableTreeSha256: executableTreeSha256("opencode", binary),
    };
    runtime.archives["macos-arm64"].sbomSha256 = sha256Hex(
      Buffer.from(
        `${JSON.stringify(sidecarSbomDocument(runtime, "macos-arm64", sha256Hex(binary)), null, 2)}\n`,
        "utf8",
      ),
    );
    runtime.license = { ...runtime.license, sha256: sha256Hex(license) };
    return approvals;
  }

  it("stages payload, license, sbom, and spec from verified local inputs", async () => {
    const { archivePath, binary, licensePath, zip, license } = localInputs();
    const approvals = approvalsForLocal(zip, license, binary);
    const fakeRepoRoot = fixtureRepoRoot(approvals);
    const outputRoot = join(tempRoot(), "out");
    const summary = await prepareApprovedSidecarPayloadsForTest(
      ["--target", "macos-arm64", "--output-root", outputRoot],
      { archivePath, licensePath },
      fakeRepoRoot,
    );
    expect(summary.results).toHaveLength(1);
    const payloadRoot = join(outputRoot, "macos-arm64", "opencode-compatible", "payload");
    expect(existsSync(join(payloadRoot, "bin", "opencode"))).toBe(true);
    expect(readFileSync(join(payloadRoot, "evidence", "LICENSE"), "utf8")).toContain("MIT");
    const sbom = JSON.parse(readFileSync(join(payloadRoot, "evidence", "sbom.cdx.json"), "utf8"));
    expect(sbom.bomFormat).toBe("CycloneDX");
    const spec = JSON.parse(
      readFileSync(
        join(outputRoot, "macos-arm64", "opencode-compatible", "opencode-compatible.spec.json"),
        "utf8",
      ),
    );
    expect(spec.platformTarget).toBe("macos-arm64");
    expect(spec.executablePath).toBe("bin/opencode");
    expect(spec.expectedPayloadSha256).toBe(hashDirectoryTree(payloadRoot));
  });

  it("refuses staging when the freshly generated SBOM is not the catalog-approved document", async () => {
    const { archivePath, binary, licensePath, zip, license } = localInputs();
    const approvals = approvalsForLocal(zip, license, binary);
    approvals.sidecarRuntimes[0].archives["macos-arm64"].sbomSha256 = "0".repeat(64);
    const fakeRepoRoot = fixtureRepoRoot(approvals);

    await expect(
      prepareApprovedSidecarPayloadsForTest(
        ["--target", "macos-arm64", "--output-root", join(tempRoot(), "out")],
        { archivePath, licensePath },
        fakeRepoRoot,
      ),
    ).rejects.toThrow(/generated sidecar SBOM digest does not match approved catalog/u);
  });

  it("fails closed on digest mismatch and multi-entry archives", async () => {
    const { archivePath, binary, licensePath, zip, license } = localInputs();
    const approvals = approvalsForLocal(zip, license, binary);
    approvals.sidecarRuntimes[0].archives["macos-arm64"].sha256 = "0".repeat(64);
    const fakeRepoRoot = fixtureRepoRoot(approvals);
    await expect(
      prepareApprovedSidecarPayloadsForTest(
        ["--target", "macos-arm64", "--output-root", join(tempRoot(), "out")],
        { archivePath, licensePath },
        fakeRepoRoot,
      ),
    ).rejects.toThrow(/digest mismatch/u);

    const multi = storeOnlyZip([
      ["opencode", Buffer.from("a")],
      ["extra", Buffer.from("b")],
    ]);
    const destination = join(tempRoot(), "bin", "opencode");
    const multiPath = join(tempRoot(), "multi.zip");
    writeFileSync(multiPath, multi);
    expect(() => extractApprovedExecutable(multiPath, "opencode", destination)).toThrow(
      /exactly one entry/u,
    );
  });

  it("extracts an approved executable through the platform ZIP adapter seam", () => {
    const destination = join(tempRoot(), "bin", "opencode.exe");
    const list = vi.fn(() => ["opencode.exe"]);
    const extract = vi.fn((_archivePath, extractRoot) => {
      writeFileSync(join(extractRoot, "opencode.exe"), "approved executable\n");
    });

    extractApprovedExecutable("approved.zip", "opencode.exe", destination, { list, extract });

    expect(list).toHaveBeenCalledWith("approved.zip");
    expect(extract).toHaveBeenCalledWith("approved.zip", expect.any(String));
    expect(readFileSync(destination, "utf8")).toBe("approved executable\n");
  });

  it("fails closed across malformed TAR listings and extraction failures", () => {
    const adapterFor = (names, details, extractionError) =>
      createPortableTarAdapter((_command, args) => {
        if (args[0] === "-tzf") return { stdout: names };
        if (args[0] === "-tvzf") return { stdout: details };
        if (extractionError !== undefined) throw new Error(extractionError);
        return { stdout: "" };
      });
    const destination = join(tempRoot(), "bin", "opencode");
    const regular = "-rwxr-xr-x owner/group 1 2026-01-01 00:00 opencode\n";

    expect(() =>
      extractApprovedExecutable("empty.tar.gz", "opencode", destination, adapterFor("", "")),
    ).toThrow(/exactly one entry/u);
    expect(() =>
      extractApprovedExecutable(
        "extra.tar.gz",
        "opencode",
        destination,
        adapterFor("opencode\nextra\n", `${regular}${regular.replace("opencode", "extra")}`),
      ),
    ).toThrow(/exactly one entry/u);
    expect(() => adapterFor("opencode\n", regular.replace("-", "l")).list("link.tar.gz")).toThrow(
      /only regular files/u,
    );
    expect(() => adapterFor("opencode\n", regular.replace("-", "h")).list("hard.tar.gz")).toThrow(
      /only regular files/u,
    );
    expect(() => adapterFor("opencode\nextra\n", regular).list("mismatch.tar.gz")).toThrow(
      /only regular files/u,
    );

    const failed = adapterFor("opencode\n", regular, "dependency details /sensitive/input");
    expect(() => failed.extract("/sensitive/input", "/sensitive/output")).toThrow(
      "prepare-sidecar-payloads: approved tar archive command failed",
    );
  });

  it("rejects an extracted executable tree that differs from the independent approval", async () => {
    const { archivePath, binary, licensePath, zip, license } = localInputs();
    const approvals = approvalsForLocal(zip, license, binary);
    approvals.sidecarRuntimes[0].archives["macos-arm64"].executableTreeSha256 = "0".repeat(64);
    const fakeRepoRoot = fixtureRepoRoot(approvals);
    await expect(
      prepareApprovedSidecarPayloadsForTest(
        ["--target", "macos-arm64", "--output-root", join(tempRoot(), "out")],
        { archivePath, licensePath },
        fakeRepoRoot,
      ),
    ).rejects.toThrow(/executable tree digest mismatch/u);
  });

  it("streams downloads and enforces the approval cap before buffering the response", async () => {
    const { binary, zip, license } = localInputs();
    const approvals = approvalsForLocal(zip, license, binary);
    const fakeRepoRoot = fixtureRepoRoot(approvals);
    const fetchFn = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        url: "https://release-assets.githubusercontent.com/approved-asset",
        body: (async function* streamTooMuch() {
          yield zip;
          yield Buffer.from("overflow");
        })(),
        arrayBuffer: () => Promise.reject(new Error("response buffering is forbidden")),
      });
    const { prepareApprovedSidecarPayloads } =
      await import("../prepare-approved-sidecar-payloads.mjs");
    await expect(
      prepareApprovedSidecarPayloads(
        ["--target", "macos-arm64", "--output-root", join(tempRoot(), "out")],
        { fetchFn },
        fakeRepoRoot,
      ),
    ).rejects.toThrow(/size is outside limits/u);
  });

  it("rejects an archive redirect to a host approved only for raw evidence", async () => {
    const { binary, zip, license } = localInputs();
    const approvals = approvalsForLocal(zip, license, binary);
    const fakeRepoRoot = fixtureRepoRoot(approvals);
    const fetchFn = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        url: "https://raw.githubusercontent.com/anomalyco/opencode/immutable/archive.zip",
        body: (async function* body() {
          yield zip;
        })(),
      });
    const { prepareApprovedSidecarPayloads } =
      await import("../prepare-approved-sidecar-payloads.mjs");
    await expect(
      prepareApprovedSidecarPayloads(
        ["--target", "macos-arm64", "--output-root", join(tempRoot(), "out")],
        { fetchFn },
        fakeRepoRoot,
      ),
    ).rejects.toThrow(/redirect target host is not approved for archive/u);
  });

  describe("bounded download retry", () => {
    const timeoutError = () =>
      Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      });
    const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
    const httpStatus =
      (status, headers = {}) =>
      () =>
        Promise.resolve({
          ok: false,
          status,
          url: "",
          body: null,
          headers: new globalThis.Headers(headers),
        });
    const rawHostRedirect = (zip) => () =>
      Promise.resolve({
        ok: true,
        status: 200,
        url: "https://raw.githubusercontent.com/anomalyco/opencode/immutable/archive.zip",
        body: (async function* body() {
          yield zip;
        })(),
      });

    async function runDownload(outcomes, extraArgs = []) {
      const { binary, zip, license, licensePath } = localInputs();
      const fakeRepoRoot = fixtureRepoRoot(approvalsForLocal(zip, license, binary));
      const queue = typeof outcomes === "function" ? outcomes({ zip }) : outcomes;
      const pauses = [];
      let calls = 0;
      const fetchFn = () => {
        const next = queue[Math.min(calls, queue.length - 1)];
        calls += 1;
        return next();
      };
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { prepareApprovedSidecarPayloads } =
        await import("../prepare-approved-sidecar-payloads.mjs");
      const outputRoot = join(tempRoot(), "out");
      const run = prepareApprovedSidecarPayloads(
        [
          "--target",
          "macos-arm64",
          "--output-root",
          outputRoot,
          "--license",
          licensePath,
          ...extraArgs,
        ],
        {
          fetchFn,
          sleep: (ms) => {
            pauses.push(ms);
            return Promise.resolve();
          },
          protocolSchemaVerifier: () => Promise.resolve(),
        },
        fakeRepoRoot,
      );
      return { run, outputRoot, binary, calls: () => calls, pauses };
    }

    it.each([
      ["a timeout", () => Promise.reject(timeoutError())],
      ["an abort", () => Promise.reject(abortError())],
      ["a failed fetch", () => Promise.reject(new TypeError("fetch failed"))],
      ["a terminated connection", () => Promise.reject(new TypeError("terminated"))],
      ["HTTP 429", httpStatus(429)],
      ["HTTP 500", httpStatus(500)],
      ["HTTP 502", httpStatus(502)],
    ])("retries after %s and then applies the ordinary checks", async (_label, transient) => {
      const download = await runDownload(({ zip }) => [transient, rawHostRedirect(zip)]);
      await expect(download.run).rejects.toThrow(
        /redirect target host is not approved for archive/u,
      );
      expect(download.calls()).toBe(2);
      expect(download.pauses).toEqual([2_000]);
    });

    it("completes the payload after a connection that drops mid-stream", async () => {
      const download = await runDownload(({ zip }) => [
        () =>
          Promise.resolve({
            ok: true,
            status: 200,
            url: "https://release-assets.githubusercontent.com/approved-asset",
            body: (async function* dropped() {
              yield zip.subarray(0, Math.floor(zip.length / 2));
              throw new TypeError("terminated");
            })(),
          }),
        () =>
          Promise.resolve({
            ok: true,
            status: 200,
            url: "https://release-assets.githubusercontent.com/approved-asset",
            body: (async function* complete() {
              yield zip;
            })(),
          }),
      ]);
      const summary = await download.run;
      expect(summary.results).toHaveLength(1);
      expect(download.calls()).toBe(2);
      const executable = join(
        download.outputRoot,
        "macos-arm64",
        "opencode-compatible",
        "payload",
        "bin",
        "opencode",
      );
      expect(readFileSync(executable)).toEqual(download.binary);
    });

    it("waits as long as Retry-After asks, within its cap", async () => {
      const download = await runDownload(({ zip }) => [
        httpStatus(429, { "retry-after": "7" }),
        httpStatus(503, { "retry-after": "3600" }),
        rawHostRedirect(zip),
      ]);
      await expect(download.run).rejects.toThrow(/not approved for archive/u);
      expect(download.pauses).toEqual([7_000, 30_000]);
    });

    it("stops after the bounded number of attempts and reports the last failure", async () => {
      const { DOWNLOAD_ATTEMPTS } = await import("../prepare-approved-sidecar-payloads.mjs");
      const download = await runDownload([() => Promise.reject(new TypeError("fetch failed"))]);
      await expect(download.run).rejects.toThrow(/fetch failed/u);
      expect(DOWNLOAD_ATTEMPTS).toBe(3);
      expect(download.calls()).toBe(DOWNLOAD_ATTEMPTS);
      expect(download.pauses).toEqual([2_000, 5_000]);
    });

    it.each([
      ["HTTP 404", httpStatus(404), /HTTP 404/u],
      ["HTTP 403", httpStatus(403), /HTTP 403/u],
      ["an unexpected TypeError", () => Promise.reject(new TypeError("bad url")), /bad url/u],
    ])("does not retry %s", async (_label, refusal, message) => {
      const download = await runDownload([refusal]);
      await expect(download.run).rejects.toThrow(message);
      expect(download.calls()).toBe(1);
      expect(download.pauses).toEqual([]);
    });

    it("does not retry an unapproved redirect that ends in a server error", async () => {
      let cancelled = 0;
      const download = await runDownload([
        () =>
          Promise.resolve({
            ok: false,
            status: 503,
            url: "https://raw.githubusercontent.com/anomalyco/opencode/immutable/archive.zip",
            body: {
              cancel: () => {
                cancelled += 1;
                return Promise.resolve();
              },
            },
            headers: new globalThis.Headers(),
          }),
      ]);
      await expect(download.run).rejects.toThrow(/redirect target host is not approved/u);
      expect(download.calls()).toBe(1);
      expect(download.pauses).toEqual([]);
      expect(cancelled).toBe(1);
    });

    it("does not retry a digest mismatch", async () => {
      const download = await runDownload([
        () =>
          Promise.resolve({
            ok: true,
            status: 200,
            url: "https://release-assets.githubusercontent.com/approved-asset",
            body: (async function* tampered() {
              yield Buffer.from("not the approved archive");
            })(),
          }),
      ]);
      await expect(download.run).rejects.toThrow(/digest mismatch/u);
      expect(download.calls()).toBe(1);
    });

    it("does not retry an input over its approved size", async () => {
      const download = await runDownload(({ zip }) => [
        () =>
          Promise.resolve({
            ok: true,
            status: 200,
            url: "https://release-assets.githubusercontent.com/approved-asset",
            body: (async function* oversize() {
              yield zip;
              yield Buffer.from("overflow");
            })(),
          }),
      ]);
      await expect(download.run).rejects.toThrow(/size is outside limits/u);
      expect(download.calls()).toBe(1);
    });

    it("discards the body of a refused response before it gives up", async () => {
      let cancelled = 0;
      const download = await runDownload([
        () =>
          Promise.resolve({
            ok: false,
            status: 404,
            url: "",
            headers: new globalThis.Headers(),
            body: {
              cancel: () => {
                cancelled += 1;
                return Promise.resolve();
              },
            },
          }),
      ]);
      await expect(download.run).rejects.toThrow(/HTTP 404/u);
      expect(cancelled).toBe(1);
    });
  });

  it("rejects protocol schema redirects to mutable raw paths", async () => {
    const { archivePath, binary, licensePath, zip, license } = localInputs();
    const approvals = approvalsForLocal(zip, license, binary);
    const fakeRepoRoot = fixtureRepoRoot(approvals);
    const fetchFn = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        url: "https://raw.githubusercontent.com/anomalyco/opencode/main/packages/sdk/openapi.json",
        body: (async function* body() {
          yield Buffer.from("{}", "utf8");
        })(),
      });
    const { prepareApprovedSidecarPayloads } =
      await import("../prepare-approved-sidecar-payloads.mjs");
    await expect(
      prepareApprovedSidecarPayloads(
        [
          "--target",
          "macos-arm64",
          "--output-root",
          join(tempRoot(), "out"),
          "--archive",
          `opencode-compatible=${archivePath}`,
          "--license",
          licensePath,
        ],
        { fetchFn },
        fakeRepoRoot,
      ),
    ).rejects.toThrow(/protocol schema redirect target must remain commit-addressed/u);
  });

  it("produces deterministic sbom and spec documents", () => {
    const approvals = loadPortableRuntimeApprovals(repoRoot);
    const runtime = approvals.sidecarRuntimes[0];
    const sbom = sidecarSbomDocument(runtime, "windows-x64", "a".repeat(64));
    expect(JSON.stringify(sbom)).not.toMatch(/timestamp|serialNumber/u);
    expect(sbom.components[0].purl).toContain(runtime.upstream.version);
    const spec = sidecarSpecDocument(runtime, "windows-x64", "/tmp/does-not-matter", "bin/x.exe");
    expect(Object.keys(spec).sort()).toEqual(
      [
        "approvalSchemaVersion",
        "name",
        "kind",
        "sourceRoot",
        "executablePath",
        "licenseEvidencePath",
        "sbomEvidencePath",
        "upstream",
        "adapterCompatibility",
        "protocolSchema",
        "releaseApproval",
        "license",
        "archive",
        "platformTarget",
        "executableTreeAlgorithm",
        "expectedExecutableTreeSha256",
        "expectedPayloadSha256",
      ].sort(),
    );
    expect(spec.approvalSchemaVersion).toBe(2);
    expect(spec.license).toEqual(runtime.license);
    expect(spec.archive).toEqual({
      platformTarget: "windows-x64",
      url: runtime.archives["windows-x64"].url,
      sizeBytes: runtime.archives["windows-x64"].sizeBytes,
      sha256: runtime.archives["windows-x64"].sha256,
    });
    expect(spec.adapterCompatibility.adapterName).toBe("keiko-coding-sidecar");
    expect(spec.protocolSchema.sha256).toBe(runtime.protocolSchema.sha256);
    expect(spec.releaseApproval).toEqual(runtime.releaseApproval);
    expect(spec.expectedExecutableTreeSha256).toBe(
      runtime.archives["windows-x64"].executableTreeSha256,
    );
  });
});

async function prepareApprovedSidecarPayloadsForTest(argv, inputs, fakeRepoRoot) {
  const module = await import("../prepare-approved-sidecar-payloads.mjs");
  return module.prepareApprovedSidecarPayloads(
    [
      ...argv,
      "--archive",
      `opencode-compatible=${inputs.archivePath}`,
      "--license",
      inputs.licensePath,
    ],
    {
      fetchFn: () => Promise.reject(new Error("network is forbidden in tests")),
      protocolSchemaVerifier: () => Promise.resolve(),
    },
    fakeRepoRoot,
  );
}

describe("portable assets stage helper", () => {
  it("does not forward an Apple Team ID to Windows staging", async () => {
    const { stageArgumentsForTarget } = await import("../run-portable-assets-stage.mjs");
    const approvals = loadPortableRuntimeApprovals(repoRoot);
    const args = stageArgumentsForTarget(
      { outDir: "/tmp/out", payloadRoot: tempRoot(), target: "windows-x64" },
      approvals,
      "a".repeat(40),
      "0.2.14",
      { runAttempt: 3, runId: 987654321 },
      "AB12CD34EF",
    );

    expect(args).not.toContain("--apple-team-id");
  });

  it("forwards a local step Node.js package only when one is named, and only to the stage", async () => {
    const { stageArgumentsForTarget, runPortableAssetsStage } =
      await import("../run-portable-assets-stage.mjs");
    const approvals = loadPortableRuntimeApprovals(repoRoot);
    const base = { outDir: "/tmp/out", payloadRoot: tempRoot(), target: "windows-x64" };
    const workflow = { runAttempt: 3, runId: 987654321 };
    const plain = stageArgumentsForTarget(base, approvals, "a".repeat(40), "0.2.14", workflow);
    expect(plain).not.toContain("--step-node-package");

    const local = stageArgumentsForTarget(
      { ...base, stepNodePackage: "/abs/runtime-package.tgz" },
      approvals,
      "a".repeat(40),
      "0.2.14",
      workflow,
    );
    expect(local.slice(-2)).toEqual(["--step-node-package", "/abs/runtime-package.tgz"]);
    expect(local.slice(0, -2)).toEqual(plain);
    // The wrapper refuses it for a target that carries no step Node.js, before any staging starts.
    expect(() =>
      runPortableAssetsStage(["--target", "linux-x64", "--step-node-package", "/abs/x.tgz"], {}),
    ).toThrow("--step-node-package requires the windows-x64 target");
  });

  // ACCIDENT PREVENTION: absent by default, present exactly once when explicitly requested. There
  // is no environment variable and no approval-file field that can introduce the flag.
  it("omits the evaluation opt-in unless the caller asks for it, and then emits it exactly once", async () => {
    const { stageArgumentsForTarget } = await import("../run-portable-assets-stage.mjs");
    const approvals = loadPortableRuntimeApprovals(repoRoot);
    const base = { outDir: "/tmp/out", payloadRoot: tempRoot(), target: "windows-x64" };

    const plain = stageArgumentsForTarget(base, approvals, "a".repeat(40), "0.2.14", {
      runAttempt: 3,
      runId: 987654321,
    });
    expect(plain).not.toContain("--evaluation-build");
    expect(plain).not.toContain("--evaluation");

    const evaluation = stageArgumentsForTarget(
      { ...base, evaluation: true },
      approvals,
      "a".repeat(40),
      "0.2.14",
      { runAttempt: 3, runId: 987654321 },
    );
    expect(evaluation.filter((arg) => arg === "--evaluation-build")).toHaveLength(1);
    // The opt-in is additive: it changes nothing else the wrapper derives.
    expect(evaluation.filter((arg) => arg !== "--evaluation-build")).toEqual(plain);

    const release = stageArgumentsForTarget(
      { ...base, release: true },
      approvals,
      "a".repeat(40),
      "0.2.14",
      { runAttempt: 3, runId: 987654321 },
    );
    expect(release.filter((arg) => arg === "--release-build")).toHaveLength(1);
    expect(release).not.toContain("--evaluation-build");

    const production = stageArgumentsForTarget(
      { ...base, windowsGenerationProduction: true },
      approvals,
      "a".repeat(40),
      "0.2.14",
      { runAttempt: 3, runId: 987654321 },
    );
    expect(production.filter((arg) => arg === "--windows-generation-production")).toHaveLength(1);
    expect(plain).not.toContain("--windows-generation-production");
  });

  it("rejects generation staging outside its explicit production Windows lane before spawning", async () => {
    const { runPortableAssetsStage } = await import("../run-portable-assets-stage.mjs");

    expect(() => runPortableAssetsStage(["--target"])).toThrow("--target requires a value");
    expect(() =>
      runPortableAssetsStage(["--target", "macos-arm64", "--windows-generation-production"]),
    ).toThrow("requires non-evaluation windows-x64 staging");
    expect(() =>
      runPortableAssetsStage([
        "--target",
        "windows-x64",
        "--evaluation",
        "--windows-generation-production",
      ]),
    ).toThrow("requires non-evaluation windows-x64 staging");
    expect(() =>
      runPortableAssetsStage(["--target", "windows-x64", "--unexpected", "value"]),
    ).toThrow("unsupported argument --unexpected");
  });

  it("stages the commit it is given, not the one the event names", async () => {
    const { stageRequest } = await import("../run-portable-assets-stage.mjs");
    const [named, event] = ["a".repeat(40), "b".repeat(40)];
    const argv = ["--target", "macos-arm64"];
    const env = { GITHUB_SHA: event };
    expect(stageRequest([...argv, "--commit-sha", named], env).commitSha).toBe(named);
    expect(stageRequest(argv, env).commitSha).toBe(event);
  });

  it("hands the stager the commit it was given", async () => {
    const spawned = vi.fn(() => ({ status: 0 }));
    vi.doMock("node:child_process", async (original) => ({
      ...(await original()),
      spawnSync: spawned,
    }));
    vi.resetModules();
    vi.spyOn(console, "log").mockReturnValue(undefined);
    try {
      const { runPortableAssetsStage } = await import("../run-portable-assets-stage.mjs");
      const [named, event] = ["a".repeat(40), "b".repeat(40)];
      const argv = ["--target", "macos-arm64", "--commit-sha", named];
      runPortableAssetsStage(argv, { GITHUB_SHA: event });
      const [, args] = spawned.mock.calls.at(-1);
      expect(args[args.indexOf("--commit-sha") + 1]).toBe(named);
    } finally {
      vi.restoreAllMocks();
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  it("collects sidecar specs and derives approved stage arguments", async () => {
    const { collectSidecarSpecPaths, stageArgumentsForTarget } =
      await import("../run-portable-assets-stage.mjs");
    const payloadRoot = tempRoot();
    const runtimeRoot = join(payloadRoot, "windows-x64", "opencode-compatible");
    mkdirSync(runtimeRoot, { recursive: true });
    writeFileSync(join(runtimeRoot, "opencode-compatible.spec.json"), "{}\n");
    mkdirSync(join(payloadRoot, "windows-x64", "not-a-runtime"), { recursive: true });
    const specs = collectSidecarSpecPaths(payloadRoot, "windows-x64");
    expect(specs).toHaveLength(1);
    expect(specs[0]).toContain("opencode-compatible.spec.json");
    expect(collectSidecarSpecPaths(payloadRoot, "macos-arm64")).toHaveLength(0);

    const approvals = loadPortableRuntimeApprovals(repoRoot);
    const args = stageArgumentsForTarget(
      { outDir: "/tmp/out", payloadRoot, target: "windows-x64" },
      approvals,
      "a".repeat(40),
      "0.2.14",
      { runAttempt: 3, runId: 987654321 },
    );
    expect(args).toContain("--node-version");
    expect(args[args.indexOf("--node-version") + 1]).toBe(approvals.node.version);
    expect(args[args.indexOf("--node-sha256") + 1]).toBe(
      approvals.node.archives["windows-x64"].sha256,
    );
    expect(args[args.indexOf("--release-tag") + 1]).toBe("v0.2.14");
    expect(args[args.indexOf("--release-id") + 1]).toBe("0");
    expect(args[args.indexOf("--workflow-run-id") + 1]).toBe("987654321");
    expect(args[args.indexOf("--workflow-run-attempt") + 1]).toBe("3");
    expect(args.filter((arg) => arg === "--sidecar-runtime-spec")).toHaveLength(1);

    const macArgs = stageArgumentsForTarget(
      { outDir: "/tmp/out", payloadRoot, target: "macos-arm64" },
      approvals,
      "a".repeat(40),
      "0.2.14",
      { runAttempt: 3, runId: 987654321 },
      "AB12CD34EF",
    );
    expect(
      macArgs.slice(macArgs.indexOf("--apple-team-id"), macArgs.indexOf("--apple-team-id") + 2),
    ).toEqual(["--apple-team-id", "AB12CD34EF"]);
    expect(() =>
      stageArgumentsForTarget(
        { outDir: "/tmp/out", payloadRoot, target: "macos-arm64" },
        approvals,
        "a".repeat(40),
        "0.2.14",
        { runAttempt: 3, runId: 987654321 },
        "invalid",
      ),
    ).toThrow("APPLE_TEAM_ID is invalid");
  });
});

describe("assemble portable release assets", () => {
  it("fails closed when a staged target artifact is missing", async () => {
    const { assemblePortableReleaseAssets } =
      await import("../assemble-portable-release-assets.mjs");
    const bundleRoot = tempRoot();
    mkdirSync(join(bundleRoot, "artifacts", "portable-stage-windows-x64"), { recursive: true });
    await expect(assemblePortableReleaseAssets(["--bundle-root", bundleRoot])).rejects.toThrow(
      /downloaded artifacts must be exactly the canonical release target names/u,
    );
  });
});

describe("update portable runtime approvals", () => {
  it("refuses to promote a new OpenCode version without independently reviewed provenance", async () => {
    const fakeRepoRoot = fixtureRepoRoot(approvedFixture());
    let fetchCalled = false;
    await expect(
      updatePortableRuntimeApprovals(
        ["--opencode-version", "9.9.9"],
        {
          fetchFn: () => {
            fetchCalled = true;
            return Promise.reject(new Error("network must not be reached"));
          },
        },
        fakeRepoRoot,
      ),
    ).rejects.toThrow(
      `only the independently approved OpenCode version ${schemaV2Fixture().sidecarRuntimes[0].upstream.version}`,
    );
    expect(fetchCalled).toBe(false);
  });

  // KEIKO-0157: executableTreeSha256 describes the EXTRACTED executable tree and this script has no
  // extractor, so it can only carry the previous value forward. That is honest when the archive
  // bytes are unchanged and a lie when they are not. These two cases pin both halves: unchanged
  // bytes still carry the tree pin forward, changed bytes fail closed here instead of at tag time.
  const OPENCODE_ARCHIVES = new Map([
    ["opencode-linux-x64.tar.gz", gzippedTar([["opencode", Buffer.from("l1")]])],
    ["opencode-darwin-arm64.zip", storeOnlyZip([["opencode", Buffer.from("m1")]])],
    ["opencode-darwin-x64.zip", storeOnlyZip([["opencode", Buffer.from("m2")]])],
    ["opencode-windows-x64.zip", storeOnlyZip([["opencode.exe", Buffer.from("w1")]])],
  ]);
  const ARCHIVE_NAME_BY_TARGET = {
    "linux-x64": "opencode-linux-x64.tar.gz",
    "macos-arm64": "opencode-darwin-arm64.zip",
    "macos-x64": "opencode-darwin-x64.zip",
    "windows-x64": "opencode-windows-x64.zip",
  };

  /** Fixture whose approved sha256 values match OPENCODE_ARCHIVES, i.e. a re-download of the same
   * bytes. Without this the "updates pins" case below would be exercising the drift path. */
  function fixtureMatchingFakeArchives() {
    const approvals = approvedFixture();
    for (const [target, archive] of Object.entries(approvals.sidecarRuntimes[0].archives)) {
      archive.sha256 = sha256Hex(OPENCODE_ARCHIVES.get(ARCHIVE_NAME_BY_TARGET[target]));
    }
    return approvals;
  }

  it("updates node and opencode pins from fake verified sources", async () => {
    const approvals = fixtureMatchingFakeArchives();
    const treePins = Object.fromEntries(
      Object.entries(approvals.sidecarRuntimes[0].archives).map(([target, archive]) => [
        target,
        archive.executableTreeSha256,
      ]),
    );
    const fakeRepoRoot = fixtureRepoRoot(approvals);
    const archiveByName = OPENCODE_ARCHIVES;
    const license = Buffer.from("MIT License\n");
    const shasums = [
      `${"0".repeat(64)}  node-v23.1.0-linux-x64.tar.gz`,
      `${"1".repeat(64)}  node-v23.1.0-win-x64.zip`,
      `${"2".repeat(64)}  node-v23.1.0-darwin-arm64.tar.gz`,
      `${"3".repeat(64)}  node-v23.1.0-darwin-x64.tar.gz`,
    ].join("\n");
    const fetchFn = (url) => {
      const name = String(url).split("/").pop() ?? "";
      const body = String(url).includes("SHASUMS256")
        ? Buffer.from(shasums)
        : String(url).endsWith("LICENSE")
          ? license
          : archiveByName.get(name);
      if (body === undefined) return Promise.reject(new Error(`unexpected url ${String(url)}`));
      return Promise.resolve({
        ok: true,
        status: 200,
        url: String(url),
        body: (async function* streamBody() {
          yield body;
        })(),
        arrayBuffer: () => Promise.reject(new Error("response buffering is forbidden")),
      });
    };
    const summary = await updatePortableRuntimeApprovals(
      [
        "--node-version",
        "23.1.0",
        "--opencode-version",
        schemaV2Fixture().sidecarRuntimes[0].upstream.version,
      ],
      { fetchFn },
      fakeRepoRoot,
    );
    expect(summary.nodeVersion).toBe("23.1.0");
    expect(summary.opencodeVersion).toBe(schemaV2Fixture().sidecarRuntimes[0].upstream.version);
    const updated = loadPortableRuntimeApprovals(fakeRepoRoot);
    expect(updated.node.archives["windows-x64"].sha256).toBe("1".repeat(64));
    expect(updated.sidecarRuntimes[0].archives["windows-x64"].sha256).toBe(
      sha256Hex(archiveByName.get("opencode-windows-x64.zip")),
    );
    expect(
      Object.fromEntries(
        Object.entries(updated.sidecarRuntimes[0].archives).map(([target, archive]) => [
          target,
          archive.executableTreeSha256,
        ]),
      ),
    ).toEqual(treePins);
  });

  it("fails closed when the OpenCode archive bytes changed under an unchanged version", async () => {
    // Same approved version, so the version-provenance guard does not short-circuit first;
    // the archive contents differ from what is pinned. Before KEIKO-0157 this wrote a file pairing
    // the NEW sha256 with the OLD executableTreeSha256 and reported success — check:portable-
    // approvals validates JSON shape only, so review saw a clean diff and the mismatch surfaced at
    // tag time in portable-assets.yml, mid-release.
    const approvals = fixtureMatchingFakeArchives();
    const fakeRepoRoot = fixtureRepoRoot(approvals);
    const drifted = new Map([
      ["opencode-linux-x64.tar.gz", Buffer.from("materially-different-content")],
      [
        "opencode-darwin-arm64.zip",
        storeOnlyZip([["opencode", Buffer.from("materially-different-content")]]),
      ],
      [
        "opencode-darwin-x64.zip",
        storeOnlyZip([["opencode", Buffer.from("materially-different-content")]]),
      ],
      [
        "opencode-windows-x64.zip",
        storeOnlyZip([["opencode.exe", Buffer.from("materially-different-content")]]),
      ],
    ]);
    const shasums = [
      `${"0".repeat(64)}  node-v23.1.0-linux-x64.tar.gz`,
      `${"1".repeat(64)}  node-v23.1.0-win-x64.zip`,
      `${"2".repeat(64)}  node-v23.1.0-darwin-arm64.tar.gz`,
      `${"3".repeat(64)}  node-v23.1.0-darwin-x64.tar.gz`,
    ].join("\n");
    const fetchFn = (url) => {
      const name = String(url).split("/").pop() ?? "";
      const body = String(url).includes("SHASUMS256")
        ? Buffer.from(shasums)
        : String(url).endsWith("LICENSE")
          ? Buffer.from("MIT License\n")
          : drifted.get(name);
      if (body === undefined) return Promise.reject(new Error(`unexpected url ${String(url)}`));
      return Promise.resolve({
        ok: true,
        status: 200,
        url: String(url),
        body: (async function* streamBody() {
          yield body;
        })(),
        arrayBuffer: () => Promise.reject(new Error("response buffering is forbidden")),
      });
    };

    const before = readFileSync(join(fakeRepoRoot, "portable-runtime-approvals.json"), "utf8");
    await expect(
      updatePortableRuntimeApprovals(
        [
          "--node-version",
          "23.1.0",
          "--opencode-version",
          schemaV2Fixture().sidecarRuntimes[0].upstream.version,
        ],
        { fetchFn },
        fakeRepoRoot,
      ),
    ).rejects.toThrow(/executableTreeSha256 can no longer be carried forward/u);
    // It must refuse BEFORE writing: a half-updated approvals file is the defect, not the warning.
    expect(readFileSync(join(fakeRepoRoot, "portable-runtime-approvals.json"), "utf8")).toBe(
      before,
    );
  });

  // A version LIFT is the opposite question from the drift case above: the bytes are SUPPOSED to
  // differ, so carrying the reviewed tree digest forward would describe the outgoing release. Both
  // digests must be re-derived from the new bytes, and every commit-bound fact -- tag, commit and
  // the protocol-schema pin -- must move with them. Asserted through the producer's own functions,
  // never a second copy of their formulas.
  it("regenerates both archive digests and every commit-bound fact on a version lift", async () => {
    const existing = schemaV2Fixture().sidecarRuntimes[0];
    existing.upstream = { ...existing.upstream, version: "2.0.9", tag: "v2.0.9" };
    const schemaBytes = Buffer.from('{"openapi":"3.1.0"}');
    const license = Buffer.from("MIT License\n");
    const fetchFn = (url) => {
      const text = String(url);
      const name = text.split("/").pop() ?? "";
      const body = text.endsWith("openapi.json")
        ? schemaBytes
        : text.endsWith("LICENSE")
          ? license
          : OPENCODE_ARCHIVES.get(name);
      if (body === undefined) return Promise.reject(new Error(`unexpected url ${text}`));
      return Promise.resolve({
        ok: true,
        status: 200,
        url: text,
        body: (async function* streamBody() {
          yield body;
        })(),
        arrayBuffer: () => Promise.reject(new Error("response buffering is forbidden")),
      });
    };

    const lifted = await updatedOpencodeRuntime(
      existing,
      schemaV2Fixture().sidecarRuntimes[0].upstream.version,
      { fetchFn },
    );

    const approved = schemaV2Fixture().sidecarRuntimes[0];
    expect(lifted.upstream).toEqual(approved.upstream);
    expect(lifted.protocolSchema.url).toBe(approved.protocolSchema.url);
    expect(lifted.protocolSchema.sha256).toBe(sha256Hex(schemaBytes));
    expect(lifted.license.url).toBe(approved.license.url);

    for (const target of Object.keys(lifted.archives)) {
      const archive = lifted.archives[target];
      const payload = OPENCODE_ARCHIVES.get(ARCHIVE_NAME_BY_TARGET[target]);
      expect(archive.url).toBe(approved.archives[target].url);
      expect(archive.sha256).toBe(sha256Hex(payload));
      expect(archive.sizeBytes).toBe(payload.byteLength);
      // Neither digest may survive the lift: the fixture pins them to "a"/"b" repeated.
      expect(archive.executableTreeSha256).not.toBe("a".repeat(64));
      expect(archive.sbomSha256).not.toBe("b".repeat(64));

      // Derive the expectation by extracting independently and calling the producer, so a change to
      // either formula fails here instead of moving both sides together.
      const work = tempRoot();
      const archivePath = join(work, ARCHIVE_NAME_BY_TARGET[target]);
      writeFileSync(archivePath, payload);
      const sourceRoot = join(work, "payload");
      const executablePath = join(sourceRoot, "bin", archive.executableName);
      extractApprovedExecutable(archivePath, archive.executableName, executablePath);
      expect(archive.executableTreeSha256).toBe(hashDirectoryTree(sourceRoot));
      expect(archive.sbomSha256).toBe(
        sha256Hex(
          Buffer.from(
            `${JSON.stringify(sidecarSbomDocument(lifted, target, sha256Hex(readFileSync(executablePath))), null, 2)}\n`,
            "utf8",
          ),
        ),
      );
    }
  });
});

// The original OpenCode service host was removed (#3897): an approval may no longer carry a
// `serviceHost` facet, and one that still does is refused like any other unknown field.
describe("retired OpenCode service-host approvals", () => {
  it("refuses a sidecar runtime that still declares a serviceHost facet", () => {
    const input = approvedFixture();
    input.sidecarRuntimes[0].serviceHost = { "macos-arm64": {} };
    expect(() => validatePortableRuntimeApprovals(input)).toThrow(/serviceHost/u);
  });
});
