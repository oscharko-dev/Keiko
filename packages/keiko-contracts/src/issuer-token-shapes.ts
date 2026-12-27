/**
 * Access-token shapes an issuer marks with its own prefix, in the one list every credential check
 * reads: the redactor, the credential detector, the Activity Log label policy and the body-free
 * evidence guards. A new prefix belongs here, never in a single consumer.
 *
 * Formats: GitHub fine-grained tokens are `github_pat_`, 22 letters or digits, `_` and 59 more;
 * npm access tokens are `npm_` and 36 letters or digits; GitLab personal, project and group access
 * tokens are `glpat-` and at least 20 characters of the URL-safe base64 alphabet, in the routable
 * format followed by `.<version>.<length and checksum>` or `.<length and checksum>`. GitLab's other
 * tokens have their own prefix; a CI job token may carry a JSON Web Token. A GitHub App
 * installation token, the one of a GitHub Actions job included, is `ghs_<app>_<JSON Web Token>`
 * since October 2026. The further rows follow the formats the issuers and the public secret
 * scanners document.
 *
 * Two deliberate choices. A shape starts at its prefix without a word boundary, because a token is
 * often glued to the character before it (an escaped `\n` in JSON, `key_…`). And a cut GitHub, npm or
 * GitLab token still counts from 20 characters on when its first 20 look generated, with a digit and
 * a capital (GitLab: either). Tool and file names reach the same checks, and most ordinary names,
 * such as `npm_getPackageVulnerabilities` or `glpat-` before plain words, lack that sign. A GitHub or
 * npm body of full length needs none.
 *
 * A short prefix, or one that ordinary words end in (`task_live_`), is the exception to the first
 * choice: it counts only where no letter or digit stands before it, because an encoded blob contains
 * a few letters by chance. The end of an escape does not count as one: `\n`, `%3D`, `\u003d`, or a
 * terminal colour.
 *
 * Every pattern is a literal mark, flat character classes and bounded look-arounds, so matching
 * stays linear. Where the mark stands inside the token, as in the Azure and Terraform rows, the run
 * before it is bounded. Trying such a run at every character of ordinary text costs several times as
 * much as all other rows together: those rows are a `BuriedMark` and join the search only for a text
 * that holds such a mark and what follows it.
 */
