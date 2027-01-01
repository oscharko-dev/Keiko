// Pins the secret-scan allowlists to the configuration vocabulary gitleaks actually reads.
//
// gitleaks unmarshals `.gitleaks.toml` through viper without rejecting unknown keys, so a misspelt
// key is not an error: it is silently dropped. `matchCondition = "AND"` (the key is `condition`)
// did exactly that from epic #3384 until PR #3452. Every allowlist that combined a commit, a path
// and a line regex fell back to gitleaks' default OR and suppressed each criterion on its own:
// every finding in the listed commits, and every finding in the listed files in every later commit.
// The scan stayed green throughout, which is why the scan cannot be trusted to notice.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";

// gitleaks v8.30.1 (ci.yml GITLEAKS_VERSION) config/config.go `viperRuleAllowlist`, plus the
// global allowlist's `targetRules`. viper matches keys case-insensitively.
const ALLOWLIST_KEYS = new Set([
  "description",
  "condition",
  "commits",
  "paths",
  "regextarget",
  "regexes",
  "stopwords",
  "targetrules",
]);
const CRITERIA = new Set(["commits", "paths", "regexes", "stopwords"]);

// The allowlist tables gitleaks v8.30.1 reads: the global `[[allowlists]]` and its deprecated
// single-table form `[allowlist]`, and the same two forms under a rule.
const ALLOWLIST_TABLES = new Set([
  "allowlists",
  "allowlist",
  "rules.allowlists",
  "rules.allowlist",
]);

// One TOML key: bare, "basic" or 'literal' (TOML 1.0, Keys). A quoted key is a key like any other,
// so a reader of bare keys alone let `"commits" = [...]` through unseen (CodeRabbit review).
const KEY = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')`;
const KEY_PART = new RegExp(KEY, "gu");
const HEADER = new RegExp(
  String.raw`^\s*\[\[?\s*(${KEY}(?:\s*\.\s*${KEY})*)\s*\]\]?\s*(?:#.*)?$`,
  "u",
);
const ASSIGNMENT = new RegExp(String.raw`^\s*(${KEY})\s*=\s*(.*)$`, "u");

function unquote(token) {
  if (token.startsWith('"')) return JSON.parse(token);
  if (token.startsWith("'")) return token.slice(1, -1);
  return token;
}

// A header's name with every dotted part unquoted: `[[ "rules" . allowlists ]]` is rules.allowlists.
function tableName(header) {
  return (header.match(KEY_PART) ?? []).map(unquote).join(".").toLowerCase();
}

// A TOML string value without its quotes or a trailing comment; anything else as written.
function stringValue(raw) {
  const quoted = /^("(?:[^"\\]|\\.)*"|'[^']*')/u.exec(raw.trim());
  return quoted === null ? raw.trim() : unquote(quoted[1]);
}

// Where a line leaves the reader: inside a multi-line string (its delimiter) or in plain TOML
// (null). A basic or literal string is skipped whole, and a `#` outside a string ends the line, so
// a comment or a quoted `'''` can never open a multi-line string and hide the allowlist after it
// (CodeRabbit review, PR #3452).
// Just past the multi-line string that closes at or after `i`, or -1 while it stays open. Only a
// `"""` string has escapes.
function multilineCloseIndex(line, delimiter, i) {
  let j = i;
  while (j < line.length) {
    if (delimiter === '"""' && line[j] === "\\") {
      j += 2;
    } else if (line.startsWith(delimiter, j)) {
      return j + 3;
    } else {
      j += 1;
    }
  }
  return -1;
}

// Just past the single-line string that starts at `i`: a literal one ends at the next `'`, a basic
// one at the next unescaped `"`.
function stringEndIndex(line, i) {
  if (line[i] === "'") {
    const close = line.indexOf("'", i + 1);
    return close < 0 ? line.length : close + 1;
  }
  let j = i + 1;
  while (j < line.length && line[j] !== '"') j += line[j] === "\\" ? 2 : 1;
  return j + 1;
}

function openMultilineAfter(line, open) {
  let delimiter = open;
  let i = 0;
  while (i < line.length) {
    if (delimiter !== null) {
      const close = multilineCloseIndex(line, delimiter, i);
      if (close < 0) return delimiter;
      delimiter = null;
      i = close;
    } else if (line[i] === "#") {
      return null;
    } else if (line.startsWith("'''", i) || line.startsWith('"""', i)) {
      delimiter = line.slice(i, i + 3);
      i += 3;
    } else if (line[i] === '"' || line[i] === "'") {
      i = stringEndIndex(line, i);
    } else {
      i += 1;
    }
  }
  return delimiter;
}

