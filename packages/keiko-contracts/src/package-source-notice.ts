// Why a package source (a company repository or registry) refused or could not be reached. One
// closed list for every surface, so no window invents its own message (#4931). The level and glyph
// of each notice follow design-system/messages.html: a setup step is a calm hint, everything that
// waits on a person is a warning, and none of them is an error of Keiko.

export const PACKAGE_SOURCE_CAUSES = [
  "login-missing",
  "login-rejected",
  "access-denied",
  "unreachable",
  "rate-limited",
  "proxy-blocked",
  "proxy-auth-required",

  "certificate-unknown",
  "certificate-invalid",
  "login-unusable",
] as const;

export type PackageSourceCause = (typeof PACKAGE_SOURCE_CAUSES)[number];
