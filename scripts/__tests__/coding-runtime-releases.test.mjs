import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  CODING_RUNTIME_RELEASES_FILE,
  compiledPinIdentity,
  compiledRuntimePins,
  reviewedRelease,
  selectedCodingRuntimeFailures,
} from "../lib/coding-runtime-releases.mjs";
import { platformRuntimePackageName } from "../release-workspace-policy.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const ARM = "@oscharko-dev/keiko-coding-runtime-darwin-arm64";
const X64 = "@oscharko-dev/keiko-coding-runtime-darwin-x64";
const WIN = "@oscharko-dev/keiko-coding-runtime-win32-x64";
const COMPILED_PINS = "c".repeat(64);
// The compiled pins the releasing build would carry, by package name.
const CURRENT = new Map([ARM, X64].map((name) => [name, COMPILED_PINS]));
const CURRENT_WITH_WINDOWS = new Map([...CURRENT, [WIN, COMPILED_PINS]]);

function gate(root, reviewed, openCodeVersion, current = CURRENT) {
  return selectedCodingRuntimeFailures(root, reviewed, openCodeVersion, current);
}

function entry(name, version, opencodeVersion, provenance = "compiled") {
  return {
    name,
    opencodeVersion,
    provenance,
    tarball: `${name.slice(1).replace("/", "-")}-${version}.tgz`,
    sizeBytes: 1,
    sha256: "a".repeat(64),
    integrity: `sha512-${"A".repeat(86)}==`,
    ...(provenance === "signed"
      ? { shippingCommit: "b".repeat(40) }
      : { compiledPinSha256: COMPILED_PINS }),
  };
}

function document(version, opencodeVersion, provenance = "compiled") {
  return {
    schemaVersion: 1,
    releases: {
      [version]: {
        "macos-arm64": entry(ARM, version, opencodeVersion, provenance),
        "macos-x64": entry(X64, version, opencodeVersion, provenance),
      },
    },
  };
}

function manifest(version) {
  return { optionalDependencies: { [ARM]: version, [X64]: version, other: "1.0.0" } };
}