// The keys of every allowlist table. A line inside a multi-line string is text, not an assignment.
function allowlistTables(text) {
  const tables = [];
  let current;
  let open = null;
  for (const line of text.split("\n")) {
    const wasInside = open !== null;
    open = openMultilineAfter(line, open);
    if (wasInside) continue;
    const header = HEADER.exec(line);
    if (header !== null) {
      current = ALLOWLIST_TABLES.has(tableName(header[1])) ? new Map() : undefined;
      if (current !== undefined) tables.push(current);
      continue;
    }
    const assignment = ASSIGNMENT.exec(line);
    if (current !== undefined && assignment !== null) {
      current.set(unquote(assignment[1]).toLowerCase(), assignment[2].trim());
    }
  }
  return tables;
}

// Every key gitleaks would silently drop.
function unknownAllowlistKeys(text) {
  return allowlistTables(text).flatMap((table) =>
    [...table.keys()].filter((key) => !ALLOWLIST_KEYS.has(key)),
  );
}

// Every allowlist that combines criteria without `condition = "AND"`, named by its criteria.
function orCombinedAllowlists(text) {
  return allowlistTables(text)
    .map((table) => ({
      criteria: [...table.keys()].filter((key) => CRITERIA.has(key)),
      condition: table.has("condition") ? stringValue(table.get("condition")).toUpperCase() : "",
    }))
    .filter(({ criteria, condition }) => criteria.length > 1 && condition !== "AND")
    .map(({ criteria }) => criteria.join(", "));
}

const repositoryConfig = readFileSync(new URL("../../.gitleaks.toml", import.meta.url), "utf8");

function syntheticWorkbenchJwtException() {
  const table = allowlistTables(repositoryConfig).find((entry) =>
    entry.get("description")?.includes("synthetic Workbench JWT"),
  );
  expect(table).toBeDefined();
  if (table === undefined) throw new TypeError("Missing synthetic Workbench JWT exception");
  return table;
}

function ledgerOwnerCommitException() {
  const table = allowlistTables(repositoryConfig).find((entry) =>
    entry.get("description")?.includes("recorded owner Git commit identities"),
  );
  expect(table).toBeDefined();
  if (table === undefined) throw new TypeError("Missing recorded owner commit exception");
  return table;
}

function browserSourceDigestException() {
  const table = allowlistTables(repositoryConfig).find((entry) =>
    entry.get("description")?.includes("verified browser key-store source digest"),
  );
  expect(table).toBeDefined();
  if (table === undefined) throw new TypeError("Missing browser source digest exception");
  return table;
}

function jiraIssueKeyDigestException() {
  const table = allowlistTables(repositoryConfig).find((entry) =>
    entry.get("description")?.includes("verified Jira issue-key array digests"),
  );
  expect(table).toBeDefined();
  if (table === undefined) throw new TypeError("Missing Jira issue-key digest exception");
  return table;
}

function literalArrayPattern(table, key) {
  const pattern = table.get(key)?.match(/'''(.*)'''/u)?.[1];
  expect(pattern).toBeDefined();
  if (pattern === undefined) throw new TypeError("Missing scoped exception pattern");
  return new RegExp(pattern, "u");
}

function pr4573Exception(fragment) {
  const table = allowlistTables(repositoryConfig).find((entry) =>
    entry.get("description")?.includes(fragment),
  );
  expect(table).toBeDefined();
  if (table === undefined) throw new TypeError(`Missing exception: ${fragment}`);
  return table;
}

