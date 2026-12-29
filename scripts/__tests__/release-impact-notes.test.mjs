import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { PORTABLE_RELEASE_IMPACT_CONTRACT, PORTABLE_TARGET_NAMES } from "../portable-runtime.mjs";
import { changelogSection } from "../lib/changelog-release.mjs";
import { renderReleaseImpactNotes } from "../release-impact-notes.mjs";
import { codingRuntimeReleasesEnvForPublishTest } from "./support/coding-runtime-releases-fixture.mjs";

function currentChangelogNotes() {
  const changelog = readFileSync("CHANGELOG.md", "utf8");
  const section = changelogSection(changelog, currentRepoVersion());
  return `-----BEGIN KEIKO RELEASE NOTES-----\n${section}\n-----END KEIKO RELEASE NOTES-----`;
}

function currentDecision() {
  const entries = JSON.parse(readFileSync("release-impact.catalog.json", "utf8")).entries;
  const entry = entries.find((row) => row.packageVersion === currentRepoVersion());
  return entry;
}

function currentChannel() {
  const entry = currentDecision();
  return entry.publicationChannel ?? entry.distTag;
}

function currentRepoVersion() {
  return JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).version;
}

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
    id: "2026-06-30-keiko-0.2.11-release-note-baseline",
    internalOnly: false,
    observableImpact: true,
    oneClickEligible: true,
    packageName: "@oscharko-dev/keiko",
    packageVersion: "0.2.11",
    // The reviewed staging contract, derived from the producer: check-release-impact refuses a
    // current primary entry without one.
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
      approvalReference: "github-pr-review:oscharko-dev/Keiko#1691#4243",
      humanApproved: true,
      rationale: "Reviewed release-note metadata.",
      reviewedAt: "2026-06-30",
      reviewer: "release-owner",
      status: "reviewed",
    },
    stateImpact: [],
    supportedFrom: ["0.2.0"],
    userActionRequired: false,
    userVisibleChange: "observable",
    userVisibleSummary: "Release-impact metadata is reviewed before stable publication.",
    ...overrides,
  };
}

function catalog(entries) {
  return { entries, schemaVersion: 1 };
}

function indexOfNeedle(text, needle) {
  const index = text.indexOf(needle);
  expect(index, `${needle} not found in release notes`).toBeGreaterThanOrEqual(0);
  return index;
}

// These proofs are about the notes a plan-only run prints. The runtime-selection gate (#4271) has
// its own refusal scenario in release-publish-pipeline.test.mjs, so the run here sees the reviewed
// runtime pins carrying the OpenCode this checkout approves.
function releasePublish(args) {
  return spawnSync(process.execPath, ["scripts/release-publish.mjs", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, ...codingRuntimeReleasesEnvForPublishTest() },
  });
}

