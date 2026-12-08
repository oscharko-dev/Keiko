import {
  githubConnectionEndpoints,
  githubConnectionInputUrl,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

/**
 * The page on which a person creates a fine-grained personal access token, derived from the web
 * address they entered. It is the same path on github.com, on a data-residency `*.ghe.com`
 * address and on an Enterprise Server, beneath that server's own address. The address is read by
 * the server's own rules (the contract's `githubConnectionEndpoints`), so a link exists exactly
 * for the addresses the server accepts as a connection; any other address is not GitHub's page.
 */
const TOKEN_PAGE = "/settings/personal-access-tokens/new";

export function githubTokenCreationUrl(baseUrl: string): string | undefined {
  const endpoints = githubConnectionEndpoints(githubConnectionInputUrl(baseUrl));
  return endpoints === undefined ? undefined : `${endpoints.webUrl}${TOKEN_PAGE}`;
}
