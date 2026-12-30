// dependency-cruiser configuration — Keiko architecture gate (ADR-0019 + ADR-0020 D4).
//
// Encodes every rule from ADR-0019 §"Required Dependency Direction" (9 base directions, each with
// its strict per-package variant) and §"Trust-Boundary Rules" (8 rules). Rule names use the prefix
// `adr-0019-direction-N-…` or `adr-0019-trust-N-…` so a grep can prove every boundary is present.
//
// Severity policy (ADR-0020 D4):
//   - `error` for every package-boundary and trust-boundary rule. The 0.2.0 topology is a
//     final-state hard gate; rule comments document why a boundary exists, not whether it is soft.
//
// Path conventions used in rules:
//   - Owned package source lives under `packages/keiko-<name>/src/**`.
//   - The root product retains only `src/index.ts` and `src/cli/index.ts` (the installed `keiko`
//     bin entrypoint). Every other former root `src/<domain>/` shim is a retired path that must
//     stay unreachable from production package source.
//   - `includeOnly` covers `packages/<name>/src` AND `packages/<name>/dist` so a cross-package
//     bare-specifier import (`import from "@oscharko-dev/keiko-tools"`) is visible to the graph
//     even though the workspace package `exports` field resolves the specifier to
//     `packages/<name>/dist/index.js`. Scoping to `src` alone was a Wave-2 audit finding
//     (#2627): every ADR-0019 direction rule only fired on the negative-fixture relative-path
//     imports, and a real production `import from "@oscharko-dev/keiko-<other>"` bypassed the
//     gate because its resolved destination sat outside the scan. `dist` remains excluded from
//     rule `from.path` regexes — production code lives under `src`, so dist-to-dist edges add
//     graph nodes but never new firings. `scripts/check-package-graph.mjs` still owns the
//     manifest-level allowlist governance; this file owns source graph topology.
//   - The fixtures under `tests/architecture/fixtures/<name>/` are targeted by the negative test
//     (`scripts/arch-check-negative.mjs`). They are excluded from root tsconfig/build and ESLint.

/**
 * @param {readonly string[]} packageNames
 * @returns {string}
 */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function siblingPackageSourcePattern(packageNames) {
  const patterns = [];
  for (const packageName of packageNames) {
    patterns.push(`(\\.\\./)*packages/keiko-${packageName}/src/`);
  }
  return patterns.join("|");
}

const PRODUCTION_SOURCE_PATH_NOT = "\\.(test|spec)\\.[cm]?[jt]sx?$";

