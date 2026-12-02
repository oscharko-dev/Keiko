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
