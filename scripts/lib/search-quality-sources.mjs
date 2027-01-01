import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { posix } from "node:path";

import { compareStrings } from "./compare-strings.mjs";
import { sha256 } from "./digest.mjs";
import { readGitSourceContent } from "./git-source-content.mjs";
import { resolveHostExecutable } from "./host-executable.mjs";

const KNOWLEDGE = "packages/keiko-local-knowledge";
const GATEWAY = "packages/keiko-model-gateway";
const SERVER = "packages/keiko-server";
const CONTRACTS = "packages/keiko-contracts";
const WORKSPACE = "packages/keiko-workspace";
const SECURITY = "packages/keiko-security";
const WORKFLOWS = "packages/keiko-workflows";
const GIT = "packages/keiko-git";
const LOCKFILE = "package-lock.json";
// Manifests of the packages that are search code as a whole are inputs themselves. The other three
// are only read to resolve dependencies: an unrelated new export or dependency must not move the digest.
const HASHED_MANIFESTS = [KNOWLEDGE, GATEWAY, WORKSPACE].map(
  (workspace) => `${workspace}/package.json`,
);
const MANIFESTS = [
  ...HASHED_MANIFESTS,
  ...[SERVER, CONTRACTS, SECURITY].map((workspace) => `${workspace}/package.json`),
];

