// Secret redaction at the boundary. Every provider-derived string passes through
// redact() before it can reach an error message, log call, or serialised artefact.
//
// Private-key blocks use one boundary scan, including conservative masking of an unclosed block.
// URL patterns start only at a scheme boundary, avoiding repeated scans within a long scheme-like
// string. The remaining built-in patterns use flat character classes and bounded alternatives.
// Caller-supplied literals are escaped via escapeRegExp before any RegExp is built, so no caller-controlled
// metacharacter reaches the regex engine. This keeps the CodeQL js/polynomial-redos required
// gate green (ADR-0002).

import { privateKeyRegions } from "./redaction-private-key.js";
import { redactPackageLogins } from "./redaction-package-credentials.js";
import { maskNonCanonicalGitPathRecords } from "./redaction-diff.js";
import type { AuditRedactionConfig } from "@oscharko-dev/keiko-contracts";
import { FIXED_WIRE_VALUES } from "./fixed-wire-values.generated.js";
import {
  containsIssuerToken,
  replaceIssuerTokens,
} from "@oscharko-dev/keiko-contracts/runtime/issuer-token-shapes";
import {
  createStreamingRedactor as createBlockRedactor,
  type StreamingRedactionOptions,
  type StreamingRedactor,
} from "./redaction-stream.js";
import {
  projectCodeRedaction,
  type CodeRedactionReport,
  type ProjectionPorts,
  type RedactionSpan,
  type SourceRedactionLanguage,
} from "./redaction-code.js";

import { REDACTION_PLACEHOLDER as REDACTED } from "./redaction-source-map.js";
export const CODE_REDACTION_REVISION = 10;
/** The exact text `redact` substitutes for a secret. Exported so a consumer that must recognise a
 * scrubbed value in otherwise structured output (a host path in a test runner's stack frame,
 * #3390) matches this one constant instead of restating it. */
export const REDACTION_PLACEHOLDER: string = REDACTED;

// Bearer <token>: keep the scheme, drop the credential.
const BEARER_PATTERN = /\bBearer\s+[\w.\-+/=]+/gi;
const BASIC_AUTH_PATTERN = /\bBasic\s+[\w.\-+/=]+/gi;

// OpenAI-style keys (sk-, sk-proj-, etc.): a prefix followed by >= 16 secret chars.
const API_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{16,}/g;

// Common third-party credential shapes. Each is a single linear character class with one
// bounded/open quantifier (no nesting), so none can backtrack catastrophically — this keeps
// CodeQL js/polynomial-redos satisfied while scrubbing non-OpenAI secrets from tool output.
const GITHUB_TOKEN_PATTERN = /\bgh[pousr]_[A-Za-z0-9]{20,}/g;
const AWS_ACCESS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
const SLACK_TOKEN_PATTERN = /\bxox[baprs]-[A-Za-z0-9-]{10,}/g;
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{20,}/g;
const STRIPE_KEY_PATTERN = /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g;
// A JSON Web Token is a bearer credential: three base64url segments whose header and payload are
// base64url JSON objects, so both start with `eyJ` (`{"`). The signature may be empty (`alg: none`).
// Requiring both `eyJ` segments and a realistic minimum length keeps dotted identifiers, version
// strings, hashes, UUIDs and base64 blobs out of reach. Linear classes around literal dots, no
// nesting: ReDoS-safe.
const JWT_PATTERN =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*(?![A-Za-z0-9_-])/g;
const PEM_PRIVATE_KEY_HEADER_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const GERMAN_IBAN_PATTERN = /\bDE\d{2}(?: ?\d{4}){4} ?\d{2}\b/gi;
const INTERNATIONAL_GERMAN_PHONE_PATTERN =
  /(?<![0-9A-F-])(?:\+49|0049)(?:[ ./-]?\d){7,13}\b(?!-[0-9A-F])/gi;
const DOMESTIC_GERMAN_PHONE_PATTERN =
  /(?<![0-9A-F-])0\d{1,4}[ ./-]\d(?:[ ./-]?\d){4,11}\b(?!-[0-9A-F])/gi;

