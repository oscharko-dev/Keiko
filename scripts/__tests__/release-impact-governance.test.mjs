import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  LEGACY_PORTABLE_TARGETS,
  PORTABLE_RELEASE_IMPACT_CONTRACT,
  PORTABLE_RELEASE_TARGET_NAMES,
  PORTABLE_TARGET_NAMES,
} from "../portable-runtime.mjs";

import {
  validateReleaseImpactCatalog,
  validateReleaseImpactRoot,
} from "../check-release-impact.mjs";

function rootManifest(overrides = {}) {
  return {
    files: [
      "dist",
      "README.md",
      "LICENSE",
      "NOTICE",
      "TRADEMARKS.md",
      "release-impact.catalog.json",
    ],
    name: "@oscharko-dev/keiko",
    version: "0.2.11",
    ...overrides,
  };
}

function entry(overrides = {}) {
  return {
    affectedStateStores: [],
    defaultPatchNotes: true,
    distTag: "latest",
    id: "2026-06-30-keiko-0.2.11-governed-release-impact-baseline",
    internalOnly: false,
    observableImpact: true,
    oneClickEligible: true,
    packageName: "@oscharko-dev/keiko",
    packageVersion: "0.2.11",
    // The reviewed staging contract, derived from the producer: a current primary entry without one
    // cannot be staged by a tagged release.
    portableRuntimeArtifactContract: {
      ...PORTABLE_RELEASE_IMPACT_CONTRACT,
      signingScope: "evaluation",
      targets: [...PORTABLE_TARGET_NAMES],
    },
    publishGates: [
      "version-consistency",
      "publish-manifests",
      "release-impact",
      "workspace-supply-chain",
      "package-surface",
      "qi-supply-chain",
      "install-smoke",
    ],
    registry: "https://registry.npmjs.org/",
    releaseNoteBullets: ["Release-impact metadata now governs stable package publication."],
    releaseNoteCategory: "update-notes",
    releaseNotePriority: "normal",
    releaseTag: "v0.2.11",
    remediation: "no-action-required",
    review: {
      approvalReference: "github-pr-review:oscharko-dev/Keiko#1690#4242",
      humanApproved: true,
      rationale: "Reviewed for stable publish.",
      reviewedAt: "2026-06-30",
      reviewer: "release-owner",
      status: "reviewed",
    },
    stateImpact: [],
    supportedFrom: ["0.2.0"],
    userActionRequired: false,
    userVisibleChange: "observable",
    userVisibleSummary: "Release-impact metadata is now reviewed before stable publication.",
    ...overrides,
  };
}

function catalog(entries = [entry()]) {
  return { entries, schemaVersion: 1 };
}

function messages(result) {
  return result.failures.join("\n");
}