// A prefix owns all matching production files. Exact paths pin the entry points even when
// the associated prefix still has other files. Update the inventory with retrieval changes.
// Files that only register or wire a feature (the server's routes.ts and deps.ts) stay out: nearly
// every release changes them, so each one would demand a measurement although search did not move.
export const SEARCH_QUALITY_SOURCES = Object.freeze({
  prefixes: [
    `${KNOWLEDGE}/src/`,
    `${GATEWAY}/src/`,
    `${WORKSPACE}/src/`,
    `${CONTRACTS}/src/local-knowledge`,
    `${CONTRACTS}/src/html-manual-`,
    `${SECURITY}/src/redaction`,
    // The folder answer path ranks and assembles its context here.
    `${WORKFLOWS}/src/planner/`,
    `${WORKFLOWS}/src/ranking/`,
    `${WORKFLOWS}/src/contextpack/`,
    `${WORKFLOWS}/src/context-budget/`,
    `${SERVER}/src/local-knowledge-`,
    `${SERVER}/src/grounded-`,
    `${SERVER}/src/knowledge-`,
    `${SERVER}/src/manual/`,
    // The editor assembles and ranks its coding context here.
    `${SERVER}/src/retrieval/`,
  ],
  paths: [
    ...MANIFESTS,
    LOCKFILE,
    "scripts/provision-usearch.mjs",
    `${WORKFLOWS}/src/bug-investigation/failure-parse.ts`,
    `${WORKFLOWS}/src/bug-investigation/path-utils.ts`,
    // Finds the repository the recently-changed signal reads. The Git process runner stays out: it
    // changes for every Git feature, and the grounded-* modules that read its output are counted.
    `${GIT}/src/resolve.ts`,
    `${KNOWLEDGE}/src/retrieval/retrieval-runner.ts`,
    `${KNOWLEDGE}/src/retrieval/usearch-runtime-manifest.ts`,
    `${GATEWAY}/src/openai-embedding-adapter.ts`,
    `${SERVER}/src/editor/codingContext.ts`,
    `${SERVER}/src/editor/codingContextProviders.ts`,
    `${SERVER}/src/editor/contextRoutes.ts`,
    `${SERVER}/src/gitPorcelainStatus.ts`,
    `${SERVER}/src/files-deny.ts`,
    `${SERVER}/src/json-code-fence.ts`,
    `${SERVER}/src/windowsHostPath.ts`,
    `${SERVER}/src/atlassian/connectorPodSource.ts`,
    `${SERVER}/src/editor/localKnowledgeRetrieval.ts`,
    `${SERVER}/src/local-knowledge-index-lifecycle.ts`,
    `${SERVER}/src/local-knowledge-grounded-qa.ts`,
    `${SERVER}/src/grounded-orchestrator.ts`,
    // The attribution rule changes the grounded prompt when a selected source could not be read.
    `${SERVER}/src/github/chatSourceNotice.ts`,
    // The request for a missing fact is appended to the grounded prompt.
    `${SERVER}/src/ask-human/model-guidance.ts`,
    `${SERVER}/src/grounded-repo-semantic-search.ts`,
    `${SERVER}/src/content-redactor.ts`,
    // Sends the question and the indexed passages to the embedding model, one by one or as a batch.
    `${SERVER}/src/pod-embedding-adapter.ts`,
    `${SERVER}/src/embedding-provider-identity.ts`,
    `${SERVER}/src/gateway-setup-embedding-selection.ts`,
    `${SERVER}/src/silent-reranker.ts`,
    `${SERVER}/src/requirement-inventory.ts`,
    `${SERVER}/src/connected-document-reader.ts`,
    `${SERVER}/src/connected-folder-documents.ts`,
    `${SERVER}/src/knowledgeDocumentsTool.ts`,
    `${CONTRACTS}/src/answer-language.ts`,
    `${CONTRACTS}/src/bff-wire.ts`,
    `${CONTRACTS}/src/bounded-concurrency.ts`,
    `${CONTRACTS}/src/citation-markers.ts`,
    `${CONTRACTS}/src/coding-context.ts`,
    `${CONTRACTS}/src/coding-repository-search.ts`,
    `${CONTRACTS}/src/comparators.ts`,
    `${CONTRACTS}/src/canonical-json.ts`,
    `${CONTRACTS}/src/connected-search-abstention.ts`,
    `${CONTRACTS}/src/connected-context.ts`,
    `${CONTRACTS}/src/connected-folder-tool.ts`,
    `${CONTRACTS}/src/context-engineering.ts`,
    `${CONTRACTS}/src/context-engineering-validation.ts`,
    `${CONTRACTS}/src/gateway.ts`,
    `${CONTRACTS}/src/gateway-verification.ts`,
    `${CONTRACTS}/src/github-issue-reference.ts`,
    `${CONTRACTS}/src/grounded-assessment.ts`,
    `${CONTRACTS}/src/knowledge-turn-coverage.ts`,
    `${CONTRACTS}/src/line-offsets.ts`,
    `${CONTRACTS}/src/no-evidence-answer.ts`,
    `${CONTRACTS}/src/numeric.ts`,
    `${CONTRACTS}/src/issuer-token-shapes.ts`,
    `${CONTRACTS}/src/retrieval-context.ts`,
    `${CONTRACTS}/src/sensitive-path-patterns.ts`,
    `${CONTRACTS}/src/stable-order.ts`,
    `${CONTRACTS}/src/text-safety.ts`,
    `${CONTRACTS}/src/unified-diff.ts`,
    `${CONTRACTS}/src/vector-index-port.ts`,
    `${CONTRACTS}/src/workspace.ts`,
    `${CONTRACTS}/src/workspace-contract-primitives.ts`,
    `${CONTRACTS}/src/workspace-search.ts`,
    `${SECURITY}/src/content-redaction.ts`,
    `${SECURITY}/src/zip-entry-kind.ts`,
    `${WORKSPACE}/src/connectedFolderDocuments.ts`,
    `${WORKSPACE}/src/contextPack.ts`,
    `${WORKSPACE}/src/discovery.ts`,
    `${WORKSPACE}/src/document-extraction.ts`,
    `${WORKSPACE}/src/fs.ts`,
    `${WORKSPACE}/src/ignore.ts`,
    `${WORKSPACE}/src/paths.ts`,
    `${WORKSPACE}/src/realpath.ts`,
    `${WORKSPACE}/src/realpathPolicy.ts`,
    `${WORKSPACE}/src/retrieval.ts`,
    `${WORKSPACE}/src/sourceLines.ts`,
    `${WORKSPACE}/src/xmlEntities.ts`,
  ],
  // Adapters under a listed prefix that neither index nor search.
  excluded: [
    `${GATEWAY}/src/realtime-voice-adapter.ts`,
    `${GATEWAY}/src/speech-to-text-adapter.ts`,
    `${GATEWAY}/src/text-to-speech-adapter.ts`,
  ],
  // All external runtime dependencies of these workspaces, plus the server's own ZIP reader.
  externalRuntimeWorkspaces: [KNOWLEDGE, GATEWAY, WORKSPACE],
  // Source redaction in keiko-security parses with these three.
  externalRuntimePackages: [
    [SERVER, "yauzl"],
    [SECURITY, "java-parser"],
    [SECURITY, "typescript"],
    [SECURITY, "yaml"],
  ],
});

