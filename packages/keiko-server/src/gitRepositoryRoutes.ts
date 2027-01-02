import { machineTransport } from "./gitMachineTransport.js";
import { lookup as lookupHost } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, rm, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { IncomingMessage } from "node:http";
import { readBoundedRequestBody, RequestBodyTooLargeError } from "./bounded-request-body.js";
import type { HandlerOutcome, RouteContext, RouteResult } from "./routes.js";
import type { UiHandlerDeps } from "./deps.js";
import { errorBody, STREAMING } from "./routes.js";
import { acceptsEventStream, openSseResponse, startSseHeartbeat } from "./sse.js";
import { writeSseFrame } from "./sse-write.js";
import { createCloneProgressReader, type CloneProgress } from "./gitCloneProgress.js";
import { planCloneCredential, type CloneCredentialPlan } from "./gitCloneCredential.js";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { pathDenialCauseAsync, pathDeniedAsyncRecorded } from "./files-deny.js";
import { insideKeikoDataFolderAsync } from "./launch-directory.js";
import { uiDbOverlapsProject, UiStoreError, validateProjectPath } from "./store/index.js";
import { projectWithWorkspaceAvailability } from "./workspace-root-membership.js";
import {
  classifyGitRemoteFailure,
  createGitConnectorCheckoutRunner,
  defaultGitNetworkProcessRunner,
  classifyWorkspaceRemoteHost,
  defaultGitProcessRunner,
  isSafeGitPositional,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
  type GitRemoteFailureReason,
} from "@oscharko-dev/keiko-git";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { stripTrailingSlashes } from "./embedding-provider-identity.js";
import { observedGitRunner } from "./gitProcessActivity.js";
import type { ServerLogSink } from "./observability/index.js";
import { processServerLogSink } from "./process-log-sink.js";
import {
  hasOwnGitDirectory,
  nothingIsAt,
  publishStagedClone,
  type PublishFailureReason,
  withoutTrailingSeparators,
} from "./gitClonePublish.js";
import { recordCloneOutcome, type CloneOutcome as CloneEnd } from "./gitCloneActivity.js";

const MAX_BODY_BYTES = 32 * 1024;
// `clone --progress` writes an update per second for the whole transfer, so the captured output
// has room for a day of it; the run is never ended by its length, only by its silence.
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
// A clone has no total time limit (a large repository is healthy work). Only a git process that
// writes nothing at all, not even a progress update, for this long is treated as hung.
export const CLONE_STALL_TIMEOUT_MS = 10 * 60_000;
// Bounds credential discovery only; the clone itself is bounded by its silence.
const CLONE_DISCOVERY_TIMEOUT_MS = 120_000;

// Two Pods hold this repository, so no connection was chosen: telling the person to add it to a Pod
// would be wrong, they must keep it in one. The connection-unavailable sentence in the dialog names
// the place to fix it (Knowledge Pods).
const AMBIGUOUS_POD: CloneFailureShape = {
  status: 409,
  code: "GIT_CLONE_POD_AMBIGUOUS",
  message:
    "More than one GitHub Pod holds this repository, so Keiko did not choose a connection. Keep it in one Pod in Knowledge Pods and try again.",
};

// A Pod holds the repository but its connection was replaced or removed (or its generation moved): the
// person must repair the connection, not add the repository again.
const OUTDATED_POD: CloneFailureShape = {
  status: 409,
  code: "GIT_CLONE_CONNECTION_UNAVAILABLE",
  message:
    "The GitHub Pod that holds this repository is out of date, so Keiko cannot use its connection. Check the connection in Knowledge Pods and try again.",
};

const POD_STATE_FAILURE: Readonly<Record<"ambiguous" | "outdated", CloneFailureShape>> = {
  ambiguous: AMBIGUOUS_POD,
  outdated: OUTDATED_POD,
};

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

