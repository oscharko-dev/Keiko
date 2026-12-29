import { parseStableVersion } from "./stable-version.mjs";

// The catalog's distTag identifies the updater contract. Already installed
// clients reject any stable row unless it says latest, even after promotion.
export function primaryPublicationEntry(entry) {
  return entry.correctionOf === undefined && entry.supersedes === undefined;
}

function canonicalStable(version) {
  const parsed = parseStableVersion(version);
  return parsed?.every(Number.isSafeInteger) && parsed.join(".") === version;
}

export function publicationChannel(entries, manifest, requested) {
  const { name, version } = manifest;
  const rows = entries.filter(
    (entry) => entry?.packageName === name && entry?.packageVersion === version,
  );
  const primary = rows.filter(primaryPublicationEntry);
  const channel = primary[0]?.publicationChannel;
  if (primary.length !== 1 || !["latest", "next"].includes(channel) || !canonicalStable(version))
    throw new Error("Expected one explicit stable publication channel for " + version);
  if (rows.some((row) => conflicts(row, version, channel)))
    throw new Error("Conflicting publication metadata for " + version);
  if (requested !== undefined && requested !== channel)
    throw new Error("Requested dist-tag conflicts with publication channel " + channel);
  return channel;
}

export function githubVisibility(channel) {
  if (channel !== "next" && channel !== "latest") throw new Error("Invalid stable channel");
  return { latest: channel === "latest", prerelease: false };
}

function conflicts(row, version, channel) {
  return (
    row.distTag !== "latest" ||
    row.releaseTag !== "v" + version ||
    (!primaryPublicationEntry(row) &&
      row.publicationChannel !== undefined &&
      row.publicationChannel !== channel)
  );
}
