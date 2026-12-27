import { describe, expect, it, vi } from "vitest";
import { changelogRuleFailures } from "../lib/changelog-release.mjs";
import {
  openPortableRelease,
  publishVerifiedPortableRelease,
} from "../lib/portable-release-publication.mjs";
import { releaseBody } from "../release-portable-prerelease.mjs";

const notes = "### Fixed\n\n- One release note.";
const release = {
  head: "a".repeat(40),
  latest: true,
  notes,
  prerelease: false,
  repo: "fixture/keiko",
  tag: "v1.11.0",
  title: "Keiko 1.11.0",
};

function publisherFor(isDraft, body) {
  return {
    assertTagAtHead: vi.fn(),
    evaluationManifestAssetName: "keiko-portable-evaluation-manifest.json",
    fail: (message) => {
      throw new Error(message);
    },
    gh: () => ({
      status: 0,
      stdout: JSON.stringify({ assets: [], body, databaseId: 7, isDraft, name: release.title }),
    }),
    log: vi.fn(),
    refuseEvaluationOwnedRelease: vi.fn(),
    runGh: vi.fn(),
    snapshot: () => ({ assets: [], body, id: 7 }),
    verifyAssets: vi.fn(),
  };
}

describe("stable release body", () => {
  it("writes the changelog body when a resumed draft becomes public", () => {
    const publisher = publisherFor(true, "Stale draft from an earlier attempt.");
    const resumed = openPortableRelease(publisher, release);
    publishVerifiedPortableRelease(publisher, resumed, [], []);
    expect(publisher.runGh).toHaveBeenCalledWith([
      "release",
      "edit",
      release.tag,
      "--repo",
      release.repo,
      "--verify-tag",
      "--draft=false",
      "--notes",
      notes,
      "--latest",
    ]);
  });

  it.each(["Stale notes", undefined])("refuses an already published body of %s", (body) => {
    const publisher = publisherFor(false, body);
    expect(() => openPortableRelease(publisher, release)).toThrow(
      "does not match the CHANGELOG.md entry",
    );
    expect(publisher.runGh).not.toHaveBeenCalled();
  });

  it("uses only the changelog entry in the public evaluation lane", () => {
    const version = "1.11.0";
    const disclosure =
      "- This unsigned evaluation build requires first-launch approval on macOS and may show a SmartScreen warning on Windows.";
    const body = `### Before you update\n\n${disclosure}\n\n${notes}`;
    const changelog = `# Changelog\n\n## ${version}\n\n${body}\n`;
    expect(releaseBody({ version, publicRelease: true, changelog })).toBe(body);
    expect(() =>
      releaseBody({
        version,
        publicRelease: true,
        changelog: `## ${version}\n\n${notes}`,
      }),
    ).toThrow("add this disclosure");
  });

  it("refuses an entry containing a NUL before a publisher can pass it to the host", () => {
    const text = `## 1.11.0\n\n### Fixed\n\n- Item${String.fromCharCode(0)}.\n`;
    expect(changelogRuleFailures(text).join(" ")).toContain("unsupported control character");
    expect(() => releaseBody({ version: "1.11.0", changelog: text })).toThrow(
      "unsupported control character",
    );
  });

  it("refuses invalid headings without printing their content", () => {
    const invalid = "/home/example";
    const failures = changelogRuleFailures(
      `# Changelog\n\n## ${invalid}\n\n## 1.11.0\n\n### ${invalid}\n\n- Item.\n`,
    );
    expect(failures).toHaveLength(3);
    expect(failures.join("\n")).not.toContain(invalid);
  });
});
