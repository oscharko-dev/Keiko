/**
 * The page on which a person creates a fine-grained personal access token, derived from the web
 * address they entered. It is the same path on github.com, on a data-residency `*.ghe.com`
 * address and on an Enterprise Server, beneath that server's own address. Anything that is not a
 * plain HTTPS address gets no link: the page would not be GitHub's.
 */
const TOKEN_PAGE = "/settings/personal-access-tokens/new";

export function githubTokenCreationUrl(baseUrl: string): string | undefined {
  const text = baseUrl.trim();
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
  const path = url.pathname.replace(/\/+$/u, "");
  const base = path === "/" ? "" : path;
  return `${url.origin}${base}${TOKEN_PAGE}`;
}
