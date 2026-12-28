import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { hashHelperSourceTree } from "./devLanePortableCodingRuntime.js";
import {
  NPM_LANE_RETIRED_EXECUTABLE_TREES,
  NPM_LANE_RUNTIME_APPROVALS,
  WINDOWS_PORTABLE_RUNTIME_APPROVAL,
} from "./npmLaneRuntimeApprovals.js";
import {
  OPENCODE_PINNED_VERSION,
  OPENCODE_RUNTIME_VERSION_PINS,
} from "./opencodeRuntimeVersions.js";

/** The helper source of the retired 1.1.3 packages, which no table may approve again. */
const RETIRED_HELPER_SOURCE_TREE_SHA256 =
  "97a7a11c6dc2e1512b976c846141e0459d26094097a77b822dc7b895ad3bb4aa";

// The npm lane's trust anchor is compiled into the server because an npm installation carries
// neither the approvals catalog nor the helper source. That copy must never drift from the
// review-approved catalog: a digest that differs here would either refuse the approved runtime or,
// worse, approve one nobody reviewed.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

interface CatalogRuntime {
  readonly name: string;
  readonly upstream: { readonly version: string };
  readonly adapterCompatibility: { readonly adapterName: string; readonly adapterVersion: string };
  readonly license: { readonly sha256: string };
  readonly protocolSchema: { readonly sha256: string };
  readonly releaseApproval: { readonly redistribution: { readonly status: string } };
  readonly archives: Record<string, { executableTreeSha256: string; sbomSha256: string }>;
}

function approvedRuntime(): CatalogRuntime {
  const catalog = JSON.parse(
    readFileSync(join(repoRoot, "portable-runtime-approvals.json"), "utf8"),
  ) as { sidecarRuntimes: CatalogRuntime[] };
  const runtime = catalog.sidecarRuntimes.find((entry) => entry.name === "opencode-compatible");
  if (runtime === undefined) throw new TypeError("the approvals catalog lists no OpenCode runtime");
  return runtime;
}