describe(".gitleaks.toml allowlists", () => {
  it("limits the token stylesheet digests to two proofs, one rule and the exact source-hash line", () => {
    const table = pr4573Exception("SHA-256 of `design-system/keiko-tokens.css`");
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["generic-api-key"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.has("commits")).toBe(false);
    const proofs = [
      "docs/design-system/evidence/1300/consolidated-fidelity-proof.json",
      "docs/design-system/evidence/1300/editor/editor-fidelity-proof.json",
    ];
    // Exact strings: any widening of a path or of the line shape has to change this test.
    expect(table.get("paths")).toBe(
      String.raw`['''^docs/design-system/evidence/1300/consolidated-fidelity-proof\.json$''', '''^docs/design-system/evidence/1300/editor/editor-fidelity-proof\.json$''']`,
    );
    expect(table.get("regexes")).toBe(
      String.raw`['''^\n?[ \t]*"keiko-(?:semantic-|editor-)?tokens\.css": "[0-9a-f]{64}",?[ \t]*$''']`,
    );
    const linePattern = literalArrayPattern(table, "regexes");
    // The consolidated proof records the editor sheet's digest in another form.
    for (const [stylesheet, recordedIn] of [
      ["keiko-tokens.css", proofs],
      ["keiko-semantic-tokens.css", proofs],
      ["keiko-editor-tokens.css", proofs.slice(1)],
    ]) {
      const digest = createHash("sha256")
        .update(readFileSync(new URL(`../../design-system/${stylesheet}`, import.meta.url)))
        .digest("hex");
      for (const proof of proofs) {
        // The exemption goes by shape, so every checked-out line it covers must hold the digest.
        const text = readFileSync(new URL(`../../${proof}`, import.meta.url), "utf8");
        const recorded = [
          ...text.matchAll(/"(keiko-(?:semantic-|editor-)?tokens\.css)": "([0-9a-f]{64})"/gu),
        ]
          .filter(([, name]) => name === stylesheet)
          .map(([, , value]) => value);
        expect(recorded.length > 0).toBe(recordedIn.includes(proof));
        for (const value of recorded) expect(value).toBe(digest);
      }
      const line = `    "${stylesheet}": "${digest}",`;
      expect(linePattern.test(line)).toBe(true);
      for (const other of [
        line.replace(digest, digest.slice(1)),
        line.replace(digest, `${digest}0`),
        line.replace(digest, digest.toUpperCase()),
        line.replace(stylesheet, `${stylesheet}.secret`),
        line.replace(stylesheet, "keiko-other-tokens.css"),
        line.replace('",', '", "other": "x",'),
      ]) {
        expect(linePattern.test(other)).toBe(false);
      }
    }
  });

  it("limits the PR #4573 curl fixtures to their two commits, path, rule and exact lines", () => {
    const table = pr4573Exception("synthetic curl basic-auth fixtures");
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["curl-auth-user"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.get("commits")).toBe(
      '["3c22bea73bd4244fa5dcfe767acf6ee83fa27de1", "9e0bac627a43f19aa5cffe4e04387be8c1c2d77e"]',
    );
    const path = "packages/keiko-server/src/coding-runtime/commandLineRedaction.test.ts";
    const pathPattern = literalArrayPattern(table, "paths");
    expect(pathPattern.test(path)).toBe(true);
    expect(pathPattern.test(`${path}.bak`)).toBe(false);
    const linePattern = literalArrayPattern(table, "regexes");
    const secret = ["hun", "ter2"].join("");
    for (const flag of ["-u ", "-u", "--user "]) {
      const line = `    ["curl ${flag}admin:${secret} https://example.test", "${secret}"],`;
      expect(linePattern.test(line)).toBe(true);
      expect(linePattern.test(line.replace(secret, `${secret}x`))).toBe(false);
      expect(linePattern.test(line.replace("example.test", "example.com"))).toBe(false);
    }
    // The current fixture carries no literal the rule could report.
    const fixture = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
    expect(fixture).not.toMatch(/curl (?:-u ?|--user )admin:hunter2/u);
  });

  it("limits the PR #4622 vault stand-in to its commit, path, rule and line shape, no literal", () => {
    const table = pr4573Exception("synthetic stand-in for a vault credential");
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["generic-api-key"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.get("commits")).toBe('["0e4406a80ecf0ba8cd4ea3e8a077e830e59030ea"]');
    const path = "packages/keiko-connectors/src/github-provider/projections.test.ts";
    const pathPattern = literalArrayPattern(table, "paths");
    expect(pathPattern.test(path)).toBe(true);
    expect(pathPattern.test(`${path}.bak`)).toBe(false);
    expect(pathPattern.test("packages/keiko-connectors/src/other/projections.test.ts")).toBe(false);
    expect(pathPattern.test(`vendor/${path}`)).toBe(false);
    const prefix = ["vault", "custodied", "secret"].join("-");
    const value = ["7f3a91c2", "d4e8b605"].join("");
    const line = `const TOKEN = "${prefix}-${value}";`;
    const linePattern = literalArrayPattern(table, "regexes");
    expect(linePattern.test(line)).toBe(true);
    expect(linePattern.test(line.replace(value, `${value}0`))).toBe(false);
    expect(linePattern.test(line.replace(value, value.slice(1)))).toBe(false);
    expect(linePattern.test(line.replace(value, `${value.slice(1)}g`))).toBe(false);
    expect(linePattern.test(line.replace(value, value.toUpperCase()))).toBe(false);
    expect(linePattern.test(line.replace(prefix, "vault-custodied-token"))).toBe(false);
    expect(linePattern.test(line.replace("const TOKEN", "const OTHER"))).toBe(false);
    expect(linePattern.test(`  ${line}`)).toBe(false);
    // SonarCloud reads a credential-shaped literal in this file as a leaked key (S6418).
    expect(repositoryConfig).not.toContain(`${prefix}-${value}`);
    expect(repositoryConfig).not.toMatch(/secret-[0-9a-f]{16}"/u);
    expect(repositoryConfig).not.toMatch(/TOKEN = "vault-custodied-secret/u);
  });

  it("limits the PR #4831 retrieve-view fixture to its commit, path, rule and line shape", () => {
    const table = pr4573Exception("made-up credential the retrieve-view test");
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["generic-api-key"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.get("commits")).toBe('["a5b28ccd5e56a996a387734b2ff8c75dcf333271"]');
    const path = "packages/keiko-server/src/knowledge-retrieve-view.test.ts";
    const pathPattern = literalArrayPattern(table, "paths");
    expect(pathPattern.test(path)).toBe(true);
    expect(pathPattern.test(`${path}.bak`)).toBe(false);
    expect(pathPattern.test(`vendor/${path}`)).toBe(false);
    const name = ["SEC", "RET"].join("");
    const value = "Ab1".repeat(8);
    const line = `const ${name} = "${value}";`;
    const linePattern = literalArrayPattern(table, "regexes");
    expect(linePattern.test(line)).toBe(true);
    expect(linePattern.test(line.replace(value, `${value}x`))).toBe(false);
    expect(linePattern.test(line.replace(value, value.replace("A", "-")))).toBe(false);
    expect(linePattern.test(line.replace(name, "TOKEN"))).toBe(false);
    expect(linePattern.test(`  ${line}`)).toBe(false);
    expect(linePattern.test(`${line} // trailing`)).toBe(false);
  });

  it("limits the PR #4970 GitLab look-alikes to their commit, files, rule and plain words", () => {
    const table = pr4573Exception("counter-examples of the token-shape tests");
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["gitlab-pat"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.get("commits")).toBe('["20d44c98398bae6c048073c29e0fad8627f60146"]');
    const pathPattern = literalArrayPattern(table, "paths");
    const path = "packages/keiko-contracts/src/issuer-token-shapes.ts";
    expect(pathPattern.test(path)).toBe(true);
    expect(pathPattern.test(`${path}.bak`)).toBe(false);
    expect(pathPattern.test(`vendor/${path}`)).toBe(false);
    const linePattern = literalArrayPattern(table, "regexes");
    const words = ["glpat", "access-for-build-runners"].join("-");
    expect(linePattern.test(`  "${words}",`)).toBe(true);
    // One digit or capital is what a generated token shows; such a line stays a finding.
    expect(linePattern.test(`  "${words}7",`)).toBe(false);
    expect(linePattern.test(`  "${words.replace("access", "Access")}",`)).toBe(false);
    expect(linePattern.test(`  "${["glpat", "a".repeat(20)].join("-")}",`)).toBe(false);
  });

  it("limits the PR #4760 provider key to its commit, path, rule and line shape, no literal", () => {
    const table = pr4573Exception("synthetic provider key of the PDF Pod test");
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["generic-api-key"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.get("commits")).toBe('["10580abe7b12911ffb7cc14707700efbfc166813"]');
    const path = "packages/keiko-server/src/local-knowledge-pdf-pod.test.ts";
    const pathPattern = literalArrayPattern(table, "paths");
    expect(pathPattern.test(path)).toBe(true);
    expect(pathPattern.test(`${path}.bak`)).toBe(false);
    expect(pathPattern.test(`vendor/${path}`)).toBe(false);
    const prefix = ["test", "api", "key"].join("-");
    const digits = ["12345", "67890"].join("");
    const line = `      apiKey: "${prefix}-${digits}",`;
    const linePattern = literalArrayPattern(table, "regexes");
    expect(linePattern.test(line)).toBe(true);
    expect(linePattern.test(line.replace(digits, `${digits}1`))).toBe(false);
    expect(linePattern.test(line.replace(digits, `${digits.slice(1)}a`))).toBe(false);
    expect(linePattern.test(line.replace(prefix, "live-api-key"))).toBe(false);
    expect(linePattern.test(line.replace("apiKey", "token"))).toBe(false);
    expect(linePattern.test(`${line} // trailing`)).toBe(false);
    expect(repositoryConfig).not.toContain(`${prefix}-${digits}`);
  });

  it("limits the PR #4573 api_key path fixture to its one commit, path, rule and exact line", () => {
    const table = pr4573Exception("synthetic api_key field inside a quoted diff path");
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["generic-api-key"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.get("commits")).toBe('["2b55ec802e2ed2b036033869e93a17d9ea2fccf1"]');
    const path = "packages/keiko-security/src/redaction-diff-quoted-paths.property.test.ts";
    expect(literalArrayPattern(table, "paths").test(path)).toBe(true);
    const value = ["abcd1234", "efgh5678"].join("");
    const line = `      'diff --git "a/caf\\\\303\\\\251 api_key=${value}" "b/y"',`;
    const linePattern = literalArrayPattern(table, "regexes");
    expect(linePattern.test(line)).toBe(true);
    expect(linePattern.test(line.replace(value, `${value}0`))).toBe(false);
    const fixture = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
    expect(fixture).not.toContain(`api_key=${value}`);
  });

  it("are found by this reader", () => {
    expect(allowlistTables(repositoryConfig).length).toBeGreaterThan(0);
  });

  it("use only keys gitleaks reads", () => {
    expect(unknownAllowlistKeys(repositoryConfig)).toEqual([]);
  });

  it("combine several criteria with AND, never gitleaks' default OR", () => {
    expect(orCombinedAllowlists(repositoryConfig)).toEqual([]);
  });

  it("limits the synthetic Workbench JWT exception in history and squash-equivalent scans", () => {
    const table = syntheticWorkbenchJwtException();
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["jwt"]');
    // Squash-equivalent CI probes have a fresh commit id. Content and path, rather than the
    // temporary history shape, identify this one public synthetic test vector.
    expect(table.has("commits")).toBe(false);
    const path =
      "packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchWindow.test.tsx";
    const pathRegex = literalArrayPattern(table, "paths");
    expect(pathRegex.test(path)).toBe(true);
    expect(pathRegex.test(`${path}.other`)).toBe(false);
    const fixture = readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
      .split("\n")
      .find((line) => /"ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+",/u.test(line));
    expect(fixture).toBeDefined();
    if (fixture === undefined) throw new TypeError("Missing synthetic Workbench JWT fixture");
    const lineRegex = literalArrayPattern(table, "regexes");
    expect(lineRegex.test(fixture)).toBe(true);
    expect(lineRegex.test(fixture.replace(/\.[A-Za-z0-9_-]+",/u, '.another-signature",'))).toBe(
      false,
    );
  });

  it("limits recorded owner commit metadata to its exact path, rule, fields and value", () => {
    const table = ledgerOwnerCommitException();
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["generic-api-key"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.has("commits")).toBe(false);
    const path = "docs/qa/evidence/3881/acceptance-ledger.json";
    const pathPattern = literalArrayPattern(table, "paths");
    expect(pathPattern.test(path)).toBe(true);
    expect(pathPattern.test(`other/${path}`)).toBe(false);
    expect(pathPattern.test(`${path}.bak`)).toBe(false);
    const ledger = JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));
    const commit = ledger.sourceSnapshot.head;
    const linePattern = literalArrayPattern(table, "regexes");
    const changedCommit = `${commit[0] === "a" ? "b" : "a"}${commit.slice(1)}`;
    for (const field of ["authenticOldOwnerCommit", "authenticOwnerCommit"]) {
      const line = `    "${field}": "${commit}",`;
      expect(linePattern.test(line)).toBe(true);
      expect(linePattern.test(line.replace(commit, changedCommit))).toBe(false);
      expect(linePattern.test(line.replace(field, "authenticNewOwnerCommit"))).toBe(false);
    }
  });

  it("limits the verified browser source digest to its exact line, path and rule", () => {
    const table = browserSourceDigestException();
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["generic-api-key"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect(table.has("commits")).toBe(false);
    const path = "docs/qa/evidence/4037/browser-approval-client.json";
    const pathPattern = literalArrayPattern(table, "paths");
    expect(pathPattern.test(path)).toBe(true);
    expect(pathPattern.test(`other/${path}`)).toBe(false);
    expect(pathPattern.test(`${path}.bak`)).toBe(false);
    const digest = createHash("sha256")
      .update(
        readFileSync(
          new URL("../../packages/keiko-ui/src/lib/browser-approval-key-store.ts", import.meta.url),
        ),
      )
      .digest("hex");
    const record = JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));
    expect(record.realStorageCommissioning.sourceHashes["browser-approval-key-store.ts"]).toBe(
      digest,
    );
    const line = `    "browser-approval-key-store.ts": "${digest}",`;
    const linePattern = literalArrayPattern(table, "regexes");
    expect(linePattern.test(line)).toBe(true);
    expect(linePattern.test(`\n${line}`)).toBe(true);
    expect(linePattern.test(`other\n${line}`)).toBe(false);
    expect(linePattern.test(`${line}\nother`)).toBe(false);
    expect(
      linePattern.test(line.replace(digest, `${digest[0] === "a" ? "b" : "a"}${digest.slice(1)}`)),
    ).toBe(false);
    expect(linePattern.test(line.replace("browser-approval-key-store.ts", "privateKey"))).toBe(
      false,
    );
    expect(linePattern.test(`${line} "privateKey": "unrelated"`)).toBe(false);
  });

  it("limits the two verified Jira issue-key digests to complete evidence lines and one rule", () => {
    const table = jiraIssueKeyDigestException();
    expect(table.get("condition")).toBe('"AND"');
    expect(table.get("targetrules")).toBe('["generic-api-key"]');
    expect(table.get("regextarget")).toBe('"line"');
    expect([...table.keys()].sort()).toEqual([
      "condition",
      "description",
      "paths",
      "regexes",
      "regextarget",
      "targetrules",
    ]);
    const path = "docs/qa/4390-release-evidence.json";
    const pathPattern = literalArrayPattern(table, "paths");
    expect(pathPattern.test(path)).toBe(true);
    for (const other of [`other/${path}`, `${path}.bak`, "docs/qa/4398-release-evidence.json"])
      expect(pathPattern.test(other)).toBe(false);
    const record = JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), "utf8"));
    const digests = [record.AC1.ask.keysSha256, record.AC1.full.keysSha256];
    expect(new Set(digests).size).toBe(2);
    const linePattern = literalArrayPattern(table, "regexes");
    for (const digest of digests) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/u);
      const line = `    "keysSha256": "${digest}",`;
      expect(linePattern.test(line)).toBe(true);
      expect(linePattern.test(`\n${line}`)).toBe(true);
      expect(linePattern.test(line.slice(0, -1))).toBe(true);
      const otherDigest = `${digest[0] === "a" ? "b" : "a"}${digest.slice(1)}`;
      for (const other of [
        line.replace(digest, otherDigest),
        line.replace("keysSha256", "apiKey"),
        line.replace("keysSha256", "privateKey"),
        line.replace("keysSha256", "otherKeysSha256"),
        `other\n${line}`,
        `${line}\nother`,
        `${line} "privateKey": "unrelated"`,
      ])
        expect(linePattern.test(other)).toBe(false);
    }
    const unrelatedDigest = createHash("sha256").update("unrelated evidence").digest("hex");
    expect(linePattern.test(`    "keysSha256": "${unrelatedDigest}",`)).toBe(false);
  });
});

