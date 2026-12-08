import {
  githubConnectionEndpoints,
  githubConnectionInputUrl,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { describe, expect, it } from "vitest";
import { githubTokenCreationUrl } from "./githubTokenUrl";

describe("githubTokenCreationUrl", () => {
  it.each([
    ["https://github.com", "https://github.com/settings/personal-access-tokens/new"],
    [" https://github.com/ ", "https://github.com/settings/personal-access-tokens/new"],
    ["https://acme.ghe.com", "https://acme.ghe.com/settings/personal-access-tokens/new"],
    [
      "https://git.corp.example:8443",
      "https://git.corp.example:8443/settings/personal-access-tokens/new",
    ],
    [
      "https://corp.example/github/",
      "https://corp.example/github/settings/personal-access-tokens/new",
    ],
    // The forms the server's own URL rules accept as the same connection.
    ["github.com", "https://github.com/settings/personal-access-tokens/new"],
    ["GitHub.com", "https://github.com/settings/personal-access-tokens/new"],
    ["https://github.com:443", "https://github.com/settings/personal-access-tokens/new"],
    ["ghe.corp.example:443", "https://ghe.corp.example/settings/personal-access-tokens/new"],
  ])("derives the creation page of %s", (input, expected) => {
    expect(githubTokenCreationUrl(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "http://github.com",
    "ftp://github.com",
    "javascript:alert(1)",
    "https://user:secret@github.com",
    "https://",
    // Addresses the server refuses: no link to a page that would not be the connection's own.
    "https://api.github.com",
    "https://github.com/org",
    "https://github.com/path?query=1#fragment",
    "https://githu\u0432.com",
    "https://gith\u0443b.com",
    "https://acme.ghe.com/org",
    "https://ghe.com",
  ])("gives no link for %j", (input) => {
    expect(githubTokenCreationUrl(input)).toBeUndefined();
  });

  it("agrees with the server's rules for every address", () => {
    for (const input of ["https://github.com", "github.com", "https://corp.example/github/"]) {
      const endpoints = githubConnectionEndpoints(githubConnectionInputUrl(input));
      expect(githubTokenCreationUrl(input)).toBe(
        endpoints === undefined
          ? undefined
          : `${endpoints.webUrl}/settings/personal-access-tokens/new`,
      );
    }
  });

  it("answers a very long run of slashes without backtracking and without a link", () => {
    expect(
      githubTokenCreationUrl(`https://ghe.example.com/git${"/".repeat(50_000)}x`),
    ).toBeUndefined();
  });
});