// #4271: the product release gate for the optional npm coding runtimes.
describe("selected coding-runtime release gate", () => {
  it("passes when every selected runtime package carries the approved OpenCode", () => {
    expect(gate(manifest("1.1.5"), document("1.1.5", "2.2.5"), "2.2.5")).toEqual([]);
  });

  it("refuses selected runtime packages that carry an older OpenCode", () => {
    const failures = gate(manifest("1.1.4"), document("1.1.4", "2.1.4"), "2.2.5");
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain(`${ARM}@1.1.4 carries OpenCode 2.1.4`);
    expect(failures[1]).toContain(`${X64}@1.1.4 carries OpenCode 2.1.4`);
  });

  // #4698 review: a signed package carries an OpenCode approved against an earlier pin, with that
  // pin's helper and supervisor, so a release never selects one even where the version matches.
  it("refuses a selected signed runtime package that carries the approved OpenCode", () => {
    const failures = gate(manifest("1.1.5"), document("1.1.5", "2.2.5", "signed"), "2.2.5");
    expect(failures).toHaveLength(2);
    for (const failure of failures) expect(failure).toContain("is a signed runtime package");
  });

  // #4698 review: a package compiled against the same OpenCode but an older helper, supervisor or
  // step Node.js fails the installed build's own companion verification, so a release refuses it.
  it("refuses a selected compiled package built against other companion pins", () => {
    const other = new Map([...CURRENT].map(([name]) => [name, "d".repeat(64)]));
    const failures = gate(manifest("1.1.5"), document("1.1.5", "2.2.5"), "2.2.5", other);
    expect(failures).toHaveLength(2);
    for (const failure of failures) expect(failure).toContain("was built against other companion");
    const unrecorded = document("1.1.5", "2.2.5");
    delete unrecorded.releases["1.1.5"]["macos-arm64"].compiledPinSha256;
    expect(gate(manifest("1.1.5"), unrecorded, "2.2.5")).toEqual([
      expect.stringContaining(`${ARM}@1.1.5 records no compiledPinSha256`),
    ]);
    expect(gate(manifest("1.1.5"), document("1.1.5", "2.2.5"), "2.2.5", new Map())).toEqual([
      `${ARM}@1.1.5 has no compiled pins in this build`,
      `${X64}@1.1.5 has no compiled pins in this build`,
    ]);
  });

  it("refuses a compiled pin identity that is malformed or recorded on a signed entry", () => {
    const malformed = document("1.1.5", "2.2.5");
    malformed.releases["1.1.5"]["macos-arm64"].compiledPinSha256 = "not-a-digest";
    expect(() => reviewedRelease(malformed, "1.1.5")).toThrow("malformed");
    const signed = document("1.1.5", "2.2.5", "signed");
    signed.releases["1.1.5"]["macos-arm64"].compiledPinSha256 = COMPILED_PINS;
    expect(() => reviewedRelease(signed, "1.1.5")).toThrow("malformed");
  });

  it("reads one compiled pin identity from a receipt and from a build's approvals", () => {
    const approval = {
      helperSourceCommit: "1".repeat(40),
      helperSourceTreeSha256: "2".repeat(64),
      helperMaxBytes: 1024,
      licenseSha256: "3".repeat(64),
      sbomSha256: "4".repeat(64),
      ripgrep: {
        version: "15.1.0",
        sourceCommit: "5".repeat(40),
        archiveSha256: "6".repeat(64),
        binarySha256: "7".repeat(64),
        licenseSha256: "8".repeat(64),
        targetKey: "darwin-arm64",
      },
    };
    const pins = compiledRuntimePins({
      approval,
      helper: { sha256: "9".repeat(64), sizeBytes: 10 },
      upstream: { version: "2.5.1", commit: "a".repeat(40) },
      executableTreeSha256: "b".repeat(64),
    });
    const receipt = { schemaVersion: 1, name: ARM, version: "1.1.10", files: [], ...pins };
    expect(compiledPinIdentity(receipt)).toBe(compiledPinIdentity(pins));
    // Every pin moves the identity: a newer helper, supervisor or step Node.js changes it.
    expect(
      compiledPinIdentity({ ...pins, helper: { ...pins.helper, sha256: "0".repeat(64) } }),
    ).not.toBe(compiledPinIdentity(pins));
    expect(
      compiledPinIdentity({ ...pins, runtimeSupervisor: { sha256: "0".repeat(64) } }),
    ).not.toBe(compiledPinIdentity(pins));
    expect(compiledPinIdentity({ ...pins, stepNode: { sha256: "0".repeat(64) } })).not.toBe(
      compiledPinIdentity(pins),
    );
  });

  it("refuses a reviewed entry without a known provenance as malformed", () => {
    for (const provenance of [undefined, "", "unsigned"]) {
      const reviewed = document("1.1.5", "2.2.5");
      reviewed.releases["1.1.5"]["macos-arm64"].provenance = provenance;
      expect(() => reviewedRelease(reviewed, "1.1.5")).toThrow("malformed");
    }
  });

  it.each([ARM, X64, WIN])("refuses omission of the supported package %s", (missing) => {
    const version = "1.1.5";
    const openCode = "2.2.5";
    const reviewed = document(version, openCode);
    reviewed.releases[version]["windows-x64"] = entry(WIN, version, openCode);
    const root = manifest(version);
    root.optionalDependencies[WIN] = version;

    expect(gate(root, reviewed, openCode, CURRENT_WITH_WINDOWS)).toEqual([]);
    const optionalDependencies = Object.fromEntries(
      Object.entries(root.optionalDependencies).filter(([name]) => name !== missing),
    );
    expect(
      gate({ ...root, optionalDependencies }, reviewed, openCode, CURRENT_WITH_WINDOWS),
    ).toEqual([`${missing} is required by this build but missing from optionalDependencies`]);
  });

  // #4679: a product release must stop until the manifest and lockfile select the runtime packages
  // that carry the newly approved OpenCode and companions.
  it("refuses a release that still selects the reviewed 1.1.9 runtimes after the 2.5.1 pin", () => {
    const reviewed = JSON.parse(
      readFileSync(join(REPO_ROOT, CODING_RUNTIME_RELEASES_FILE), "utf8"),
    );
    const selection = {
      optionalDependencies: Object.fromEntries(
        reviewedRelease(reviewed, "1.1.9").map((runtime) => [runtime.name, "1.1.9"]),
      ),
    };
    const failures = gate(selection, reviewed, "2.5.1", CURRENT_WITH_WINDOWS);
    expect(failures).toHaveLength(3);
    for (const failure of failures) expect(failure).toContain("@1.1.9 carries OpenCode 2.4.2");
  });

  it("refuses an unreviewed, missing or malformed runtime selection", () => {
    expect(gate(manifest("1.1.6"), document("1.1.5", "2.2.5"), "2.2.5")).toEqual([
      `${ARM}@1.1.6: runtime version 1.1.6 was never reviewed`,
      `${X64}@1.1.6: runtime version 1.1.6 was never reviewed`,
    ]);
    expect(gate({}, document("1.1.5", "2.2.5"), "2.2.5")).toEqual([
      "no optional npm coding-runtime package is pinned",
    ]);
    const onlyArm = document("1.1.5", "2.2.5");
    delete onlyArm.releases["1.1.5"]["macos-x64"];
    expect(gate(manifest("1.1.5"), onlyArm, "2.2.5")).toEqual([
      `${X64}@1.1.5 is not a reviewed runtime package`,
    ]);
    expect(gate(manifest("1.1.5"), document("1.1.5", undefined), "2.2.5")).toHaveLength(2);
  });

  it("records the OpenCode each reviewed release of this repository carries", () => {
    const reviewed = JSON.parse(
      readFileSync(join(REPO_ROOT, CODING_RUNTIME_RELEASES_FILE), "utf8"),
    );
    for (const version of Object.keys(reviewed.releases)) {
      for (const pinned of reviewedRelease(reviewed, version)) {
        expect(pinned.opencodeVersion).toMatch(/^\d+\.\d+\.\d+$/u);
        // The entry under a target key must name that target's own package; a mismatch would
        // surface only in the publisher, after the immutable transport release exists.
        expect(pinned.name).toBe(platformRuntimePackageName(pinned.target));
      }
    }
  });

  // Each root pin is checked against its own reviewed entry, so one target may move ahead of the
  // others (darwin stays at 1.1.5 while the Windows package is reviewed as 1.1.6).
  describe("mixed runtime versions across targets", () => {
    const mixed = document("1.1.5", "2.2.5");
    mixed.releases["1.1.6"] = { "windows-x64": entry(WIN, "1.1.6", "2.2.5") };

    it("passes when darwin pins 1.1.5 and win32 pins 1.1.6", () => {
      const root = { optionalDependencies: { [ARM]: "1.1.5", [X64]: "1.1.5", [WIN]: "1.1.6" } };
      expect(gate(root, mixed, "2.2.5", CURRENT_WITH_WINDOWS)).toEqual([]);
    });

    it("refuses win32 at 1.1.5 and darwin at 1.1.6", () => {
      const root = { optionalDependencies: { [ARM]: "1.1.6", [X64]: "1.1.5", [WIN]: "1.1.5" } };
      expect(gate(root, mixed, "2.2.5", CURRENT_WITH_WINDOWS)).toEqual([
        `${ARM}@1.1.6 is not a reviewed runtime package`,
        `${WIN}@1.1.5 is not a reviewed runtime package`,
      ]);
    });
  });
});
