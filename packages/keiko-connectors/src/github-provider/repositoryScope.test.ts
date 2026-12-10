import { describe, expect, it } from "vitest";
import { checkProperty } from "../../../../tests/support/property-testing.js";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import {
  createGitHubRepositoryScope,
  githubRepositorySlug,
  foreignGitHubPullLink,
  parseGitHubPullLink,
  resolveGitHubRepository,
  unresolvedGitHubRepositoryReason,
} from "./repositoryScope.js";
import { boundedGitHubText, projectGitHubAuthoredText } from "./authoredText.js";

const alpha = { id: 11, owner: "Fixture", name: "Alpha" };
const beta = { id: 12, owner: "Fixture", name: "Beta" };

describe("repository authority", () => {
  it("uses the bound default and resolves only an authorized repository", () => {
    const scope = createGitHubRepositoryScope([alpha, beta], beta.id, 4);
    expect(scope.generation).toBe(4);
    expect(resolveGitHubRepository(scope, undefined)).toEqual(beta);
    expect(resolveGitHubRepository(scope, "fixture/alpha")).toEqual(alpha);
    expect(resolveGitHubRepository(scope, "fixture/other")).toBeUndefined();
    expect(resolveGitHubRepository(scope, "https://github.com/fixture/alpha")).toBeUndefined();
  });

  it("names a malformed slug an argument error and an unbound slug a scope question", () => {
    for (const malformed of ["../../x", "a b/c", "owner/name/extra", "", 42, null])
      expect(unresolvedGitHubRepositoryReason(malformed)).toBe("invalid-arguments");
    for (const unbound of [undefined, "fixture/other", "Fixture/Gamma"])
      expect(unresolvedGitHubRepositoryReason(unbound)).toBe("repository-outside-scope");
  });

  it("rejects ambiguous members and stale defaults", () => {
    expect(() => createGitHubRepositoryScope([alpha, { ...alpha, id: 81 }], alpha.id, 1)).toThrow();
    expect(() => createGitHubRepositoryScope([alpha], beta.id, 1)).toThrow();
    expect(githubRepositorySlug("fixture/..")).toBeUndefined();
    expect(githubRepositorySlug("fixture/alpha/extra")).toBeUndefined();
  });

  it("uses a bound Enterprise Server origin and context path to parse a pull request", () => {
    const endpoints = githubConnectionEndpoints("https://forge.example.test:8443/github");
    if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
    expect(
      parseGitHubPullLink(
        "https://forge.example.test:8443/github/Fixture/Alpha/pull/42#discussion",
        endpoints,
      ),
    ).toEqual({ repository: "fixture/alpha", number: 42 });
    expect(
      parseGitHubPullLink("https://forge.example.test:8443/other/Fixture/Alpha/pull/42", endpoints),
    ).toBeUndefined();
    expect(
      parseGitHubPullLink(
        "https://other.example.test:8443/github/Fixture/Alpha/pull/42",
        endpoints,
      ),
    ).toBeUndefined();
  });

  it("treats www.github.com as the bound github.com and never as a foreign host", () => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
    const link = "https://www.github.com/Fixture/Alpha/pull/42";
    expect(parseGitHubPullLink(link, endpoints)).toEqual({
      repository: "fixture/alpha",
      number: 42,
    });
    expect(foreignGitHubPullLink(link, endpoints)).toBeUndefined();
    const forge = githubConnectionEndpoints("https://forge.example.test");
    if (forge === undefined) throw new TypeError("Invalid fixture URL");
    expect(foreignGitHubPullLink(link, forge)).toBeDefined();
  });

  it.each(["https://www.github.com", "https://redirect.github.com"])(
    "treats %s as the bound github.com, and only for github.com",
    (origin) => {
      const endpoints = githubConnectionEndpoints("https://github.com");
      const forge = githubConnectionEndpoints("https://forge.example.test");
      if (endpoints === undefined || forge === undefined)
        throw new TypeError("Invalid fixture URL");
      const link = `${origin}/Fixture/Alpha/pull/42`;
      expect(parseGitHubPullLink(link, endpoints)).toEqual({
        repository: "fixture/alpha",
        number: 42,
      });
      expect(foreignGitHubPullLink(link, endpoints)).toBeUndefined();
      expect(parseGitHubPullLink(link, forge)).toBeUndefined();
      expect(foreignGitHubPullLink(link, forge)).toEqual({
        linkHost: new URL(origin).host,
        podHost: "forge.example.test",
      });
    },
  );

  it("recognizes GitHub pull request tabs without accepting further path segments", () => {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
    const pull = "https://github.com/Fixture/Alpha/pull/42";
    for (const tab of ["files", "commits", "checks"]) {
      expect(parseGitHubPullLink(`${pull}/${tab}#review`, endpoints)).toEqual({
        repository: "fixture/alpha",
        number: 42,
      });
    }
    for (const suffix of ["/other", "/files/other", "/files/"]) {
      expect(parseGitHubPullLink(`${pull}${suffix}`, endpoints)).toBeUndefined();
    }
  });
});

