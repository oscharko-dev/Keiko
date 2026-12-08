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
    [
      "https://github.com/path?query=1#fragment",
      "https://github.com/path/settings/personal-access-tokens/new",
    ],
  ])("derives the creation page of %s", (input, expected) => {
    expect(githubTokenCreationUrl(input)).toBe(expected);
  });

  it.each([
    "",
    "   ",
    "github.com",
    "http://github.com",
    "ftp://github.com",
    "javascript:alert(1)",
    "https://user:secret@github.com",
    "https://",
  ])("gives no link for %j", (input) => {
    expect(githubTokenCreationUrl(input)).toBeUndefined();
  });

  it("trims a very long run of trailing slashes without backtracking", () => {
    const url = githubTokenCreationUrl(`https://ghe.example.com/git${"/".repeat(50_000)}x`);
    expect(url).toBe(
      "https://ghe.example.com/git" + "/".repeat(50_000) + "x/settings/personal-access-tokens/new",
    );
  });
});