const dependentFields = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "devDependencies",
];
const workspaceScope = "@oscharko-dev/";

export function gitSearchRead(root, args, execute = execFileSync) {
  try {
    const bytes = execute(resolveHostExecutable("git"), args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    });
    return new globalThis.TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Git errors may contain local paths or blob content.
    throw new Error("could not read the required Git commit or tree");
  }
}

export function searchCommit(root, ref, execute = execFileSync) {
  const sha = gitSearchRead(
    root,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    execute,
  ).trim();
  if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error("Git did not identify a commit");
  return sha;
}

export function productionSource(path) {
  return (
    !SEARCH_QUALITY_SOURCES.excluded.includes(path) &&
    !/(?:^|\/)(?:__tests__|__snapshots__|__fixtures__|fixtures|testing)\//u.test(path) &&
    !/(?:\.(?:test|spec|bench)|(?:^|\/)(?:testing|test-support|_support|_memfs|version)|-fixtures|-eval(?:-support)?)\.ts$/u.test(
      path,
    )
  );
}

function assertInventory({ files, prefixes, paths, commit }) {
  for (const prefix of prefixes) {
    if (!files.some((path) => path.startsWith(prefix) && productionSource(path))) {
      throw new Error(`search source prefix is missing at ${commit}: ${prefix}`);
    }
  }
  for (const path of paths) {
    if (!files.includes(path))
      throw new Error(`search source path is missing at ${commit}: ${path}`);
  }
}

function sourcePaths(root, commit, execute, requireInventory) {
  const { paths, prefixes } = SEARCH_QUALITY_SOURCES;
  const roots = [
    ...new Set(prefixes.map((prefix) => prefix.slice(0, prefix.indexOf("/src/") + 4))),
  ];
  const tree = gitSearchRead(
    root,
    ["ls-tree", "-rz", "--name-only", "--full-tree", commit, "--", ...roots, ...paths],
    execute,
  );
  const files = tree.split("\0").filter(Boolean);
  if (requireInventory) assertInventory({ files, prefixes, paths, commit });
  const explicit = paths.filter((path) => files.includes(path));
  return [
    ...new Set([
      ...explicit,
      ...files.filter(
        (path) => prefixes.some((prefix) => path.startsWith(prefix)) && productionSource(path),
      ),
    ]),
  ].sort(compareStrings);
}

function normalizedManifest(manifest) {
  const normalized = { ...manifest };
  delete normalized.version;
  for (const field of dependentFields) {
    if (normalized[field] === undefined) continue;
    normalized[field] = Object.fromEntries(
      Object.entries(normalized[field]).map(([name, version]) => [
        name,
        name.startsWith(workspaceScope) ? "workspace" : version,
      ]),
    );
  }
  return normalized;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort(compareStrings)
      .map((key) => [key, canonical(value[key])]),
  );
}

function dependents(entry) {
  const optional = entry.optionalDependencies ?? {};
  const declared = { ...entry.dependencies, ...entry.peerDependencies, ...optional };
  return Object.keys(declared)
    .filter((name) => !name.startsWith(workspaceScope))
    .map((name) => ({
      name,
      optional:
        Object.hasOwn(optional, name) || entry.peerDependenciesMeta?.[name]?.optional === true,
    }));
}