/** @type {import("dependency-cruiser").IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "adr-0181-mcp-sdk-isolation",
      severity: "error",
      comment: "Official MCP SDK imports belong exclusively to the shared managed host.",
      from: {
        path: "^(packages/keiko-|src/|tests/architecture/fixtures/mcp-sdk-isolation/)",
        pathNot: "^packages/keiko-mcp/",
      },
      to: { path: "^(node_modules/)?@modelcontextprotocol/" },
    },
    {
      name: "adr-0181-mcp-only-contracts-security",
      severity: "error",
      comment: "The shared MCP host receives provider and logging ports from server composition.",
      from: {
        path: "^(packages/keiko-mcp/src/|tests/architecture/fixtures/mcp-host/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path: "^((\\.\\./)*packages/keiko-(?!mcp|contracts|security)|node_modules/@oscharko-dev/keiko-(?!mcp|contracts|security)|@oscharko-dev/keiko-(?!mcp|contracts|security))",
      },
    },
    {
      name: "adr-0179-domain-not-activity-log",
      comment:
        "ADR-0179: only server, CLI and standalone connectors compose keiko-activity-log; domain packages retain " +
        "injected log ports and may not import its implementation.",
      severity: "error",
      from: {
        path: "^(packages/keiko-(contracts|git|security|mcp|model-gateway|workspace|tools|harness|workflows|verification|evaluations|evidence|quality-intelligence|connectors|connector-runtime|local-knowledge|memory-vault|memory-capture|memory-consolidation|memory-governance|memory-retrieval|sandbox|sdk|tool-catalog|editor|ask-human)/src/|tests/architecture/fixtures/(activity-log-domain|editor-browser)/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path: "^(packages/keiko-activity-log/|node_modules/@oscharko-dev/keiko-activity-log|@oscharko-dev/keiko-activity-log)",
      },
    },
    {
      name: "adr-0179-activity-log-only-contracts-security",
      comment:
        "ADR-0179: the Activity Log writer, segmented store, and reader engine are a leaf " +
        "package that may depend only on contracts and security. The dedicated fixture keeps " +
        "the restriction live in arch:check:negative.",
      severity: "error",
      from: {
        path: "^(packages/keiko-activity-log/src/|tests/architecture/fixtures/activity-log/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|activity-log)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|activity-log)|" +
          "@oscharko-dev/keiko-(?!contracts|security|activity-log))",
      },
    },
    {
      name: "adr-0019-direction-2c-tool-catalog-only-contracts-security",
      comment:
        "ADR-0175 D1: concrete descriptors and their compiler are pure catalog metadata. " +
        "Only the contracts and security leaves are dependencies; handlers and I/O stay with existing owners. " +
        "The AST import-policy gate independently rejects non-workspace imports and raw capabilities.",
      severity: "error",
      from: {
        path: "^(packages/keiko-tool-catalog/src/|tests/architecture/fixtures/tool-catalog/)",
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|tool-catalog)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|tool-catalog)|" +
          "@oscharko-dev/keiko-(?!contracts|security|tool-catalog))",
      },
    },
    // ---------------------------------------------------------------------------------------
    // ADR-0019 §"Required Dependency Direction" — 9 rules
    // ---------------------------------------------------------------------------------------
    {
      name: "adr-0019-direction-1-contracts-leaf",
      comment:
        "ADR-0019 direction rule 1: keiko-contracts is the leaf package and must not import " +
        "from any other @oscharko-dev/keiko-* package. Also fires on the negative-test fixture " +
        "under tests/architecture/fixtures/contracts/ so the gate can be proven live by " +
        "scripts/arch-check-negative.mjs.",
      severity: "error",
      from: { path: "^(packages/keiko-contracts/src/|tests/architecture/fixtures/contracts/)" },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts)|" +
          "@oscharko-dev/keiko-(?!contracts))",
      },
    },
    {
      name: "adr-0019-direction-2-security-only-contracts",
      comment:
        "ADR-0019 direction rule 2: keiko-security may only depend on keiko-contracts. Imports " +
        "from any other @oscharko-dev/keiko-* package are forbidden. Also fires on the negative-" +
        "test fixture under tests/architecture/fixtures/security/ so the gate can be proven live " +
        "by scripts/arch-check-negative.mjs. The bare-specifier-visibility invariant restored by " +
        'Wave-2 audit #2627 (real `import from "@oscharko-dev/keiko-<other>"` in production ' +
        "source resolves through the workspace `exports` map into `packages/<name>/dist/index.js` " +
        "and MUST be visible to this rule) is proven at runtime by " +
        "`scripts/arch-check-negative.mjs`'s bare-specifier visibility probe rather than by a " +
        "persistent fixture — the probe writes a temporary source file under a keiko-security " +
        "src path, verifies THIS rule fires against `packages/keiko-harness/dist/index.js`, and " +
        "unconditionally cleans up. Persistent fixture form was avoided because compliance rule " +
        "2171498 (Qodo) treats a checked-in fixture that depends on generated dist as an " +
        "execution-order coupling; the runtime probe owns its lifecycle end-to-end and is not " +
        "a fixture.",
      severity: "error",
      from: {
        path: "^(packages/keiko-security/src/|" + "tests/architecture/fixtures/security/)",
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security)|" +
          "@oscharko-dev/keiko-(?!contracts|security))",
      },
    },
    {
      name: "adr-0019-direction-2b-git-only-contracts",
      comment:
        "Governed git core boundary: keiko-git holds the shared git process runner, hardened " +
        "environments, repository-membership resolution, and failure classification consumed by " +
        "keiko-server and keiko-tools. It may only depend on keiko-contracts so it stays a leaf " +
        "next to keiko-security and can never pull server/tool/provider code into the spawn path. " +
        "Also fires on the negative-test fixture under tests/architecture/fixtures/git/ so the " +
        "gate can be proven live by scripts/arch-check-negative.mjs.",
      severity: "error",
      from: {
        path: "^(packages/keiko-git/src/|tests/architecture/fixtures/git/)",
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|git)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|git)|" +
          "@oscharko-dev/keiko-(?!contracts|git))",
      },
    },
    {
      name: "adr-0128-connectors-only-contracts-security-tool-catalog",
      comment:
        "ADR-0128 D1 and ADR-0185: adapters and Jira provider may use contracts, security, and " +
        "pure tool metadata through package exports. They receive egress and state through ports.",
      severity: "error",
      from: {
        path: "^(packages/keiko-connectors/src/|tests/architecture/fixtures/connectors/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!(contracts|security|connectors|tool-catalog)(/|$))|" +
          "(node_modules/)?@oscharko-dev/keiko-(?!(contracts|security|connectors|tool-catalog)(/|$))|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli)|" +
          siblingPackageSourcePattern(["contracts", "security", "tool-catalog"]) +
          ")",
        pathNot: "^packages/keiko-connectors/src/",
      },
    },
    {
      name: "adr-0185-connector-runtime-dependencies",
      comment:
        "The connector runtime owns governed HTTP and receives host ports. Only gateway HTTP is usable.",
      severity: "error",
      from: {
        path: "^(packages/keiko-connector-runtime/src/|tests/architecture/fixtures/connector-runtime/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!(connector-runtime|connectors|contracts|security|model-gateway)(/|$))|" +
          "(node_modules/)?@oscharko-dev/keiko-(?!(connector-runtime|connectors|contracts|security|model-gateway)(/|$))|" +
          "(\\.\\./)*packages/keiko-model-gateway/(?!dist/http\\.(js|d\\.ts)$)|" +
          "(node_modules/)?@oscharko-dev/keiko-model-gateway(?!/internal/http$)|" +
          siblingPackageSourcePattern(["contracts", "security", "connectors"]) +
          ")",
      },
    },
    {
      name: "adr-0185-server-connector-runtime-through-exports",
      comment: "Server composition reaches the connector runtime through its package exports.",
      severity: "error",
      from: {
        path: "^(packages/keiko-server/src/|tests/architecture/fixtures/server-connector-runtime/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: { path: "^(\\.\\./)*packages/keiko-connector-runtime/src/" },
    },
    {
      name: "adr-0186-standalone-connector-dependencies",
      comment:
        "The standalone composition receives connectors, governed transport and the shared MCP host through their package exports.",
      severity: "error",
      from: {
        path: "^(packages/keiko-connector-mcp/src/|tests/architecture/fixtures/connector-mcp/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!(connector-mcp|connectors|connector-runtime|activity-log|contracts|mcp|security|tool-catalog)(/|$))|" +
          "(node_modules/)?@oscharko-dev/keiko-(?!(connector-mcp|connectors|connector-runtime|activity-log|contracts|mcp|security|tool-catalog)(/|$))|" +
          siblingPackageSourcePattern([
            "connectors",
            "connector-runtime",
            "activity-log",
            "contracts",
            "mcp",
            "security",
            "tool-catalog",
          ]) +
          ")",
      },
    },
    {
      name: "adr-0188-ask-human-only-contracts-security",
      comment:
        "ADR-0188 D1: the Ask Human owner depends only on keiko-contracts and keiko-security. It " +
        "never imports the server, the UI, the Activity Log implementation, a database or an MCP " +
        "SDK; compositions bind its store, channel and log ports.",
      severity: "error",
      from: {
        path: "^(packages/keiko-ask-human/src/|tests/architecture/fixtures/ask-human/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!(ask-human|contracts|security)(/|$))|" +
          "(node_modules/)?@oscharko-dev/keiko-(?!(ask-human|contracts|security)(/|$))|" +
          siblingPackageSourcePattern(["contracts", "security"]) +
          ")",
      },
    },
    {
      name: "adr-0188-standalone-ask-human-boundary",
      comment:
        "The standalone Ask Human composition uses the owner, contracts, log, MCP host and security through their package exports.",
      severity: "error",
      from: {
        path: "^(packages/keiko-ask-human-mcp/src/|tests/architecture/fixtures/ask-human-mcp/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!(ask-human-mcp|ask-human|activity-log|contracts|mcp|security)(/|$))|" +
          "(node_modules/)?@oscharko-dev/keiko-(?!(ask-human-mcp|ask-human|activity-log|contracts|mcp|security)(/|$))|" +
          siblingPackageSourcePattern([
            "ask-human",
            "activity-log",
            "contracts",
            "mcp",
            "security",
          ]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-3d-evidence-only-contracts-security-workspace",
      comment:
        "ADR-0019 direction rule 3 (evidence boundary): keiko-evidence may depend on " +
        "keiko-contracts, keiko-security, and keiko-workspace only. " +
        "Workspace is an allowed dependency because ADR-0019 trust rule 4 explicitly directs " +
        "evidence to route file writes (manifests + side files) through keiko-workspace (path " +
        "containment + symlink realpath gate + atomic temp/rename). The boundary also forbids " +
        "imports into retired root `src/*` shim paths, including `src/audit/` and `src/workspace/`, " +
        "so the current package surface remains the only production entry.",
      severity: "error",
      from: {
        path: "^(packages/keiko-evidence/src/|" + "tests/architecture/fixtures/evidence/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|workspace|evidence)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|workspace|evidence)|" +
          "@oscharko-dev/keiko-(?!contracts|security|workspace|evidence)|" +
          "src/(audit|workspace|harness|workflows|cli|ui|verification|evaluations|gateway|tools)|" +
          siblingPackageSourcePattern(["contracts", "security", "workspace"]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-3b-workspace-only-contracts-security",
      comment:
        "ADR-0019 direction rule 3 (workspace boundary): keiko-workspace may depend only on " +
        "keiko-contracts and keiko-security. The boundary also forbids imports into the retired " +
        "root `src/workspace/` shim so all production callers stay on the package surface.",
      severity: "error",
      from: {
        path: "^(packages/keiko-workspace/src/|" + "tests/architecture/fixtures/workspace/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|workspace)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|workspace)|" +
          "@oscharko-dev/keiko-(?!contracts|security|workspace)|" +
          "src/(workspace|harness|workflows|cli|ui|verification|evaluations|gateway|tools|audit)|" +
          siblingPackageSourcePattern(["contracts", "security"]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-3c-tools-only-contracts-security-workspace",
      comment:
        "ADR-0019 direction rule 3 (tools boundary): keiko-tools may depend on " +
        "keiko-tool-catalog (pure definitions), keiko-contracts, keiko-security, keiko-workspace, keiko-sandbox, and keiko-git only. " +
        "keiko-git is allowed so the governed git flows consume the shared git core instead of " +
        "keeping a private copy. Workspace is " +
        "an allowed dependency because ADR-0019 trust rule 4 explicitly directs tools to route " +
        "filesystem access through keiko-workspace (path containment + symlink realpath gate + " +
        "deny/ignore rules + read-cap redaction). keiko-sandbox is allowed because ADR-0043 routes " +
        'the egress-isolation wrapper for a network:"none" run through the single keiko-tools spawn ' +
        "boundary (exec.ts); the sandbox package owns the wrapper decision only, never spawning. The " +
        "boundary also forbids imports into every retired root `src/<domain>/` shim — including " +
        "`src/workspace/`, the shim of an allow-listed dependency — so production code cannot " +
        "bypass the package surface.",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-tools/src/|" + "src/tools/|" + "tests/architecture/fixtures/tools/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|tool-catalog|security|workspace|sandbox|tools|git)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|tool-catalog|security|workspace|sandbox|tools|git)|" +
          "@oscharko-dev/keiko-(?!contracts|tool-catalog|security|workspace|sandbox|tools|git)|" +
          "src/(tools|harness|workflows|cli|ui|verification|evaluations|gateway|audit|workspace)|" +
          siblingPackageSourcePattern([
            "tool-catalog",
            "contracts",
            "security",
            "workspace",
            "git",
          ]) +
          ")",
      },
    },
    {
      name: "adr-0043-sandbox-only-contracts",
      comment:
        "ADR-0043 sandbox boundary: keiko-sandbox is a near-leaf package that may depend only " +
        "on keiko-contracts and Node pure/system probes. It owns wrapper planning and backend " +
        "selection, never the keiko-tools spawn boundary or server orchestration. Also fires on " +
        "tests/architecture/fixtures/sandbox/ so scripts/arch-check-negative.mjs proves the " +
        "boundary live.",
      severity: "error",
      from: {
        path: "^(packages/keiko-sandbox/src/|tests/architecture/fixtures/sandbox/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|sandbox)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|sandbox)|" +
          "@oscharko-dev/keiko-(?!contracts|sandbox)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli|server)|" +
          siblingPackageSourcePattern(["contracts"]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-3a-model-gateway-only-contracts-security",
      comment:
        "ADR-0019 direction rule 3 (model-gateway boundary): keiko-model-gateway may depend only " +
        "on keiko-contracts, keiko-security and the pure ADR-0175 tool catalog. Runtime handlers remain forbidden. The boundary also forbids imports into the retired " +
        "root `src/gateway/` shim so productive model access remains package-routed.",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-model-gateway/src/|" + "tests/architecture/fixtures/model-gateway/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        // Forbidden destinations include every retired root src shim so a future
        // packages/keiko-model-gateway/src/** deep import is rejected even if the shim reappears.
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|tool-catalog|model-gateway)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|tool-catalog|model-gateway)|" +
          "@oscharko-dev/keiko-(?!contracts|security|tool-catalog|model-gateway)|" +
          "src/(gateway|harness|workflows|cli|ui|verification|evaluations|workspace|tools|audit)|" +
          siblingPackageSourcePattern(["contracts", "security", "tool-catalog"]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-3e-local-knowledge-only-contracts-security-workspace-model-gateway",
      comment:
        "ADR-0019 direction rule 3 (local-knowledge strict variant): keiko-local-knowledge " +
        "may depend only on keiko-contracts, keiko-security, keiko-workspace, and " +
        "keiko-model-gateway. The direct keiko-security edge is intentional: ADR-0047 uses " +
        "the shared sealed-envelope and redaction primitives for local content encryption and " +
        "runtime-state audit checks, and scripts/check-package-graph.mjs pins the same edge. The " +
        "dependency on keiko-workspace was added by issue #194 because the discovery layer " +
        "composes the boundary-checked WorkspaceFs port (path containment + symlink " +
        "realpath gate + deny/ignore rules). The dependency on keiko-model-gateway was " +
        "added by issue #196 because the indexing orchestrator composes the typed " +
        "OpenAIEmbeddingAdapter port + assertCompatibleEmbeddingIdentity from #192 — the " +
        "same gateway carve-out the contracts ADR-0019 documents (out-of-band capability " +
        "probe, NOT a productive chat call). Added at error severity by issue " +
        "#193 (Epic #423 0.2.0 baseline). Also fires on the " +
        "negative-test fixture under tests/architecture/fixtures/local-knowledge/ so the " +
        "gate can be proven live by scripts/arch-check-negative.mjs. The to.path forbids " +
        "both non-allow-listed packages AND every sibling `src/` shim domain (gateway|" +
        "tools|harness|workflows|audit|ui|verification|evaluations|cli|workspace) so a " +
        "future deep-import is caught (boundary-weakening gap pattern from issues #160 and " +
        "#165). pathNot only filters self-references; it must NOT silently exclude " +
        "sibling-but-still-in-src/ domains. KEIKO-0373 added `src/workspace/`: it was the " +
        "one allow-listed dependency whose retired shim this rule still permitted, while " +
        "`src/gateway/` was already forbidden for exactly the same reason. Both are " +
        "allow-listed as PACKAGES and both stay forbidden as retired root shims — " +
        "consumers must import the extracted package.",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-local-knowledge/src/|" +
          "tests/architecture/fixtures/local-knowledge/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|local-knowledge|workspace|model-gateway)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|local-knowledge|workspace|model-gateway)|" +
          "@oscharko-dev/keiko-(?!contracts|security|local-knowledge|workspace|model-gateway)|" +
          "src/(gateway|tools|harness|workflows|audit|ui|verification|evaluations|cli|workspace)|" +
          siblingPackageSourcePattern(["contracts", "security", "workspace", "model-gateway"]) +
          ")",
        pathNot: "^packages/keiko-local-knowledge/src/",
      },
    },
    {
      name: "adr-0019-direction-3l-evaluations-only-contracts-security-model-gateway-workspace-tools-harness-workflows-verification-evidence-local-knowledge",
      comment:
        "ADR-0019 direction rule 3 (evaluations boundary), amended by ADR-0152 D5: " +
        "keiko-evaluations may depend on keiko-contracts, keiko-security, keiko-model-gateway, " +
        "keiko-workspace, keiko-tools, keiko-harness, keiko-workflows, keiko-verification, " +
        "keiko-evidence, and keiko-local-knowledge. The local-knowledge edge exists only for the " +
        "single physical evaluation fold governed by ADR-0152; the evaluation harness remains the " +
        "highest-level policy consumer in the runtime graph. Nothing below it imports from here, so " +
        "keiko-cli, keiko-server, and keiko-ui must NOT appear in the allow-list. surface-parity.ts " +
        "breaks the load-time cli ↔ evaluations cycle with a dynamic import; that runtime edge is " +
        "invisible to dependency-cruiser as a static violation. The boundary also forbids imports " +
        "into the retired root src/evaluations/ shim so production callers stay on package surfaces.",
      severity: "error",
      from: {
        path: "^(packages/keiko-evaluations/src/|tests/architecture/fixtures/evaluations/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evidence|local-knowledge|evaluations)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evidence|local-knowledge|evaluations)|" +
          "@oscharko-dev/keiko-(?!contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evidence|local-knowledge|evaluations)|" +
          "src/(evaluations|gateway|workspace|tools|harness|workflows|audit|ui|verification|cli)|" +
          siblingPackageSourcePattern([
            "contracts",
            "security",
            "model-gateway",
            "workspace",
            "tools",
            "harness",
            "workflows",
            "verification",
            "evidence",
            "local-knowledge",
          ]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-3k-verification-only-contracts-security-workspace-tools",
      comment:
        "ADR-0019 direction rule 3 (verification boundary): keiko-verification may depend on " +
        "keiko-contracts, keiko-security, keiko-workspace, " +
        "and keiko-tools only. Workspace is an allowed dependency because the verification " +
        "orchestrator composes the boundary-checked WorkspaceFs port (path containment + " +
        "symlink realpath gate) to read package.json scripts and stream verification output. " +
        "Tools is an allowed dependency because verification reuses the #6 runCommand command " +
        "boundary (no-shell spawn + terminal allowlist + cancellation + redaction) for every " +
        "step it executes — the orchestrator does NOT introduce a parallel child_process path. " +
        "The boundary also forbids imports into the retired root `src/verification/` shim so " +
        "production callers stay on the package surface.",
      severity: "error",
      from: {
        path: "^(packages/keiko-verification/src/|" + "tests/architecture/fixtures/verification/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|workspace|tools|verification)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|workspace|tools|verification)|" +
          "@oscharko-dev/keiko-(?!contracts|security|workspace|tools|verification)|" +
          "src/(verification|gateway|workspace|tools|harness|workflows|audit|ui|evaluations|cli)|" +
          siblingPackageSourcePattern(["contracts", "security", "workspace", "tools"]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-3f-memory-vault-only-contracts-security",
      comment:
        "ADR-0019 direction rule 3 (memory-vault strict variant): keiko-memory-vault may " +
        "depend only on keiko-contracts and keiko-security. The dependency on " +
        "keiko-security carries the redaction primitive that the storage boundary applies " +
        "before persisting body/tags/free-text fields (defence-in-depth before the " +
        "capture-policy gate in #207). The layer does NOT depend on keiko-workspace " +
        "because the memory vault owns its own DB file path resolver (KEIKO_MEMORY_DIR " +
        "ladder + absolute/non-symlink/outside-cwd guards) and never touches workspace " +
        "files. The to.path forbids both non-allow-listed " +
        "packages AND every sibling src/ shim domain (gateway|workspace|tools|harness|" +
        "workflows|audit|ui|verification|evaluations|cli) so a future deep-import is " +
        "caught (boundary-weakening gap pattern from issues #160 and #165). pathNot only " +
        "filters self-references; it must NOT silently exclude sibling-but-still-in-src/ " +
        "domains (memory lesson from issues #160 and #162).",
      severity: "error",
      from: {
        path: "^(packages/keiko-memory-vault/src/|" + "tests/architecture/fixtures/memory-vault/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|memory-vault)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|memory-vault)|" +
          "@oscharko-dev/keiko-(?!contracts|security|memory-vault)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli)|" +
          siblingPackageSourcePattern(["contracts", "security"]) +
          ")",
        pathNot: "^packages/keiko-memory-vault/src/",
      },
    },
    {
      name: "adr-0019-direction-3g-memory-capture-only-contracts-security",
      comment:
        "ADR-0019 direction rule 3 (memory-capture strict variant): keiko-memory-capture may " +
        "depend only on keiko-contracts and keiko-security. The dependency on keiko-security " +
        "carries the redact() primitive used to harden rejection paths and to avoid surfacing " +
        "matched secret substrings in errors (defence-in-depth on top of the validator's " +
        "looksLikeSecretShape audit-summary gate). The layer does NOT depend on keiko-memory-vault: " +
        "capture produces MemoryProposal / MemoryUpdate / MemoryForget / MemorySupersession " +
        "envelopes; persistence is a separate downstream step orchestrated by the UI and workflow " +
        "layers. The to.path forbids both non-allow-listed packages " +
        "AND every sibling src/ shim domain (gateway|workspace|tools|harness|workflows|audit|" +
        "ui|verification|evaluations|cli) so a future deep-import is caught (boundary-weakening " +
        "gap pattern from issues #160 and #165). pathNot only filters self-references; it must " +
        "NOT silently exclude sibling-but-still-in-src/ domains (memory lesson from issues #160 " +
        "and #162).",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-memory-capture/src/|" + "tests/architecture/fixtures/memory-capture/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|memory-capture)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|memory-capture)|" +
          "@oscharko-dev/keiko-(?!contracts|security|memory-capture)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli)|" +
          siblingPackageSourcePattern(["contracts", "security"]) +
          ")",
        pathNot: "^packages/keiko-memory-capture/src/",
      },
    },
    {
      name: "adr-0019-direction-3h-memory-consolidation-only-contracts-security",
      comment:
        "ADR-0019 direction rule 3 (memory-consolidation strict variant): " +
        "keiko-memory-consolidation may depend only on keiko-contracts and keiko-security. " +
        "The dependency on keiko-security is reserved for the redact() primitive that a " +
        "future model-assisted summarisation pass will apply before persisting derived " +
        "summaries (defence-in-depth on top of the capture-policy gate in #207); v1 does " +
        "not invoke it. The layer does NOT depend on keiko-memory-vault: consolidation " +
        "takes a caller-fetched MemoryRecord array and returns ConsolidationResult; " +
        "persistence is the caller's responsibility. The layer does NOT depend on " +
        "keiko-model-gateway: model-assisted consolidation lands via a port-only seam on " +
        "ConsolidationOptions.summaryGenerator that v1 never invokes; the actual wiring " +
        "lands in a follow-up issue. The to.path forbids both " +
        "non-allow-listed packages AND every sibling src/ shim domain (gateway|workspace|" +
        "tools|harness|workflows|audit|ui|verification|evaluations|cli) so a future deep-" +
        "import is caught (boundary-weakening gap pattern from issues #160 and #165). " +
        "pathNot only filters self-references; it must NOT silently exclude sibling-but-" +
        "still-in-src/ domains (memory lesson from issues #160 and #162).",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-memory-consolidation/src/|" +
          "tests/architecture/fixtures/memory-consolidation/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|memory-consolidation)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|memory-consolidation)|" +
          "@oscharko-dev/keiko-(?!contracts|security|memory-consolidation)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli)|" +
          siblingPackageSourcePattern(["contracts", "security"]) +
          ")",
        pathNot: "^packages/keiko-memory-consolidation/src/",
      },
    },
    {
      name: "adr-0019-direction-3i-memory-governance-only-contracts-security",
      comment:
        "ADR-0019 direction rule 3 (memory-governance strict variant): " +
        "keiko-memory-governance may depend only on keiko-contracts and keiko-security. " +
        "The dependency on keiko-security is reserved for the redact() primitive that " +
        "downstream callers may apply when surfacing governance-error messages over a wire " +
        "boundary (defence-in-depth on top of the contracts validators); v1 does not " +
        "invoke it. The layer does NOT depend on keiko-memory-vault: governance takes " +
        "caller-fetched MemoryRecord values and returns MemoryProposal / MemorySupersession / " +
        "MemoryUpdate / MemoryForget / MemoryPin / MemoryUnpin / MemoryArchive envelopes plus " +
        "StatusTransition tuples; persistence is the caller's responsibility (vault #206, " +
        "audit #214). The layer does NOT depend on keiko-memory-capture or " +
        "keiko-memory-consolidation: those are sibling envelope-producers; cross-imports " +
        "would invert the dependency direction. The to.path forbids " +
        "both non-allow-listed packages AND every sibling src/ shim domain (gateway|" +
        "workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli) so a " +
        "future deep-import is caught (boundary-weakening gap pattern from issues #160 and " +
        "#165). pathNot only filters self-references; it must NOT silently exclude " +
        "sibling-but-still-in-src/ domains (memory lesson from issues #160 and #162).",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-memory-governance/src/|" +
          "tests/architecture/fixtures/memory-governance/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|memory-governance)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|memory-governance)|" +
          "@oscharko-dev/keiko-(?!contracts|security|memory-governance)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli)|" +
          siblingPackageSourcePattern(["contracts", "security"]) +
          ")",
        pathNot: "^packages/keiko-memory-governance/src/",
      },
    },
    {
      name: "adr-0019-direction-3j-memory-retrieval-only-contracts-security",
      comment:
        "ADR-0019 direction rule 3 (memory-retrieval strict variant): " +
        "keiko-memory-retrieval may depend only on keiko-contracts and keiko-security. " +
        "The dependency on keiko-security is reserved for the redact() primitive that " +
        "downstream callers may apply when surfacing retrieval-error messages over a wire " +
        "boundary; v1 does not invoke it. The layer does NOT depend on keiko-memory-vault: " +
        "callers inject a MemoryQueryPort so the vault stays behind a seam and this package " +
        "stays pure. The layer does NOT depend on keiko-memory-governance either: the " +
        "suppression check is duplicated inline (synced with governance's suppression.ts) " +
        "to keep the dep graph minimal — a future refactor may extract a shared helper. " +
        "The layer does NOT depend on keiko-memory-capture or keiko-memory-consolidation: " +
        "those are sibling envelope-producers; cross-imports would invert the dependency " +
        "direction. The to.path forbids both non-allow-listed " +
        "packages AND every sibling src/ shim domain (gateway|workspace|tools|harness|" +
        "workflows|audit|ui|verification|evaluations|cli) so a future deep-import is " +
        "caught (boundary-weakening gap pattern from issues #160 and #165). pathNot only " +
        "filters self-references; it must NOT silently exclude sibling-but-still-in-src/ " +
        "domains (memory lesson from issues #160 and #162).",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-memory-retrieval/src/|" +
          "tests/architecture/fixtures/memory-retrieval/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|memory-retrieval)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|memory-retrieval)|" +
          "@oscharko-dev/keiko-(?!contracts|security|memory-retrieval)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli)|" +
          siblingPackageSourcePattern(["contracts", "security"]) +
          ")",
        pathNot: "^packages/keiko-memory-retrieval/src/",
      },
    },
    {
      name: "adr-0019-direction-10a-quality-intelligence-only-contracts-security",
      comment:
        "ADR-0019 direction rule 10 (quality-intelligence strict variant), introduced by ADR-0023 " +
        "D14 (issue #272): keiko-quality-intelligence is a pure-domain leaf and may depend only " +
        "on keiko-contracts and keiko-security. The dependency on keiko-security carries the " +
        "redact() / deepRedactStrings primitives that validators and golden-summary builders " +
        "apply before persisting any free-text field (defence-in-depth before audit). The " +
        "package does NOT depend on keiko-workspace, keiko-tools, keiko-evidence, " +
        "keiko-model-gateway, or any of the memory packages: model routing is owned by issue " +
        "#279 (gateway-side), source ingestion by #278 (workspace-side), evidence persistence " +
        "by #274 (evidence-side), and persistence orchestration by #273 (workflows/harness). " +
        "The to.path forbids both non-allow-listed packages and every retired root src shim " +
        "domain (gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|" +
        "cli) so a future deep-import is caught.",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-quality-intelligence/src/|" +
          "tests/architecture/fixtures/quality-intelligence/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|quality-intelligence)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|quality-intelligence)|" +
          "@oscharko-dev/keiko-(?!contracts|security|quality-intelligence)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations|cli)|" +
          siblingPackageSourcePattern(["contracts", "security"]) +
          ")",
        pathNot: "^packages/keiko-quality-intelligence/src/",
      },
    },
    {
      name: "adr-0019-direction-4a-harness-only-contracts-security-model-gateway-workspace-tools-evidence",
      comment:
        "ADR-0019 direction rule 4 (harness boundary): keiko-harness may depend on " +
        "keiko-tool-catalog (pure definitions), keiko-contracts, keiko-security, keiko-model-gateway, keiko-workspace, keiko-tools, " +
        "and keiko-evidence only. The boundary also forbids imports into every retired root " +
        "`src/<domain>/` shim — including the shims of its own allow-listed dependencies " +
        "(`src/gateway/`, `src/workspace/`, `src/tools/`, `src/audit/`) — so production callers " +
        "stay on the package surface. That strict, allow-list-blind policy is the file header's " +
        "stated invariant and matches direction-3d-evidence, 3k-verification and 5a-workflows.",
      severity: "error",
      from: {
        path: "^(packages/keiko-harness/src/|" + "tests/architecture/fixtures/harness/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|tool-catalog|security|model-gateway|workspace|tools|harness|evidence)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|tool-catalog|security|model-gateway|workspace|tools|harness|evidence)|" +
          "@oscharko-dev/keiko-(?!contracts|tool-catalog|security|model-gateway|workspace|tools|harness|evidence)|" +
          "src/(harness|workflows|cli|ui|verification|evaluations|gateway|workspace|tools|audit)|" +
          siblingPackageSourcePattern([
            "tool-catalog",
            "contracts",
            "security",
            "model-gateway",
            "workspace",
            "tools",
            "evidence",
          ]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-5a-workflows-only-contracts-security-model-gateway-workspace-tools-harness-evidence",
      comment:
        "ADR-0019 direction rule 5 (workflows boundary): keiko-workflows may depend on " +
        "keiko-contracts, keiko-security, " +
        "keiko-model-gateway, keiko-workspace, keiko-tools, keiko-harness, keiko-verification, " +
        "keiko-quality-intelligence, and " +
        "keiko-evidence only, and must reach those allowed dependencies through their " +
        "public package surfaces (`@oscharko-dev/keiko-<name>`). The to.path therefore forbids " +
        "both non-allow-listed siblings (`cli|ui|evaluations`) AND retired root `src/*` shims, " +
        "including allow-listed domains such as `src/workspace/` and `src/tools/`, so production " +
        "code cannot bypass the package surface.",
      severity: "error",
      from: {
        path: "^(packages/keiko-workflows/src/|" + "tests/architecture/fixtures/workflows/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evidence|quality-intelligence)|" +
          "node_modules/@oscharko-dev/keiko-(?!contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evidence|quality-intelligence)|" +
          "@oscharko-dev/keiko-(?!contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evidence|quality-intelligence)|" +
          "src/(workflows|cli|ui|evaluations|gateway|workspace|tools|harness|audit|verification)|" +
          siblingPackageSourcePattern([
            "contracts",
            "security",
            "model-gateway",
            "workspace",
            "tools",
            "harness",
            "verification",
            "evidence",
            "quality-intelligence",
          ]) +
          ")",
      },
    },
    {
      name: "adr-0019-direction-6a-server-only-contracts-security-model-gateway-workspace-tools-harness-workflows-evidence",
      comment:
        "ADR-0019 direction rule 6 (server boundary): keiko-server may depend on " +
        "keiko-activity-log, keiko-ask-human (ADR-0188), keiko-contracts, keiko-git, keiko-security, keiko-mcp (ADR-0181), keiko-model-gateway, " +
        "keiko-workspace, keiko-sandbox, keiko-tools, keiko-harness, keiko-workflows, " +
        "keiko-verification, keiko-evidence, " +
        "keiko-sdk, keiko-local-knowledge, keiko-memory-vault, keiko-memory-governance, " +
        "keiko-memory-retrieval, keiko-memory-capture, keiko-memory-consolidation, " +
        "keiko-quality-intelligence, " +
        "keiko-tool-catalog (pure catalog compiled by the server, #3413), and keiko-connectors " +
        "and keiko-connector-runtime only, and must reach those allowed dependencies through their public package " +
        "surfaces (`@oscharko-dev/keiko-<name>`). The to.path therefore forbids both the " +
        "non-allow-listed siblings (`cli|evaluations`) AND retired root `src/*` shims, " +
        "including allow-listed domains such as `src/gateway/`, `src/workspace/`, and " +
        "`src/workflows/`, so production code cannot bypass the package surface. memory-vault, " +
        "memory-governance, " +
        "and memory-retrieval added by issue #211 (MemoriaViva UI BFF routes). " +
        "memory-capture added by issue #212 (Conversation Center in-chat capture BFF route). " +
        "memory-consolidation added by issue #208 (Memory consolidation jobs); the server " +
        "wires consolidation lifecycle handlers through packages/keiko-server/src/memory-" +
        "consolidation-handlers.ts so the package must appear in the allow-list to keep " +
        "the rule truthful with the source. local-knowledge added by Epic #423 audit: the " +
        "server hosts local-knowledge BFF routes " +
        "(packages/keiko-server/src/local-knowledge-handlers.ts) and declares the " +
        "dependency in its package.json. from.pathNot exempts .test files, consistent with " +
        "the sibling direction rules (evidence/workspace/tools/etc.): server integration " +
        "tests may reach into the browser-tier editor package for parity assertions (the " +
        "gate for browser-tier value imports lives in the ADR-0042 rule, on the editor " +
        "package's from.path, not here). Added under Wave-2 audit #2627 alongside the " +
        "includeOnly widening that surfaces these edges for the first time.",
      severity: "error",
      from: {
        path: "^(packages/keiko-server/src/|tests/architecture/fixtures/server/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!activity-log|ask-human(?:/|$)|contracts|security|mcp|model-gateway|workspace|sandbox|tools|harness|workflows|verification|evidence|sdk|local-knowledge|memory-vault|memory-governance|memory-retrieval|memory-capture|memory-consolidation|quality-intelligence|server|git|connectors|connector-runtime|tool-catalog)|" +
          "node_modules/@oscharko-dev/keiko-(?!activity-log|ask-human(?:/|$)|contracts|security|mcp|model-gateway|workspace|sandbox|tools|harness|workflows|verification|evidence|sdk|local-knowledge|memory-vault|memory-governance|memory-retrieval|memory-capture|memory-consolidation|quality-intelligence|server|git|connectors|connector-runtime|tool-catalog)|" +
          "@oscharko-dev/keiko-(?!activity-log|ask-human(?:/|$)|contracts|security|mcp|model-gateway|workspace|sandbox|tools|harness|workflows|verification|evidence|sdk|local-knowledge|memory-vault|memory-governance|memory-retrieval|memory-capture|memory-consolidation|quality-intelligence|server|git|connectors|connector-runtime|tool-catalog)|" +
          "src/(ui|cli|evaluations|gateway|workspace|tools|harness|workflows|audit|verification))",
      },
    },
    {
      name: "adr-0019-direction-6-domain-not-server",
      comment:
        "ADR-0019 direction rule 6: domain packages (contracts, security, model-gateway, " +
        "workspace, tools, harness, workflows, evidence, quality-intelligence) must not " +
        "import from keiko-server. quality-intelligence added by issue #272 (ADR-0023 D14). " +
        "connectors added by issue #2241 (ADR-0128 D1: keiko-server is its composition root). " +
        "from.pathNot exempts .test files consistent with the sibling direction rules: the " +
        "evaluations surface-parity tests intentionally cross-import server + cli entrypoints " +
        "to prove they publish the same governed surface. Added under Wave-2 audit #2627 " +
        "alongside the includeOnly widening that first surfaces these edges.",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-(activity-log|contracts|git|security|model-gateway|workspace|tools|harness|workflows|verification|evaluations|evidence|quality-intelligence|connectors)/src/|" +
          "tests/architecture/fixtures/domain-not-server/|" +
          "src/(gateway|workspace|tools|audit|harness|workflows|verification|evaluations)/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path: "^(packages/keiko-server/|node_modules/@oscharko-dev/keiko-server)",
      },
    },
    {
      name: "adr-0019-direction-7-domain-not-cli",
      comment:
        "ADR-0019 direction rule 7: domain packages must not import from keiko-cli. CLI may " +
        "depend on domain packages, never the reverse. quality-intelligence added to from.path " +
        "by issue #272 (ADR-0023 D14). connectors added by issue #2241 (ADR-0128 D1). " +
        "from.pathNot exempts .test files consistent with the sibling direction rules: the " +
        "evaluations surface-parity tests intentionally cross-import server + cli entrypoints " +
        "to prove they publish the same governed surface. Added under Wave-2 audit #2627 " +
        "alongside the includeOnly widening that first surfaces these edges.",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-(activity-log|contracts|git|security|model-gateway|workspace|tools|harness|workflows|verification|evaluations|evidence|quality-intelligence|connectors)/src/|" +
          "tests/architecture/fixtures/domain-not-cli/|" +
          "src/(gateway|workspace|tools|audit|harness|workflows|verification|evaluations)/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path: "^(packages/keiko-cli/|node_modules/@oscharko-dev/keiko-cli|src/cli/)",
      },
    },
    {
      name: "adr-0019-direction-7a-cli-only-contracts-security-model-gateway-workspace-tools-harness-workflows-evaluations-evidence-server-verification",
      comment:
        "ADR-0019 direction rule 7 (cli boundary): keiko-cli and the src/cli/ bin shim " +
        "may depend on keiko-activity-log, keiko-contracts, keiko-security, keiko-model-gateway, keiko-workspace, " +
        "keiko-tools, keiko-harness, keiko-workflows, keiko-evaluations, keiko-evidence, " +
        "keiko-sdk, keiko-server, keiko-memory-vault, keiko-quality-intelligence, " +
        "and keiko-verification only, and must reach " +
        "those allowed dependencies through their public package surfaces " +
        "(`@oscharko-dev/keiko-<name>`). The to.path therefore forbids both " +
        "the non-allow-listed siblings (browser-tier `keiko-ui`) AND the allow-listed " +
        "siblings' retired root src shim paths (`gateway|workspace|tools|harness|workflows|" +
        "audit|ui|verification|evaluations`); the latter group appears in the package allow-list " +
        "above but stays forbidden because production code must not bypass the package surface. " +
        "keiko-memory-vault added under Wave-2 audit #2627 to align the depcruise rule with the " +
        "check-package-graph.mjs allowlist that already permits `cli/src/memory.ts`'s vault " +
        "read path. from.pathNot exempts .test files consistent with sibling direction rules.",
      severity: "error",
      from: {
        path: "^(packages/keiko-cli/src/|src/cli/|tests/architecture/fixtures/cli/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^((\\.\\./)*packages/keiko-(?!activity-log|contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evaluations|evidence|sdk|server|cli|memory-vault|quality-intelligence)|" +
          "node_modules/@oscharko-dev/keiko-(?!activity-log|contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evaluations|evidence|sdk|server|cli|memory-vault|quality-intelligence)|" +
          "@oscharko-dev/keiko-(?!activity-log|contracts|security|model-gateway|workspace|tools|harness|workflows|verification|evaluations|evidence|sdk|server|cli|memory-vault|quality-intelligence)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|ui|verification|evaluations))",
        pathNot: "^src/cli/",
      },
    },
    {
      name: "adr-0019-direction-8-ui-not-node-domain-values",
      comment:
        "ADR-0019 direction rule 8: the browser-tier keiko-ui package must not import Node-only " +
        "domain packages as value imports. Type-only imports are allowed for shared wire shapes. " +
        "src/ui/ is intentionally excluded because after issue #166 it is the Node-side BFF, not " +
        "the browser tier. The forbidden set names the pure-domain leaves keiko-quality-intelligence " +
        "(ADR-0023 D14) and keiko-local-knowledge so the native Quality Intelligence UI surface " +
        "(issue #280) cannot value-import the Node-side domain — credentials, raw prompts, provider " +
        "config, fs access — instead of the browser-safe keiko-contracts wire shapes and the " +
        "same-origin BFF clients (@/lib/quality-intelligence-api, @/lib/local-knowledge-api). Also " +
        "fires on tests/architecture/fixtures/ui-browser/ so the gate can be proven live by " +
        "scripts/arch-check-negative.mjs.",
      severity: "error",
      from: {
        path: "^(packages/keiko-ui/src/|tests/architecture/fixtures/ui-browser/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^(packages/keiko-(model-gateway|workspace|tools|harness|workflows|evidence|sdk|server|quality-intelligence|local-knowledge)/|" +
          "node_modules/@oscharko-dev/keiko-(model-gateway|workspace|tools|harness|workflows|evidence|sdk|server|quality-intelligence|local-knowledge)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|verification|evaluations))",
        dependencyTypesNot: ["type-only"],
      },
    },
    {
      name: "adr-0019-direction-8a-ui-no-activity-log",
      comment:
        "ADR-0019 keeps the Node-only Activity Log package entirely outside the browser-tier " +
        "keiko-ui graph. Unlike shared browser-safe contract shapes, neither value nor type-only " +
        "imports from keiko-activity-log are allowed; UI reaches diagnostics through its BFF API.",
      severity: "error",
      from: {
        path: "^(packages/keiko-ui/src/|tests/architecture/fixtures/ui-browser/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path: "^(packages/keiko-activity-log/|node_modules/@oscharko-dev/keiko-activity-log|@oscharko-dev/keiko-activity-log)",
      },
    },
    {
      name: "adr-0042-editor-not-node-domain-values",
      comment:
        "ADR-0042 (browser-tier editor boundary): the browser-tier @oscharko-dev/keiko-editor " +
        "package must not value-import Node-only domain packages, mirroring ADR-0019 direction " +
        "rule 8 for keiko-ui. Type-only imports of shared keiko-contracts wire shapes are allowed " +
        "(dependencyTypesNot: type-only). The editor owns UI rendering and the typed " +
        "host-integration ports only; repository search, retrieval, memory engines, model routing, " +
        "the Model Gateway, patch application, verification, evidence persistence, and keiko-ui " +
        "internals are reached exclusively through host-injected callbacks or browser-safe " +
        "contracts, never by value-importing the Node-side domain. The forbidden set enumerates " +
        "the existing packages ADR-0042 keeps outside the editor browser tier. Also fires on " +
        "tests/architecture/fixtures/editor-browser/ so the gate is proven live by " +
        "scripts/arch-check-negative.mjs.",
      severity: "error",
      from: {
        path: "^(packages/keiko-editor/src/|tests/architecture/fixtures/editor-browser/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^(packages/keiko-(activity-log|model-gateway|workspace|tools|harness|workflows|verification|evidence|sdk|server|quality-intelligence|local-knowledge|memory-(vault|capture|consolidation|governance|retrieval)|ui)/|" +
          "node_modules/@oscharko-dev/keiko-(activity-log|model-gateway|workspace|tools|harness|workflows|verification|evidence|sdk|server|quality-intelligence|local-knowledge|memory-(vault|capture|consolidation|governance|retrieval)|ui)|" +
          "@oscharko-dev/keiko-(activity-log|model-gateway|workspace|tools|harness|workflows|verification|evidence|sdk|server|quality-intelligence|local-knowledge|memory-(vault|capture|consolidation|governance|retrieval)|ui)|" +
          "src/(gateway|workspace|tools|harness|workflows|audit|verification|evaluations))",
        dependencyTypesNot: ["type-only"],
      },
    },
    {
      name: "adr-0019-direction-9-root-product-composition-only",
      comment:
        "ADR-0019 direction rule 9: the root product package may compose and re-export internal " +
        "packages but must not add new domain logic or deep-import package source. The actual " +
        "root facade in this repository is repo-root src/index.ts. Also fires on " +
        "tests/architecture/fixtures/root/ so the gate can be proven live by " +
        "scripts/arch-check-negative.mjs.",
      severity: "error",
      from: { path: "^(src/index\\.ts$|tests/architecture/fixtures/root/)" },
      to: {
        // Composition is allowed via the package surface (node_modules/@oscharko-dev/keiko-*).
        // Reaching directly into another workspace package's source files bypasses the public
        // surface and re-introduces domain coupling at the product layer. The pattern matches
        // any sibling whose directory begins with `keiko-` — naturally excluding the root
        // `packages/keiko/src/` itself (which has no trailing hyphen).
        path: "^(\\.\\./)*packages/keiko-[^/]+/src/",
      },
    },

    // ---------------------------------------------------------------------------------------
    // ADR-0019 §"Trust-Boundary Rules" — 8 rules
    // ---------------------------------------------------------------------------------------
    {
      name: "adr-0019-trust-1-provider-sdk-isolation",
      comment:
        "ADR-0019 trust rule 1: direct LLM provider SDK imports (openai, @anthropic-ai/*, any " +
        "*-ai-sdk) are forbidden everywhere except keiko-model-gateway. `to.path` matches BOTH " +
        "the installed form (`node_modules/openai/...`) and the bare unresolved specifier " +
        "(`openai`): none of these SDKs is a dependency of this repository, so the resolver " +
        "reports them as unresolvable modules whose `resolved` value is the raw specifier, and a " +
        "node_modules-only pattern would match nothing however correct it looks (audit " +
        "KEIKO-0255). The node_modules alternative is kept so the rule stays correct if a " +
        "provider SDK is ever installed transitively. options.includeOnly must also admit these " +
        "destinations (see its EXTERNAL_TRUST_DESTINATIONS note); the fixture path in from.path " +
        "is what lets arch:check:negative prove the rule fires.",
      severity: "error",
      from: {
        path: "^(packages/keiko-|src/|tests/architecture/fixtures/provider-sdk-isolation/)",
        pathNot: "^(packages/keiko-model-gateway/|src/gateway/)",
      },
      // The `($|/)` boundary keeps `openai` from matching `openai-adjacent`, but it must NOT be
      // applied to `@anthropic-ai/`, which already ends in the separator — requiring another one
      // made the scoped SDK unmatchable. Each alternative carries its own boundary.
      to: { path: "^(node_modules/)?(openai($|/)|@anthropic-ai/|[^/]+-ai-sdk($|/))" },
    },
    {
      name: "adr-0019-trust-2-ui-no-provider-config",
      comment:
        "ADR-0019 trust rule 2: browser-visible packages (keiko-ui) must not import credential-" +
        "bearing provider config modules from the model-gateway package. After issue #166 the " +
        "src/ui/ tree is the LOOPBACK BFF (Node-side keiko-server, not the browser tier), and " +
        "the BFF legitimately reads provider config (gateway-setup.ts) and gateway internals " +
        "(chat-handlers.ts) to mediate first-run credential storage and chat routing. Removing " +
        "src/ui/ from from.path eliminates a false-positive that would otherwise drift the " +
        "53-warning baseline. The browser-tier scope is preserved by keeping " +
        "^packages/keiko-ui/src/ — that is the Next.js frontend in `ui/`, not the BFF.",
      severity: "error",
      from: { path: "^(packages/keiko-ui/src/|tests/architecture/fixtures/ui-provider-config/)" },
      to: {
        path:
          "^(packages/keiko-model-gateway/src/.*(config|credentials|provider-config)|" +
          "src/gateway/.*(config|credentials|provider-config))",
      },
    },
    {
      name: "adr-0019-trust-3-ui-no-gateway-internals",
      comment:
        "ADR-0019 trust rule 3: keiko-ui must not import keiko-model-gateway internals. UI must " +
        "reach the gateway only through the same-origin BFF surface (enforces safe error routing). " +
        "After issue #166 src/ui/ is the BFF itself (the same-origin surface), so it must NOT " +
        "be in from.path — the BFF is the legitimate consumer of gateway internals it then " +
        "redacts before returning to the browser. Same reasoning as trust-2; keeps the rule " +
        "tight on the actual browser tier (keiko-ui/) without drifting the warning baseline.",
      severity: "error",
      from: { path: "^(packages/keiko-ui/src/|tests/architecture/fixtures/ui-gateway-internals/)" },
      to: {
        path: "^(packages/keiko-model-gateway/src/|src/gateway/)",
      },
    },
    {
      name: "adr-0019-trust-4-no-direct-fs-outside-workspace",
      comment:
        "ADR-0019 trust rule 4: direct node:fs imports are forbidden in keiko-tools, keiko-" +
        "harness, and keiko-workflows post-extraction except for keiko-tools' controlled " +
        "effect adapters (writer.ts, exec.ts, and test support). Workspace file access must " +
        "route through keiko-workspace; patch writes route through keiko-tools' writer port. " +
        "The `node:fs` destination is a Node builtin, which options.includeOnly must admit " +
        "explicitly (see the EXTERNAL_TRUST_DESTINATIONS note on options.includeOnly).",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-(tools|harness|workflows)/src/|src/(tools|harness|workflows)/|" +
          "tests/architecture/fixtures/direct-fs-outside-workspace/)",
        pathNot:
          "^(packages/keiko-tools/src/(_support|exec|writer)\\.ts$)|" + PRODUCTION_SOURCE_PATH_NOT,
      },
      to: { path: "^node:fs$|^fs$" },
    },
    {
      name: "adr-0019-trust-5-patch-routes-through-tools",
      comment:
        "ADR-0019 trust rule 5: patch application must route through keiko-tools. Direct node:fs " +
        "write imports in keiko-harness and keiko-workflows are forbidden so patch writes cannot " +
        "bypass the tools boundary. The `node:fs/promises` destination is a Node builtin, which " +
        "options.includeOnly must admit explicitly (see the EXTERNAL_TRUST_DESTINATIONS note on " +
        "options.includeOnly).",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-(harness|workflows)/src/|src/(harness|workflows)/|" +
          "tests/architecture/fixtures/patch-routes-through-tools/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: { path: "^(node:fs/promises|fs/promises)$" },
    },
    {
      name: "adr-0019-trust-6-evidence-allowed-callers",
      comment:
        "ADR-0019 trust rule 6: keiko-evidence is an allowed dependency only from harness, " +
        "workflows, server, cli, and the ADR-0012 evaluation harness that scores audit-" +
        "completeness by persisting and validating evidence manifests. Other domain packages " +
        "must not import it. After issue #272 keiko-quality-intelligence is added to from.path " +
        "because ADR-0023 D14 declares it a pure-domain leaf that may depend only on " +
        "keiko-contracts and keiko-security; evidence persistence for QI runs is orchestrated " +
        "by issue #274 from the workflows/server side, never inside the quality-intelligence " +
        "package itself.",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-(contracts|security|model-gateway|workspace|tools|quality-intelligence)/src/|" +
          "tests/architecture/fixtures/evidence-allowed-callers/|" +
          "src/(gateway|workspace|tools|verification)/)",
      },
      to: {
        path: "^(packages/keiko-evidence/|node_modules/@oscharko-dev/keiko-evidence|src/audit/)",
      },
    },
    {
      name: "adr-0019-trust-7-cli-server-no-port-bypass",
      comment:
        "ADR-0019 trust rule 7: cli and server may wire dependencies but must not bypass " +
        "package ports by reaching into another package's source files. Documented export-map adapter " +
        "subpaths remain allowed; non-exported `packages/*/src/**` deep imports do not.",
      severity: "error",
      from: {
        path: "^(packages/keiko-(cli|server)/src/|src/cli/|tests/architecture/fixtures/port-bypass/)",
      },
      to: {
        // Direct paths into another workspace's source files bypass the package `exports`.
        // Exported adapter seams such as `@oscharko-dev/keiko-workspace/internal/fs` remain
        // allowed because they are declared public subpaths in the package export maps.
        path: "^packages/keiko-(?!cli|server)[^/]+/src/",
      },
    },
    {
      name: "adr-0019-trust-8-no-do-not-follow-in-prod",
      comment:
        "ADR-0019 trust rule 8: package-local TEST files may use narrowly scoped --do-not-follow " +
        "exceptions; production source must not. This rule encodes the structural variant: " +
        "production source must not import test-only helpers (a common precursor to abusing " +
        "test-only exceptions in production code).",
      severity: "error",
      from: {
        path: "^(packages/keiko-[^/]+/src/|tests/architecture/fixtures/no-do-not-follow-in-prod/|src/)",
        pathNot: PRODUCTION_SOURCE_PATH_NOT,
      },
      to: { path: "(^|/)(__tests__|__test-support__|test-support)(/|$)" },
    },
    {
      name: "adr-0165-editor-read-allowed-callers",
      comment:
        "ADR-0165 D2: the raw, unredacted editor read lane is a review-time containment " +
        "boundary, not a runtime one; this rule makes it machine-enforced. The read lane is " +
        "the `./internal/editor-read` subpath of keiko-workspace (source: " +
        "packages/keiko-workspace/src/editorRead.ts, which re-exports the raw function " +
        "`readWorkspaceFileForEditing` from packages/keiko-workspace/src/discovery.ts — the " +
        "same symbol reachable through either path bypasses the containment if only one is " +
        "guarded, so both files are targets). Only editor-owned callers under " +
        "keiko-server/src/editor and the module's own package (keiko-workspace/src/) may " +
        "import either — every other production caller must go through the default " +
        "readWorkspaceFile export, which routes the redacting barrel (ADR-0005). The " +
        "negative-test fixtures under tests/architecture/fixtures/editor-read-allowed-callers/ " +
        "prove the gate is live by name against both the editorRead.ts import and the " +
        "discovery.ts deep-import that would otherwise reach the same raw function.",
      severity: "error",
      from: {
        path:
          "^(packages/keiko-[^/]+/src/|" +
          "tests/architecture/fixtures/editor-read-allowed-callers/|" +
          "src/)",
        pathNot:
          "^(packages/keiko-server/src/editor/|packages/keiko-workspace/src/)|" +
          PRODUCTION_SOURCE_PATH_NOT,
      },
      to: {
        path:
          "^packages/keiko-workspace/src/(editorRead|discovery)\\.ts$|" +
          "^packages/keiko-workspace/dist/(editorRead|discovery)\\.js$",
      },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "node"],
    },
    // Includes `packages/<name>/dist` so cross-package bare-specifier imports resolved through
    // the package `exports` map (into `packages/<name>/dist/index.js`) map to a graph node the
    // direction rules can see (Wave-2 audit #2627). Rule `from.path` regexes remain scoped to
    // `src/**`; dist entries only supply destinations, never new firings from production code.
    // `package.json` scopes the `arch:check` scan roots to `src 'packages/*/src'` so the widened
    // filter does not turn every dist file into an entry module — dist is a permitted
    // resolution destination, not an entry-point scan target. scripts/check-package-graph.mjs
    // still owns the manifest-level allowlist governance.
    //
    // EXTERNAL_TRUST_DESTINATIONS: trust rules 1, 4 and 5 target destinations that live OUTSIDE
    // the first-party namespace — provider SDKs under `node_modules/` and the `node:fs` /
    // `node:fs/promises` builtins. `includeOnly` prunes graph nodes before any rule is evaluated,
    // so without these alternatives those three rules match nothing and are structurally dead
    // however correct their `to.path` is (audit KEIKO-0255: the fixtures cruised 0 dependencies).
    // The widening is deliberately enumerated, never `node_modules/.*`: the `@oscharko-dev` scope
    // stays outside the filter so cross-package bare specifiers keep resolving through
    // `packages/<name>/dist` exactly as Wave-2 audit #2627 established, which
    // scripts/lib/bare-specifier-visibility-probe.mjs re-proves on every arch:check:negative run.
    // scripts/check-import-policy.mjs keeps its independent AST enforcement of the same three
    // boundaries — this restores the dependency-cruiser layer alongside it, it does not replace it.
    includeOnly:
      "^(src|packages/[^/]+/(src|dist)|(node_modules/)?@modelcontextprotocol/|" +
      "(node_modules/)?(openai($|/)|@anthropic-ai/|[^/]+-ai-sdk($|/))|" +
      "(node:)?fs(/promises)?$)",
  },
};
