import { describe, expect, it } from "vitest";
import { githubConnectionEndpoints, githubConnectionInputUrl } from "./github-connection-url.js";

describe("GitHub connection endpoints", () => {
  it.each([
    [
      "https://github.com/",
      "github-com",
      "https://api.github.com",
      "https://api.github.com/graphql",
    ],
    [
      "https://example.ghe.com",
      "enterprise-cloud",
      "https://api.example.ghe.com",
      "https://api.example.ghe.com/graphql",
    ],
    [
      "https://forge.example.test:8443/github/",
      "enterprise-server",
      "https://forge.example.test:8443/github/api/v3",
      "https://forge.example.test:8443/github/api/graphql",
    ],
  ])("pins API roots for %s", (url, deployment, restUrl, graphqlUrl) => {
    expect(githubConnectionEndpoints(url)).toEqual({
      webUrl: url.replace(/\/$/u, ""),
      deployment,
      restUrl,
      graphqlUrl,
    });
  });

  it.each([
    "http://github.com",
    "https://github.com/team",
    "https://github.com:8443",
    "https://github.com.",
    "https://api.github.com",
    "https://ghe.com",
    "https://api.example.ghe.com",
    "https://example.ghe.com:8443",
    "https://example.ghe.com/org",
    "https://forge.example.test/base/../other",
    "https://forge.example.test/%2fhidden",
    "https://forge.example.test//another",
    "https://user:token@forge.example.test",
    "https://forge.example.test/?",
    "https://forge.example.test/#",
    "https://forge.example.test\\scope",
    undefined,
  ])("rejects ambiguous targets and API URLs: %s", (url) => {
    expect(githubConnectionEndpoints(url)).toBeUndefined();
  });
});

describe("GitHub connection input", () => {
  it.each([
    ["a host without a scheme", "ghe.corp.example", "https://ghe.corp.example"],
    ["an upper-case host", "https://GHE.Corp.Example/", "https://ghe.corp.example"],
    ["the default port", "https://ghe.corp.example:443", "https://ghe.corp.example"],
    ["surrounding spaces", "  https://github.com  ", "https://github.com"],
    ["a single-label host with a port", "github:8443", "https://github:8443"],
    ["a private address with a context path", "10.1.2.3/forge/", "https://10.1.2.3/forge"],
    ["an IPv6 address", "https://[FD00::1]", "https://[fd00::1]"],
  ])("keeps %s as the address it names", (_label, typed, kept) => {
    expect(githubConnectionInputUrl(typed)).toBe(kept);
    expect(githubConnectionEndpoints(githubConnectionInputUrl(typed))?.webUrl).toBe(kept);
  });

  it.each([
    ["plain HTTP", "http://ghe.corp.example"],
    ["user information", "https://user@ghe.corp.example"],
    ["empty user information", "https://@ghe.corp.example"],
    ["a query", "ghe.corp.example?x=1"],
    ["a fragment", "ghe.corp.example#top"],
    ["a traversing path", "ghe.corp.example/a/../b"],
    ["an encoded path", "ghe.corp.example/%2e%2e"],
    ["an encoded host", "ghe%2Ecorp.example"],
  ])("still refuses %s", (_label, typed) => {
    expect(githubConnectionEndpoints(githubConnectionInputUrl(typed))).toBeUndefined();
  });

  it("leaves a value that is no text to the check that follows", () => {
    expect(githubConnectionInputUrl(5)).toBe(5);
    expect(githubConnectionEndpoints(githubConnectionInputUrl(undefined))).toBeUndefined();
  });
});