// The route's correlation id travels to the bounded reader, so an oversized clone body's rejection
// line joins the timeline of the request that answered 413 (#4667).
async function readJsonObject(
  req: IncomingMessage,
  correlationId: string | undefined,
): Promise<Record<string, unknown>> {
  const raw = await readBoundedRequestBody(req, MAX_BODY_BYTES, undefined, correlationId);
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
  | "DESTINATION_HOLDS_CLONE"
  | "DESTINATION_INVALID"
  | "DESTINATION_DENIED";

const CLONE_REFUSAL_STATUS: Readonly<Record<CloneRefusalCode, number>> = {
  REPOSITORY_URL_INVALID: 400,
  REPOSITORY_HOST_UNVERIFIED: 403,
  DESTINATION_EXISTS: 409,
  DESTINATION_HOLDS_CLONE: 409,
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

// A destination that is anything at all is refused, and a symbolic link (dangling or not) is named
// as one: the clone must never land at a link's target.
async function destinationTaken(
  destination: string,
  repositoryUrl: string,
  correlationId: string | undefined,
): Promise<RouteResult | null> {
  let info: Stats;
  try {
    info = await lstat(destination);
  } catch (error) {
    // Expected: nothing is there, and the finished clone creates the final directory. Any other
    // refusal is no proof of a free destination: the clone's own failure path records it.
    if (nothingIsAt(error)) return null;
    throw error;
  }
  if (info.isSymbolicLink())
    return refusedClone("DESTINATION_INVALID", "Destination path must not be a symbolic link.");
  // A clone whose publication finished after the person's Cancel stays in its folder, unregistered:
  // the next attempt is told that, not only that the path exists.
  return (await holdsRequestedClone(destination, repositoryUrl, correlationId))
    ? refusedClone("DESTINATION_HOLDS_CLONE", DESTINATION_HOLDS_CLONE_MESSAGE)
    : refusedClone("DESTINATION_EXISTS", "Destination path already exists.");
}

const DESTINATION_HOLDS_CLONE_MESSAGE =
  "This folder already holds a clone of this repository. Add it with Open local repository.";

function comparableRepositoryAddress(address: string): string {
  return stripTrailingSlashes(address.trim())
    .replace(/\.git$/iu, "")
    .toLowerCase();
}

// The folder is this request's clone only when it has its own repository whose configured origin is
// the requested address. Git only reads the repository's own configuration; anything else (no
// repository, no origin, another address, an unreadable folder) keeps the plain "exists" refusal.
async function holdsRequestedClone(
  destination: string,
  repositoryUrl: string,
  correlationId: string | undefined,
): Promise<boolean> {
  // A folder Keiko may not read cannot be shown to hold the clone, so it keeps "exists" as well.
  if (!(await hasOwnGitDirectory(destination).catch((): boolean => false))) return false;
  const read = observedGitRunner(defaultGitProcessRunner, processServerLogSink(), correlationId);
  const origin = await read(["config", "--local", "--get", "remote.origin.url"], {
    cwd: destination,
    maxBytes: 4096,
    timeoutMs: 10_000,
    expectedExitCodes: [1],
  });
  return (
    origin.exitCode === 0 &&
    !origin.truncated &&
    comparableRepositoryAddress(origin.stdout) === comparableRepositoryAddress(repositoryUrl)
  );
}

async function assertDestination(
  candidate: string,
  repositoryUrl: string,
  correlationId: string | undefined,
): Promise<RouteResult | string> {
  if (!isAbsolute(candidate))
    return refusedClone("DESTINATION_INVALID", "Destination path must be absolute.");
  // `app/` names the same entry as `app`: a trailing separator would make the OS follow a link.
  const normalized = withoutTrailingSeparators(normalize(candidate));
  if (await pathDeniedAsyncRecorded(normalized, correlationId)) {
    return refusedClone(
      "DESTINATION_DENIED",
      "The destination path is excluded from Keiko's safe repository surface.",
    );
  }
  const taken = await destinationTaken(normalized, repositoryUrl, correlationId);
  if (taken !== null) return taken;
  const parent = dirname(normalized);
  if (await cloneParentDenied(parent, correlationId)) {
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
  /**
   * The host is a GitHub host: a refusal also tells the person how a private repository is reached.
   * `"ambiguous"`: more than one Pod holds the repository, so no connection was chosen.
   * `"outdated"`: a Pod holds it but is no longer current.
   */
  readonly connectionHint?: CloneConnectionHint | undefined;
  /**
   * A connected clone transfers with an isolated Git (no checkout) and checks the files out with this
   * runner, under the person's configuration and with no credential.
   */
  readonly checkoutRunner?: GitProcessRunner | undefined;
  /**
   * A machine clone whose transfer finished but whose checkout failed (typically a configured filter
   * driver such as Git LFS without its program) checks the files out again with this runner, which
   * neutralizes every filter driver and runs no network: the clone is kept, large files stay pointers,
   * and a checkout that fails again for another reason is reported as that checkout's failure.
   */
  readonly filterRecoveryRunner?: GitProcessRunner | undefined;
  /** The checkout neutralized configured filter drivers (Git LFS): large files may be pointers. */
  readonly onFiltersSkipped?: (() => void) | undefined;
  readonly onRedirect?: ((address: string) => void) | undefined;
}

export type CloneConnectionHint = boolean | "ambiguous" | "outdated";

export type CloneRepositoryRunner = (
  repositoryUrl: string,
  destinationPath: string,
  runner: GitProcessRunner,
  run?: CloneRun,
) => Promise<CloneOutcome>;

/** `null` is success; a result is the HTTP answer of a clone that did not finish. */
export type CloneOutcome = RouteResult | null;

// Fail closed at the spawn boundary: neither positional may be option-like, so a hostile URL or
// destination can never be re-read by git as `--upload-pack`/`--exec`/… even though `--` already
// separates them. The dash checks are written inline (not only via isSafeGitPositional, which
// guards the upstream URL allow-list) so the barrier sits directly on the dataflow into the
// spawn — a leading-dash value cannot reach the git argv.
function refusedPositionals(repositoryUrl: string, destinationPath: string): RouteResult | null {
  if (repositoryUrl.startsWith("-") || destinationPath.startsWith("-")) {
    return invalid("The repository URL and destination must not be interpretable as git options.");
  }
  if (!isSafeGitPositional(repositoryUrl) || !isSafeGitPositional(destinationPath)) {
    return invalid("The repository URL and destination must be non-empty.");
  }
  return null;
}

// Clone goes through the shared hardened runner (single spawn path, byte cap, stall bound with
// SIGTERM→SIGKILL escalation) with the credential-capable network env.
const cloneRepository: CloneRepositoryRunner = async function cloneRepository(
  repositoryUrl: string,
  destinationPath: string,
  runner: GitProcessRunner,
  run: CloneRun = {},
): Promise<CloneOutcome> {
  const refused = refusedPositionals(repositoryUrl, destinationPath);
  if (refused !== null) return refused;
  const reader =
    run.onProgress === undefined ? undefined : createCloneProgressReader(run.onProgress);
  const result = await runner(["clone", "--progress", "--", repositoryUrl, destinationPath], {
    cwd: dirname(destinationPath),
    maxBytes: MAX_OUTPUT_BYTES,
    timeoutMs: CLONE_DISCOVERY_TIMEOUT_MS,
    stallTimeoutMs: CLONE_STALL_TIMEOUT_MS,
    ...(reader === undefined ? {} : { onOutput: reader }),
    ...(run.onRedirect === undefined ? {} : { onRedirect: run.onRedirect }),
    ...(run.signal === undefined ? {} : { abortSignal: run.signal }),
    ...(run.githubCredentialWebUrls === undefined
      ? {}
      : { githubCredentialWebUrls: run.githubCredentialWebUrls }),
  });
  return await afterTransfer(destinationPath, result, run, reader);
};

// What a transfer Git ran leaves: its failure, the checkout of a connected transfer, or a filter-free
// checkout of a machine clone whose files were all transferred but whose checkout stopped in a filter.
async function afterTransfer(
  destinationPath: string,
  result: GitProcessResult,
  run: CloneRun,
  reader: ReturnType<typeof createCloneProgressReader> | undefined,
): Promise<CloneOutcome> {
  const transferred = classifyCloneOutcome(result, run.connectionHint);
  if (transferred !== null) {
    const recovery = run.filterRecoveryRunner;
    if (recovery === undefined || !checkoutFailedAfterTransfer(result)) return transferred;
    // Git's line alone proves nothing (see below): only a folder that holds its own repository is
    // checked out again; any other folder keeps the failure of its transfer.
    return (await hasOwnGitDirectory(destinationPath))
      ? await checkoutTransferred(destinationPath, recovery, run, reader)
      : transferred;
  }
  if (run.checkoutRunner === undefined) return null;
  // An empty repository needs no special case here: the checkout runner answers an unborn HEAD as a
  // finished checkout. Nothing is read from the transfer's stderr, which a remote can fill.
  // A transfer that left no repository is never checked out: the publication refuses the folder.
  if (!(await hasOwnGitDirectory(destinationPath))) return null;
  return await checkoutTransferred(destinationPath, run.checkoutRunner, run, reader);
}

// Git's own line (LC_ALL=C) for a clone whose transfer finished and whose checkout then failed. A
// remote's sideband lines start with "remote: ", but an SSH server's stderr and an HTTP `ERR` packet
// with a line break reach Git's stderr unprefixed, so a server CAN print this line: the line only
// asks for a recovery, and the folder's own repository decides whether one runs. What stopped the checkout is not read from the text around it: a filter driver fails in
// shapes that depend on the driver and the shell (`smudge filter lfs failed`, `filter-process: ...
// command not found` followed by `the remote end hung up unexpectedly`, an external filter's exit).
// The recovery checkout decides instead: it neutralizes every filter driver, runs no network, and
// counts the drivers that a checked-out path really names; a checkout that fails again is reported
// as that checkout's own failure.
const CLONE_CHECKOUT_FAILED = "warning: Clone succeeded, but checkout failed.";

function checkoutFailedAfterTransfer(result: GitProcessResult): boolean {
  if (result.exitCode === 0 || result.truncated || result.aborted === true) return false;
  return (
    result.machineCheckoutFailed === true ||
    result.stderr.split(/[\r\n]+/u).includes(CLONE_CHECKOUT_FAILED)
  );
}

// The checkout of a connected clone has no network and writes only its own progress; a very large
// work tree is healthy work, so the bound is the person's cancel and the work-ending ceiling.
const CHECKOUT_TIMEOUT_MS = 480 * 60_000;

async function checkoutTransferred(
  destinationPath: string,
  checkout: GitProcessRunner,
  run: CloneRun,
  reader: ReturnType<typeof createCloneProgressReader> | undefined,
): Promise<CloneOutcome> {
  const result = await checkout(["checkout", "--progress", "-f"], {
    cwd: destinationPath,
    maxBytes: MAX_OUTPUT_BYTES,
    timeoutMs: CHECKOUT_TIMEOUT_MS,
    ...(reader === undefined ? {} : { onOutput: reader }),
    ...(run.signal === undefined ? {} : { abortSignal: run.signal }),
  });
  const failed = classifyCheckoutOutcome(result);
  if (failed === null && (result.skippedFilterDrivers ?? 0) > 0) run.onFiltersSkipped?.();
  return failed;
}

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
    "transport-unavailable": {
      status: 409,
      code: "GIT_CLONE_FAILED",
      message:
        "Git could not use the proxy, certificate or address rewrite settings for this address. No transfer started. A rewrite rule that carries a password is not supported.",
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
    "certificate-not-trusted": {
      status: 409,
      code: "GIT_CLONE_CERTIFICATE_NOT_TRUSTED",
      message:
        "The remote server's certificate is not trusted on this machine. Check the company certificate and proxy settings and try again.",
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

// A checkout runs locally, with no network: its output names repository files and filter programs,
// so remote phrases (`publickey`, `denied`) in it say nothing about credentials. Only Keiko's own
// stops are read from it; any other failure is a local checkout failure.
const CHECKOUT_FAILED: CloneFailureShape = {
  status: 409,
  code: "GIT_CLONE_FAILED",
  message:
    "The repository was transferred, but Keiko could not check out its files into the folder. Check the free disk space and the file names in the repository, then try again.",
};

export function classifyCheckoutOutcome(result: GitProcessResult): RouteResult | null {
  if (result.exitCode === 0 && !result.truncated) return null;
  const reason = classifyGitRemoteFailure(result);
  if (reason === "none") return null;
  const failure =
    reason === "cancelled" || reason === "timeout" || reason === "output-truncated"
      ? CLONE_FAILURE[reason]
      : CHECKOUT_FAILED;
  return { status: failure.status, body: errorBody(failure.code, failure.message) };
}

/**
 * Pure projection from ONE bounded clone run to its HTTP outcome; `null` means the clone succeeded.
 * Exported so the mapping is testable without spawning git.
 */
export function classifyCloneOutcome(
  result: GitProcessResult,
  connectionHint: CloneConnectionHint | undefined = false,
): RouteResult | null {
  // A run Git itself finished with exit 0 and nothing cut is a clone, whatever its output says: Git
  // prints `Cloning into '<destination>'`, and a destination or a remote banner can contain a
  // phrase the failure classifier knows (`publickey`, `denied`). Matching phrases first deleted such
  // a clone and called it a credential failure.
  if (result.exitCode === 0 && !result.truncated) return null;
  const reason = classifyGitRemoteFailure(result);
  if (reason === "none") return null;
  const needsPod =
    connectionHint !== false &&
    (reason === "auth-failed" ||
      reason === "permission-denied" ||
      reason === "repository-not-found");
  const hinted =
    typeof connectionHint === "string" ? POD_STATE_FAILURE[connectionHint] : PRIVATE_NEEDS_POD;
  const failure = needsPod ? hinted : CLONE_FAILURE[reason];
  return { status: failure.status, body: errorBody(failure.code, failure.message) };
}

// A GitHub host answered "no": the repository is private, or not reachable. Keiko never lends this
// computer's own Git sign-in to GitHub (the helpers for GitHub hosts are cleared), and Pods are the one
// place a GitHub connection is configured, so without a connection a private github.com repository
// needs a GitHub Pod.
const PRIVATE_NEEDS_POD: CloneFailureShape = {
  status: 409,
  code: "GIT_CLONE_PRIVATE_NEEDS_POD",
  message:
    "The repository is private or not visible. Keiko does not use this computer's Git sign-in for GitHub, so a private repository needs a GitHub Pod: connect GitHub and add the repository to a Pod in Knowledge Pods.",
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
  if (error instanceof RequestBodyTooLargeError) {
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
  const body = await readJsonObject(ctx.req, ctx.correlationId);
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
  const destination = await assertDestination(destinationInput, repositoryUrl, ctx.correlationId);
  if (typeof destination !== "string") return destination;
  // A folder in or around Keiko's own data is a destination the person replaces, never a bad request.
  if (uiDbOverlapsProject(deps.uiDbPath, destination))
    return refusedClone("DESTINATION_DENIED", "The destination path overlaps Keiko's own data.");
  return { repositoryUrl, destination, name };
}

interface CloneEffects {
  readonly cloneRunner: CloneRepositoryRunner;
  readonly activityLog: ServerLogSink;
  readonly signal: AbortSignal;
  readonly onProgress?: ((progress: CloneProgress) => void) | undefined;
  readonly onRedirect?: ((address: string) => void) | undefined;
}

const CREDENTIAL_UNAVAILABLE_MESSAGE =
  "Keiko could not prepare your GitHub connection for this clone. Check the connection in Knowledge Pods and try again.";

/** What the Git phase of one clone left: its answer when it did not finish, and what it learned. */
interface GitPhase {
  readonly failed: RouteResult | null;
  readonly end: CloneEnd;
  readonly removed: boolean;
  readonly connected: boolean;
  readonly filtersSkipped: boolean;
  /** Rename attempts the publish made; absent when the run never reached it. */
  readonly publishAttempts?: number;
}

// Clones in this process, by destination: a second request for a path that is being cloned is
// refused instead of racing the first one for it.
const CLONES_IN_FLIGHT = new Set<string>();

// Only the private staging folder of THIS run is ever removed: it was created by this run's own
// non-recursive `mkdir` under a name nobody else chooses, so nothing a person or another process put
// at the destination can be deleted. A failed removal is reported, never silent.
async function removeStaging(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  staging: string,
): Promise<boolean> {
  try {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch (error) {
    reportCloneFailure(ctx, deps, error);
    return false;
  }
}

function reportCloneFailedResult(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: unknown,
): RouteResult {
  const correlationId = reportCloneFailure(ctx, deps, error);
  return {
    status: 409,
    body: errorBody(
      "GIT_CLONE_FAILED",
      "Repository clone failed. Check the URL, credentials, and destination path.",
      correlationId,
    ),
  };
}

interface CloneTransfer {
  readonly failed: RouteResult | null;
  readonly end: CloneEnd;
  readonly connected: boolean;
  readonly filtersSkipped: boolean;
}

const CONNECTION_UNAVAILABLE: CloneTransfer = {
  failed: {
    status: 409,
    body: errorBody("GIT_CLONE_CONNECTION_UNAVAILABLE", CREDENTIAL_UNAVAILABLE_MESSAGE),
  },
  end: "connection-unavailable",
  connected: false,
  filtersSkipped: false,
};

function podHint(plan: Extract<CloneCredentialPlan, { kind: "machine" }>): CloneConnectionHint {
  if (plan.podAmbiguous === true) return "ambiguous";
  return plan.podOutdated === true ? "outdated" : plan.connectionHost;
}

function machineCloneRunner(
  deps: UiHandlerDeps,
  effects: CloneEffects,
  correlationId: string,
): GitProcessRunner {
  const transport = machineTransport(deps, effects.activityLog, correlationId);
  return observedGitRunner(
    (args, options) => defaultGitNetworkProcessRunner(args, { ...options, transport }),
    effects.activityLog,
    correlationId,
  );
}

async function runClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  request: CloneRequest,
  staging: string,
  effects: CloneEffects,
  carried: { connected: boolean },
): Promise<CloneTransfer> {
  const correlationId = ctx.correlationId ?? randomUUID();
  const plan: CloneCredentialPlan = planCloneCredential(deps, request.repositoryUrl, {
    signal: effects.signal,
    correlationId,
  });
  if (plan.kind === "unavailable") return CONNECTION_UNAVAILABLE;
  const observe = (runner: GitProcessRunner): GitProcessRunner =>
    observedGitRunner(runner, effects.activityLog, correlationId);
  let filtersSkipped = false;
  const run: CloneRun = {
    signal: effects.signal,
    onProgress: effects.onProgress,
    onRedirect: effects.onRedirect,
    onFiltersSkipped: (): void => {
      filtersSkipped = true;
    },
    ...(plan.kind === "machine"
      ? {
          githubCredentialWebUrls: plan.githubCredentialWebUrls,
          connectionHint: podHint(plan),
          filterRecoveryRunner: observe(createGitConnectorCheckoutRunner()),
        }
      : { checkoutRunner: plan.checkoutRunner(observe) }),
  };
  // The credential carries the transfer from the moment the connected runner is handed to Git, even
  // when that run then throws.
  carried.connected = plan.kind === "connection";
  const failed = await effects.cloneRunner(
    plan.kind === "connection" ? plan.repositoryUrl : request.repositoryUrl,
    staging,
    plan.kind === "connection"
      ? plan.runner(observe)
      : machineCloneRunner(deps, effects, correlationId),
    run,
  );
  return {
    failed,
    end: failed?.status === 499 ? "cancelled" : "failed",
    connected: carried.connected,
    filtersSkipped,
  };
}

const PUBLISH_FAILED_MESSAGES: Readonly<Record<PublishFailureReason, string>> = {
  busy: "The repository was cloned, but Keiko could not move it to its destination because the folder is in use. The finished clone is kept at",
  other:
    "The repository was cloned, but Keiko could not move it to its destination. The finished clone is kept at",
};

interface PublishOutcome {
  readonly failed: RouteResult | null;
  readonly end: CloneEnd;
  readonly keep: boolean;
  readonly attempts: number;
}

// The finished clone takes its place with a rename that retries a transient lock: an existing
// non-empty folder, a file or a dangling link at the destination refuses it, so nothing there is
// replaced or removed. A clone that could not be moved is KEPT where it is and named to the person.
async function publishClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  staging: string,
  destination: string,
): Promise<PublishOutcome> {
  const published = await publishStagedClone(staging, destination);
  const { attempts } = published;
  if (published.kind === "published") return { failed: null, end: "cloned", keep: false, attempts };
  if (published.kind === "destination-taken")
    return {
      failed: refusedClone("DESTINATION_EXISTS", "Destination path already exists."),
      end: "destination-taken",
      keep: false,
      attempts,
    };
  const correlationId = reportCloneFailure(ctx, deps, published.error);
  const { reason } = published;
  const failure = errorBody(
    "GIT_CLONE_PUBLISH_FAILED",
    `${PUBLISH_FAILED_MESSAGES[reason]} ${staging}.`,
    correlationId,
  );
  return {
    failed: {
      status: 409,
      body: { error: { ...failure.error, keptClone: { folder: staging, reason } } },
    },
    end: "publish-failed",
    keep: true,
    attempts,
  };
}

const NO_REPOSITORY_MESSAGE =
  "Git finished, but the folder holds no repository, so nothing was added. Check the URL and try again.";

// What a finished Git run may publish: a cancellation the run did not see ends it, and so does a
// staging folder without its own repository (a server can print Git's lines, and Git run in such a
// folder would find a repository above it), so an empty folder is never added as a project.
async function settledTransfer(
  staging: string,
  transfer: CloneTransfer,
  signal: AbortSignal,
): Promise<CloneTransfer> {
  if (transfer.failed !== null) return transfer;
  if (signal.aborted)
    return {
      ...transfer,
      failed: { status: 499, body: errorBody("GIT_CLONE_CANCELLED", "The clone was cancelled.") },
      end: "cancelled",
    };
  if (await hasOwnGitDirectory(staging)) return transfer;
  return {
    ...transfer,
    failed: { status: 409, body: errorBody("GIT_CLONE_FAILED", NO_REPOSITORY_MESSAGE) },
    end: "no-repository",
  };
}

// The Git phase: clone into a private staging folder beside the destination, then publish it. A
// failure here removes the staging folder and nothing else.
async function transferClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  request: CloneRequest,
  effects: CloneEffects,
): Promise<GitPhase> {
  const staging = join(dirname(request.destination), `.keiko-clone-${randomUUID()}`);
  let created = false;
  let keep = false;
  let publishAttempts: number | undefined;
  const carried = { connected: false };
  let transfer: CloneTransfer = {
    failed: null,
    end: "failed",
    connected: false,
    filtersSkipped: false,
  };
  try {
    // Created with the mode `git clone` itself would give the folder (the process umask decides): the
    // staging folder becomes the person's project root by one rename, so it must not stay 0700.
    await mkdir(staging);
    created = true;
    transfer = await settledTransfer(
      staging,
      await runClone(ctx, deps, request, staging, effects, carried),
      effects.signal,
    );
    if (transfer.failed === null) {
      const published = await publishClone(ctx, deps, staging, request.destination);
      transfer = { ...transfer, failed: published.failed, end: published.end };
      keep = published.keep;
      publishAttempts = published.attempts;
    }
  } catch (error) {
    transfer = {
      ...transfer,
      failed: reportGitPhaseError(ctx, deps, error),
      end: "failed",
      connected: carried.connected,
    };
  }
  const removed =
    transfer.failed !== null && created && !keep && (await removeStaging(ctx, deps, staging));
  return { ...transfer, removed, ...(publishAttempts === undefined ? {} : { publishAttempts }) };
}

// The Git phase can throw only for a failure of this run (the staging folder, the credential
// channel); the expected refusals keep their typed answers.
function reportGitPhaseError(ctx: RouteContext, deps: UiHandlerDeps, error: unknown): RouteResult {
  if (error instanceof UiStoreError) return reportCloneError(ctx, deps, error);
  return reportCloneFailedResult(ctx, deps, error);
}

const CLONE_CANCELLED: RouteResult = {
  status: 499,
  body: errorBody("GIT_CLONE_CANCELLED", "The clone was cancelled."),
};

const REGISTRATION_FAILED_MESSAGE =
  "The repository was cloned and kept in its folder, but Keiko could not add it. Open the folder with Open local repository.";

async function registerClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  request: CloneRequest,
  filtersSkipped: boolean,
): Promise<RouteResult> {
  const normalizedPath = validateProjectPath(request.destination, { mustExist: true });
  // Registration owns the paired project + single-root manifest transaction. Only after that
  // durable membership exists do we return the cloned repository to the Git client.
  const project = deps.store.createProject(normalizedPath, request.name, ctx.correlationId);
  return {
    status: 201,
    body: {
      project: await projectWithWorkspaceAvailability(deps.store, project, ctx),
      ...(filtersSkipped ? { notice: "filters-skipped" } : {}),
    },
  };
}

// A finished clone is never deleted for a registration problem: the person keeps the folder and
// is told so. Only the store's own typed refusals keep their status.
function reportRegistrationFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: unknown,
): RouteResult {
  if (error instanceof UiStoreError) return reportCloneError(ctx, deps, error);
  const correlationId = reportCloneFailure(ctx, deps, error);
  return {
    status: 500,
    body: errorBody("GIT_CLONE_REGISTRATION_FAILED", REGISTRATION_FAILED_MESSAGE, correlationId),
  };
}

async function executeClone(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  request: CloneRequest,
  effects: CloneEffects,
): Promise<RouteResult> {
  const correlationId = ctx.correlationId ?? randomUUID();
  const record = (end: CloneEnd, status: number, phase: Partial<GitPhase>): void => {
    recordCloneOutcome(effects.activityLog, correlationId, {
      outcome: end,
      status,
      removed: phase.removed ?? false,
      connected: phase.connected ?? false,
      filtersSkipped: phase.filtersSkipped ?? false,
      ...(phase.publishAttempts === undefined ? {} : { publishAttempts: phase.publishAttempts }),
    });
  };
  const key = normalize(request.destination);
  if (CLONES_IN_FLIGHT.has(key)) {
    const refused = refusedClone(
      "DESTINATION_EXISTS",
      "A clone into this path is already running.",
    );
    record("destination-taken", refused.status, {});
    return refused;
  }
  CLONES_IN_FLIGHT.add(key);
  try {
    const phase = await transferClone(ctx, deps, request, effects);
    if (phase.failed !== null) {
      record(phase.end, phase.failed.status, phase);
      return phase.failed;
    }
    // A Cancel that arrived while the clone was being published still ends the add: nothing is
    // registered for a person who has gone. The published folder is never deleted (it may hold what
    // the person already uses), and the answer says the clone was cancelled.
    if (effects.signal.aborted) {
      record("cancelled", CLONE_CANCELLED.status, phase);
      return CLONE_CANCELLED;
    }
    try {
      const registered = await registerClone(ctx, deps, request, phase.filtersSkipped);
      record("cloned", registered.status, phase);
      return registered;
    } catch (error) {
      const failed = reportRegistrationFailure(ctx, deps, error);
      record("registration-failed", failed.status, phase);
      return failed;
    }
  } finally {
    CLONES_IN_FLIGHT.delete(key);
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
  startSseHeartbeat(res, undefined, undefined, {
    controller,
    correlationId: ctx.correlationId,
  });
  const frame = (event: string, data: unknown): void => {
    writeSseFrame(
      res,
      `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
      controller,
      undefined,
      ctx.correlationId,
    );
  };
  const result = await executeClone(ctx, deps, request, {
    ...base,
    signal: controller.signal,
    onProgress: (progress) => {
      frame("progress", progress);
    },
    onRedirect: (address) => {
      frame("redirect", { address });
    },
  });
  if (!res.destroyed) {
    frame(result.status < 300 ? "result" : "failure", { status: result.status, body: result.body });
    res.end();
  }
  return STREAMING;
}

function cancelledBeforeClone(activityLog: ServerLogSink, correlationId: string): RouteResult {
  recordCloneOutcome(activityLog, correlationId, {
    outcome: "cancelled",
    status: CLONE_CANCELLED.status,
    removed: false,
    connected: false,
    filtersSkipped: false,
  });
  return CLONE_CANCELLED;
}

export function createCloneRepositoryHandler(
  cloneRunner: CloneRepositoryRunner = cloneRepository,
  activityLog: ServerLogSink = processServerLogSink(),
  lookup: RepositoryDnsLookup = defaultRepositoryDnsLookup,
): (ctx: RouteContext, deps: UiHandlerDeps) => Promise<HandlerOutcome> {
  return async (request: RouteContext, deps: UiHandlerDeps): Promise<HandlerOutcome> => {
    if (resolveAppSessionReadAuthority(deps, request.req) === undefined)
      return forbidden("A paired app session is required.");
    // Every line of this clone, including the stream's own, carries one correlation id.
    const correlationId = request.correlationId ?? randomUUID();
    const ctx: RouteContext = { ...request, correlationId };
    // A closed connection before the answer is the person's Cancel (or a lost browser): git stops.
    // The listener is attached before the first await, so a disconnect during the body read, the
    // host lookup or the path checks is not lost.
    const controller = new AbortController();
    ctx.res.on("close", () => {
      if (!ctx.res.writableFinished) controller.abort();
    });
    try {
      const validated = await validatedCloneRequest(ctx, deps, lookup);
      if ("status" in validated) return validated;
      if (controller.signal.aborted) return cancelledBeforeClone(activityLog, correlationId);
      if (wantsEventStream(ctx))
        return await streamClone(ctx, deps, validated, { cloneRunner, activityLog }, controller);
      return await executeClone(ctx, deps, validated, {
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

// A new repository may be cloned beside Keiko's own data: the home folder holds `~/.keiko`, and a
// clone into `~/project` writes nothing of Keiko's. Only a parent that lies inside a data folder is
// refused for that reason; every other denial of the parent stands (#4847).
async function cloneParentDenied(
  parent: string,
  correlationId: string | undefined,
): Promise<boolean> {
  if (
    (await pathDenialCauseAsync(parent)) === "keiko-data-folder" &&
    !(await insideKeikoDataFolderAsync(parent))
  )
    return false;
  return pathDeniedAsyncRecorded(parent, correlationId);
}
