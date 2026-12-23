/**
 * Access-token shapes an issuer marks with its own prefix, in the one list every credential check
 * reads: the redactor, the credential detector, the Activity Log label policy and the body-free
 * evidence guards. A new prefix belongs here, never in a single consumer.
 *
 * Formats: GitHub fine-grained tokens are `github_pat_`, 22 letters or digits, `_` and 59 more;
 * npm access tokens are `npm_` and 36 letters or digits; GitLab personal, project and group access
 * tokens are `glpat-` and at least 20 characters of the URL-safe base64 alphabet, in the routable
 * format followed by `.<version>.<length and checksum>` or `.<length and checksum>`.
 *
 * Two deliberate choices. A shape starts at its prefix without a word boundary, because a token is
 * often glued to the character before it (an escaped `\n` in JSON, `key_…`). And a cut token still
 * counts from 20 characters on when its first 20 look generated, with a digit and a capital (GitLab:
 * either). Tool and file names reach the same checks, and most ordinary names, such as
 * `npm_getPackageVulnerabilities` or `glpat-token-rotation-runbook`, lack that sign. A GitHub or npm
 * body of full length needs none.
 *
 * Every pattern is one literal prefix, flat character classes and bounded look-aheads, so matching
 * stays linear.
 */
const GENERATED_START = "(?=[a-z0-9]{0,19}[A-Z])(?=[A-Za-z]{0,19}[0-9])";
const ISSUER_TOKEN_SOURCES: readonly string[] = [
  String.raw`github_pat_(?:(?=\w{82})|${GENERATED_START})[A-Za-z0-9]{20,}\w*`,
  `npm_(?:[A-Za-z0-9]{36,}|${GENERATED_START}[A-Za-z0-9]{20,})`,
  // The routable format has at least 27 characters before its suffix.
  String.raw`glpat-(?=[a-z_-]{0,19}[A-Z0-9])(?:[\w-]{27,}(?:\.[0-9a-z]{2})?\.[0-9a-z]{9}(?![0-9A-Za-z])|[\w-]{20,})`,
];

const ISSUER_TOKEN = new RegExp(ISSUER_TOKEN_SOURCES.join("|"), "u");
const ISSUER_TOKENS = new RegExp(ISSUER_TOKEN.source, "gu");

/** True when `value` contains an issuer-prefixed access token anywhere. */
export function containsIssuerToken(value: string): boolean {
  return ISSUER_TOKEN.test(value);
}

/** Replaces every issuer-prefixed access token in `value`; the rest stays as it is. */
export function replaceIssuerTokens(value: string, replacement: string): string {
  return value.replace(ISSUER_TOKENS, () => replacement);
}