interface BuriedMark {
  readonly run: string;
  /** The mark and all that follows it: a token of the row cannot be there without it. */
  readonly rest: string;
}
type Row = string | BuriedMark;
const GENERATED_START = "(?=[a-z0-9]{0,19}[A-Z])(?=[A-Za-z]{0,19}[0-9])";
// A capital inside a word, and beside it a capital that no small letter follows or two digits with
// letters between them: generated text nearly always has both signs, hyphenated names seldom the first
// and camel-case names seldom the second.
const MIXED_START = String.raw`(?=[\w-]{0,18}[a-z0-9_][A-Z])(?=[\w-]{0,18}(?:[A-Z][A-Z0-9_-]|[0-9][A-Za-z_-]{1,17}[0-9]))`;
// Generated letters: small ones and two capitals side by side, which a long tool name seldom has.
const LETTERS_START = "(?=[A-Za-z0-9]{0,33}[a-z])(?=[A-Za-z0-9]{0,32}[A-Z][A-Z0-9])";
const JWT_BODY = String.raw`eyJ[\w-]{10,}(?:\.[\w-]+){0,2}`;
const ESCAPE_END = String.raw`\\[nrtbf]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}|%(?:25)?[0-9A-Fa-f]{2}|\[[0-9;]{0,15}m`;
const APART_ROWS: readonly Row[] = [
  // AWS key ids, Google, Databricks, Azure
  "A(?:KI|SI|BI|CC)A[A-Z2-7]{16}(?![A-Z0-9])",
  String.raw`AIza[\w-]{35,}`,
  String.raw`ya29\.(?:[a-z]\.)?[\w-]{30,}`,
  String.raw`AQ\.A[\w-]{40,}`,
  "dapi[a-f0-9]{32,}(?:-[0-9])?",
  "dose[a-f0-9]{32,}(?:-[0-9])?",
  { run: "[A-Za-z0-9]{76}", rest: "AZDO[A-Za-z0-9]{4}(?![A-Za-z0-9])" },
  { run: "[A-Za-z0-9+/]{76}", rest: String.raw`(?:\+ASt|ACDb)[A-Za-z0-9+/]{6}==` },
  // Atlassian, JFrog, HashiCorp, Hugging Face, Replicate, xAI
  "ATBB[A-Za-z0-9]{32,}",
  "BBDC-[A-Za-z0-9+/@_-]{40,}",
  "AKCp[A-Za-z0-9]{60,}",
  "cmVmdGtu[A-Za-z0-9]{40,}",
  String.raw`hv[brs]\.[\w-]{80,}`,
  // The short form; the look-behind keeps the packages `com.hvs.…` out.
  String.raw`hvs\.(?<![A-Za-z0-9]\.hvs\.)(?=[\w-]{0,23}[A-Z])(?=[\w-]{0,23}[0-9])[\w-]{24,}`,
  `hf_${LETTERS_START}[A-Za-z0-9]{34,}`,
  "r8_[A-Za-z0-9]{37,}",
  "xai-[A-Za-z0-9_]{70,}",
  // Stripe, SendGrid, Grafana Cloud, Notion, Doppler, Pulumi, NuGet
  "sk_(?:org_)?(?:live|test)_[A-Za-z0-9]{24,}",
  "rk_(?:org_)?(?:live|test)_[A-Za-z0-9]{24,}",
  String.raw`SG\.[\w-]{22}\.[\w-]{43,}`,
  "glc_[A-Za-z0-9+/]{40,}={0,2}",
  "ntn_[A-Za-z0-9]{40,}",
  String.raw`dp\.(?:pt|st|ct|sa|scim|audit)\.(?:[a-z][a-z0-9_-]{0,34}\.)?[A-Za-z0-9]{40,}`,
  "pul-[a-f0-9]{40,}",
  "oy2[a-z0-9]{43}(?![A-Za-z0-9])",
  // Figma: `configd_…` is an ordinary name.
  String.raw`figd_[\w-]{40,}`,
];
const ANYWHERE_ROWS: readonly Row[] = [
  // GitHub, npm, GitLab
  String.raw`github_pat_(?:(?=\w{82})|${GENERATED_START})[A-Za-z0-9]{20,}\w*`,
  `gh[oprsu]_(?:[0-9]{1,20}_${JWT_BODY}|[A-Za-z0-9]{36,}|${GENERATED_START}[A-Za-z0-9]{20,})`,
  `npm_(?:[A-Za-z0-9]{36,}|${GENERATED_START}[A-Za-z0-9]{20,})`,
  // The routable format has at least 27 characters before its suffix; the bound in the row of
  // GitLab's other prefixes keeps a long run of them linear.
  String.raw`glpat-(?=[a-z_-]{0,19}[A-Z0-9])(?:[\w-]{27,}(?:\.[0-9a-z]{2})?\.[0-9a-z]{9}(?![0-9A-Za-z])|[\w-]{20,})`,
  String.raw`glcbt-(?:\w{1,5}_)?${JWT_BODY}`,
  String.raw`gl(?:dt|rtr?|cbt|jsrt|ptt|ft|imt|wt|oas|soat|ffct|hcat)-(?:[\w-]{27,300}(?:\.[0-9a-z]{2})?\.[0-9a-z]{9}(?![0-9A-Za-z])|${MIXED_START}[\w-]{20,}|(?=[a-z]{0,19}[0-9])[a-z0-9]{20,})`,
  String.raw`glagent-(?=[\w-]{0,48}[a-z0-9_][A-Z])[\w-]{50,}`,
  // AWS, Google, DigitalOcean, Azure
  String.raw`GOCSPX-[\w-]{28,}`,
  "do[oprs]_v1_[a-f0-9]{64,}",
  { run: String.raw`[\w.~]{3}[0-9]`, rest: String.raw`Q~[\w.~-]{30,60}[\w~-]` },
  // Slack, Atlassian, SonarQube, Docker, PyPI, HashiCorp
  String.raw`xox(?:e\.xox)?[a-z]-(?:[0-9]-)?(?:[0-9]{10,}[\w%-]{8,}|${MIXED_START}[\w%-]{20,})`,
  // The session cookie, URL-encoded.
  String.raw`xoxd-[\w%-]{60,}`,
  "xapp-[0-9]-[A-Z0-9]{8,}-[0-9]{8,}-[A-Za-z0-9]{20,}",
  String.raw`xwfp-[0-9]{8,}[\w-]{8,}`,
  String.raw`hooks\.slack\.com/(?:services|workflows|triggers)/[A-Z0-9]{8,}/[A-Za-z0-9]{8,}/[A-Za-z0-9]{16,}(?:/[A-Za-z0-9]+)?`,
  "AT[AC]TT3[A-Za-z0-9_=-]{40,}",
  "sq[abpu]_[a-f0-9]{40,}",
  String.raw`dckr_[op]at_[\w-]{27,}`,
  String.raw`pypi-AgE[\w-]{40,}`,
  { run: "[A-Za-z0-9]{14}", rest: String.raw`\.atlasv1\.[\w-]{60,}` },
  // Model providers
  `api_org_${LETTERS_START}[A-Za-z0-9]{34,}`,
  "gsk_[A-Za-z0-9]{48,}",
  "pplx-[A-Za-z0-9]{48,}",
  String.raw`nvapi-[\w-]{60,}`,
  "lsv2_[a-z]{2}_[a-f0-9]{32}_[a-f0-9]{10}",
  // Other services
  "whsec_[A-Za-z0-9+/]{32,}={0,2}",
  "shp(?:at|ca|pa|ss|ua)_[a-fA-F0-9]{32,}",
  "glsa_[A-Za-z0-9]{32}_[a-f0-9]{8}",
  "lin_api_[A-Za-z0-9]{40,}",
  "PMAK-[a-f0-9]{24}-[a-f0-9]{34,}",
  String.raw`dt0[a-z][0-9]{2}\.[A-Z0-9]{24}\.[A-Z0-9]{64,}`,
  "NRAK-[A-Z0-9]{27,}",
  "AGE-SECRET-KEY-1[A-Z0-9]{58,}",
  String.raw`ops_eyJ[\w+/=-]{40,}`,
  String.raw`sntrys_eyJ[\w+/=-]{40,}`,
  "sntryu_[a-f0-9]{64,}",
  "rubygems_[a-f0-9]{48,}",
  String.raw`HRKU-[\w-]{58,}`,
];

