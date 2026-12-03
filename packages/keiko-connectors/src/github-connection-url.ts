import { canonicalAtlassianConnectorBaseUrl } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { GitHubDeployment } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

export interface GitHubConnectionEndpoints {
  readonly webUrl: string;
  readonly deployment: GitHubDeployment;
  readonly restUrl: string;
  readonly graphqlUrl: string;
}

const RESIDENCY_WEB_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/u;

function hostedEndpoints(
  url: URL,
  webUrl: string,
  deployment: "github-com" | "enterprise-cloud",
  apiHost: string,
): GitHubConnectionEndpoints | undefined {
  if (url.pathname !== "/" || url.port !== "") return undefined;
  const restUrl = `https://${apiHost}`;
  return { webUrl, deployment, restUrl, graphqlUrl: `${restUrl}/graphql` };
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//iu;

/**
 * The address a person typed, as Keiko keeps it: `https://` added when no scheme was typed, the
 * host in lower case, its default port and a trailing slash dropped. Everything else stays as it
 * was typed, so the exact-identity check that follows still refuses another scheme, user
 * information, a query and an ambiguous path. A customer's server is often typed as
 * `GHE.Corp.example` or `ghe.corp.example:443`; neither is a different target.
 */
export function githubConnectionInputUrl(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const typed = value.trim();
  const written = SCHEME.test(typed) ? typed : `https://${typed}`;
  const start = written.indexOf("//") + 2;
  const end = written.indexOf("/", start);
  const authority = end === -1 ? written.slice(start) : written.slice(start, end);
  if (!/^[a-z0-9.:[\]-]+$/iu.test(authority) || !URL.canParse(written)) return typed;
  const url = new URL(written);
  if (url.protocol !== "https:") return typed;
  const path = end === -1 ? "" : written.slice(end);
  return `https://${url.host}${path}`.replace(/\/$/u, "");
}

/** Maps an operator-provided web URL to the only API roots eligible for target admission. */
export function githubConnectionEndpoints(value: unknown): GitHubConnectionEndpoints | undefined {
  const webUrl = canonicalAtlassianConnectorBaseUrl(value);
  if (webUrl === undefined) return undefined;
  const url = new URL(webUrl);
  const { hostname } = url;
  if (hostname === "github.com")
    return hostedEndpoints(url, webUrl, "github-com", "api.github.com");
  if (RESIDENCY_WEB_HOST.test(hostname))
    return hostedEndpoints(url, webUrl, "enterprise-cloud", `api.${hostname}`);
  if (
    hostname.endsWith(".") ||
    hostname === "api.github.com" ||
    hostname === "ghe.com" ||
    hostname.endsWith(".ghe.com")
  ) {
    return undefined;
  }
  return {
    webUrl,
    deployment: "enterprise-server",
    restUrl: `${webUrl}/api/v3`,
    graphqlUrl: `${webUrl}/api/graphql`,
  };
}
