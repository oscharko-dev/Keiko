import { describe, expect, it } from "vitest";
import { githubConnectionEndpoints } from "./github-connection-url.js";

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
