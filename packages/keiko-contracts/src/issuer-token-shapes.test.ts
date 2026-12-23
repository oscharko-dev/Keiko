import { describe, expect, it } from "vitest";
import { containsIssuerToken, replaceIssuerTokens } from "./issuer-token-shapes.js";

// Synthetic bodies, joined at runtime so no contiguous credential shape is stored in this file.
const BODY = "Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2Mm3Nn4Oo5Pp6Qq7Rr8Ss9Tt0";
const TOKENS: readonly (readonly [string, string])[] = [
  ["GitHub fine-grained", ["github", "pat", BODY.slice(0, 22), BODY.slice(0, 59)].join("_")],
  ["npm", ["npm", BODY.slice(0, 36)].join("_")],
  ["GitLab", ["glpat", BODY.slice(0, 20)].join("-")],
  ["GitLab with - and _", ["glpat", "Aa1_Bb2-Cc3Dd4Ee5Ff6"].join("-")],
  ["GitLab routable", ["glpat", `${BODY.slice(0, 27)}.0w1a2b3c4`].join("-")],
  ["GitLab routable with version", ["glpat", `${BODY.slice(0, 27)}.01.0w1a2b3c4`].join("-")],
];

describe("issuer-prefixed access tokens", () => {
  it.each(TOKENS)("removes a whole %s token and nothing around it", (_name, token) => {
    expect(containsIssuerToken(token)).toBe(true);
    expect(replaceIssuerTokens(`use ${token}, then stop.`, "[X]")).toBe("use [X], then stop.");
    expect(replaceIssuerTokens(`${token} ${token}`, "[X]")).toBe("[X] [X]");
  });

  it.each(TOKENS)("finds a %s token glued to the text before it", (_name, token) => {
    for (const before of [
      "\\n",
      "key_",
      "//registry.example.test/:_authToken=",
      "https://u:",
      '"',
    ]) {
      expect(replaceIssuerTokens(`${before}${token}`, "[X]")).toBe(`${before}[X]`);
    }
  });

  it.each(TOKENS)("finds a %s token cut after 20 characters of its body", (_name, token) => {
    const prefix = /^(?:github_pat_|npm_|glpat-)/u.exec(token)?.[0] ?? "";
    const cut = token.slice(0, prefix.length + 20);
    expect(replaceIssuerTokens(`${cut}…`, "[X]")).toBe("[X]…");
    expect(containsIssuerToken(cut.slice(0, -1))).toBe(false);
  });

  it("leaves the ordinary text after a classic GitLab token as it is", () => {
    const token = ["glpat", BODY.slice(0, 20)].join("-");
    for (const after of [".localhost:8080", ".backup001", ".example.com", ". Next sentence"]) {
      expect(replaceIssuerTokens(`${token}${after}`, "[X]")).toBe(`[X]${after}`);
    }
  });

  it("answers the same on every call", () => {
    const token = TOKENS[0]?.[1] ?? "";
    expect([1, 2, 3].map(() => containsIssuerToken(token))).toEqual([true, true, true]);
  });

  it("inserts the replacement literally", () => {
    expect(replaceIssuerTokens(TOKENS[1]?.[1] ?? "", "$&$1")).toBe("$&$1");
  });

  it.each([
    "npm_config_registry",
    "npm_config_user_agent",
    "npm_package_engines_node",
    "npm_lifecycle_event",
    "npm_",
    "npm_getPackageVulnerabilities",
    "mcp_npm_getpackagevulnerabilitie_dd3d173070ab",
    "github_pat_",
    "mcp_github_pat_getpullrequestcomments_b574e0972c1d",
    "github_pat_rotation_for_service_accounts",
    "const github_pat_expires_at = readExpiry();",
    "GITHUB_PAT_FOR_RELEASE_PUBLISHING",
    "glpat-",
    "glpat-rotation-guide",
    // Joined at runtime: the secret scan reads `glpat-` and 20 characters as a token.
    ["glpat", "token-rotation-runbook"].join("-"),
    ["glpat", "renovate_bot-credentials"].join("-"),
    `glpat-${"x".repeat(20)}`,
    "GitLab personal access tokens start with glpat- and npm tokens with npm_.",
    "npm run build && npm install --ignore-scripts",
    "sha512-Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2Mm3Nn4Oo5Pp6Qq7Rr8Ss9Tt0==",
  ])("leaves an ordinary look-alike as it is: %s", (text) => {
    expect(containsIssuerToken(text)).toBe(false);
    expect(replaceIssuerTokens(text, "[X]")).toBe(text);
  });
});
