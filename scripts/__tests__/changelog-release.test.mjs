// The GitHub release carries the CHANGELOG.md section of its version, and from 1.10.0 on that entry
// uses the six headings of docs/release/release-policy.md in their order (#4871).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { checkProperty } from "../../tests/support/property-testing.ts";
import { validateGitHubRelease } from "../../packages/keiko-server/src/update-preflight-registry.ts";
import { validateReleaseImpactRoot } from "../check-release-impact.mjs";
import {
  changelogReleaseText,
  changelogRuleFailures,
  changelogSection,
  publishedReleaseBodyFailure,
} from "../lib/changelog-release.mjs";
import { publicContentFailures } from "../lib/public-content.mjs";

const root = resolve(import.meta.dirname, "..", "..");

const CHANGELOG = [
  "# Changelog",
  "",
  "## 1.10.1",
  "",
  "### Fixed",
  "",
  "- Chat: a fix. #1",
  "",
  "## 1.10.0",
  "",
  "### Security",
  "",
  "- A security gap is closed. Update.",
  "",
  "### New",
  "",
  "- Chat: a function. #2",
  "",
  "## 1.9.1",
  "",
  "### Added",
  "",
  "- Written before the rule.",
  "",
].join("\n");

const entry = (...lines) => ["# Changelog", "", "## 1.10.0", "", ...lines, ""].join("\n");

describe("changelogSection", () => {
  it("answers the entry without its version heading, byte for byte", () => {
    expect(changelogSection(CHANGELOG, "1.10.0")).toBe(
      "### Security\n\n- A security gap is closed. Update.\n\n### New\n\n- Chat: a function. #2",
    );
  });

  it("answers the last entry and reads Windows line ends", () => {
    expect(changelogSection(CHANGELOG.replaceAll("\n", "\r\n"), "1.9.1")).toBe(
      "### Added\n\n- Written before the rule.",
    );
  });

  it.each(["1.10", "1.1.0", "2.0.0"])("answers nothing for %s, which has no entry", (version) => {
    expect(changelogSection(CHANGELOG, version)).toBeUndefined();
  });

  it("answers nothing for an empty entry", () => {
    expect(changelogSection(entry(), "1.10.0")).toBeUndefined();
  });
});