describe("release-impact release notes", () => {
  it.each(["next", "latest"])("renders an explicitly requested %s", (tag) => {
    const result = renderReleaseImpactNotes(
      catalog([entry({ publicationChannel: tag })]),
      rootManifest(),
      { tag },
    );
    expect(result.notes).toContain("npm dist-tag: `" + tag + "`");
    expect(result.ok).toBe(true);
  });

  it("renders the initial publication channel and rejects an opposite override", () => {
    const fixture = catalog([entry({ publicationChannel: "next" })]);
    expect(renderReleaseImpactNotes(fixture, rootManifest()).notes).toContain(
      "npm dist-tag: `next`",
    );
    expect(renderReleaseImpactNotes(fixture, rootManifest(), { tag: "latest" }).ok).toBe(false);
  });

  it("renders reviewed impact metadata as ordered human-readable notes", () => {
    const critical = entry({
      id: "critical-security-fix",
      releaseNoteBullets: ["Protects release approval checks from forged review metadata (#1703)."],
      releaseNoteCategory: "critical-security",
      releaseNotePriority: "critical",
      breakingException: {
        carryForwardPath: "docs/release/release-impact-runbook.md",
        rationale: "Security-sensitive publish metadata must be prominent.",
        verifiedCarryForward: true,
        warningText: "Release approval metadata is stricter.",
      },
    });
    const state = entry({
      affectedStateStores: ["local-knowledge"],
      id: "state-reindex",
      releaseNoteBullets: ["Rebuilds Local Knowledge indexes after update PR #1704."],
      releaseNoteCategory: "state-or-compatibility-changes",
      releaseNotePriority: "high",
      remediation: "local-knowledge-reindex-required",
      stateImpact: [
        {
          description: "Local Knowledge indexes need to be rebuilt.",
          remediation: "local-knowledge-reindex-required",
          store: "local-knowledge",
          userActionRequired: true,
        },
      ],
      userActionRequired: true,
      userVisibleChange: "compatibility",
    });
    const polish = entry({
      id: "ui-polish",
      releaseNoteBullets: ["Polishes the Updates window copy."],
      releaseNoteCategory: "ui-polish",
      releaseNotePriority: "low",
    });

    const result = renderReleaseImpactNotes(catalog([polish, state, critical]), rootManifest());

    expect(result.ok).toBe(true);
    const criticalIndex = indexOfNeedle(result.notes, "### Critical · Critical Security");
    const stateIndex = indexOfNeedle(result.notes, "### High · State and Compatibility");
    const polishIndex = indexOfNeedle(result.notes, "### Low · UI Polish");
    expect(criticalIndex).toBeLessThan(stateIndex);
    expect(stateIndex).toBeLessThan(polishIndex);
    expect(result.notes).toContain(
      "- Protects release approval checks from forged review metadata.",
    );
    expect(result.notes).toContain("- Rebuilds Local Knowledge indexes after update.");
    const userFacingNotes = result.notes.split("<details>")[0];
    expect(userFacingNotes).not.toContain("(#1703)");
    expect(userFacingNotes).not.toContain("PR #1704");
    expect(result.notes).toContain("traceability catalog:critical-security-fix");
    expect(result.notes).toContain("source:#1703");
    expect(result.notes).toContain("source:PR #1704");
  });

  it("deduplicates sanitized bullets and hides internal-only entries from default notes", () => {
    const first = entry({
      id: "dedupe-first",
      releaseNoteBullets: ["Improves release-note publishing (#1703)."],
      releaseNoteCategory: "improvements",
    });
    const second = entry({
      id: "dedupe-second",
      releaseNoteBullets: ["Improves release-note publishing (#1704)."],
      releaseNoteCategory: "improvements",
    });
    const internal = entry({
      defaultPatchNotes: false,
      id: "internal-build-refactor",
      internalOnly: true,
      observableImpact: false,
      releaseNoteBullets: ["Internal build graph refactor."],
      releaseNoteCategory: "internal-only",
      releaseNotePriority: "internal",
      userVisibleChange: "none",
    });

    const result = renderReleaseImpactNotes(catalog([first, second, internal]), rootManifest());

    expect(result.ok).toBe(true);
    expect(result.notes.match(/Improves release-note publishing\./gu)).toHaveLength(1);
    expect(result.notes).not.toContain("- Internal build graph refactor.");
    expect(result.notes).not.toContain("internal-build-refactor");
  });

  it("extracts URL, issue, PR, and bare-number trace references in source order", () => {
    const result = renderReleaseImpactNotes(
      catalog([
        entry({
          id: "trace-reference-forms",
          releaseNoteBullets: [
            "Improves tracing https://github.com/oscharko-dev/Keiko/issues/1701, issue #1702, pull request #1703, and #1704.",
          ],
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(true);
    const sources = [
      "source:https://github.com/oscharko-dev/Keiko/issues/1701",
      "source:issue #1702",
      "source:pull request #1703",
      "source:#1704",
    ];
    const sourceIndexes = sources.map((source) => indexOfNeedle(result.notes, source));
    expect(sourceIndexes).toEqual([...sourceIndexes].sort((left, right) => left - right));
  });

  it("renders observable internal-only entries when default patch notes explicitly include them", () => {
    const result = renderReleaseImpactNotes(
      catalog([
        entry({
          id: "observable-internal-release-gate",
          internalOnly: true,
          observableImpact: true,
          releaseNoteBullets: ["Improves release publish reliability for maintainers."],
          releaseNoteCategory: "internal-only",
          releaseNotePriority: "internal",
          userVisibleChange: "observable",
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(true);
    expect(result.notes).toContain("### Internal · Internal Only");
    expect(result.notes).toContain("- Improves release publish reliability for maintainers.");
    expect(result.notes).toContain("observable-internal-release-gate");
  });

  it("fails closed when metadata does not match the package version", () => {
    const result = renderReleaseImpactNotes(
      catalog([entry({ packageVersion: "0.2.10", releaseTag: "v0.2.10" })]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("@oscharko-dev/keiko@0.2.11 has no latest");
  });

  it("fails closed when public release notes contain local paths or secret-like values", () => {
    const pathResult = renderReleaseImpactNotes(
      catalog([
        entry({
          id: "path-leak",
          releaseNoteBullets: ["Avoids reading from /Users/alice/private/project."],
        }),
      ]),
      rootManifest(),
    );
    const secretResult = renderReleaseImpactNotes(
      catalog([
        entry({
          id: "secret-leak",
          releaseNoteBullets: ["Rotates sk-live-123456789 before release."],
        }),
      ]),
      rootManifest(),
    );

    expect(pathResult.ok).toBe(false);
    expect(pathResult.failures.join("\n")).toContain("absolute local filesystem path");
    expect(secretResult.ok).toBe(false);
    expect(secretResult.failures.join("\n")).toContain("secret-like token");
  });

  it.each([
    ["OpenAI-style", ["sk", "-live_", "123456789"].join("")],
    ["GitHub classic", ["ghp", "_AbCdEfGhIjKlMnOp"].join("")],
    ["GitHub fine-grained", ["github", "_pat_", "AbCdEfGhIj_KlMn"].join("")],
    ["npm", ["npm", "_AbCdEfGhIjKlMnOp"].join("")],
    ["Slack", ["xoxb", "-AbCdEfGhIjKlMnOp"].join("")],
    ["AWS", ["AKIA", "1234567890ABCDEF"].join("")],
  ])("fails closed for the %s secret-token family", (_family, secret) => {
    const result = renderReleaseImpactNotes(
      catalog([
        entry({
          id: "secret-family-leak",
          releaseNoteBullets: [`Rotates ${secret} before release.`],
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("secret-like token");
  });

  it("sanitizes a large non-matching whitespace run in a bullet without superlinear backtracking", () => {
    // Regression for SonarCloud S8786: the sanitizer's whitespace quantifiers around "(#123)"
    // and trailing punctuation used to be unbounded (\s*/\s+), which forces O(n^2) backtracking
    // when a long whitespace run never resolves into a match. A 20k-character non-matching run
    // took ~400ms under the old unbounded pattern; the bounded pattern must stay well under that.
    const adversarialBullet = `Handles pathological spacing${" ".repeat(20_000)}!`;
    const start = Date.now();
    const result = renderReleaseImpactNotes(
      catalog([
        entry({
          id: "adversarial-whitespace-bullet",
          releaseNoteBullets: [adversarialBullet],
        }),
      ]),
      rootManifest(),
    );
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(300);
    expect(result.ok).toBe(true);
    expect(result.notes).toContain("Handles pathological spacing!");
  });

  it("fully removes a whitespace run longer than the bound before mid-string punctuation", () => {
    // Regression for a verifier-confirmed defect in the S8786 fix above: bounding the
    // punctuation-adjacent quantifier directly to `\s{1,64}` could only reach the last 64
    // characters of a longer whitespace run, leaving a residual single space before the
    // punctuation once the later `\s{2,}` collapse ran (e.g. gap=200 before a semicolon
    // produced "Alpha ; Beta" instead of "Alpha; Beta"). This must fully collapse regardless
    // of run length, the same way it already does for terminal punctuation at string end.
    const semicolonBullet = `Handles wide gaps before punctuation${" ".repeat(200)}; keep going!`;
    const commaBullet = `Handles wide gaps before a comma${" ".repeat(100)}, keep going!`;

    const result = renderReleaseImpactNotes(
      catalog([
        entry({
          id: "adversarial-mid-string-whitespace-semicolon",
          releaseNoteBullets: [semicolonBullet],
        }),
        entry({
          id: "adversarial-mid-string-whitespace-comma",
          releaseNoteBullets: [commaBullet],
        }),
      ]),
      rootManifest(),
    );

    expect(result.ok).toBe(true);
    expect(result.notes).toContain("Handles wide gaps before punctuation; keep going!");
    expect(result.notes).toContain("Handles wide gaps before a comma, keep going!");
    expect(result.notes).not.toContain(" ;");
    expect(result.notes).not.toContain(" ,");
  });

  it("prints the changelog entry during plan-only release proof without publishing", () => {
    // Version-agnostic repo-state proof: the plan-only run prints CHANGELOG.md's entry of the
    // CURRENT package version, whatever that version is (#4871).
    const result = releasePublish(["--plan-only", "--tag", currentChannel()]);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, result.stderr).toBe(0);
    expect(output).toContain(currentChangelogNotes());
    expect(output).toContain("release-publish: PLAN-ONLY complete.");
  }, 60_000);

  it("proves the latest dist-tag path during plan-only proof", () => {
    const version = currentRepoVersion();
    const result = releasePublish(["--plan-only", "--tag", "latest"]);
    if (currentChannel() === "next") {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("publication channel next");
      return;
    }
    const output = `${result.stdout}\n${result.stderr}`;

    if (version.includes("-")) {
      // Prerelease repo state: the latest dist-tag must be rejected, never planned.
      expect(result.status).not.toBe(0);
      expect(output).toContain(
        "prerelease versions must not be published with the latest dist-tag.",
      );
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    expect(output).toContain(currentChangelogNotes());
    expect(output).toContain("release-publish: PLAN-ONLY complete.");
  }, 60_000);
});
