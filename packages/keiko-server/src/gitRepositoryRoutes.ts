import { lookup as lookupHost } from "node:dns/promises";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";
import type { IncomingMessage } from "node:http";
import type { HandlerOutcome, RouteContext, RouteResult } from "./routes.js";
import type { UiHandlerDeps } from "./deps.js";
import { errorBody, STREAMING } from "./routes.js";
import { acceptsEventStream, openSseResponse, startSseHeartbeat } from "./sse.js";
import { writeSseFrame } from "./sse-write.js";
import { createCloneProgressReader, type CloneProgress } from "./gitCloneProgress.js";
import { planCloneCredential, type CloneCredentialPlan } from "./gitCloneCredential.js";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { pathDeniedAsyncRecorded } from "./files-deny.js";
import { assertUiDbOutsideProject, UiStoreError, validateProjectPath } from "./store/index.js";
import { projectWithWorkspaceAvailability } from "./workspace-root-membership.js";
import {
  classifyGitRemoteFailure,
  defaultGitNetworkProcessRunner,
  classifyWorkspaceRemoteHost,
  isSafeGitPositional,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
  type GitRemoteFailureReason,
} from "@oscharko-dev/keiko-git";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { observedGitRunner } from "./gitProcessActivity.js";
import type { ServerLogSink } from "./observability/index.js";
import { processServerLogSink } from "./process-log-sink.js";

const MAX_BODY_BYTES = 32 * 1024;
// `clone --progress` writes an update per second for the whole transfer, so the captured output
// has room for a day of it; the run is never ended by its length, only by its silence.
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
// A clone has no total time limit (a large repository is healthy work). Only a git process that
// writes nothing at all, not even a progress update, for this long is treated as hung.
export const CLONE_STALL_TIMEOUT_MS = 10 * 60_000;
// Bounds credential discovery only; the clone itself is bounded by its silence.
const CLONE_DISCOVERY_TIMEOUT_MS = 120_000;

class BodyTooLargeError extends Error {
  public constructor() {
    super("body too large");
    this.name = "BodyTooLargeError";
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        if (!capped) {
          capped = true;
          chunks.length = 0;
          reject(new BodyTooLargeError());
          req.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!capped) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

// KEIKO-0341: distinguishable typed errors so createCloneRepositoryHandler can map
// each parse/validation failure to its own operator-visible message instead of the
// pre-fix single "The clone request is invalid." for all of malformed-JSON,
// wrong-shape, missing-field, and wrong-type.
class MalformedJsonBodyError extends Error {
  constructor() {
    super("Request body is not valid JSON.");
  }
}
class NotAnObjectBodyError extends Error {
  constructor() {
    super("Request body must be a JSON object.");
  }
}
class MissingFieldError extends Error {
  constructor(readonly field: string) {
    super(`${field} is required.`);
  }
}
class InvalidFieldTypeError extends Error {
  constructor(readonly field: string) {
    super(`${field} must be a string.`);
  }
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new MalformedJsonBodyError();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new NotAnObjectBodyError();
  }
  return parsed as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new InvalidFieldTypeError(key);
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = optionalString(body, key);
  if (value === undefined) throw new MissingFieldError(key);
  return value;
}

function invalid(message: string): RouteResult {
  return { status: 400, body: errorBody("BAD_REQUEST", message) };
}

function forbidden(message: string): RouteResult {
  return { status: 403, body: errorBody("DENIED", message) };
}

// Each refusal of a clone request has its own code, so the person reads what to change (#4616)
// instead of one shared "invalid request" for a bad address, a taken folder and a refused folder.
type CloneRefusalCode =
  | "REPOSITORY_URL_INVALID"
  | "REPOSITORY_HOST_UNVERIFIED"
  | "DESTINATION_EXISTS"
  | "DESTINATION_INVALID"
  | "DESTINATION_DENIED";

const CLONE_REFUSAL_STATUS: Readonly<Record<CloneRefusalCode, number>> = {
  REPOSITORY_URL_INVALID: 400,
  REPOSITORY_HOST_UNVERIFIED: 403,
  DESTINATION_EXISTS: 409,
  DESTINATION_INVALID: 400,
  DESTINATION_DENIED: 403,
};

function refusedClone(
  code: CloneRefusalCode,
  message: string,
  correlationId?: string,
): RouteResult {
  return { status: CLONE_REFUSAL_STATUS[code], body: errorBody(code, message, correlationId) };
}

const UNVERIFIED_HOST_MESSAGE = "The repository host could not be verified. Use a resolvable host.";

function redactedErrorMessage(message: string, deps: UiHandlerDeps): string {
  const redacted = deps.redactor(message);
  return typeof redacted === "string" ? redacted : "Request failed.";
}

function reportCloneFailure(ctx: RouteContext, deps: UiHandlerDeps, error: unknown): string {
  const correlationId = ctx.correlationId ?? randomUUID();
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "POST /api/repositories/clone",
      source: "git-repository-routes",
      error,
      summary: "server-operation-failed",
      redact: (message): string => redactedErrorMessage(message, deps),
    }),
  );
  return correlationId;
}