describe("changelogRuleFailures", () => {
  it("accepts the headings in order and leaves entries before 1.10.0 alone", () => {
    expect(changelogRuleFailures(CHANGELOG)).toEqual([]);
  });

  it.each([
    ["another heading", ["### Added", "", "- a"], "unrecognized section heading"],
    ["another order", ["### Fixed", "", "- a", "", "### New", "", "- b"], "New"],
    ["a heading twice", ["### Fixed", "", "- a", "", "### Fixed", "", "- b"], "Fixed"],
    ["a heading without a line", ["### New", "", "### Fixed", "", "- a"], "New"],
    ["a line outside every heading", ["- a", "", "### Fixed", "", "- b"], "heading"],
    ["no heading", ["Text only."], "heading"],
  ])("refuses %s", (_name, lines, word) => {
    const failures = changelogRuleFailures(entry(...lines));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("1.10.0");
    expect(failures[0]).toContain(word);
  });

  it("accepts all six headings in the order of the release policy", () => {
    const names = ["Before you update", "Security", "New", "Improved", "Fixed", "Known limits"];
    const text = entry(...names.flatMap((name) => [`### ${name}`, "", "* a", ""]));
    expect(changelogRuleFailures(text)).toEqual([]);
  });

  it.each(["## Known limits", "## Security", "## 1.10", "## Unreleased"])(
    "refuses %s, which would end the entry and drop the rest from the release",
    (line) => {
      const text = entry("### Fixed", "", "- a", "", line, "", "- b");
      expect(changelogRuleFailures(text).join("\n")).toContain('"## x.y.z"');
    },
  );

  it.each([
    ["a sentence before the first heading", ["About this release.", "", "### Fixed", "", "- a"]],
    ["an empty list line", ["### Fixed", "", "- "]],
    ["a thematic break", ["### Fixed", "", "- a", "", "- - -"]],
    ["a thematic break of stars", ["### Fixed", "", "- a", "", "* * *"]],
  ])("refuses %s", (_name, lines) => {
    expect(changelogRuleFailures(entry(...lines))).toHaveLength(1);
  });

  it.each([
    ["a Windows path", "- Files under C:\\Users\\a are read."],
    ["a share", "- Files under \\\\server\\share are read."],
    ["a private folder", "- Files under /private/var/x are read."],
    ["a key", `- ${["-----BEGIN", "PRIVATE KEY-----"].join(" ")}`],
  ])("refuses %s as unpublishable", (_name, line) => {
    expect(changelogRuleFailures(entry("### Fixed", "", line)).join("\n")).toContain(
      "release notes contain",
    );
  });

  it("judges later versions by number, not by their spelling", () => {
    const later = entry("### Added", "", "- a").replace("1.10.0", "2.0.0");
    expect(changelogRuleFailures(later)).toHaveLength(1);
    expect(changelogRuleFailures(later.replace("2.0.0", "1.9.9"))).toEqual([]);
  });

  it.each(["1.10.0 (2027-01-04)", "v1.10.0"])("refuses the title %s", (title) => {
    const text = entry("### Fixed", "", "- a").replace("## 1.10.0", `## ${title}`);
    expect(changelogRuleFailures(text).join("\n")).toContain('"## x.y.z"');
  });

  it.each(["[1.10.0]", "Release 1.10.0", "Version 1.10.0 (final)", "1.10.0-alpha.1"])(
    "refuses the title %s, which would leave its entry unjudged",
    (title) => {
      const text = entry("### Added", "", "- a").replace("## 1.10.0", `## ${title}`);
      expect(changelogRuleFailures(text).join("\n")).toContain('"## x.y.z"');
    },
  );

  it.each(["1.10.0-beta.1", "1.11.0-rc.2"])("accepts and judges the prerelease %s", (version) => {
    const good = entry("### Fixed", "", "- a").replace("## 1.10.0", `## ${version}`);
    expect(changelogRuleFailures(good)).toEqual([]);
    expect(changelogSection(good, version)).toBe("### Fixed\n\n- a");
    expect(changelogRuleFailures(good.replace("### Fixed", "### Added"))).toHaveLength(1);
  });

  it.each([
    ["a wrapped list line", ["### Fixed", "", "- Chat: a fix that goes on", "  in a second line."]],
    ["a wrapped line without indent", ["### Fixed", "", "- Chat: a fix that goes", "on here."]],
    ["a paragraph", ["### Fixed", "", "- a", "", "More about it."]],
  ])("refuses %s, which the Update window would drop", (_name, lines) => {
    const failures = changelogRuleFailures(entry(...lines));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("Fixed");
    expect(failures[0]).toContain("one line");
  });

  it.each([
    ["a local path", "- Chat: files under /home/someone/project are read."],
    ["a token", `- Set ${["ghp", "abcdefgh12345678"].join("_")} first.`],
  ])("refuses %s before the release is tagged", (_name, line) => {
    expect(changelogRuleFailures(entry("### Fixed", "", line)).join("\n")).toContain(
      "release notes contain",
    );
  });

  it("refuses a second entry of one version", () => {
    const text = `${entry("### Fixed", "", "- a")}\n## 1.10.0\n\n### Fixed\n\n- b\n`;
    expect(changelogRuleFailures(text)).toEqual([
      "CHANGELOG.md: the entry of 1.10.0 appears twice.",
    ]);
  });

  it("refuses an empty entry for having no heading", () => {
    expect(changelogRuleFailures(entry())).toEqual([
      "CHANGELOG.md: the entry of 1.10.0 has no heading.",
    ]);
  });

  it.each([
    ["DEL", "\u007f", 1],
    ["U+001F", "\u001f", 1],
    ["a tab", "\t", 0],
  ])("judges %s in a line", (_name, character, count) => {
    const failures = changelogRuleFailures(entry("### Fixed", "", `- a${character}b`));
    expect(failures).toHaveLength(count);
    expect(failures.join()).toContain(count === 0 ? "" : "unsupported control character");
  });

  it("keeps the path failure of a line that also has a control character", () => {
    const text = entry("### Fixed", "", "- /home/a/b \u0000");
    expect(changelogRuleFailures(text).join("\n")).toContain("local filesystem path");
  });

  it("accepts the checked-in changelog", () => {
    expect(changelogRuleFailures(readFileSync(join(root, "CHANGELOG.md"), "utf8"))).toEqual([]);
  });
});

describe("the Update window", () => {
  it("does not cut a long line of an accepted entry", () => {
    const lines = [
      "- Chat: a long sentence about one change that is written on a single line, however long. #1",
      "- General: a second change. #2",
    ];
    const text = entry("### Fixed", "", ...lines);
    expect(changelogRuleFailures(text)).toEqual([]);
    const release = validateGitHubRelease(
      { tag_name: "v1.10.0", body: changelogSection(text, "1.10.0") },
      "1.10.0",
    );
    expect(release?.notes).toEqual(lines.map((line) => line.slice(2)));
  });
});

describe("the lines the check accepts", () => {
  const pieces = ["a", "- ", "* ", "  ", "-", "#1", ".", "`", "_", " x", "(", ")"];
  const line = (random) =>
    Array.from({ length: random.integer(0, 6) }, () => random.pick(pieces)).join("");

  it("are each shown by the Update window as one note", async () => {
    await checkProperty({
      name: "an accepted entry reaches the Update window line by line",
      generate: (random) => Array.from({ length: random.integer(1, 4) }, () => line(random)),
      property: (lines) => {
        const text = entry("### Fixed", "", ...lines);
        if (changelogRuleFailures(text).length > 0) return;
        const release = validateGitHubRelease(
          { tag_name: "v1.10.0", body: changelogSection(text, "1.10.0") },
          "1.10.0",
        );
        const written = lines.filter((one) => one.trim() !== "");
        const expected = written.map((one) => one.trim().slice(2).trim().replace(/\s+/gu, " "));
        expect(release?.notes).toEqual([...new Set(expected)]);
      },
      runs: 2000,
    });
  });
});

