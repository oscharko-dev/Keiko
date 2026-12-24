// Logins in the file formats of package tools: npm's `_auth` keys, Maven's `<password>`, Gradle and
// Java properties, and netrc. Each form is tied to its own syntax, so ordinary code and prose with
// the word "password" stay as they are. Every quantifier applies to one flat character class, and
// adjacent classes are disjoint, so matching stays linear (ADR-0002).

import { REDACTION_PLACEHOLDER } from "./redaction-source-map.js";

// A value that is a plain word is a name or a keyword in code (`password=password`, `=true`,
// `_auth = null;`), so the line-based forms ask for a digit or a symbol in it. A line end that
// reached the text as a JSON escape ends a word like a real one, so both forms are judged alike.
const NOT_A_WORD = String.raw`(?![A-Za-z_]+[;,)]*(?:[ \t]*$|[ \t\r\n]|\\[nrt]))`;

// A member expression (`settings.password`, `this.auth2`) is code, not a value. A dotted password
// looks the same, so only a usual object name in front or a credential name at the end says code.
const MEMBER_EXPRESSION = /^[A-Za-z_$]+\d{0,2}(?:\.[A-Za-z_$]+\d{0,2})+$/u;
const CODE_ROOTS: ReadonlySet<string> = new Set(
  "this self props options opts settings config env process context ctx request req args input params state".split(
    " ",
  ),
);
const CREDENTIAL_NAME = /(?:password|passwd|token|secret|auth)\d{0,2}$/iu;

function isCodeMember(value: string): boolean {
  const bare = value.endsWith(";") ? value.slice(0, -1) : value;
  if (!MEMBER_EXPRESSION.test(bare)) return false;
  const segments = bare.split(".");
  return (
    CODE_ROOTS.has((segments[0] ?? "").toLowerCase()) || CREDENTIAL_NAME.test(segments.at(-1) ?? "")
  );
}

// npm: `//host/:_authToken=<value>` and `npm_config__auth=<value>`. The whole value is taken in
// one match and judged afterwards: a refused one is then never scanned again from inside it.
const NPM_LOGIN = new RegExp(
  String.raw`((?:^|[\s:/])(?:npm_config_|NPM_CONFIG_)?_(?:auth|authToken|password|AUTH|AUTHTOKEN|PASSWORD)` +
    String.raw`[ \t]*=[ \t]*["']?)${NOT_A_WORD}([\w+/=.~-]+)`,
  "gm",
);

const PACKAGE_LOGIN_PATTERNS: readonly RegExp[] = [
  // Maven settings. An unresolved `${...}` placeholder is not a value. A CDATA body ends before the
  // next opening tag, so no start rescans the rest.
  /(<(?:password|passphrase)>)<!\[CDATA\[(?:[^\]\n<]|<(?!password>|passphrase>))*\]\]>(?=<\/pass)/gi,
  /(<(?:password|passphrase)>)(?!\s*(?:\$\{|\[REDACTED\]|\\[nrt]))[^<>\n]+(?=<\/pass)/gi,
  // netrc: an entry starts its line; login and account may stand before the password.
  new RegExp(
    String.raw`^([ \t]*(?:machine[ \t\r\n]+\S+|default)(?:[ \t\r\n]+(?:login|account)[ \t\r\n]+\S+)*` +
      String.raw`[ \t\r\n]+password[ \t\r\n]+)(?!\[REDACTED\])${NOT_A_WORD}\S+`,
    "gm",
  ),
];

function redactNpmLogin(match: string, prefix: string, value: string, ...rest: unknown[]): string {
  const [offset, input] = rest as [number, string];
  // A call or an index behind the value makes it code.
  const next = input.charAt(offset + match.length);
  if (value.length < 4 || next === "(" || next === "[" || isCodeMember(value)) return match;
  return `${prefix}${REDACTION_PLACEHOLDER}`;
}

// Gradle and Java properties, which start in the first column.
const PROPERTIES_LOGIN = new RegExp(
  String.raw`^((?:systemProp\.[\w.-]*[Pp]assword[ \t]*=[ \t]*|[\w.-]*[Pp]assword=))` +
    String.raw`${NOT_A_WORD}(?!["']?[$[])(?!\w+\()([^\s]{4,})(?=[ \t]*$)`,
  "gm",
);

function redactPropertiesLogin(match: string, prefix: string, value: string): string {
  return isCodeMember(value) ? match : `${prefix}${REDACTION_PLACEHOLDER}`;
}

export function redactPackageLogins(input: string): string {
  let output = input
    .replace(NPM_LOGIN, redactNpmLogin)
    .replace(PROPERTIES_LOGIN, redactPropertiesLogin);
  for (const pattern of PACKAGE_LOGIN_PATTERNS)
    output = output.replace(pattern, `$1${REDACTION_PLACEHOLDER}`);
  return output;
}