type RepositoryHostClass =
  "public" | "loopback" | "private" | "link-local" | "metadata" | "unroutable";
type Ipv4Parts = readonly [number, number, number, number];
type Ipv4Rule = readonly [RepositoryHostClass, (parts: Ipv4Parts) => boolean];

function parseIpv4(hostname: string): Ipv4Parts | undefined {
  if (isIP(hostname) !== 4) return undefined;
  const parts = hostname.split(".").map((part) => Number.parseInt(part, 10));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return undefined;
  }
  return parts as [number, number, number, number];
}

const REPOSITORY_IPV4_RULES: readonly Ipv4Rule[] = [
  ["loopback", ([a]): boolean => a === 127],
  ["metadata", ([a, b, c, d]): boolean => a === 169 && b === 254 && c === 169 && d === 254],
  ["link-local", ([a, b]): boolean => a === 169 && b === 254],
  ["private", ([a]): boolean => a === 10],
  ["private", ([a, b]): boolean => a === 172 && b >= 16 && b <= 31],
  ["private", ([a, b]): boolean => a === 192 && b === 168],
  ["private", ([a, b]): boolean => a === 100 && b >= 64 && b <= 127],
  ["unroutable", ([a]): boolean => a === 0 || a >= 224],
  ["unroutable", ([a, b, c]): boolean => a === 192 && b === 0 && c === 0],
  ["unroutable", ([a, b]): boolean => a === 198 && (b === 18 || b === 19)],
];

function classifyRepositoryIpv4(parts: Ipv4Parts): RepositoryHostClass {
  return REPOSITORY_IPV4_RULES.find(([, matches]) => matches(parts))?.[0] ?? "public";
}

function parseMappedIpv6Words(hostname: string): Ipv4Parts | undefined {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(hostname);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  const high = Number.parseInt(match[1], 16);
  const low = Number.parseInt(match[2], 16);
  return [high >>> 8, high & 255, low >>> 8, low & 255];
}

function classifyMappedIpv6(hostname: string): RepositoryHostClass | undefined {
  if (!hostname.startsWith("::ffff:")) return undefined;
  const ipv4 = parseIpv4(hostname.slice("::ffff:".length)) ?? parseMappedIpv6Words(hostname);
  return ipv4 === undefined ? "unroutable" : classifyRepositoryIpv4(ipv4);
}

function classifyIpv6FirstSegment(hostname: string): RepositoryHostClass | undefined {
  const firstText = hostname.split(":", 1)[0] ?? "";
  const first = firstText.length === 0 ? 0 : Number.parseInt(firstText, 16);
  if (!Number.isInteger(first)) return undefined;
  if (first >= 0xfe80 && first <= 0xfebf) return "link-local";
  if ((first & 0xfe00) === 0xfc00) return "private";
  return undefined;
}

function classifyRepositoryIpv6(hostname: string): RepositoryHostClass {
  if (hostname === "::1") return "loopback";
  if (hostname === "::" || hostname.startsWith("ff")) return "unroutable";
  return classifyMappedIpv6(hostname) ?? classifyIpv6FirstSegment(hostname) ?? "public";
}