describe("changelogReleaseText", () => {
  const inFolder = (run) => {
    const folder = mkdtempSync(join(tmpdir(), "keiko-changelog-"));
    try {
      writeFileSync(join(folder, "CHANGELOG.md"), entry("### Fixed", "", "- of the checkout"));
      writeFileSync(join(folder, "other.md"), entry("### Fixed", "", "- of the variable"));
      vi.stubEnv("KEIKO_CHANGELOG_PATH", join(folder, "other.md"));
      return run(folder);
    } finally {
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true, force: true });
    }
  };

  it("answers that there is no entry when there is no changelog", () => {
    const result = inFolder((folder) => changelogReleaseText(join(folder, "none"), "1.10.0"));
    expect(result).toMatchObject({ ok: false });
    expect(result.failure).toContain("has no entry for 1.10.0");
  });

  it("reads only the canonical changelog despite an environment override", () => {
    const result = inFolder((folder) => changelogReleaseText(folder, "1.10.0"));
    expect(result.section).toContain("of the checkout");
  });
});

describe("check:release-impact", () => {
  it.each([
    ["has no entry for the version of package.json", "# Changelog\n"],
    ["names a local path in that entry", "## VERSION\n\n### Fixed\n\n- /home/a/b\n"],
  ])("fails on a changelog that %s, before the tag", (_name, text) => {
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const copy = mkdtempSync(join(tmpdir(), "keiko-changelog-"));
    try {
      for (const name of ["package.json", "release-impact.catalog.json"]) {
        writeFileSync(join(copy, name), readFileSync(join(root, name)));
      }
      writeFileSync(join(copy, "CHANGELOG.md"), text.replace("VERSION", version));
      const result = validateReleaseImpactRoot(copy);
      expect(result.ok).toBe(false);
      expect(result.failures.join("\n")).toContain("CHANGELOG.md");
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it("fails on a changelog entry with another heading", () => {
    const copy = mkdtempSync(join(tmpdir(), "keiko-changelog-"));
    try {
      for (const name of ["package.json", "release-impact.catalog.json"]) {
        writeFileSync(join(copy, name), readFileSync(join(root, name)));
      }
      writeFileSync(join(copy, "CHANGELOG.md"), entry("### Added", "", "- a"));
      const result = validateReleaseImpactRoot(copy);
      expect(result.ok).toBe(false);
      expect(result.failures.join("\n")).toContain("CHANGELOG.md: the entry of 1.10.0");
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

describe("check-release-impact as a process", () => {
  it("exits with 1 when it refuses", () => {
    const copy = mkdtempSync(join(tmpdir(), "keiko-impact-cli-"));
    try {
      // The script judges the folder above its own, which here holds no manifest and no catalog.
      cpSync(join(root, "scripts"), join(copy, "scripts"), {
        recursive: true,
        filter: (source) => !source.endsWith("__tests__"),
      });
      // The scripts import a few modules from the packages; a junction also works on Windows.
      symlinkSync(join(root, "packages"), join(copy, "packages"), "junction");
      const script = join(copy, "scripts", "check-release-impact.mjs");
      const run = spawnSync(process.execPath, [script], { encoding: "utf8" });
      expect(run.stderr).toContain("release-impact: FAIL");
      expect(run.status).toBe(1);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

describe("the published release body", () => {
  it("is the entry, also with the line ends an edit on GitHub stores", () => {
    expect(publishedReleaseBodyFailure("v1.0.0", "a\r\nb", "a\nb")).toBeUndefined();
    expect(publishedReleaseBodyFailure("v1.0.0", "a\nb", "a\nb")).toBeUndefined();
  });

  it("is refused otherwise, with the command that repairs it", () => {
    for (const body of ["other", undefined])
      expect(publishedReleaseBodyFailure("v1.0.0", body, "a")).toContain(
        "gh release edit v1.0.0 --notes-file",
      );
  });
});

describe("content that never belongs in a public text", () => {
  // Built at run time so that no scanner reads a test value as a real one.
  const tail = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  it.each([
    "see /Users/someone/notes",
    "see /home/someone",
    "see /private/var",
    "see /var/folders/ab",
    "see /root/.npmrc",
    "see /Volumes/disk",
    "see C:\\temp\\x",
    "see C:\\\\temp",
    "see d:/temp",
    "see C://work/x",
    "see \\\\server\\share",
    "see file:///tmp/x",
    ...["gho_", "ghp_", "ghu_", "ghs_", "ghr_", "glpat-"].map((prefix) => prefix + tail),
    "AKIA" + "ABCDEFGHIJKLMNOP",
    "ASIA" + "ABCDEFGHIJKLMNOP",
    "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----",
  ])("refuses %s", (text) => {
    expect(publicContentFailures(text)).not.toEqual([]);
  });

  it("names private key material as such", () => {
    expect(publicContentFailures("-----BEGIN " + "PRIVATE KEY-----")).toEqual([
      "release-impact: release notes contain private key material.",
    ]);
  });

  it("keeps ordinary release text", () => {
    expect(
      publicContentFailures("Chat: read/write and/or export; see https://example.org/docs."),
    ).toEqual([]);
  });
});
