import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { format } from "prettier";
import { describe, expect, it } from "vitest";
import {
  CURRENT_SUPPORT_REGISTRY,
  findSupportRegistry,
} from "../../packages/keiko-activity-log/src/reader/support-registry.js";
import { SUPPORT_CODE_MODULE_HISTORY } from "../../packages/keiko-activity-log/src/reader/support-code-inventory.generated.js";
import {
  captureSupportRegistries,
  FIRST_SUPPORTED_RELEASE,
  generateSupportRegistryHistory,
  main,
  MAX_DECODED_SNAPSHOT_BYTES,
  releasePrecedes,
  supportedReleases,
} from "../generate-support-registry-history.mjs";

const HISTORY = "packages/keiko-activity-log/src/reader/support-registry-history.generated.ts";
const VERSION = JSON.parse(readFileSync("package.json", "utf8")).version;

function shippedSnapshots() {
  const text = readFileSync(HISTORY, "utf8");
  return [
    ...text.matchAll(
      /release: "([0-9.]+)",\s*sourceCommit: "([a-f0-9]{40})",[\s\S]*?catalogDigest: "([a-f0-9]{64})",\s*payload:\s*"([A-Za-z0-9+/=]+)"/gu,
    ),
  ].map(([, release, sourceCommit, catalogDigest, payload]) => ({
    release,
    sourceCommit,
    catalogDigest,
    decoded: inflateSync(Buffer.from(payload, "base64")),
  }));
}

function olderThanCurrent(release) {
  return releasePrecedes(release, VERSION);
}

