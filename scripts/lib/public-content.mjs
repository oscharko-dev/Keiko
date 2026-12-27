// What a text published with a release must never carry: local paths and credentials. One rule for
// the catalog's notes and the CHANGELOG.md entry (docs/release/release-policy.md).
const unsafePublicContentPatterns = [
  {
    label: "absolute local filesystem path",
    patterns: [
      // Anything but a word, dot or hyphen may precede a path: "path=/home/x", "</Users/x>".
      // A web address such as https://host/home/x has a word before the slash.
      /(?<![\w.-])(?:\/(?:Users|home|private|var\/folders|root|Volumes)\/|[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+\\)/u,
      /\bfile:\/\//iu,
    ],
  },
  {
    label: "secret-like token",
    patterns: [
      /\bsk-[\w-]{8,}\b/u,
      /\bgh[opusr]_\w{12,}\b/u,
      /\bglpat-[\w-]{12,}\b/u,
      /\bgithub_pat_\w{12,}\b/u,
      /\bnpm_\w{12,}\b/u,
      /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u,
      /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
    ],
  },
  {
    label: "private key material",
    patterns: [/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/u],
  },
];

// Release changelogs may link to public resources. Search evidence needs no location at all.
const locationPatterns = [
  {
    label: "absolute local filesystem path",
    patterns: [/(?:^|[\s(["'`])(?:~?\/[^/\s]|[A-Za-z]:[\\/]|[\w.-]+[\\/][\w.-])/u],
  },
  {
    label: "network location",
    patterns: [
      /\b[a-z][a-z0-9+.-]*:\/\//iu,
      /\b(?:localhost|[\da-z-]{1,63}\.[a-z][a-z0-9-]{1,62})\b/iu,
      /\b(?:\d{1,3}\.){3}\d{1,3}\b/u,
      /(?:[\da-f]{1,4}:){3}[\da-f:]|::[\da-f]/iu,
    ],
  },
];

export function publicContentFailures(notes, { forbidNetworkLocations = false } = {}) {
  const policies = forbidNetworkLocations
    ? [...unsafePublicContentPatterns, ...locationPatterns]
    : unsafePublicContentPatterns;
  return policies
    .filter(({ patterns }) => patterns.some((pattern) => pattern.test(notes)))
    .map(({ label }) => `release-impact: release notes contain ${label}.`);
}
