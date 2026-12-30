import { changelogSection } from "../../lib/changelog-release.mjs";
import { compareStableVersions, parseStableVersion } from "../../lib/stable-version.mjs";

function instructions(line) {
  return (
    /^[-*] /u.test(line) &&
    /\bstop Keiko\b/iu.test(line) &&
    /\bcopy your (?:data folder|data directory) before\b/iu.test(line) &&
    /\b(?:database|databases)\b/iu.test(line) &&
    /\b(?:cannot|can't|can’t|won't|won’t|no longer) open\b/iu.test(line) &&
    /\brestore (?:the |your )?copy\b/iu.test(line)
  );
}

// Development still carries the released package version until the release cut.
export function hasRollbackNotice(text, version, latest) {
  const title = /^## (\S+)\s*$/mu.exec(text)?.[1];
  const next = parseStableVersion(title);
  const baseline = parseStableVersion(latest);
  if (!next || !baseline || compareStableVersions(next, baseline) <= 0) return false;
  if (version !== latest && title !== version) return false;
  const entry = changelogSection(text, title) ?? "";
  const section = entry.split(/^### /mu).find((block) => block.startsWith("Before you update\n"));
  return section?.split("\n").some(instructions) ?? false;
}