function classifyRepositoryHost(hostname: string): RepositoryHostClass | undefined {
  const normalized = hostname.toLowerCase().replace(/^\[/u, "").replace(/\]$/u, "");
  if (normalized === "localhost") return "loopback";
  const ipv4 = parseIpv4(normalized);
  if (ipv4 !== undefined) return classifyRepositoryIpv4(ipv4);
  if (isIP(normalized) === 6) {
    const canonical = new URL(`https://[${normalized}]/`).hostname.slice(1, -1);
    return classifyRepositoryIpv6(canonical);
  }
  return undefined;
}

/**
 * No password ever; the only user name is `git` on an ssh address, the login the `git@host:path`
 * form names too (Bitbucket Data Center hands out `ssh://git@host:7999/team/repo.git`).
 */
function repositoryUserInfoAllowed(url: URL): boolean {
  if (url.password !== "") return false;
  return url.username === "" || (url.protocol === "ssh:" && url.username === "git");
}

function repositoryHost(input: string): string | undefined {
  if (containsControlCharacter(input)) return undefined;
  // The host Keiko checks must be the host Git and ssh contact. ssh connects to what follows the
  // last "@" of the authority, which `new URL` ends at "?" or "#" (`ssh://a@public#@127.0.0.1/r`),
  // and Git ends an scp host at the "]" after the first "@[" anywhere in the address
  // (`git@public:a@[127.0.0.1]:r`). keiko-git reads both forms as Git does; any address it cannot
  // read as one host is refused.
  if (classifyWorkspaceRemoteHost(input).kind !== "host") return undefined;
  const scpLike = /^git@([^:@\s]+):[^\s]+$/u.exec(input);
  if (scpLike !== null) return scpLike[1];
  try {
    const url = new URL(input);
    if (!repositoryUserInfoAllowed(url)) return undefined;
    if (url.protocol !== "https:" && url.protocol !== "ssh:") return undefined;
    return url.hostname;
  } catch {
    return undefined;
  }
}

/** An HTTPS, SSH or scp address without embedded secrets, whatever class its host is. */
function repositoryUrlWellFormed(input: string): boolean {
  // Reject option-like URLs (leading `-`) before anything else: a value git could re-read as an
  // option (e.g. `--upload-pack=<cmd>`) must never reach the clone argv, independent of the `--`
  // separator. Well-formed https/ssh/scp URLs never begin with `-`, so this rejects only abuse.
  if (!isSafeGitPositional(input)) return false;
  const host = repositoryHost(input);
  return typeof host === "string" && host.length > 0;
}

function repositoryUrlAllowed(input: string): boolean {
  if (!repositoryUrlWellFormed(input)) return false;
  const hostClass = classifyRepositoryHost(repositoryHost(input) ?? "");
  return hostClass === undefined || hostClass === "public";
}

class RepositoryDnsError extends Error {
  constructor(cause: unknown) {
    super("Repository host resolution unavailable", { cause });
    this.name = "RepositoryDnsError";
  }
}

type RepositoryDnsLookup = (host: string) => Promise<readonly { readonly address: string }[]>;
const defaultRepositoryDnsLookup: RepositoryDnsLookup = async (host) =>
  lookupHost(host, { all: true, order: "verbatim" });

async function repositoryDnsAllowed(input: string, lookup: RepositoryDnsLookup): Promise<boolean> {
  const host = repositoryHost(input);
  if (host === undefined) return false;
  if (classifyRepositoryHost(host) !== undefined) return repositoryUrlAllowed(input);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new TypeError("Repository host resolution unavailable"));
    }, 2_000);
    timer.unref();
  });
  try {
    const addresses = await Promise.race([lookup(host), deadline]);
    return (
      addresses.length > 0 &&
      addresses.every(({ address }) => {
        const kind = classifyRepositoryHost(address);
        return kind === "public" || kind === "private";
      })
    );
  } catch (error) {
    // Keep the refusal distinct from malformed input while preserving causal diagnostics.
    throw new RepositoryDnsError(error);
  } finally {
    clearTimeout(timer);
  }
}