// The checks above only prove something if they reject the regressions they exist for.
describe("the allowlist checks reject a weakened configuration", () => {
  const scoped = [
    "[[allowlists]]",
    'description = "one fixture line in one commit"',
    'condition = "AND"',
    'commits = ["0000000000000000000000000000000000000000"]',
    "paths = [",
    "  '''fixtures/example\\.test\\.ts''',",
    "]",
  ].join("\n");

  it("accepts a scoped allowlist", () => {
    expect(unknownAllowlistKeys(scoped)).toEqual([]);
    expect(orCombinedAllowlists(scoped)).toEqual([]);
  });

  it("reports the misspelt combinator gitleaks drops, and the OR it leaves behind", () => {
    const misspelt = scoped.replace('condition = "AND"', 'matchCondition = "AND"');
    expect(unknownAllowlistKeys(misspelt)).toEqual(["matchcondition"]);
    expect(orCombinedAllowlists(misspelt)).toEqual(["commits, paths"]);
  });

  it("reports combined criteria that name no combinator at all", () => {
    const missing = scoped.replace('condition = "AND"\n', "");
    expect(orCombinedAllowlists(missing)).toEqual(["commits, paths"]);
  });

  it("reports an explicit OR", () => {
    const explicitOr = scoped.replace('condition = "AND"', 'condition = "OR"');
    expect(orCombinedAllowlists(explicitOr)).toEqual(["commits, paths"]);
  });

  it("reports an unknown key anywhere in an allowlist", () => {
    expect(unknownAllowlistKeys(`${scoped}\nregexTargets = "line"`)).toEqual(["regextargets"]);
  });

  // CodeRabbit review, PR #3452: gitleaks reads quoted and indented keys, spaced or quoted table
  // headers and every allowlist table form; a check that does not is a way around it.
  it("reads quoted keys as the keys they are", () => {
    const quoted = [
      "[[allowlists]]",
      'condition = "OR"',
      '"commits" = ["0000000000000000000000000000000000000000"]',
      "'paths' = ['''fixtures/example\\.test\\.ts''']",
    ].join("\n");
    expect(orCombinedAllowlists(quoted)).toEqual(["commits, paths"]);
    expect(unknownAllowlistKeys(`${quoted}\n"matchCondition" = "AND"`)).toEqual(["matchcondition"]);
  });

  it("reads indented keys under a spaced, quoted header", () => {
    const spaced = scoped
      .replace("[[allowlists]]", '[[ "allowlists" ]]')
      .replace('condition = "AND"\n', "")
      .replace("commits =", "  commits =");
    expect(orCombinedAllowlists(spaced)).toEqual(["commits, paths"]);
  });

  it.each(["[allowlist]", "[[rules.allowlists]]", "[rules.allowlist]"])(
    "checks the %s table form as well",
    (header) => {
      const other = scoped
        .replace("[[allowlists]]", header)
        .replace('condition = "AND"', 'condition = "OR"');
      expect(orCombinedAllowlists(other)).toEqual(["commits, paths"]);
    },
  );

  // Owner review, PR #3452: a multi-line string may hold text that looks like a header or an
  // assignment. It is text: no second table, no overriding condition, no extra criterion, and the
  // real keys after its closing delimiter are read again.
  it.each(["'''", '"""'])("treats a %s multi-line string's content as text", (quote) => {
    const multiline = [
      "[[allowlists]]",
      `description = ${quote}one fixture line,`,
      "[[allowlists]]",
      'condition = "OR"',
      "stopwords = ['x']",
      quote,
      'condition = "AND"',
      'commits = ["0000000000000000000000000000000000000000"]',
      "paths = ['''fixtures/example\\.test\\.ts''']",
    ].join("\n");
    expect(allowlistTables(multiline)).toHaveLength(1);
    expect([...(allowlistTables(multiline)[0]?.keys() ?? [])]).toEqual([
      "description",
      "condition",
      "commits",
      "paths",
    ]);
    expect(unknownAllowlistKeys(multiline)).toEqual([]);
    expect(orCombinedAllowlists(multiline)).toEqual([]);
  });

  it.each([
    ["a comment line", (config) => `# """\n${config}`],
    [
      "a trailing comment",
      (config) =>
        config.replace(
          'description = "one fixture line in one commit"',
          "description = \"one fixture line in one commit\" # '''",
        ),
    ],
    [
      "a delimiter inside a string",
      (config) =>
        config.replace(
          'description = "one fixture line in one commit"',
          "description = \"a ''' in a basic string\"",
        ),
    ],
  ])("does not read %s as a multi-line string", (_label, withDelimiter) => {
    const orCombined = withDelimiter(scoped.replace('condition = "AND"', 'condition = "OR"'));
    expect(orCombinedAllowlists(orCombined)).toEqual(["commits, paths"]);
  });

  it("accepts AND in any TOML string form", () => {
    const literal = scoped.replace('condition = "AND"', "condition = 'AND' # one commit, one path");
    expect(orCombinedAllowlists(literal)).toEqual([]);
  });
});