function lockPath(packages, from, name) {
  let directory = from;
  while (directory !== ".") {
    const path = posix.join(directory, "node_modules", name);
    if (Object.hasOwn(packages, path)) return path;
    directory = posix.dirname(directory);
  }
  const key = `node_modules/${name}`;
  return Object.hasOwn(packages, key) ? key : undefined;
}

function lockEntry(packages, from, dependent, visited) {
  const path = lockPath(packages, from, dependent.name);
  if (path === undefined) {
    if (dependent.optional) return;
    throw new Error("a search runtime dependency has no resolved lock entry");
  }
  if (visited.has(path)) return;
  const entry = packages[path];
  if (typeof entry?.version !== "string" || typeof entry.integrity !== "string" || entry.link) {
    throw new Error("a search runtime dependency has no locked version and integrity");
  }
  visited.set(path, entry);
  for (const child of dependents(entry)) lockEntry(packages, path, child, visited);
}

function projectedLock(lock, manifests) {
  if (lock.lockfileVersion !== 3 || typeof lock.packages !== "object" || lock.packages === null) {
    throw new Error("the search dependency inventory requires a readable npm lockfile");
  }
  const visited = new Map();
  for (const workspace of SEARCH_QUALITY_SOURCES.externalRuntimeWorkspaces) {
    const manifest = manifests.get(`${workspace}/package.json`);
    if (manifest === undefined) continue;
    for (const dependency of dependents(manifest))
      lockEntry(lock.packages, workspace, dependency, visited);
  }
  for (const [workspace, name] of SEARCH_QUALITY_SOURCES.externalRuntimePackages) {
    if (manifests.has(`${workspace}/package.json`)) {
      lockEntry(lock.packages, workspace, { name, optional: false }, visited);
    }
  }
  return Object.fromEntries(visited);
}

function jsonText(files, path) {
  try {
    return JSON.parse(files.get(path).toString("utf8"));
  } catch {
    throw new Error(`unreadable search dependency metadata: ${path}`);
  }
}

function isResolutionOnlyManifest(path) {
  return MANIFESTS.includes(path) && !HASHED_MANIFESTS.includes(path);
}

export function searchGitBlobs(root, commit, paths, execute = execFileSync) {
  const sources = new Map();
  const read = (command, args, options) =>
    execute(command, args, {
      ...options,
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    });
  // Stay below the Windows argv limit as the inventory grows. Each chunk still uses Git's
  // byte-framed batch reader and checks regular blob modes before hashing.
  try {
    for (let index = 0; index < paths.length; index += 100) {
      for (const { path, contentBase64 } of readGitSourceContent(
        commit,
        paths.slice(index, index + 100),
        root,
        read,
      )) {
        sources.set(path, Buffer.from(contentBase64, "base64"));
      }
    }
  } catch {
    throw new Error("could not read regular blobs from the committed Git tree");
  }
  return sources;
}

export function searchQualityDigest(
  root,
  ref,
  { requireInventory = false, execute = execFileSync } = {},
) {
  const commit = searchCommit(root, ref, execute);
  const paths = sourcePaths(root, commit, execute, requireInventory);
  const files = searchGitBlobs(root, commit, paths, execute);
  const manifests = new Map(
    MANIFESTS.filter((path) => files.has(path)).map((path) => [path, jsonText(files, path)]),
  );
  const dependencies = canonical(projectedLock(jsonText(files, LOCKFILE), manifests));
  const inputs = paths
    .filter((path) => !isResolutionOnlyManifest(path))
    .map((path) => {
      if (path === LOCKFILE) return [path, dependencies];
      if (manifests.has(path)) return [path, canonical(normalizedManifest(manifests.get(path)))];
      // Preserve all other bytes. Checkout autocrlf and committed LF/CRLF-equivalent text agree.
      const normalized = files.get(path).toString("latin1").replaceAll("\r\n", "\n");
      return [path, sha256(Buffer.from(normalized, "latin1"))];
    });
  return sha256(JSON.stringify(["keiko-search-quality-v1", inputs]));
}