it("removes and counts hidden authored content while preserving a bounded UTF-8 prefix", () => {
  expect(projectGitHubAuthoredText("visible<!-- hidden -->\u200B\u202E end", "OWNER", 100)).toEqual(
    {
      text: "visible end",
      authorAssociation: "OWNER",
      hiddenContentCount: 3,
      trimmed: false,
    },
  );
  expect(boundedGitHubText("he🙂llo", 5)).toEqual({ text: "he", trimmed: true });
  expect(projectGitHubAuthoredText("é🙂", "arbitrary remote field", 2)).toEqual({
    text: "é",
    authorAssociation: "UNKNOWN",
    hiddenContentCount: 0,
    trimmed: true,
  });
});

it("keeps invisible Unicode tags and variation selectors out of authored text", async () => {
  expect(projectGitHubAuthoredText("start\u{E0061}\uFE0F\u{E0100}end", "NONE", 100)).toEqual({
    text: "startend",
    authorAssociation: "NONE",
    hiddenContentCount: 3,
    trimmed: false,
  });
  await checkProperty({
    name: "invisible GitHub authored text",
    generate: (random) =>
      [
        random.integer(0xe0000, 0xe007f),
        random.integer(0xfe00, 0xfe0f),
        random.integer(0xe0100, 0xe01ef),
      ].map((codePoint) => String.fromCodePoint(codePoint)),
    property: (hidden) => {
      const projection = projectGitHubAuthoredText(`é🙂${hidden.join("")}終`, "OWNER", 100);
      expect(projection.text).toBe("é🙂終");
      expect(projection.hiddenContentCount).toBe(hidden.length);
    },
  });
});

it.each([
  ["⚠️ ok ❤️ 1️⃣", "⚠️ ok ❤️ 1️⃣", 0],
  ["a\uFE0F", "a", 1],
  ["⚠️\uFE0F", "⚠️", 1],
  ["❤️\u{E0102}", "❤️", 1],
  ["⚠\n\uFE0F", "⚠\n", 1],
  ["start\u180Bend", "startend", 1],
] as const)("preserves legitimate emoji presentation in %s", (source, text, count) => {
  expect(projectGitHubAuthoredText(source, "NONE", 100)).toMatchObject({
    text,
    hiddenContentCount: count,
  });
});

it.each([
  ["a combining grapheme joiner", "\u034F"],
  ["Hangul fillers", "\u115F\u1160\u3164\uFFA0"],
  ["Khmer inherent vowels", "\u17B4\u17B5"],
  ["a blank braille pattern", "\u2800"],
])("removes %s, which can spell text a reader does not see", (_label, hidden) => {
  const fact = projectGitHubAuthoredText(`visible${hidden} text`, "OWNER", 100);
  expect(fact.text).toBe("visible text");
  expect(fact.hiddenContentCount).toBe(Array.from(hidden).length);
});

describe("a pull request link that belongs to another GitHub", () => {
  const bound = (url: string): NonNullable<ReturnType<typeof githubConnectionEndpoints>> => {
    const endpoints = githubConnectionEndpoints(url);
    if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
    return endpoints;
  };

  it.each([
    [
      "https://github.com",
      "https://octo.ghe.com/Fixture/Alpha/pull/42",
      "octo.ghe.com",
      "github.com",
    ],
    [
      "https://octo.ghe.com",
      "https://github.com/Fixture/Alpha/pull/42/files",
      "github.com",
      "octo.ghe.com",
    ],
    [
      "https://forge.example.test:8443/github",
      "https://github.com/Fixture/Alpha/pull/7",
      "github.com",
      "forge.example.test:8443",
    ],
    [
      "https://github.com",
      "https://forge.example.test:8443/Fixture/Alpha/pull/7#discussion",
      "forge.example.test:8443",
      "github.com",
    ],
  ])("names only the hosts: Pod %s, link %s", (podUrl, link, linkHost, podHost) => {
    const endpoints = bound(podUrl);
    expect(foreignGitHubPullLink(link, endpoints)).toEqual({ linkHost, podHost });
    // The same number is never resolved against the Pod's own repositories.
    expect(parseGitHubPullLink(link, endpoints)).toBeUndefined();
  });

  it.each([
    "https://github.com/Fixture/Alpha/pull/42",
    "https://github.com/Fixture/Alpha/issues/42",
    "https://other.example.test/Fixture/Alpha/pulls/42",
    "https://other.example.test/Fixture/Alpha/pull/042",
    "https://other.example.test/Fixture/Alpha/pull/42/other",
    "https://other.example.test/-/merge_requests/42",
    "http://other.example.test/Fixture/Alpha/pull/42",
    "https://user@other.example.test/Fixture/Alpha/pull/42",
    "https://other.example.test/Fixture/Alpha/pull/42 trailing",
    "not a link",
    `https://other.example.test/Fixture/Alpha/pull/${"4".repeat(2100)}`,
  ])("does not treat %s as a foreign pull request link", (link) => {
    expect(foreignGitHubPullLink(link, bound("https://github.com"))).toBeUndefined();
  });
});