function containsControlCharacter(input: string): boolean {
  for (const char of input) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

async function assertDestination(
  candidate: string,
  correlationId: string | undefined,
): Promise<RouteResult | string> {
  if (!isAbsolute(candidate))
    return refusedClone("DESTINATION_INVALID", "Destination path must be absolute.");
  const normalized = normalize(candidate);
  if (await pathDeniedAsyncRecorded(normalized, correlationId)) {
    return refusedClone(
      "DESTINATION_DENIED",
      "The destination path is excluded from Keiko's safe repository surface.",
    );
  }
  try {
    await stat(normalized);
    return refusedClone("DESTINATION_EXISTS", "Destination path already exists.");
  } catch {
    // Expected: git clone creates the final directory.
  }
  const parent = dirname(normalized);
  if (await pathDeniedAsyncRecorded(parent, correlationId)) {
    return refusedClone(
      "DESTINATION_DENIED",
      "The destination parent is excluded from Keiko's safe repository surface.",
    );
  }
  try {
    const info = await stat(parent);
    if (!info.isDirectory())
      return refusedClone("DESTINATION_INVALID", "Destination parent must be a directory.");
  } catch {
    return refusedClone("DESTINATION_INVALID", "Destination parent must exist.");
  }
  return normalized;
}

// `runner` is the OBSERVED network runner the handler builds per request (see
// createCloneRepositoryHandler). Passing it in rather than reaching for
// `defaultGitNetworkProcessRunner` here is what puts a failed clone — and, defence in depth, a
// spawn-boundary refusal — into the activity log under the request's own correlation id; the
// existing two-parameter test seams stay assignable because they simply ignore it.
/** What one clone run receives besides the address: its cancellation, progress and credential scope. */
export interface CloneRun {
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((progress: CloneProgress) => void) | undefined;
  readonly githubCredentialWebUrls?: GitProcessOptions["githubCredentialWebUrls"];
  /** The host is a GitHub host: a refusal also tells the person how a private repository is reached. */
  readonly connectionHint?: boolean | undefined;
}

export type CloneRepositoryRunner = (
  repositoryUrl: string,
  destinationPath: string,
  runner: GitProcessRunner,
  run?: CloneRun,
) => Promise<CloneOutcome>;

/** `null` is success; a result is the HTTP answer of a clone that did not finish. */
export type CloneOutcome = RouteResult | null;

// Clone goes through the shared hardened runner (single spawn path, byte cap, stall bound with
// SIGTERM→SIGKILL escalation) with the credential-capable network env.
const cloneRepository: CloneRepositoryRunner = async function cloneRepository(
  repositoryUrl: string,
  destinationPath: string,
  runner: GitProcessRunner,
  run: CloneRun = {},
): Promise<CloneOutcome> {
  // Fail closed at the spawn boundary: neither positional may be option-like, so a hostile URL or
  // destination can never be re-read by git as `--upload-pack`/`--exec`/… even though `--` already
  // separates them. The dash checks are written inline (not only via isSafeGitPositional, which
  // guards the upstream URL allow-list) so the barrier sits directly on the dataflow into the
  // spawn — a leading-dash value cannot reach the git argv below.
  if (repositoryUrl.startsWith("-") || destinationPath.startsWith("-")) {
    return invalid("The repository URL and destination must not be interpretable as git options.");
  }
  if (!isSafeGitPositional(repositoryUrl) || !isSafeGitPositional(destinationPath)) {
    return invalid("The repository URL and destination must be non-empty.");
  }
  const reader =
    run.onProgress === undefined ? undefined : createCloneProgressReader(run.onProgress);
  const result = await runner(["clone", "--progress", "--", repositoryUrl, destinationPath], {
    cwd: dirname(destinationPath),
    maxBytes: MAX_OUTPUT_BYTES,
    timeoutMs: CLONE_DISCOVERY_TIMEOUT_MS,
    stallTimeoutMs: CLONE_STALL_TIMEOUT_MS,
    ...(reader === undefined ? {} : { onOutput: reader }),
    ...(run.signal === undefined ? {} : { abortSignal: run.signal }),
    ...(run.githubCredentialWebUrls === undefined
      ? {}
      : { githubCredentialWebUrls: run.githubCredentialWebUrls }),
  });
  return classifyCloneOutcome(result, run.connectionHint === true);
};

interface CloneFailureShape {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

// One row per reason the shared classifier can produce. TOTAL over the vocabulary minus "none": a new
// remote failure reason is a COMPILE error here, so it can never inherit an existing row's meaning —
// which is exactly how an unreachable host used to be reported as "check the URL and credentials" and
// an over-cap run as a timeout. Every message is content-free: it names the class of failure and the
// operator's next step, never the git output, the URL, or a credential (the raw text stays in the
// spawn boundary and is not carried anywhere).
const CLONE_FAILURE: Readonly<Record<Exclude<GitRemoteFailureReason, "none">, CloneFailureShape>> =
  {
    "git-missing": {
      status: 503,
      code: "GIT_UNAVAILABLE",
      message: "Git is not available on this host.",
    },
    "credential-discovery-unavailable": {
      status: 409,
      code: "GIT_CLONE_FAILED",
      message:
        "Git credential configuration could not be read safely. Check the installed Git configuration and retry.",
    },
    timeout: {
      status: 504,
      code: "GIT_CLONE_TIMEOUT",
      message:
        "The clone stopped because git reported no progress for 10 minutes. Check the network connection and try again.",
    },
    cancelled: {
      // The bounded caller aborted the clone (usually because the originating request
      // disconnected). Not a byte-cap event and not a timeout — reported as a request-scope
      // cancellation so operators do not misdiagnose it as an output-cap failure.
      status: 499,
      code: "GIT_CLONE_CANCELLED",
      message: "Repository clone was cancelled before it finished.",
    },
    "output-truncated": {
      status: 409,
      code: "GIT_CLONE_OUTPUT_TRUNCATED",
      message:
        "Repository clone produced more output than the bounded execution window admits and was stopped.",
    },
    "remote-unavailable": {
      status: 503,
      code: "GIT_CLONE_REMOTE_UNAVAILABLE",
      message:
        "The remote host could not be reached. Check the network connection and the host name.",
    },
    "auth-failed": {
      status: 409,
      code: "GIT_CLONE_AUTH_FAILED",
      message: "The remote rejected the credentials for this repository.",
    },
    "permission-denied": {
      status: 409,
      code: "GIT_CLONE_PERMISSION_DENIED",
      message: "The remote refused access to this repository for the configured identity.",
    },
    "repository-not-found": {
      status: 409,
      code: "GIT_CLONE_NOT_FOUND",
      message: "The remote repository does not exist or is not visible to the configured identity.",
    },
    "untrusted-host-key": {
      status: 409,
      code: "GIT_CLONE_HOST_KEY_UNTRUSTED",
      message: "The remote host's SSH key is not trusted on this machine.",
    },
    "unsafe-repository": {
      status: 409,
      code: "GIT_CLONE_UNSAFE_REPOSITORY",
      message: "Git refused the destination because of repository ownership.",
    },
    "not-a-repository": {
      status: 409,
      code: "GIT_CLONE_FAILED",
      message: "Repository clone failed. Check the URL, credentials, and destination path.",
    },
    "git-error": {
      status: 409,
      code: "GIT_CLONE_FAILED",
      message: "Repository clone failed. Check the URL, credentials, and destination path.",
    },
  };

/**
 * Pure projection from ONE bounded clone run to its HTTP outcome; `null` means the clone succeeded.
 * Exported so the mapping is testable without spawning git.
 */
export function classifyCloneOutcome(
  result: GitProcessResult,
  connectionHint = false,
): RouteResult | null {
  const reason = classifyGitRemoteFailure(result);
  if (reason === "none") return null;
  const needsPod =
    connectionHint &&
    (reason === "auth-failed" ||
      reason === "permission-denied" ||
      reason === "repository-not-found");
  const failure = needsPod ? PRIVATE_NEEDS_POD : CLONE_FAILURE[reason];
  return { status: failure.status, body: errorBody(failure.code, failure.message) };
}

// A GitHub host answered "no": the repository is private, or not reachable with the machine's own
// Git sign-in, and Keiko uses the person's GitHub connection only for repositories of their Pods.
const PRIVATE_NEEDS_POD: CloneFailureShape = {
  status: 409,
  code: "GIT_CLONE_PRIVATE_NEEDS_POD",
  message:
    "The repository is private or not visible. Add it to a GitHub Pod in Knowledge Pods so Keiko can use your GitHub connection.",
};

// KEIKO-0341: map each typed body-validation error to its own distinguishable
// 400-response, so an operator debugging a failed clone can tell "malformed JSON"
// from "missing repositoryUrl" from "wrong shape" without the correlation id.
function bodyValidationErrorResponse(error: unknown): RouteResult | undefined {
  if (
    error instanceof MalformedJsonBodyError ||
    error instanceof NotAnObjectBodyError ||
    error instanceof MissingFieldError ||
    error instanceof InvalidFieldTypeError
  ) {
    return { status: 400, body: errorBody("BAD_REQUEST", error.message) };
  }
  return undefined;
}

/**
 * Answers a clone that threw: an expected refusal (oversized body, invalid request, store refusal)
 * with its typed status, and every other failure with an opaque error whose correlation id ties it
 * to the redacted diagnostic `reportCloneFailure` records.
 */
function reportCloneError(ctx: RouteContext, deps: UiHandlerDeps, error: unknown): RouteResult {
  if (error instanceof RepositoryDnsError) {
    return refusedClone(
      "REPOSITORY_HOST_UNVERIFIED",
      UNVERIFIED_HOST_MESSAGE,
      reportCloneFailure(ctx, deps, error),
    );
  }
  if (error instanceof BodyTooLargeError) {
    return { status: 413, body: errorBody("PAYLOAD_TOO_LARGE", "Request body is too large.") };
  }
  if (error instanceof UiStoreError) {
    return {
      status: error.status,
      body: errorBody(error.code, redactedErrorMessage(error.message, deps)),
    };
  }
  const typed = bodyValidationErrorResponse(error);
  if (typed !== undefined) return typed;
  const correlationId = reportCloneFailure(ctx, deps, error);
  return {
    status: 400,
    body: errorBody("BAD_REQUEST", "The clone request is invalid.", correlationId),
  };
}

interface CloneRequest {
  readonly repositoryUrl: string;
  readonly destination: string;
  readonly name: string | undefined;
}

async function validatedCloneRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  lookup: RepositoryDnsLookup,
): Promise<CloneRequest | RouteResult> {
  const body = await readJsonObject(ctx.req);
  const repositoryUrl = requireString(body, "repositoryUrl");
  const destinationInput = requireString(body, "destinationPath");
  const name = optionalString(body, "name");
  if (!repositoryUrlWellFormed(repositoryUrl)) {
    return refusedClone(
      "REPOSITORY_URL_INVALID",
      "Repository URL must be HTTPS, SSH, or git@host:path without embedded secrets.",
    );
  }
  // A well-formed address refused for its host (a loopback or private literal, or a name that
  // resolves to one) is named as such, never as a malformed address.
  if (!(await repositoryDnsAllowed(repositoryUrl, lookup)))
    return refusedClone("REPOSITORY_HOST_UNVERIFIED", UNVERIFIED_HOST_MESSAGE);
  const destination = await assertDestination(destinationInput, ctx.correlationId);
  if (typeof destination !== "string") return destination;
  assertUiDbOutsideProject(deps.uiDbPath, destination);
  return { repositoryUrl, destination, name };
}

interface CloneEffects {
  readonly cloneRunner: CloneRepositoryRunner;
  readonly activityLog: ServerLogSink;
  readonly signal: AbortSignal;
  readonly onProgress?: ((progress: CloneProgress) => void) | undefined;
}

const CREDENTIAL_UNAVAILABLE_MESSAGE =
  "Keiko could not prepare your GitHub connection for this clone. Check the connection in Knowledge Pods and try again.";

// The clone creates the destination folder, which did not exist when the request was admitted, so
// whatever is there after a clone that did not finish is this clone's partial result and nothing
// else. A failed removal is reported, never silent.
async function removePartialClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  destination: string,
): Promise<void> {
  try {
    await rm(destination, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    reportCloneFailure(ctx, deps, error);
  }
}

async function runClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  request: CloneRequest,
  effects: CloneEffects,
): Promise<RouteResult | null> {
  const correlationId = ctx.correlationId ?? randomUUID();
  const plan: CloneCredentialPlan = planCloneCredential(deps, request.repositoryUrl, {
    signal: effects.signal,
    correlationId,
  });
  if (plan.kind === "unavailable")
    return {
      status: 409,
      body: errorBody("GIT_CLONE_AUTH_FAILED", CREDENTIAL_UNAVAILABLE_MESSAGE),
    };
  const observe = (runner: GitProcessRunner): GitProcessRunner =>
    observedGitRunner(runner, effects.activityLog, ctx.correlationId);
  const run: CloneRun = {
    signal: effects.signal,
    onProgress: effects.onProgress,
    ...(plan.kind === "machine"
      ? {
          githubCredentialWebUrls: plan.githubCredentialWebUrls,
          connectionHint: plan.connectionHost,
        }
      : {}),
  };
  const result = await effects.cloneRunner(
    plan.kind === "connection" ? plan.repositoryUrl : request.repositoryUrl,
    request.destination,
    plan.kind === "connection" ? plan.runner(observe) : observe(defaultGitNetworkProcessRunner),
    run,
  );
  if (result !== null || effects.signal.aborted)
    await removePartialClone(ctx, deps, request.destination);
  return result;
}