// A fake git that answers exactly the three commands the generator issues.
function fakeGit({ tags, commits, catalogs }) {
  return (_executable, args) => {
    if (args[0] === "tag") return `${tags.join("\n")}\n`;
    if (args[0] === "rev-parse") return `${commits[args[2].replace("^{commit}", "")]}\n`;
    if (args[0] === "show") return catalogs[args[1].split(":")[0]];
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}

function catalog(catalogDigest) {
  return JSON.stringify({
    typedRegistry: {
      schemaVersion: 1,
      schemaDigest: "a".repeat(64),
      catalogDigest,
      operations: [],
      failureClassCoverage: { classes: [] },
    },
  });
}

describe("trusted support registry history", () => {
  it("retains the published 1.5.14 registry and code modules across the Jira relocation", () => {
    const published = {
      registryVersion: 1,
      schemaDigest: "9740e94c6279e425140dbc63d6f27a04f7c7cc68f18c091d2fd96c3201e217ba",
      catalogDigest: "022a81fcee9aa23404c834facca25f44fed0c24fc668fade056205ced86d0dfd",
    };

    expect(findSupportRegistry(published)?.catalogDigest).toBe(published.catalogDigest);
    if (published.catalogDigest !== CURRENT_SUPPORT_REGISTRY.catalogDigest) {
      expect(SUPPORT_CODE_MODULE_HISTORY).toContainEqual(
        expect.objectContaining({
          release: "1.5.14",
          sourceCommit: "08867b33d6cccc03d05c7c18f18f044478e16181",
          catalogDigest: published.catalogDigest,
        }),
      );
    }
  });

  it("ships exactly the immutable registry of every supported release older than this version", () => {
    // Discovery: every stable release tag the analyzer of this version must keep validating.
    const allowed = captureSupportRegistries(supportedReleases(VERSION));
    const required = allowed.filter((snapshot) => olderThanCurrent(snapshot.release));
    const shipped = shippedSnapshots();
    expect(required.length).toBeGreaterThan(0);
    const missing = required.filter(
      (snapshot) => !shipped.some((entry) => entry.catalogDigest === snapshot.catalogDigest),
    );
    // A release-preparing bump that forgot to regenerate names every missing release here.
    expect(
      missing.map((snapshot) => snapshot.release),
      "npm run set-version regenerates",
    ).toEqual([]);
    for (const entry of shipped) {
      const expected = allowed.find((snapshot) => snapshot.catalogDigest === entry.catalogDigest);
      expect(expected, `${entry.release} is not a supported release`).toBeDefined();
      // A moved tag or an edited payload no longer matches the reviewed commit's exact registry.
      expect(entry.release).toBe(expected.release);
      expect(entry.sourceCommit).toBe(expected.sourceCommit);
      const captured = inflateSync(Buffer.from(expected.payload, "base64"));
      // Native byte equality: deflate streams differ across zlib versions, decoded bytes never.
      expect(entry.decoded.equals(captured), entry.release).toBe(true);
      expect(entry.decoded.length).toBeLessThanOrEqual(MAX_DECODED_SNAPSHOT_BYTES);
    }
    const committed = readFileSync(HISTORY, "utf8");
    expect(committed).toContain(
      `MAX_DECODED_SUPPORT_REGISTRY_SNAPSHOT_BYTES = ${String(MAX_DECODED_SNAPSHOT_BYTES)};`,
    );
  });

  it("is formatted exactly as the generator writes it", async () => {
    const committed = readFileSync(HISTORY, "utf8");
    expect(await format(committed, { parser: "typescript", printWidth: 100 })).toBe(committed);
  });

  it("selects stable tags from the first supported release up to the given version", () => {
    const execute = fakeGit({
      tags: ["v1.1.8", "v1.1.10", "v1.1.9", "v1.1.10-rc.1", "v1.2.0", "vnext", ""],
      commits: { "v1.1.9": "9".repeat(40), "v1.1.10": "a".repeat(40) },
      catalogs: {},
    });
    expect(supportedReleases("1.1.10", execute)).toEqual([
      { release: "1.1.9", sourceCommit: "9".repeat(40) },
      { release: "1.1.10", sourceCommit: "a".repeat(40) },
    ]);
    expect(FIRST_SUPPORTED_RELEASE).toBe("1.1.9");
  });

  it("fails closed when no release tag is reachable or the version is not a release", () => {
    const empty = fakeGit({ tags: [], commits: {}, catalogs: {} });
    expect(() => supportedReleases("1.1.14", empty)).toThrow("fetch the tags");
    expect(supportedReleases(FIRST_SUPPORTED_RELEASE, empty)).toEqual([]);
    for (const version of ["1.2", "1.2.0-", "v1.2.0", "1.2.0-01"]) {
      expect(() => supportedReleases(version, empty)).toThrow(TypeError);
    }
  });

  // A prerelease bump (`set-version -- 1.2.0-rc.1`) precedes its release, so its history keeps every
  // older stable release and never the release it precedes.
  // Review #3679: the shipped-history proof reads the current product version with the same
  // prerelease-aware bound as the generator, so a prerelease bump never crashes it.
  it("orders a stable release before a prerelease or release product version", () => {
    expect(releasePrecedes("1.1.13", "1.1.14-rc.1")).toBe(true);
    expect(releasePrecedes("1.1.14", "1.1.14-rc.1")).toBe(false);
    expect(releasePrecedes("1.1.12", "1.1.13")).toBe(true);
    expect(releasePrecedes("1.1.13", "1.1.13")).toBe(false);
    expect(() => releasePrecedes("1.1.13-rc.1", "1.1.14")).toThrow(TypeError);
  });

  it("stops a prerelease history strictly below the release it precedes", () => {
    const execute = fakeGit({
      tags: ["v1.1.9", "v1.1.10", "v1.2.0"],
      commits: { "v1.1.9": "9".repeat(40), "v1.1.10": "a".repeat(40), "v1.2.0": "b".repeat(40) },
      catalogs: {},
    });
    expect(supportedReleases("1.2.0-rc.1", execute)).toEqual([
      { release: "1.1.9", sourceCommit: "9".repeat(40) },
      { release: "1.1.10", sourceCommit: "a".repeat(40) },
    ]);
    expect(supportedReleases("1.1.9-beta.0", execute)).toEqual([]);
    const empty = fakeGit({ tags: [], commits: {}, catalogs: {} });
    expect(() => supportedReleases("1.1.10-rc.1", empty)).toThrow("fetch the tags");
  });

  it("keeps one snapshot per registry identity and refuses refs or oversized registries", () => {
    const execute = fakeGit({
      tags: [],
      commits: {},
      catalogs: {
        ["1".repeat(40)]: catalog("c".repeat(64)),
        ["2".repeat(40)]: catalog("c".repeat(64)),
      },
    });
    const snapshots = captureSupportRegistries(
      [
        { release: "1.1.9", sourceCommit: "1".repeat(40) },
        { release: "1.1.10", sourceCommit: "2".repeat(40) },
      ],
      execute,
    );
    expect(snapshots.map(({ release }) => release)).toEqual(["1.1.9"]);
    expect(() =>
      captureSupportRegistries([{ release: "1.1.9", sourceCommit: "dev" }], () => {
        throw new Error("git must not run");
      }),
    ).toThrow(TypeError);
    const huge = JSON.stringify({
      typedRegistry: {
        schemaVersion: 1,
        schemaDigest: "a".repeat(64),
        catalogDigest: "d".repeat(64),
        operations: ["x".repeat(MAX_DECODED_SNAPSHOT_BYTES)],
        failureClassCoverage: { classes: [] },
      },
    });
    expect(() =>
      captureSupportRegistries([{ release: "1.1.9", sourceCommit: "3".repeat(40) }], () => huge),
    ).toThrow(RangeError);
    // A shallow clone names the missing release instead of git's own opaque failure.
    expect(() =>
      captureSupportRegistries([{ release: "1.1.9", sourceCommit: "4".repeat(40) }], () => {
        throw new Error("fatal: path does not exist");
      }),
    ).toThrow("release 1.1.9 (" + "4".repeat(40) + ") is not available locally");
  });

  it("writes only the selected destination and reports the captured releases", async () => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-registry-history-"));
    const output = join(directory, "history.ts");
    const writes = [];
    try {
      const execute = fakeGit({
        tags: ["v1.1.9", "v1.1.10"],
        commits: { "v1.1.9": "1".repeat(40), "v1.1.10": "2".repeat(40) },
        catalogs: {
          ["1".repeat(40)]: catalog("e".repeat(64)),
          ["2".repeat(40)]: catalog("f".repeat(64)),
        },
      });
      const generate = () =>
        generateSupportRegistryHistory({ version: "1.1.10", destination: output, execute });
      expect(await main(generate, { write: (text) => writes.push(text) })).toBe(2);
      const rendered = readFileSync(output, "utf8");
      expect(rendered).toContain("Supported releases 1.1.9–1.1.10.");
      expect(rendered).toContain("export const SUPPORT_RELEASE_REGISTRY_SNAPSHOTS = [");
      expect(writes.join("")).toContain("captured 2 release registries (1.1.9–1.1.10)");
      expect(await format(rendered, { parser: "typescript", printWidth: 100 })).toBe(rendered);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
