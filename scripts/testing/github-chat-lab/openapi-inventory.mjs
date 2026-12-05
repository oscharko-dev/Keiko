import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { URL, pathToFileURL } from "node:url";

const TREE = "2ffaf02fb335954c9f580adf4b92df39505123e3";
const VERSION = "2022-11-28";
// Review and update this pin after regenerating from the verified upstream descriptions.
const MANIFEST_SHA256 = "eea2445237280ad35ab2a35a5b72194632d56bb358b62a77f8f5663381f15e67";
const DESCRIPTION_ROOT = `https://raw.githubusercontent.com/github/rest-api-description/${TREE}/descriptions`;
const DESTINATION = new URL(
  "../../../docs/local-knowledge/github-api-coverage/manifest.json",
  import.meta.url,
);
const METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);

const SOURCES = [
  {
    id: "api.github.com",
    sha256: "130194bbeda357174f75c7528e4381c6114e8efc76baee4c61a04706f134f09f",
  },
  { id: "ghec", sha256: "baf0fd2fed294c412390f1a48230c3daac69260f710f142675983ed0b5da16fa" },
  { id: "ghes-3.20", sha256: "12dec7b896605a2e24b52b3dfd14fbdd33135ac31be93421f8e6a01bc132820d" },
  { id: "ghes-3.21", sha256: "24cedc36e46ca3d37c4c31dde0417fe476d15f27a9f7abea731566b0d98f84d3" },
  { id: "ghes-3.22", sha256: "c61d0914500b7732b380dfefc22a8992f636c143ea1932b9047feb0f1cf961de" },
  { id: "ghes-3.23", sha256: "9d5d4b6471e42c7a816b017b3220ef4408a961703cd9433caacaf0ca00514459" },
];

const CONNECTOR_READS = new Set([
  "GET /meta",
  "GET /user",
  "GET /user/repos",
  "GET /repos/{owner}/{repo}",
  "GET /repos/{owner}/{repo}/pulls",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}/comments",
  "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
  "GET /repos/{owner}/{repo}/contents/{path}",
  "GET /repos/{owner}/{repo}/compare/{basehead}",
  "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
  "GET /repos/{owner}/{repo}/commits/{ref}/status",
  "GET /search/issues",
  "GET /search/code",
  "GET /repos/{owner}/{repo}/issues/{issue_number}",
  "GET /repos/{owner}/{repo}/branches",
  "GET /repos/{owner}/{repo}/commits",
]);

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function compareText(left, right) {
  return left < right ? -1 : Number(left > right);
}

function sortedKeys(values) {
  return [...values].sort(compareText);
}

function requireValue(condition, code) {
  if (!condition) throw new TypeError(`GitHub OpenAPI inventory failed (${code})`);
}

function resolveParameter(spec, parameter) {
  if (parameter.$ref === undefined) return parameter;
  const prefix = "#/components/parameters/";
  requireValue(parameter.$ref.startsWith(prefix), "invalid-parameter-reference");
  const name = parameter.$ref.slice(prefix.length).replaceAll("~1", "/").replaceAll("~0", "~");
  const resolved = spec.components?.parameters?.[name];
  requireValue(
    resolved !== undefined && resolved.$ref === undefined,
    "missing-parameter-reference",
  );
  return resolved;
}

function normalizedParameters(spec, path, operation) {
  const parameters = new Map();
  for (const candidate of [...(path.parameters ?? []), ...(operation.parameters ?? [])]) {
    const parameter = resolveParameter(spec, candidate);
    const { name, in: location, required, schema } = parameter;
    parameters.set(`${location}:${name}`, {
      name,
      location,
      required: required === true,
      ...(typeof schema?.type === "string" ? { type: schema.type } : {}),
    });
  }
  return sortedKeys(parameters.keys()).map((key) => parameters.get(key));
}

function collectSource(spec) {
  requireValue(spec.openapi?.startsWith("3.0.") && spec.paths !== undefined, "invalid-source");
  const operations = new Map();
  const familyCounts = new Map();
  const selected = new Map();
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!METHODS.has(method)) continue;
      const identity = `${method.toUpperCase()} ${path}`;
      const family = operation.tags?.[0];
      requireValue(typeof family === "string" && family.length > 0, "missing-family");
      operations.set(identity, family);
      familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);
      if (CONNECTOR_READS.has(identity))
        selected.set(identity, normalizedParameters(spec, methods, operation));
    }
  }
  requireValue(selected.size === CONNECTOR_READS.size, "missing-connector-route");
  return { operations, familyCounts, selected, pathCount: Object.keys(spec.paths).length };
}