// Key-name-based value redaction (Epic #532 security audit H1). Connected-folder browsing and
// grounded answers can now surface arbitrary files whose secrets do not match a known token SHAPE
// (gcloud refresh_token, service-account client_secret, generic password/secret fields, AWS secret
// access key, DB passwords). This scrubs the VALUE assigned to a well-known secret KEY in JSON
// ("client_secret": "x"), INI/env (db_password=x), or YAML (secret: x) shape — keeping the key and
// separator, dropping the value. ReDoS-safe: alternation of literals + one linear value class.
const SECRET_KEY_NAMES =
  "passwd|password|api_?token|token|secret_key|secret|client_secret|refresh_token|access_token|id_token|private_key|aws_secret_access_key|secret_access_key|sas_token|jwt_secret|db_password|connection_?string|credential";
const NORMALIZED_SECRET_KEY_NAMES: ReadonlySet<string> = new Set([
  "passwd",
  "password",
  "apitoken",
  "token",
  "secretkey",
  "secret",
  "clientsecret",
  "refreshtoken",
  "accesstoken",
  "idtoken",
  "privatekey",
  "awssecretaccesskey",
  "secretaccesskey",
  "sastoken",
  "jwtsecret",
  "dbpassword",
  "connectionstring",
  "credential",
]);
const SECRET_FIELD_LABEL = String.raw`(?:${SECRET_KEY_NAMES}|x-api-key|api[_-]?key)["']?[*_]*\s*`;
const SECRET_KEY_VALUE_PATTERN = new RegExp(
  String.raw`(?<![A-Za-z0-9])${SECRET_FIELD_LABEL}[:=][*_]*\s*`,
  "gi",
);
const PENDING_CREDENTIAL_CONTEXT = new RegExp(
  String.raw`(?<![A-Za-z0-9])(?:(?:Bearer|Basic)\s*|${SECRET_FIELD_LABEL}(?:[:=][*_]*\s*["']?)?)$`,
  "iu",
);

/** Stream publication uses the same secret grammar and whole-code projection as terminal text. */
export function createStreamingRedactor(
  redactText: (text: string) => string,
  literals: readonly string[] = [],
  options: StreamingRedactionOptions = {},
): StreamingRedactor {
  const pendingContextStart: Parameters<typeof createBlockRedactor>[2] = (text, before) => {
    const prefix = text.slice(0, before);
    const match = PENDING_CREDENTIAL_CONTEXT.exec(prefix);
    const ambiguous = ambiguousCredentialStart(prefix);
    return {
      start: Math.min(match?.index ?? before, ambiguous ?? before),
      retainUntilTerminal: ambiguous !== undefined,
    };
  };
  return createBlockRedactor(redactText, literals, pendingContextStart, options);
}

