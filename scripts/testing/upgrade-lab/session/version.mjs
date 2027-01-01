// The exact product version the lab accepts (SemVer 2.0.0 without build metadata): a numeric part
// has no leading zero and no identifier is empty. Input parsing and adapter selection share it.
const NUMBER = String.raw`(?:0|[1-9]\d*)`;
const IDENTIFIER = String.raw`(?:${NUMBER}|\d*[A-Za-z-][0-9A-Za-z-]*)`;

/** Captures major, minor, patch and the prerelease identifiers. */
export const EXACT_VERSION = new RegExp(
  String.raw`^(${NUMBER})\.(${NUMBER})\.(${NUMBER})(?:-(${IDENTIFIER}(?:\.${IDENTIFIER})*))?$`,
  "u",
);