describe("npm-lane runtime approvals", () => {
  // Owner decision 2026-11-17 ("Ja, umstellen"): the npm lane carries the portable release's Windows
  // helper instead of a separate local build, so both install kinds share one set of native bytes.
  it("pins one set of Windows native bytes for the npm and the desktop package", () => {
    expect(WINDOWS_PORTABLE_RUNTIME_APPROVAL).toMatchObject({
      // #4068: the bytes the 1.5.4 release build actually shipped (runner image windows-2025-vs2026
      // 20261116); the release build now refuses to stage helpers that differ from this pin.
      helperSha256: "8699612eabadc70f95ab969ed259edca8b18a5381c2c577acd2ca835c226ac64",
      helperSizeBytes: 128_512,
      helperSourceCommit: "d88ac1cb81652776af37590014afb8482d3cb764",
      helperSourceTreeSha256: "88fb376091f406c3fa63c05d0f963d7ba038f650c0824f893ac77089bb30b28b",
      upstreamVersion: "2.6.7",
      adapterName: "keiko-coding-sidecar",
      adapterVersion: "2",
      executableTreeSha256: "9dd6b3c827dc8685597678b3809e45bdee9e3efa1c98bd159f8637a744ef1387",
      licenseSha256: "625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b",
      protocolSchemaSha256: approvedRuntime().protocolSchema.sha256,
      sbomSha256: "48804115106d9e70440127dcea5c5222b92f311897e4adb577e8f61a8025bf69",
      runtimeSupervisor: {
        // #4698: the release relay built on windows-latest with host admission for steps.
        sha256: "aea858539988850aef965a7af2ad8a042afaeada5e2da2d5d4138a0a6d73708f",
        sizeBytes: 258_048,
        sourceTreeSha256: "53b0d6e28a351c60cbad9936f77a9ecf2a518da3b069f90bdc064e467c4a37b1",
      },
    });
    const npm = NPM_LANE_RUNTIME_APPROVALS["windows-x64"];
    for (const field of [
      "helperSha256",
      "helperSizeBytes",
      "helperSourceCommit",
      "helperSourceTreeSha256",
    ] as const) {
      expect(npm[field], field).toBe(WINDOWS_PORTABLE_RUNTIME_APPROVAL[field]);
    }
    expect(WINDOWS_PORTABLE_RUNTIME_APPROVAL.runtimeSupervisor).toBe(npm.runtimeSupervisor);
    // The retired local MSVC 14.44 build approves nothing any more, and neither does the earlier
    // runner image's build that no release can reproduce (#4068).
    for (const retired of [
      "1318171b0544702ef5f0f9f201084767b3182279c99012278812a5dfe27ede4d",
      "65cc98c377f0e82494c54a1dd68a5be85fcd7b80272679638579aff23f4ab9e6",
    ]) {
      expect(npm.helperSha256).not.toBe(retired);
    }
    // The service-brokered supervisor that needed an administrator approves nothing any more.
    expect(npm.runtimeSupervisor?.sha256).not.toBe(
      "888130331e49b71d3c29f81cdb0dbae97f4c062d9eea4914a576ee06a8bada52",
    );
  });
  it.each(Object.entries(NPM_LANE_RUNTIME_APPROVALS))(
    "%s restates the review-approved catalog entry exactly",
    (target, approval) => {
      const runtime = approvedRuntime();
      expect(runtime.releaseApproval.redistribution.status).toBe("approved");
      expect({
        upstreamVersion: approval.upstreamVersion,
        adapterName: approval.adapterName,
        adapterVersion: approval.adapterVersion,
        executableTreeSha256: approval.executableTreeSha256,
        licenseSha256: approval.licenseSha256,
        protocolSchemaSha256: approval.protocolSchemaSha256,
        sbomSha256: approval.sbomSha256,
      }).toStrictEqual({
        upstreamVersion: runtime.upstream.version,
        adapterName: runtime.adapterCompatibility.adapterName,
        adapterVersion: runtime.adapterCompatibility.adapterVersion,
        executableTreeSha256: runtime.archives[target]?.executableTreeSha256,
        licenseSha256: runtime.license.sha256,
        protocolSchemaSha256: runtime.protocolSchema.sha256,
        sbomSha256: runtime.archives[target]?.sbomSha256,
      });
    },
  );

  it("pins helpers built from the helper source this repository carries", () => {
    const current = hashHelperSourceTree(join(repoRoot, "native", "secure-workspace-read"));
    for (const approval of Object.values(NPM_LANE_RUNTIME_APPROVALS)) {
      // A helper source change must rebuild the runtime packages
      // (scripts/build-coding-runtime-npm-package.mjs) and re-pin their digests here.
      expect(approval.helperSourceTreeSha256).toBe(current);
    }
  });

  // #4068: Windows runs launch through the Job Object supervisor the package carries, and the
  // installed broker is pinned to its digest, so that digest must describe the source this
  // repository carries, and only Windows may name a supervisor at all.
  it("pins the Windows supervisor built from the supervisor source this repository carries", () => {
    const current = hashHelperSourceTree(join(repoRoot, "native", "runtime-supervisor", "windows"));
    expect(NPM_LANE_RUNTIME_APPROVALS["windows-x64"].runtimeSupervisor?.sourceTreeSha256).toBe(
      current,
    );
    expect(NPM_LANE_RUNTIME_APPROVALS["macos-arm64"].runtimeSupervisor).toBeUndefined();
    expect(NPM_LANE_RUNTIME_APPROVALS["macos-x64"].runtimeSupervisor).toBeUndefined();
  });

  // #4492: the step Node.js is the patched official 26.13.1 build; only Windows names one, and the
  // desktop package pins the same bytes as the npm package.
  it("pins the patched Windows step Node.js for Windows only, with its source and patches", () => {
    const stepNode = NPM_LANE_RUNTIME_APPROVALS["windows-x64"].stepNode;
    expect(stepNode).toStrictEqual({
      sha256: "761112aee049a108f38549439a720551fcaf0b850c85da2cc9a1e79277e9fc46",
      sizeBytes: 100_574_720,
      sourceSha256: "60c6cdf11c3e9d5932fccd0eafae77f1152661584e129047684cb8646f228d3e",
      patchSha256s: [
        "8549a84f23e812688b12ab6de8cd5b6f2cb82aaa3d754ebbe3cd6527c67bd387",
        "4370d95801980482c98693d3ca0ba178b69897f89c7851c5b5c0ea5025e5eacc",
      ],
    });
    expect(WINDOWS_PORTABLE_RUNTIME_APPROVAL.stepNode).toBe(stepNode);
    expect(NPM_LANE_RUNTIME_APPROVALS["macos-arm64"].stepNode).toBeUndefined();
    expect(NPM_LANE_RUNTIME_APPROVALS["macos-x64"].stepNode).toBeUndefined();
    expect(Object.isFrozen(stepNode)).toBe(true);
  });

  // #4359: Keiko admits exactly one OpenCode. The retired 1.1.4 packages (2.1.4) approve nothing;
  // their executable trees are only recognised so the person is told to update.
  it.each(Object.entries(NPM_LANE_RUNTIME_APPROVALS))(
    "%s approves the current runtime only and refuses the retired helper source",
    (_target, approval) => {
      expect(approval.upstreamVersion).toBe(OPENCODE_PINNED_VERSION);
      expect(OPENCODE_RUNTIME_VERSION_PINS).toHaveLength(1);
      expect(NPM_LANE_RETIRED_EXECUTABLE_TREES.has(approval.executableTreeSha256)).toBe(false);
      expect(approval.helperSourceTreeSha256).not.toBe(RETIRED_HELPER_SOURCE_TREE_SHA256);
    },
  );

  // #4546: an installation still holding a 2.2.5 runtime package is told to update, never that its
  // payload was tampered with.
  it("names the retired 2.1.4, 2.2.5, 2.4.1, 2.4.2 and 2.5.1 executable trees and nothing else", () => {
    expect([...NPM_LANE_RETIRED_EXECUTABLE_TREES].sort()).toEqual([
      "034b678cefefdf60a007550915d7521a5d0ed0848c613562140a08d3837c62c4",
      "2849500e72a3a421e86fa2b07a0e72c98dd3358e05ae5c8522e1772083dc31c1",
      "2ebf820d99c5df9d9097268f763ae406aceff555322dbd1fcb66f1ff2b85cff8",
      "4c93d7ebdb8deee2805770c2682eb938fb1ab91c710d77c5b2bf703ebe1ad836",
      "4f8e0165ede8643abbe8e5f4b7d8b941399433bc38312bcdb1750af1eb3b3e23",
      "803605436afeb74d8d42109b1471922077d1b150c687865347c73e19005c7330",
      "8673736514bc856e25325ab6119c99a39985a8596dd5e4b6a994ed355f5c5995",
      "90c59877d8fd7b0d25279bb926194f6cc1a356421d380d54eeb29646ef32046e",
      "aefa2a550f7468a18e5abad1b90a2b5aba33703e126870272425dfcf808626df",
      "c29fb7e5a9593e8072f0694ca1156e761386901fb4f53ac527ca863d2d40eba0",
      "d340f0ec1e6a40325355aede405fd77577f2589d82d06dd40dadd4bd54e1c4b5",
      "d4792443ecee7527ba15c6a09a0799e68f9d6904bfe5022bdd1b15ac5eee7a87",
      "dd29f79df0af9b1ce293465f2ff1e2dfb4e740872509d75b23c4948dd4d72131",
      "e27395aaa485a8d89dcdb94436a99e1adc0bc6212b85b3a7e9d6ccd77cec92e4",
    ]);
    for (const approval of Object.values(NPM_LANE_RUNTIME_APPROVALS))
      expect(NPM_LANE_RETIRED_EXECUTABLE_TREES.has(approval.executableTreeSha256)).toBe(false);
  });
});