function sourceRows(source, union) {
  for (const [identity, family] of source.operations) {
    const variants = union.get(identity) ?? {};
    variants[source.id] = family;
    union.set(identity, variants);
  }
  return {
    id: source.id,
    url: source.url,
    sha256: source.sha256,
    pathCount: source.pathCount,
    operationCount: source.operations.size,
    resourceFamilies: Object.fromEntries(
      sortedKeys(source.familyCounts.keys()).map((family) => [
        family,
        source.familyCounts.get(family),
      ]),
    ),
    connectorRequests: Object.fromEntries(
      sortedKeys(source.selected.keys()).map((identity) => [
        identity,
        source.selected.get(identity),
      ]),
    ),
  };
}

async function loadSource(directory, { id, sha256 }) {
  const filename = `${id}.${VERSION}.json`;
  const bytes = await readFile(join(directory, filename));
  requireValue(digest(bytes) === sha256, "source-digest");
  return {
    id,
    sha256,
    url: `${DESCRIPTION_ROOT}/${id}/${filename}`,
    ...collectSource(JSON.parse(bytes.toString("utf8"))),
  };
}

export async function buildGitHubOpenApiManifest(directory) {
  const descriptions = await Promise.all(SOURCES.map((source) => loadSource(directory, source)));
  const union = new Map();
  const sources = descriptions.map((description) => sourceRows(description, union));
  const operations = Object.fromEntries(
    sortedKeys(union.keys()).map((identity) => [identity, union.get(identity)]),
  );
  return {
    schemaVersion: 1,
    upstreamRevision: TREE,
    restVersion: VERSION,
    operationCount: union.size,
    inventorySha256: digest(JSON.stringify(operations)),
    sources,
    operations,
  };
}

export function validateGitHubOpenApiManifest(manifest) {
  requireValue(manifest.upstreamRevision === TREE && manifest.restVersion === VERSION, "revision");
  requireValue(manifest.sources?.length === SOURCES.length, "source-count");
  for (const [index, { id, sha256 }] of SOURCES.entries()) {
    const source = manifest.sources[index];
    requireValue(source?.id === id && source.sha256 === sha256, "source-provenance");
    requireValue(
      [...CONNECTOR_READS].every(
        (identity) =>
          Object.hasOwn(source.connectorRequests, identity) &&
          Object.hasOwn(manifest.operations[identity] ?? {}, id),
      ),
      "missing-connector-route",
    );
  }
  requireValue(digest(JSON.stringify(manifest)) === MANIFEST_SHA256, "manifest-drift");
}

async function checkTrackedManifest() {
  const manifest = JSON.parse(await readFile(DESTINATION, "utf8"));
  validateGitHubOpenApiManifest(manifest);
  return manifest;
}

async function main([mode, directory]) {
  if (mode === "--check-offline" && directory === undefined) {
    const manifest = await checkTrackedManifest();
    reportInventory(manifest);
    return;
  }
  requireValue((mode === "--write" || mode === "--check") && Boolean(directory), "usage");
  const manifest = await buildGitHubOpenApiManifest(directory);
  if (mode === "--write") {
    await writeFile(DESTINATION, `${JSON.stringify(manifest, null, 2)}\n`);
  } else {
    const recorded = await checkTrackedManifest();
    requireValue(JSON.stringify(recorded) === JSON.stringify(manifest), "manifest-drift");
  }
  reportInventory(manifest);
}

function reportInventory(manifest) {
  console.log(
    `github-openapi-inventory: PASS across ${manifest.sources.length} sources and ${manifest.operationCount} operations.`,
  );
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2)).catch((error) => {
    const message =
      error instanceof TypeError && error.message.startsWith("GitHub OpenAPI inventory failed")
        ? error.message
        : "GitHub OpenAPI inventory failed (input-unavailable)";
    console.log(message);
    process.exitCode = 1;
  });
}