// scheme://user:password@host — strip the userinfo credentials from any URL or DSN. One linear
// Leading diff punctuation/digits are consumed once before the first scheme letter, so a valid
// URL behind them remains detectable without retrying within a long scheme run. One linear
// userinfo class on each side of the ':' and bounded by '@', so no catastrophic backtracking.
const URL_CREDENTIALS_PATTERN =
  /(?<![a-z0-9+.-])([0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s:@/]+@/gi;

// scheme://<userinfo>@host with NO ':' in the userinfo. A personal-access token used as the
// username (https://<pat>@github.com/o/r.git — common for GitHub/GitLab) carries no colon, so the
// colon-bearing pattern above misses it unless the token matches a known SHAPE (ghp_, sk-, …); an
// opaque token would otherwise reach the browser via `git remote -v` output (#1573). This masks the
// userinfo for credential-carrying schemes. A bare SSH userinfo is conventionally a non-secret login
// name (git@…) — SSH authenticates with keys, not userinfo — so SSH-family schemes are preserved,
// matching the existing intent of stripping credentials rather than usernames. Scoped to the URL
// authority (a real scheme:// must precede the userinfo), so general '@' text is not over-matched.
// ReDoS-safe: one linear userinfo class bounded by '@', no nesting.
const URL_USERINFO_PATTERN = /(?<![a-z0-9+.-])([0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+@/gi;
const SSH_USERINFO_SCHEME = /^(?:git\+)?ssh(?:\+git)?:\/\/$/i;

const BUILTIN_PATTERNS: readonly RegExp[] = [
  GITHUB_TOKEN_PATTERN,
  AWS_ACCESS_KEY_PATTERN,
  SLACK_TOKEN_PATTERN,
  GOOGLE_API_KEY_PATTERN,
  STRIPE_KEY_PATTERN,
  JWT_PATTERN,
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

// ─── Credential detection in HUMAN-AUTHORED free text ───────────────────────────────────────────
//
// redact() answers "scrub this machine-derived string before it is logged". Detecting a credential a
// PERSON typed into prose — a commit message, a pull-request title or body — is a different question
// with a different cost of being wrong. Over-matching in the redactor costs a masked token in a log
// line; over-matching in a DETECTOR rejects the user's commit outright. So the header-word substring
// test that is right for structured connector payloads ("bearer ", "basic ", "apikey", "cookie:")
// is wrong here: it rejects "fix: add basic retry" and "docs: the api_key rotation runbook".
//
// This detector therefore matches a credential VALUE, never a bare credential-adjacent word. It is
// a trust-boundary check, so it fails toward DETECTION: every issuer-prefixed token shape the
// redactor knows is included verbatim (those are self-identifying and need no context), and each
// contextual form below requires the SAME one definition of "value" so a threshold can never drift
// between two of them.
//
// ReDoS-safe (ADR-0002, CodeQL js/polynomial-redos): every quantifier applies to a single character
// class and none is nested inside another; the only repeated-class adjacency is a BOUNDED prefix
// ({0,15}) before a required separator character, so backtracking is bounded by 16 split points.

// A credential value: a run of at least 16 characters from the token alphabet (the lookahead) that
// contains at least one character which is NOT a letter or hyphen (the bounded prefix followed by a
// required separator). Real bearer tokens, base64 basic credentials, API keys and session values
// carry digits or base64 punctuation; English prose does not, which is what keeps "basic
// internationalization", "token rotation" and "auth-token-refresh-implementation" out of the match
// set. Both quantifiers are bounded or applied to one flat class, so matching stays linear.
// This fragment carries no backslash escape, so it is a plain string; the contexts below
// interpolate it into String.raw templates that do.
const CREDENTIAL_VALUE = "(?=[A-Za-z0-9._~+/=-]{16,})[A-Za-z-]{0,40}[0-9._~+/=]";

// The credential-bearing CONTEXTS. Each needs a trigger (an auth scheme, an api-key or cookie
// header, or a known secret key name) immediately followed by a credential value.
const CREDENTIAL_CONTEXT_SOURCES: readonly string[] = Object.freeze([
  String.raw`\b(?:proxy-)?authorization\s*:\s*(?:bearer|basic|digest|token)?\s*${CREDENTIAL_VALUE}`,
  String.raw`\b(?:bearer|basic|digest|token)\s+${CREDENTIAL_VALUE}`,
  String.raw`\b(?:x-api-key|api[_-]?key|apikey)["']?\s*[:=]\s*["']?${CREDENTIAL_VALUE}`,
  String.raw`\b(?:set-)?cookie\s*:\s*[^\s;=]{1,64}=${CREDENTIAL_VALUE}`,
  String.raw`(?<![A-Za-z0-9])(?:${SECRET_KEY_NAMES})["']?\s*[:=]\s*["']?${CREDENTIAL_VALUE}`,
]);

// Issuer-prefixed tokens that the redaction patterns above either do not cover or cover with a
// word-boundary anchor the DETECTOR must not rely on. A token pasted into prose can be glued to the
// preceding character (`key=ghp_…`, `…/AKIA…`), and these prefixes are unique enough that dropping
// the anchor cannot produce a false positive. AKIA is matched open-ended rather than at exactly 16
// trailing characters so an over-long access-key-shaped run is still detected.
const UNANCHORED_ISSUER_TOKEN_PATTERNS: readonly RegExp[] = Object.freeze([
  /AKIA[0-9A-Z]{12,}/,
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  // Wider than the shared shape: refusing a name in a commit text costs a rewording, not content.
  /github_pat_\w{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
]);

// `test()` on a /g/ regex is stateful (it advances lastIndex between calls), so the shared redaction
// patterns are cloned without the global flag before they are used as predicates.
function withoutGlobalFlag(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.replace("g", ""));
}

const CREDENTIAL_SHAPE_PATTERNS: readonly RegExp[] = Object.freeze([
  ...CREDENTIAL_CONTEXT_SOURCES.map((source) => new RegExp(source, "i")),
  ...UNANCHORED_ISSUER_TOKEN_PATTERNS,
  // `sk-` KEEPS its word-boundary anchor: an unanchored `sk-` matches inside ordinary identifiers
  // ("task-1234567890abcdef"), and an OpenAI key never appears glued to a preceding word character.
  ...[
    GOOGLE_API_KEY_PATTERN,
    STRIPE_KEY_PATTERN,
    JWT_PATTERN,
    PEM_PRIVATE_KEY_HEADER_PATTERN,
    API_KEY_PATTERN,
    URL_CREDENTIALS_PATTERN,
  ].map(withoutGlobalFlag),
]);

/**
 * True when `value` contains something shaped like an actual credential: an issuer-prefixed token,
 * a JWT-shaped bearer token, a private-key header, URL userinfo credentials, or an auth/api-key/cookie/secret-key context
 * followed by a credential-length value. Pure, no IO. Intended for scanning free text a human wrote;
 * structured payloads that may not carry headers at all keep their stricter substring guard.
 */
export function containsCredentialShape(value: string): boolean {
  return (
    containsIssuerToken(value) || CREDENTIAL_SHAPE_PATTERNS.some((pattern) => pattern.test(value))
  );
}

export function isCredentialKeyName(value: string): boolean {
  const normalized = value.toLowerCase().replace(/[^a-z0-9]/gu, "");
  return NORMALIZED_SECRET_KEY_NAMES.has(normalized);
}

export function objectContainsCredentialKey(value: unknown, seen = new WeakSet()): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((entry) => objectContainsCredentialKey(entry, seen));
  }
  for (const [key, entry] of Object.entries(value as Readonly<Record<string, unknown>>)) {
    if (isCredentialKeyName(key)) return true;
    if (objectContainsCredentialKey(entry, seen)) return true;
  }
  return false;
}

// Strips known secret shapes and any caller-supplied literal secrets from `input`.
// `additionalSecrets` lets the caller pass exact apiKey/baseUrl/env values it holds
// so even non-standard key formats are scrubbed.
// Source projections may preserve each masked span's LF/CRLF delimiters so cited line numbers
// remain physical file coordinates. The default diagnostic/provider projection is unchanged.
/** #4114: the credential floor a diff view applies to hunks that do not parse on their own. */
function unparsedDiffHunkFloorPorts(
  options: {
    readonly unparsedDiffHunks?: "mask" | "credential-floor";
    readonly onUnparsedDiffHunkFloor?: () => void;
  },
  additionalSecrets: readonly string[],
): Pick<ProjectionPorts, "unparsedDiffHunkFloor" | "onUnparsedDiffHunkFloor"> {
  if (options.unparsedDiffHunks !== "credential-floor") return {};
  return {
    unparsedDiffHunkFloor: (value: string): string =>
      redactCredentialShapes(value, additionalSecrets, true),
    ...(options.onUnparsedDiffHunkFloor === undefined
      ? {}
      : { onUnparsedDiffHunkFloor: options.onUnparsedDiffHunkFloor }),
  };
}

interface RedactOptions {
  readonly preserveSourceLineBreaks?: boolean;
  readonly sourceLanguage?: SourceRedactionLanguage;
  readonly inferSourceLanguage?: boolean;
  readonly onCodeProjection?: (report: CodeRedactionReport) => void;
  /**
   * Diff views of the local user's own repository (#4114): a file whose hunks do not parse on
   * their own keeps them readable under the credential floor instead of being masked whole.
   */
  readonly unparsedDiffHunks?: "mask" | "credential-floor";
  readonly onUnparsedDiffHunkFloor?: () => void;
}

function redactProjected(
  input: string,
  additionalSecrets: readonly string[] = [],
  options: RedactOptions = {},
): string {
  const preserve = options.preserveSourceLineBreaks === true;
  const floor = unparsedDiffHunkFloorPorts(options, additionalSecrets);
  const projection = projectCodeRedaction(
    input,
    options.sourceLanguage,
    {
      sensitiveName: sensitiveSourceName,
      mayContainSensitiveName,
      redactPlain: (value): string => redactPlain(value, additionalSecrets, true),
      publicPrefix: (value): boolean => /^(?:Bearer|Basic)[ \t]+$/iu.test(value),
      ...floor,
    },
    options.inferSourceLanguage,
  );
  if (projection.report.regions > 0) options.onCodeProjection?.(projection.report);
  if (projection.regions.length === 0) return redactPlain(input, additionalSecrets, preserve);
  const spans: RedactionSpan[] = [
    ...projection.literals,
    ...literalSecretSpans(input, additionalSecrets, preserve),
  ];
  let from = 0;
  for (const region of projection.regions) {
    if (region.start > from) {
      spans.push({
        start: from,
        end: region.start,
        replacement: redactPlain(input.slice(from, region.start), additionalSecrets, preserve),
      });
    }
    from = Math.max(from, region.end);
  }
  spans.push({
    start: from,
    end: input.length,
    replacement: redactPlain(input.slice(from), additionalSecrets, preserve),
  });
  return redactIdentifiedPatterns(replaceCodeSpans(input, spans), additionalSecrets, preserve);
}

export function redact(
  input: string,
  additionalSecrets: readonly string[] = [],
  options: RedactOptions = {},
): string {
  return maskNonCanonicalGitPathRecords(redactProjected(input, additionalSecrets, options), {
    redactPlain: (value): string => redactPlain(value, additionalSecrets, true),
  });
}

function replaceCodeSpans(
  input: string,
  spans: readonly RedactionSpan[],
  preserveSourceLineBreaks = true,
): string {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: RedactionSpan[] = [];
  for (const span of sorted) {
    const previous = merged.at(-1);
    if (previous !== undefined && span.start < previous.end) {
      if (span.end <= previous.end) continue;
      merged[merged.length - 1] = {
        start: previous.start,
        end: span.end,
        replacement: redactedSourceSpan(
          input.slice(previous.start, span.end),
          REDACTED,
          preserveSourceLineBreaks,
        ),
      };
    } else merged.push(span);
  }
  const chunks: string[] = [];
  let from = 0;
  for (const span of merged) {
    chunks.push(input.slice(from, span.start), span.replacement);
    from = span.end;
  }
  chunks.push(input.slice(from));
  return chunks.join("");
}

function quotedValueEnd(input: string, start: number, quote: string): number {
  for (let end = start + 1; end < input.length; end += 1) {
    if (input[end] === "\\") end += 1;
    else if (input[end] === quote) {
      if (quote === "'" && input[end + 1] === quote) end += 1;
      else return end;
    }
  }
  return input.length;
}

function unsupportedQuotedValue(input: string, start: number): boolean {
  return /^(?:[@$]{1,2}"|"{3}|'{3})/u.test(input.slice(start, start + 3));
}

function ambiguousCredentialStart(input: string): number | undefined {
  for (const match of input.matchAll(SECRET_KEY_VALUE_PATTERN)) {
    if (unsupportedQuotedValue(input, match.index + match[0].length)) return match.index;
  }
  return undefined;
}

function contextualValueSpans(input: string, preserve: boolean): readonly RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  let through = 0;
  for (const match of input.matchAll(SECRET_KEY_VALUE_PATTERN)) {
    if (match.index < through) continue;
    const value = match.index + match[0].length;
    if (unsupportedQuotedValue(input, value)) {
      spans.push({
        start: value,
        end: input.length,
        replacement: redactedSourceSpan(input.slice(value), REDACTED, preserve),
      });
      break;
    }
    const quote = input.charAt(value);
    const quoted = quote === '"' || quote === "'";
    const start = value + (quoted ? 1 : 0);
    const end = quoted
      ? quotedValueEnd(input, value, quote)
      : start + (/^[^\s"'`,;&]+/u.exec(input.slice(start))?.[0].length ?? 0);
    if (end <= start) continue;
    spans.push({
      start,
      end,
      replacement: redactedSourceSpan(input.slice(start, end), REDACTED, preserve),
    });
    through = end;
  }
  return spans;
}

function redactPlain(input: string, secrets: readonly string[], preserve: boolean): string {
  const contextual = redactPrivateKeyBlocks(redactLiteralSpans(input, secrets, preserve), preserve)
    // Plain text holds no syntax to keep, so a header value is masked as wholly as the credential
    // floor masks it: strict redaction never shows what the floor hides (#4271).
    .replace(AUTHORIZATION_HEADER_PATTERN, (span, prefix: string) =>
      redactedSourceSpan(span, `${prefix}${REDACTED}`, preserve),
    )
    .replace(BEARER_PATTERN, (span) => redactedSourceSpan(span, `Bearer ${REDACTED}`, preserve))
    .replace(BASIC_AUTH_PATTERN, (span) => redactedSourceSpan(span, `Basic ${REDACTED}`, preserve));
  return redactIdentifiedPatterns(
    replaceCodeSpans(contextual, contextualValueSpans(contextual, preserve)),
    secrets,
    preserve,
  );
}

function redactIdentifiedPatterns(
  input: string,
  additionalSecrets: readonly string[],
  preserveSourceLineBreaks: boolean,
): string {
  const output = redactUrlCredentials(
    redactPrivateKeyBlocks(
      redactLiteralSpans(input, additionalSecrets, preserveSourceLineBreaks),
      preserveSourceLineBreaks,
    ),
  )
    .replace(PROJECTED_AUTHORIZATION_HEADER_PATTERN, projectedAuthorizationHeader)
    .replace(GERMAN_IBAN_PATTERN, REDACTED)
    .replace(INTERNATIONAL_GERMAN_PHONE_PATTERN, REDACTED)
    .replace(DOMESTIC_GERMAN_PHONE_PATTERN, REDACTED);
  return redactLiteralSpans(
    redactIssuerTokens(output),
    additionalSecrets,
    preserveSourceLineBreaks,
  );
}

function redactUrlCredentials(input: string): string {
  return input
    .replace(URL_CREDENTIALS_PATTERN, `$1${REDACTED}@`)
    .replace(URL_USERINFO_PATTERN, (match, scheme: string) =>
      SSH_USERINFO_SCHEME.test(scheme.slice(scheme.search(/[a-z]/i)))
        ? match
        : `${scheme}${REDACTED}@`,
    );
}

function redactIssuerTokens(input: string): string {
  let output = replaceIssuerTokens(
    redactPackageLogins(input).replace(API_KEY_PATTERN, REDACTED),
    REDACTED,
  );
  for (const pattern of BUILTIN_PATTERNS) output = output.replace(pattern, REDACTED);
  return output;
}

// The value of an `Authorization` header is always a credential. Elsewhere a Bearer or Basic value
// counts as one when it looks encoded (a digit, `+`, `/` or `=`), so prose such as "Bearer
// authentication" or "Basic configuration" stays readable under the content opt-out.
const AUTHORIZATION_HEADER_PATTERN =
  /\b((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*["']?(?:(?:Bearer|Basic|Token)[ \t]+)?)([^\s"',;]{4,})/gi;
// The strict projection's header pass also runs over preserved source regions, so its value is one
// whole token ending where a header value ends: a template literal, a call, an interpolation or a
// value already masked is never cut, and the source keeps its syntax (#4271 audit). A scheme word
// is never taken for the value, so `Bearer [REDACTED]` keeps its scheme. The pattern finds the
// candidate; `projectedAuthorizationHeader` applies both boundary rules.
const PROJECTED_AUTHORIZATION_HEADER_PATTERN =
  /\b((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*["']?(?:(?:Bearer|Basic|Token)[ \t]+)?)([^\s"'`,;(){}[\]$<>]{4,})/gi;
const AUTHORIZATION_SCHEME_WORD = /^(?:Bearer|Basic|Token)$/i;
// A character that continues source syntax right after the candidate: the value runs on into a
// template literal, a call, a block, an index or an interpolation, so it is not one whole token.
const SOURCE_CONTINUATION = new Set(["`", "(", "{", "[", "$"]);

function projectedAuthorizationHeader(
  match: string,
  prefix: string,
  value: string,
  offset: number,
  input: string,
): string {
  const next = input.charAt(offset + match.length);
  if (SOURCE_CONTINUATION.has(next)) return match;
  const schemeAlone = next === "" || next === " " || next === "\t";
  if (schemeAlone && AUTHORIZATION_SCHEME_WORD.test(value)) return match;
  return `${prefix}${REDACTED}`;
}
const AUTHORIZATION_VALUE_PATTERN = /\b(Bearer|Basic)([ \t]+)([\w.\-+/=~]{8,})/gi;

function redactAuthorizationValues(input: string): string {
  return input
    .replace(AUTHORIZATION_HEADER_PATTERN, (_match, prefix: string) => `${prefix}${REDACTED}`)
    .replace(AUTHORIZATION_VALUE_PATTERN, (match, scheme: string, gap: string, value: string) =>
      /[\d+/=]/u.test(value) ? `${scheme}${gap}${REDACTED}` : match,
    );
}

/**
 * The credential floor of authorized content (#4098, `KEIKO_CONTENT_REDACTION=off`): configured
 * secret literals, private key blocks, URL credentials, credential-shaped authorization values and
 * issuer-format tokens (`sk-`, `ghp_`, `AKIA`, Slack, Google, Stripe and the shared list in
 * `issuer-token-shapes.ts`) and JWT-shaped bearer
 * tokens (three base64url segments, header and payload starting `eyJ`). It never masks personal
 * data, account numbers, configuration values or code, and it is not a diagnostic redactor:
 * logs, evidence and support artifacts keep `redact()`.
 */
export function redactCredentialShapes(
  input: string,
  secrets: readonly string[] = [],
  preserveSourceLineBreaks = false,
): string {
  const literals = keepLongEnough(secrets);
  const lines = preserveSourceLineBreaks;
  const output = redactAuthorizationValues(
    redactUrlCredentials(redactPrivateKeyBlocks(redactLiteralSpans(input, literals, lines), lines)),
  );
  return redactLiteralSpans(redactIssuerTokens(output), literals, lines);
}

/**
 * Removes only the exact secret literals the caller holds (a provider's API key and base URL),
 * never a heuristic shape. For model output an exact consumer reads byte for byte, such as the
 * arguments of a governed tool call: `redact()`'s shape patterns rewrite ordinary text
 * ("basic stock holds" becomes "Basic [REDACTED] holds"), so an exact replacement no longer matches
 * its file and written content is silently changed (#4009). Content shown to people or written to
 * diagnostics still goes through `redact()`.
 */
export function redactSecretLiterals(input: string, secrets: readonly string[]): string {
  return redactLiteralSpans(input, secrets, false);
}

function redactLiteralSpans(
  input: string,
  secrets: readonly string[],
  preserveSourceLineBreaks: boolean,
): string {
  return replaceCodeSpans(
    input,
    literalSecretSpans(input, secrets, preserveSourceLineBreaks),
    preserveSourceLineBreaks,
  );
}

// Scan each boundary once. Repeated unterminated BEGIN headers must not re-scan the remaining
// source for an END, and an unfinished key body must not become evidence merely because it is cut.
function redactedSourceSpan(
  span: string,
  replacement: string,
  preserveSourceLineBreaks: boolean,
): string {
  // Preserve only the source span's line delimiters. Neither its body nor its columns survive.
  return preserveSourceLineBreaks
    ? replacement + (span.match(/\r?\n/gu)?.join("") ?? "")
    : replacement;
}

function redactPrivateKeyBlocks(input: string, preserveSourceLineBreaks: boolean): string {
  const chunks: string[] = [];
  let copiedThrough = 0;
  for (const region of privateKeyRegions(input)) {
    chunks.push(
      input.slice(copiedThrough, region.start),
      redactedSourceSpan(input.slice(region.start, region.end), REDACTED, preserveSourceLineBreaks),
    );
    copiedThrough = region.end;
  }
  chunks.push(input.slice(copiedThrough));
  return chunks.join("");
}

// A literal shorter than this is too generic to scrub safely: redacting a 2-char value would
// over-redact ordinary prose. redact() itself only skips empty strings, so the floor lives here.
const MIN_LITERAL_LENGTH = 4;

// Resolves the VALUES of the named env vars (never the names), keeping only non-empty values long
// enough to be a plausible secret. The builder passes these as escaped literals to redact().
function resolveEnvValues(
  names: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const values: string[] = [];
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value.length >= MIN_LITERAL_LENGTH) {
      values.push(value);
    }
  }
  return values;
}

function keepLongEnough(literals: readonly string[]): readonly string[] {
  return literals.filter((literal) => literal.length >= MIN_LITERAL_LENGTH);
}

// Returns a function string -> string applying redact() with the union of all literal secrets
// (additionalSecrets ∪ resolved env values ∪ sensitiveLiterals). Idempotent: redact() over already-
// redacted text is a no-op on the redacted tokens (ADR-0010 D3 audit-redaction layer). Only a diff
// view of the local user's own repository passes `diffView` (#4114); every other caller keeps the
// default whole-file masking of an unparsed diff hunk.
export function createAuditRedactor(
  config: AuditRedactionConfig,
  env: Readonly<Record<string, string | undefined>>,
  diffView?: { readonly onUnparsedDiffHunkFloor?: () => void },
): (input: string) => string {
  const literals = [
    ...keepLongEnough(config.additionalSecrets ?? []),
    ...resolveEnvValues(config.redactEnvValues ?? [], env),
    ...keepLongEnough(config.sensitiveLiterals ?? []),
  ];
  if (diffView === undefined) return (input: string): string => redact(input, literals);
  const options = { ...diffView, unparsedDiffHunks: "credential-floor" as const };
  return (input: string): string => redact(input, literals, options);
}

// Recursively re-applies a redactor to EVERY STRING LEAF of a plain-JSON value, rebuilding
// arrays/objects so the input is never mutated and the JSON structure is preserved exactly. Bounded
// by the (finite) nesting depth of an EvidenceManifest. Idempotent (redact over already-redacted
// text is a no-op), so it is safe to apply at build time AND again as defense in depth at persist
// time. This is what makes the audit builder truly redacted-by-construction even for embedded
// summaries that the audit redactor would otherwise miss.
export interface DeepRedactOptions {
  /**
   * For objects Keiko builds and then checks or stores: a mode, state, kind or name of Keiko's own
   * stays as it is, so a configured key such as "local" cannot turn "local-only" into a value the
   * reader refuses. Off by default: foreign data (tool results, connector data) has no fixed values.
   */
  readonly keepFixedValues?: boolean | undefined;
}

/** The configured secrets that are not themselves one of Keiko's fixed words. */
export function distinctiveSecrets(secrets: readonly string[]): readonly string[] {
  return secrets.filter((secret) => !FIXED_WIRE_VALUES.has(secret));
}

export function deepRedactStrings(
  value: unknown,
  redactString: (input: string) => string,
  options: DeepRedactOptions = {},
): unknown {
  if (typeof value === "string") {
    return options.keepFixedValues === true && FIXED_WIRE_VALUES.has(value)
      ? value
      : redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepRedactStrings(item, redactString, options));
  }
  if (typeof value === "object" && value !== null) {
    // KEIKO-0188: use a null-prototype object so a `__proto__` key surviving from a JSON.parse
    // input becomes a plain own-property assignment instead of a prototype-pollution sink. With
    // the ordinary `{}` seed, `out["__proto__"] = child` set the prototype and the payload
    // silently disappeared; with a null prototype the redactor preserves the field as data (its
    // string leaves still get redacted) and no property lookup on the result can be lifted from
    // a prototype the attacker chose.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, child] of Object.entries(value)) {
      out[key] = deepRedactStrings(child, redactString, options);
    }
    return out;
  }
  return value;
}

// A structured key (JSON, YAML, source property) is sensitive by the same grammar the flat text
// path applies: a secret label that starts at a word or camelCase boundary and ends the key, so
// `openai_api_key`, `my_password`, `GITHUB_TOKEN` and `sessionToken` count while `max_tokens`,
// `mypassword` and `tokenizer` do not.
const SENSITIVE_KEY_SUFFIX = new RegExp(
  `(?<![A-Za-z0-9])(?:${SECRET_KEY_NAMES}|x-api-key|api[_-]?key)[*_]*$`,
  "iu",
);

function sensitiveSourceName(name: string): boolean {
  const last = name.slice(name.lastIndexOf(".") + 1);
  return (
    isCredentialKeyName(name) ||
    isCredentialKeyName(last) ||
    /^(?:x-)?api[_-]?key$/iu.test(last) ||
    /^(?:proxy-)?authorization$/iu.test(last) ||
    SENSITIVE_KEY_SUFFIX.test(name.replaceAll(/(?<=[a-z0-9])(?=[A-Z])/gu, "_"))
  );
}

function mayContainSensitiveName(text: string): boolean {
  const normalized = text.toLowerCase().replace(/[^a-z0-9]/gu, "");
  for (const name of NORMALIZED_SECRET_KEY_NAMES) {
    if (normalized.includes(name)) return true;
  }
  return false;
}

function literalSecretSpans(
  input: string,
  secrets: readonly string[],
  preserve: boolean,
): readonly RedactionSpan[] {
  return secrets
    .filter((secret) => secret.length > 0)
    .flatMap((secret) =>
      [...input.matchAll(new RegExp(escapeRegExp(secret), "g"))].map((match) => ({
        start: match.index,
        end: match.index + match[0].length,
        replacement: redactedSourceSpan(match[0], REDACTED, preserve),
      })),
    );
}