async function registerClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  request: CloneRequest,
): Promise<RouteResult> {
  const normalizedPath = validateProjectPath(request.destination, { mustExist: true });
  // Registration owns the paired project + single-root manifest transaction. Only after that
  // durable membership exists do we return the cloned repository to the Git client.
  const project = deps.store.createProject(normalizedPath, request.name);
  return {
    status: 201,
    body: { project: await projectWithWorkspaceAvailability(deps.store, project, ctx) },
  };
}

async function executeClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  request: CloneRequest,
  effects: CloneEffects,
): Promise<RouteResult> {
  try {
    const failed = await runClone(ctx, deps, request, effects);
    if (failed !== null) return failed;
    if (effects.signal.aborted)
      return { status: 499, body: errorBody("GIT_CLONE_CANCELLED", "The clone was cancelled.") };
    return await registerClone(ctx, deps, request);
  } catch (error) {
    await removePartialClone(ctx, deps, request.destination);
    return reportCloneError(ctx, deps, error);
  }
}

function wantsEventStream(ctx: RouteContext): boolean {
  return acceptsEventStream(ctx.req.headers.accept);
}

// Closing the stream is the person's Cancel: the same controller that a stalled reader aborts stops
// git and removes the partial folder.
async function streamClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  request: CloneRequest,
  base: Pick<CloneEffects, "cloneRunner" | "activityLog">,
  controller: AbortController,
): Promise<HandlerOutcome> {
  const { res } = ctx;
  openSseResponse(res, { openFrame: false, correlationId: ctx.correlationId });
  startSseHeartbeat(res);
  const frame = (event: string, data: unknown): void => {
    writeSseFrame(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, controller);
  };
  const result = await executeClone(ctx, deps, request, {
    ...base,
    signal: controller.signal,
    onProgress: (progress) => {
      frame("progress", progress);
    },
  });
  if (!res.destroyed) {
    frame(result.status < 300 ? "result" : "failure", { status: result.status, body: result.body });
    res.end();
  }
  return STREAMING;
}

export function createCloneRepositoryHandler(
  cloneRunner: CloneRepositoryRunner = cloneRepository,
  activityLog: ServerLogSink = processServerLogSink(),
  lookup: RepositoryDnsLookup = defaultRepositoryDnsLookup,
): (ctx: RouteContext, deps: UiHandlerDeps) => Promise<HandlerOutcome> {
  return async (ctx: RouteContext, deps: UiHandlerDeps): Promise<HandlerOutcome> => {
    if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
      return forbidden("A paired app session is required.");
    try {
      const request = await validatedCloneRequest(ctx, deps, lookup);
      if ("status" in request) return request;
      // A closed connection before the answer is the person's Cancel (or a lost browser): git stops.
      const controller = new AbortController();
      ctx.res.on("close", () => {
        if (!ctx.res.writableFinished) controller.abort();
      });
      if (wantsEventStream(ctx))
        return await streamClone(ctx, deps, request, { cloneRunner, activityLog }, controller);
      return await executeClone(ctx, deps, request, {
        cloneRunner,
        activityLog,
        signal: controller.signal,
      });
    } catch (error) {
      return reportCloneError(ctx, deps, error);
    }
  };
}

export const handleCloneRepository = createCloneRepositoryHandler();