function writeJson(root, relativePath, value) {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function oldEntry(overrides = {}) {
  return entry({
    id: "2026-05-01-keiko-0.2.10-baseline",
    packageVersion: "0.2.10",
    releaseNoteBullets: ["Earlier stable metadata remains retained."],
    releaseTag: "v0.2.10",
    ...overrides,
  });
}

function releasePublish(args) {
  return spawnSync(process.execPath, ["scripts/release-publish.mjs", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
}

function withEnv(name, value, callback) {
  const previous = process.env[name];
  process.env[name] = value;
  try {
    return callback();
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, name);
    } else {
      process.env[name] = previous;
    }
  }
}

describe("release-impact portable staging contract", () => {
  // The contract a tagged run stages from, derived from the producer rather than restated.
  const stagingContract = (targets, overrides = {}) => ({
    ...PORTABLE_RELEASE_IMPACT_CONTRACT,
    signingScope: "evaluation",
    targets,
    ...overrides,
  });

  it("refuses a current entry whose staging contract omits a released portable target", () => {
    // The v1.0.0 state before #3475: a target had joined the release, the contract had not, both
    // release-impact gates passed, and staging refused it three steps into the tagged release.
    const result = validateReleaseImpactCatalog(
      catalog([
        entry({ portableRuntimeArtifactContract: stagingContract(["windows-x64", "macos-arm64"]) }),
      ]),
      rootManifest(),
    );

    expect(messages(result)).toContain(
      `portableRuntimeArtifactContract does not cover ${PORTABLE_RELEASE_TARGET_NAMES.join(", ")}, so a tagged release would refuse to stage it.`,
    );
  });

  it("refuses a current primary entry without a staging contract", () => {
    // check-release-impact passed such an entry while reviewedStagingEntryMatches refused it, so
    // the gap surfaced only inside the tagged release.
    const result = validateReleaseImpactCatalog(
      catalog([entry({ portableRuntimeArtifactContract: undefined })]),
      rootManifest(),
    );

    expect(messages(result)).toContain(
      "portableRuntimeArtifactContract is missing, so a tagged release would refuse to stage it.",
    );
  });

  it("accepts a current entry whose staging contract covers every portable target", () => {
    const result = validateReleaseImpactCatalog(
      catalog([
        entry({ portableRuntimeArtifactContract: stagingContract([...PORTABLE_TARGET_NAMES]) }),
      ]),
      rootManifest(),
    );

    expect(messages(result)).not.toContain("portableRuntimeArtifactContract");
  });

  it("refuses every target when the contract is not the reviewed staging contract", () => {
    const result = validateReleaseImpactCatalog(
      catalog([
        entry({
          portableRuntimeArtifactContract: stagingContract([...PORTABLE_TARGET_NAMES], {
            issue: PORTABLE_RELEASE_IMPACT_CONTRACT.issue + 1,
          }),
        }),
      ]),
      rootManifest(),
    );

    expect(messages(result)).toContain(
      `portableRuntimeArtifactContract does not cover ${PORTABLE_RELEASE_TARGET_NAMES.join(", ")}`,
    );
  });

  it("leaves the staging contract of a historical entry alone", () => {
    const historical = entry({
      id: "2026-06-29-keiko-0.2.10-previous-release",
      packageVersion: "0.2.10",
      releaseTag: "v0.2.10",
      portableRuntimeArtifactContract: stagingContract([...LEGACY_PORTABLE_TARGETS]),
    });

    const result = validateReleaseImpactCatalog(catalog([historical, entry()]), rootManifest());

    expect(messages(result)).not.toContain("portableRuntimeArtifactContract");
  });
});

describe("release-impact governance", () => {
  let tempRoot;

  afterEach(() => {
    if (tempRoot !== undefined) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it("accepts reviewed metadata for the current package version", () => {
    const result = validateReleaseImpactCatalog(catalog(), rootManifest());

    expect(result).toEqual({ failures: [], ok: true });
  });

  it("accepts a prerelease package version with a beta dist-tag entry", () => {
    const beta = entry({
      distTag: "beta",
      id: "2026-07-09-keiko-0.2.15-beta.0-fixture",
      oneClickEligible: false,
      packageVersion: "0.2.15-beta.0",
      releaseNoteBullets: ["Beta preview of the governed Coding Workbench autonomy modes."],
      releaseTag: "v0.2.15-beta.0",
    });
    const result = validateReleaseImpactCatalog(
      catalog([entry(), beta]),
      rootManifest({ version: "0.2.15-beta.0" }),
    );

    expect(result).toEqual({ failures: [], ok: true });
  });

  it("rejects a prerelease entry that claims the latest dist-tag", () => {
    const wrongTag = entry({
      id: "2026-07-09-keiko-0.2.15-beta.0-fixture",
      packageVersion: "0.2.15-beta.0",
      releaseTag: "v0.2.15-beta.0",
    });
    const result = validateReleaseImpactCatalog(
      catalog([entry(), wrongTag]),
      rootManifest({ version: "0.2.15-beta.0" }),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("distTag must be beta");
  });

  it("rejects a stable entry that claims the beta dist-tag", () => {
    const wrongTag = entry({ distTag: "beta" });
    const result = validateReleaseImpactCatalog(catalog([wrongTag]), rootManifest());

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("distTag must be latest");
  });

  it("reports missing manifests without throwing", () => {
    tempRoot = mkdtempSync(join(tmpdir(), "keiko-release-impact-"));
    writeJson(tempRoot, "release-impact.catalog.json", catalog());

    const result = validateReleaseImpactRoot(tempRoot);

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("package.json is missing");
  });

  it("fails closed when published-catalog discovery cannot resolve trusted git", () => {
    tempRoot = mkdtempSync(join(tmpdir(), "keiko-release-impact-"));
    writeJson(tempRoot, "package.json", rootManifest());
    writeJson(tempRoot, "release-impact.catalog.json", catalog());

    expect(() =>
      withEnv("PATH", "relative-bin", () => validateReleaseImpactRoot(tempRoot)),
    ).toThrow("trusted host executable is unavailable: git");
  });

  it("blocks publish when the current package version has no catalog entry", () => {
    const result = validateReleaseImpactCatalog(catalog(), rootManifest({ version: "0.2.12" }));

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("@oscharko-dev/keiko@0.2.12 has no latest catalog entry");
  });

  // #3565. An entry written ahead of the version it describes left the version bump to a second,
  // purely mechanical pull request, and every release paid a second full required matrix for it.
  // The pull request that declares a release now moves the version too, so its own matrix proves the
  // exact tree that will be tagged.
  describe("an entry ahead of package.json", () => {
    const ahead = (overrides = {}) =>
      entry({
        id: "2026-07-05-keiko-0.2.12-next",
        packageVersion: "0.2.12",
        releaseNoteBullets: ["The next release."],
        releaseTag: "v0.2.12",
        ...overrides,
      });

    it("refuses a release entry newer than the package version", () => {
      const result = validateReleaseImpactCatalog(catalog([entry(), ahead()]), rootManifest());
      expect(result.ok).toBe(false);
      expect(result.failures).toContain(
        "release-impact: entry 2026-07-05-keiko-0.2.12-next describes 0.2.12, ahead " +
          "of package.json 0.2.11. The pull request that adds a release's entry also moves the " +
          "version: npm run set-version -- 0.2.12",
      );
    });

    it("accepts the same entry once package.json carries its version", () => {
      const result = validateReleaseImpactCatalog(
        catalog([entry(), ahead()]),
        rootManifest({ version: "0.2.12" }),
      );
      expect(result.failures).toStrictEqual([]);
    });

    it("leaves older entries and another package's entries alone", () => {
      const foreign = ahead({ id: "other-package-9.9.9", packageName: "@oscharko-dev/other" });
      const result = validateReleaseImpactCatalog(
        catalog([oldEntry(), entry(), foreign]),
        rootManifest(),
      );
      expect(result.failures.filter((message) => message.includes("ahead of"))).toStrictEqual([]);
    });
  });

  it("blocks duplicated default patch-note bullets", () => {
    const duplicate = entry({
      id: "2026-06-30-keiko-0.2.10-duplicate-note",
      packageVersion: "0.2.10",
      releaseTag: "v0.2.10",
    });

    const result = validateReleaseImpactCatalog(catalog([entry(), duplicate]), rootManifest());

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("duplicates patch note");
  });

  it("allows explicit correction records without editing the original entry", () => {
    const correction = entry({
      correctionOf: "2026-06-30-keiko-0.2.11-governed-release-impact-baseline",
      correctionRationale: "Clarifies the release-note bullet without mutating the original entry.",
      defaultPatchNotes: false,
      id: "2026-06-30-keiko-0.2.11-governed-release-impact-baseline-correction-1",
      // A correction is a non-staging record and needs no staging contract of its own.
      portableRuntimeArtifactContract: undefined,
      releaseNoteBullets: ["Correction: release-impact metadata is source-controlled."],
    });

    const result = validateReleaseImpactCatalog(catalog([entry(), correction]), rootManifest());

    expect(result).toEqual({ failures: [], ok: true });
  });

  it("rejects correction records that reference missing or self ids", () => {
    const missingTarget = entry({
      correctionOf: "missing-entry",
      correctionRationale: "Attempts to correct a missing row.",
      defaultPatchNotes: false,
      id: "2026-06-30-keiko-0.2.11-missing-correction",
      releaseNoteBullets: ["Correction: missing target."],
    });
    const selfTarget = entry({
      correctionOf: "2026-06-30-keiko-0.2.11-self-correction",
      correctionRationale: "Attempts to correct itself.",
      defaultPatchNotes: false,
      id: "2026-06-30-keiko-0.2.11-self-correction",
      releaseNoteBullets: ["Correction: self target."],
    });

    const result = validateReleaseImpactCatalog(
      catalog([entry(), missingTarget, selfTarget]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("correctionOf references unknown id missing-entry");
    expect(messages(result)).toContain("correctionOf must not reference itself");
  });

  it("rejects superseding records that point outside the same package release", () => {
    const result = validateReleaseImpactCatalog(
      catalog([
        entry(),
        oldEntry(),
        entry({
          correctionRationale: "Attempts to supersede a different release.",
          defaultPatchNotes: false,
          id: "2026-06-30-keiko-0.2.11-wrong-release-superseding",
          releaseNoteBullets: ["Correction: wrong release target."],
          supersedes: ["2026-05-01-keiko-0.2.10-baseline"],
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("supersedes must reference the same package release");
  });

  it("rejects in-place edits or deletions of previously published entries", () => {
    const previousCatalog = catalog([oldEntry()]);
    const changedOldEntry = oldEntry({ userVisibleSummary: "Edited after publication." });

    const changed = validateReleaseImpactCatalog(
      catalog([entry(), changedOldEntry]),
      rootManifest(),
      { previousCatalog },
    );
    const deleted = validateReleaseImpactCatalog(catalog([entry()]), rootManifest(), {
      previousCatalog,
    });

    expect(changed.ok).toBe(false);
    expect(messages(changed)).toContain(
      "published entry 2026-05-01-keiko-0.2.10-baseline changed in place",
    );
    expect(deleted.ok).toBe(false);
    expect(messages(deleted)).toContain(
      "published entry 2026-05-01-keiko-0.2.10-baseline must remain",
    );
  });

  // Negative coverage for the `withoutApprovalReference` exception introduced when the manual
  // approval-comment enforcement was retired: every other `review.*` field is still load-bearing
  // and mutating it must still fail append-only, so the exception can never widen silently.
  it.each([
    ["reviewer", "some-other-owner"],
    ["reviewedAt", "2020-01-01"],
    ["rationale", "Rewritten after publication."],
    ["humanApproved", false],
    ["status", "pending"],
  ])("still rejects an in-place change to review.%s on a published entry", (field, replacement) => {
    const previousCatalog = catalog([oldEntry()]);
    const mutated = oldEntry({ review: { ...oldEntry().review, [field]: replacement } });

    const result = validateReleaseImpactCatalog(catalog([entry(), mutated]), rootManifest(), {
      previousCatalog,
    });

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain(
      "published entry 2026-05-01-keiko-0.2.10-baseline changed in place",
    );
  });

  // Positive coverage for the same exception: a corrected `approvalReference` is legitimate audit
  // metadata (it is not GitHub-verified, and only the current stable release's reference is
  // format-checked), so the append-only check must accept it as the sole allowed delta on a
  // published entry.
  it("accepts an in-place correction to review.approvalReference alone", () => {
    const previousCatalog = catalog([oldEntry()]);
    const corrected = oldEntry({
      review: {
        ...oldEntry().review,
        approvalReference: "github-issue-comment:oscharko-dev/Keiko#1690#4242",
      },
    });

    const result = validateReleaseImpactCatalog(catalog([entry(), corrected]), rootManifest(), {
      previousCatalog,
    });

    expect(messages(result)).not.toContain("changed in place");
    expect(result.ok).toBe(true);
  });

  // The update preflight treats a target whose reference has any other form as unreviewed, so every
  // updating installation would report missing impact metadata (#4491: the 1.5.9 entry carried a
  // comment URL and only the server's real-catalog test noticed).
  it.each([
    "https://github.com/oscharko-dev/Keiko/issues/4491#issuecomment-7199992729",
    "issue:#1690",
    "github-issue-comment:oscharko-dev/Keiko#4491",
  ])("rejects a current stable approval reference the update preflight cannot admit: %s", (ref) => {
    const result = validateReleaseImpactCatalog(
      catalog([entry({ review: { ...entry().review, approvalReference: ref } })]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("form the update preflight admits");
  });

  it("accepts both approval reference forms the update preflight admits", () => {
    for (const ref of [
      "github-issue-comment:oscharko-dev/Keiko#4491#7199992729",
      "github-pr-review:oscharko-dev/Keiko#1690#4242",
    ]) {
      const result = validateReleaseImpactCatalog(
        catalog([entry({ review: { ...entry().review, approvalReference: ref } })]),
        rootManifest(),
      );
      expect(messages(result)).toBe("");
    }
  });

  it("checks the reference form only for the current stable release", () => {
    const older = oldEntry({
      review: { ...oldEntry().review, approvalReference: "https://example.invalid/historic" },
    });
    const result = validateReleaseImpactCatalog(catalog([older, entry()]), rootManifest());

    expect(messages(result)).toBe("");
  });

  it("requires baseline supported-from coverage", () => {
    const result = validateReleaseImpactCatalog(
      catalog([entry({ supportedFrom: ["0.2.5"] })]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("must include supportedFrom 0.2.0");
  });

  it("requires affected state records to declare remediation", () => {
    const result = validateReleaseImpactCatalog(
      catalog([
        entry({
          affectedStateStores: ["local-knowledge"],
          releaseNoteCategory: "state-or-compatibility-changes",
          remediation: "restart-required",
          stateImpact: [
            {
              description: "Indexes must be rebuilt.",
              store: "local-knowledge",
              userActionRequired: true,
            },
          ],
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("stateImpact[0].remediation");
  });

  it("requires human approval and carry-forward proof for critical breaking entries", () => {
    const result = validateReleaseImpactCatalog(
      catalog([
        entry({
          breakingException: {
            rationale: "Security patch requires explicit warning.",
            warningText: "Update changes local state compatibility.",
          },
          releaseNoteCategory: "critical-security",
          releaseNotePriority: "critical",
          review: {
            approvalReference: "issue:#1690",
            humanApproved: false,
            rationale: "Pending release-owner review.",
            reviewedAt: "2026-06-30",
            reviewer: "release-owner",
            status: "pending",
          },
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("must have human release-owner review");
    expect(messages(result)).toContain("cannot be one-click eligible without carry-forward proof");
  });

  it("requires trusted release-owner review and complete stable publish gates", () => {
    const result = validateReleaseImpactCatalog(
      catalog([
        entry({
          publishGates: ["release-impact"],
          review: {
            approvalReference: "issue:#1690",
            humanApproved: true,
            rationale: "Untrusted reviewer should not be enough.",
            reviewedAt: "2026-06-30",
            reviewer: "mallory",
            status: "reviewed",
          },
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain("review.reviewer must be a trusted release owner");
    expect(messages(result)).toContain("must record publish gate version-consistency");
  });

  it("requires exception metadata for critical or manual-review one-click updates", () => {
    const result = validateReleaseImpactCatalog(
      catalog([
        entry({
          releaseNoteCategory: "critical-security",
          releaseNotePriority: "critical",
          remediation: "manual-review-required",
          userActionRequired: true,
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain(
      "requires breakingException metadata for critical or manual-review updates",
    );
  });

  it("keeps non-observable internal-only entries out of default patch notes", () => {
    const result = validateReleaseImpactCatalog(
      catalog([
        entry({
          defaultPatchNotes: true,
          internalOnly: true,
          observableImpact: false,
          releaseNoteCategory: "internal-only",
          releaseNotePriority: "internal",
          userVisibleChange: "none",
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain(
      "internal-only metadata must stay out of default patch notes",
    );
  });

  it("requires the bundled root catalog to be included in package files", () => {
    const result = validateReleaseImpactCatalog(
      catalog(),
      rootManifest({ files: ["dist", "README.md"] }),
    );

    expect(result.ok).toBe(false);
    expect(messages(result)).toContain(
      "package.json files must include release-impact.catalog.json",
    );
  });

  it("rejects stable untagged publish and credential-bearing registry URLs", () => {
    const untagged = releasePublish(["--plan-only", "--tag", "latest", "--allow-untagged"]);
    const credentialRegistry = releasePublish([
      "--plan-only",
      "--tag",
      "latest",
      "--registry",
      "https://user:secret@example.invalid/npm/",
    ]);

    expect(untagged.status).toBe(1);
    expect(untagged.stderr).toContain("--allow-untagged cannot be used with --tag latest");
    expect(credentialRegistry.status).toBe(1);
    expect(credentialRegistry.stderr).toContain("registry URL must not include credentials");
    expect(credentialRegistry.stderr).not.toContain("secret");
  });
});
