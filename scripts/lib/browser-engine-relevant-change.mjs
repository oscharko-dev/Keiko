// Decides whether a change set can behave differently in Firefox or WebKit than in Chromium, so
// the Firefox and WebKit smoke jobs run only when it can (#4810, owner decision 2026-12-17).
//
// Engine differences come only from what the browser itself executes or renders: the UI bundle
// (keiko-ui, the editor, the contracts it imports), the pages and headers the local servers emit
// (keiko-server, the CLI's `ui` command), the e2e suites and their configuration, and the
// toolchain that builds or drives them. Everything else reaches the browser only through the BFF
// API, whose behaviour the required Chromium smoke already exercises in every pull request.
//
// Conservative and fail-open, like the Windows classifier: a path returns false only when it is a
// known surface no browser executes. Unknown paths, empty or malformed change sets are relevant.

// Domain packages the UI bundle never imports; they reach a browser only through the BFF API.
const BACKEND_ONLY_PACKAGES = Object.freeze([
  "keiko-activity-log",
  "keiko-connector-mcp",
  "keiko-connector-runtime",
  "keiko-connectors",
  "keiko-evaluations",
  "keiko-evidence",
  "keiko-git",
  "keiko-harness",
  "keiko-local-knowledge",
  "keiko-mcp",
  "keiko-memory-capture",
  "keiko-memory-consolidation",
  "keiko-memory-governance",
  "keiko-memory-retrieval",
  "keiko-memory-vault",
  "keiko-model-gateway",
  "keiko-quality-intelligence",
  "keiko-sandbox",
  "keiko-sdk",
  "keiko-security",
  "keiko-tool-catalog",
  "keiko-tools",
  "keiko-verification",
  "keiko-workflows",
  "keiko-workspace",
]);

// Repository tooling that neither builds, serves nor drives the UI.
const BROWSER_TOOLING = /(?:^|[/-])(?:ui|e2e|playwright|browser|design|css|static)(?:[/.-]|$)/u;

const KNOWN_IRRELEVANT_PATTERNS = Object.freeze([
  /^docs\//u,
  /^[^/]+\.md$/u,
  /^native\//u,
  /^patches\//u,
  /^docker\//u,
  /^\.github\/(?:ISSUE_TEMPLATE\/.*|pull_request_template\.md)$/u,
  /^\.github\/(?:dependabot\.yml|zizmor\.yml)$/u,
  /^\.coderabbit\.yaml$/u,
  /^\.gitleaks\.toml$/u,
  /^\.gitignore$/u,
  new RegExp(`^packages/(?:${BACKEND_ONLY_PACKAGES.join("|")})/`, "u"),
]);

function hasTraversalComponent(path) {
  return path.split("/").some((component) => component === "." || component === "..");
}

function isKnownIrrelevant(path) {
  if (path.startsWith("scripts/")) return !BROWSER_TOOLING.test(path.slice("scripts/".length));
  return KNOWN_IRRELEVANT_PATTERNS.some((pattern) => pattern.test(path));
}

/**
 * True when any changed path needs the Firefox and WebKit smoke jobs. Empty or malformed change
 * sets are relevant because they mean detection failed.
 */
export function isBrowserEngineRelevantChange(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return true;
  return changedPaths.some((path) => {
    if (typeof path !== "string" || path.length === 0) return true;
    if (hasTraversalComponent(path)) return true;
    return !isKnownIrrelevant(path);
  });
}
