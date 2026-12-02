import {
  GITHUB_REST_API_VERSION,
  githubConnectionEndpoints,
  isSafeAtlassianApiToken,
  verifyGitHubConnection,
  type GitHubConnectionEndpoints,
  type GitHubConnectionFailure,
  type GitHubConnectionProbe,
  type GitHubConnectionVerification,
  type GitHubProbeResult,
} from "@oscharko-dev/keiko-connectors";
import {
  GatewayResponseBodyValidationError,
  gatewayFetch,
  OutboundHttpEgressError,
  readBytesCapped,
  type GatewayFetchOptions,
  type OutboundHttpEgressConfig,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  createSecretSpellingStreamRedactor,
  SecretSpellingOverflowError,
  UnsupportedSecretSpellingError,
} from "@oscharko-dev/keiko-security";
import {
  connectorEgressPolicy,
  isConnectorTlsFailure,
  resolveConnectorAddressClass,
} from "./connectorEgress.js";

const VERIFY_MAX_BYTES = 65_536;
const RESPONSE_HEADERS = [
  "github-authentication-token-expiration",
  "retry-after",
  "x-accepted-github-permissions",
  "x-github-sso",
  "x-oauth-scopes",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
] as const;

interface GitHubGatewayVerificationOptions {
  readonly baseUrl: string;
  readonly resolveToken: () => string | undefined;
  readonly gatewayLog: () => NonNullable<GatewayFetchOptions["log"]>;
  readonly egress?: OutboundHttpEgressConfig;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly correlationId?: string;
}

interface GitHubTargetAdmission {
  readonly endpoints: GitHubConnectionEndpoints;
  readonly addressClass: "public" | "private";
}

type GitHubGatewayVerification =
  | GitHubConnectionFailure
  | (Extract<GitHubConnectionVerification, { status: "verified" }> & {
      readonly target: GitHubTargetAdmission;
    });

class InvalidGitHubToken extends Error {}

function probeHeaders(response: Response): Headers {
  const headers = new Headers();
  for (const name of RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null && value.length <= 2048) headers.set(name, value);
  }
  return headers;
}

function reflectedCredential(text: string, headers: Headers, token: string | undefined): boolean {
  if (token === undefined) return false;
  const floor = createSecretSpellingStreamRedactor([token]);
  try {
    floor.push(text);
    for (const value of headers.values()) floor.push(`\n${value}`);
    floor.finish();
    return floor.redactedCount() > 0;
  } catch (error) {
    if (
      error instanceof SecretSpellingOverflowError ||
      error instanceof UnsupportedSecretSpellingError
    )
      return true;
    throw error;
  }
}

function parseProbeBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function probeResponse(
  response: Response,
  token: string | undefined,
): Promise<GitHubProbeResult> {
  const headers = probeHeaders(response);
  const text = await readBytesCapped(response, VERIFY_MAX_BYTES).then(
    (bytes) => new TextDecoder().decode(bytes),
    (error: unknown) => {
      if (error instanceof GatewayResponseBodyValidationError) return "";
      throw error;
    },
  );
  if (reflectedCredential(text, headers, token))
    return { kind: "transport-failure", reason: "credential-reflected" };
  return { kind: "response", status: response.status, headers, body: parseProbeBody(text) };
}

function gatewayProbe(
  options: GitHubGatewayVerificationOptions,
  target: GitHubTargetAdmission,
  signal: AbortSignal,
): GitHubConnectionProbe {
  return async (resource): Promise<GitHubProbeResult> => {
    let token: string | undefined;
    const response = await gatewayFetch(`${target.endpoints.restUrl}/${resource}`, {
      method: "GET",
      prepareHeaders: () => {
        const headers = new Headers({
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": GITHUB_REST_API_VERSION,
        });
        if (resource === "user") {
          token = options.resolveToken();
          if (!isSafeAtlassianApiToken(token)) throw new InvalidGitHubToken();
          headers.set("Authorization", `Bearer ${token}`);
        }
        return headers;
      },
      signal,
      egress: connectorEgressPolicy(options.egress, target.addressClass),
      maxResponseBytes: VERIFY_MAX_BYTES,
      log: options.gatewayLog(),
      logContext: { correlationId: options.correlationId },
      fetchImpl: options.fetchImpl,
    });
    return probeResponse(response, token);
  };
}

function gatewayFailure(error: unknown): GitHubConnectionFailure {
  if (error instanceof InvalidGitHubToken)
    return { status: "failed", reason: "invalid-or-expired-token" };
  if (error instanceof OutboundHttpEgressError && error.code === "PROXY_BLOCKED_BY_POLICY")
    return { status: "failed", reason: "target-refused" };
  return {
    status: "failed",
    reason: isConnectorTlsFailure(error) ? "tls-untrusted" : "unreachable",
  };
}

/** Verify one operator-provided connection. Its address class remains fixed across both probes. */
export async function verifyGatewayGitHubConnection(
  options: GitHubGatewayVerificationOptions,
): Promise<GitHubGatewayVerification> {
  const endpoints = githubConnectionEndpoints(options.baseUrl);
  if (endpoints === undefined) return { status: "failed", reason: "target-refused" };
  const timeout = AbortSignal.timeout(30_000);
  const signal =
    options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  try {
    const addressClass =
      endpoints.deployment === "enterprise-server"
        ? await resolveConnectorAddressClass(endpoints.restUrl, signal)
        : "public";
    if (addressClass !== "public" && addressClass !== "private")
      return { status: "failed", reason: "target-refused" };
    const target = { endpoints, addressClass };
    const verification = await verifyGitHubConnection(
      endpoints,
      gatewayProbe(options, target, signal),
    );
    return verification.status === "verified" ? { ...verification, target } : verification;
  } catch (error) {
    return gatewayFailure(error);
  }
}