function isBuried(row: Row): row is BuriedMark {
  return typeof row === "object";
}

// The rows keep their order: it decides which one names the end of a token that two of them match.
function tokensOf(anywhere: readonly Row[], apart: readonly Row[], start = ""): RegExp {
  const either = (rows: readonly Row[]): string =>
    rows.map((row) => (isBuried(row) ? row.run + row.rest : row)).join("|");
  const boundary = `(?:(?<![A-Za-z0-9])|(?<=${ESCAPE_END}))`;
  return new RegExp(`${start}(?:${either(anywhere)}|${boundary}(?:${either(apart)}))`, "gu");
}

const ROWS = [...ANYWHERE_ROWS, ...APART_ROWS];
const EVERY_TOKEN = tokensOf(ANYWHERE_ROWS, APART_ROWS);
// The letters each row begins with. A search for plain letters is quick, and they stand in front of
// all rows. A row that begins otherwise adds an empty alternative: slower, never a missed token.
const FIRST_LETTERS = ROWS.flatMap((row) =>
  isBuried(row) ? [] : (/^[\w-]+(?![\w?*+{-])/u.exec(row)?.[0] ?? ""),
).join("|");
const LEADING_MARK_TOKEN = tokensOf(
  ANYWHERE_ROWS.filter((row) => !isBuried(row)),
  APART_ROWS.filter((row) => !isBuried(row)),
  `(?=${FIRST_LETTERS})`,
);
const BURIED_MARK = new RegExp(
  ROWS.flatMap((row) => (isBuried(row) ? row.rest : [])).join("|"),
  "u",
);

function tokensIn(value: string): RegExp {
  return BURIED_MARK.test(value) ? EVERY_TOKEN : LEADING_MARK_TOKEN;
}

/** True when `value` contains an issuer-prefixed access token anywhere. */
export function containsIssuerToken(value: string): boolean {
  return value.search(tokensIn(value)) >= 0;
}

/** Replaces every issuer-prefixed access token in `value`; the rest stays as it is. */
export function replaceIssuerTokens(value: string, replacement: string): string {
  return value.replace(tokensIn(value), () => replacement);
}
