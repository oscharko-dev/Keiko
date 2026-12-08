import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { URL, pathToFileURL, fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";

import { githubReadOperations } from "@oscharko-dev/keiko-connectors/github-provider";
import { READ_POST_NAMES, productionRestWrites } from "./openapi-write-samples.mjs";
import { ledgerModuleText } from "./openapi-ledger-module.mjs";
import { providerSources, uncoveredSentRoutes } from "./openapi-sent-routes.mjs";
import {
  accountingSection,
  buildLedger,
  checkLedger,
  replaceAccounting,
} from "./openapi-grades.mjs";

const TREE = "2ffaf02fb335954c9f580adf4b92df39505123e3";
const VERSION = "2022-11-28";
// Review and update this pin after regenerating from the verified upstream descriptions.
const MANIFEST_SHA256 = "2f65fef808ec8e7274f515297abc0b62c8bdfb2e5ec9e723afab8987c98d0f97";
const DESCRIPTION_ROOT = `https://raw.githubusercontent.com/github/rest-api-description/${TREE}/descriptions`;
const DESTINATION = new URL(
  "../../../docs/local-knowledge/github-api-coverage/manifest.json",
  import.meta.url,
);
const COVERAGE = new URL("../../../docs/local-knowledge/github-api-coverage/", import.meta.url);
const LEDGER = new URL("accounting-ledger.json", COVERAGE);
const RULES = new URL("grading-rules.json", COVERAGE);
const README = new URL("README.md", COVERAGE);
const LEDGER_MODULE = new URL(
  "../../../packages/keiko-connectors/src/github-provider/accountingLedger.generated.ts",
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

const REGISTRY_READS = new Set(
  githubReadOperations()
    .filter(({ method }) => method === "GET")
    .map(({ identity }) => identity),
);
// Connection deployment/account verification and the Pod's native repository identity lookup.
const CONNECTION_READS = new Set(["GET /meta", "GET /user", "GET /repos/{owner}/{repo}"]);
const REST_WRITES = productionRestWrites();
// Reads a registered tool makes beyond its primary route. github.check-failures reads the check
// runs of the pull request's head, the annotations of a failing run and, for an Actions-backed run,
// its job. checkFailures.test.ts, release.test.ts, branchDeletion.test.ts and mergePull.test.ts pin
// the routes each tool reads to this list.
export const SECONDARY_READS = new Map([
  ["GET /repos/{owner}/{repo}/commits/{ref}/check-runs", ["github.check-failures"]],
  ["GET /repos/{owner}/{repo}/commits/{ref}/status", ["github.check-failures"]],
  ["GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations", ["github.check-failures"]],
  ["GET /repos/{owner}/{repo}/actions/jobs/{job_id}", ["github.check-failures"]],
  // A failed job's log: GitHub redirects once to its log storage; only the log's end is kept.
  ["GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", ["github.check-failures"]],
  ["GET /repos/{owner}/{repo}/pulls/{pull_number}/files", ["github.check-failures"]],
  // Publication pins the tag's commit (a branch target's head when the tag is new) and peels an
  // annotated tag; branch deletion and the merge preflight read the branch and its protection.
  ["GET /repos/{owner}/{repo}/git/ref/{ref}", ["github.publish-release"]],
  ["GET /repos/{owner}/{repo}/git/tags/{tag_sha}", ["github.publish-release"]],
  [
    "GET /repos/{owner}/{repo}/branches/{branch}",
    ["github.delete-branch", "github.merge-pull-request"],
  ],
  ["GET /repos/{owner}/{repo}/rules/branches/{branch}", ["github.merge-pull-request"]],
  // A re-run reads the run before it asks and again to prove the new attempt; a comment write is
  // read back by its comment id; a review submission is read back with its review and comments.
  ["GET /repos/{owner}/{repo}/actions/runs/{run_id}", ["github.rerun-failed-jobs"]],
  ["GET /repos/{owner}/{repo}/issues/comments/{comment_id}", ["github.comment-issue"]],
  ["GET /repos/{owner}/{repo}/pulls/comments/{comment_id}", ["governed-write"]],
  ["GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}", ["governed-write"]],
  // The windowed review audit reads when a dismissed review was dismissed: the review row keeps
  // its submission time, the issue's review_dismissed event carries the dismissal time.
  ["GET /repos/{owner}/{repo}/issues/{issue_number}/events", ["github.review-audit"]],
  [
    "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments",
    ["governed-write"],
  ],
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

function objectShape(schema) {
  requireValue(
    schema?.type === "object" && schema.properties !== undefined,
    "unsupported-body-schema",
  );
  const nested = Object.entries(schema.properties).filter(
    ([, property]) => property.items?.type === "object",
  );
  return {
    properties: sortedKeys(Object.keys(schema.properties)),
    required: sortedKeys(schema.required ?? []),
    alternatives: (schema.anyOf ?? []).map((branch) => {
      requireValue(Array.isArray(branch.required), "unsupported-body-choice");
      return sortedKeys(branch.required);
    }),
    items: Object.fromEntries(
      nested.map(([name, property]) => [name, objectShape(property.items)]),
    ),
  };
}

function checkObject(body, shape) {
  const keys = Object.keys(body);
  requireValue(
    keys.every((key) => shape.properties.includes(key)),
    "unknown-write-body-key",
  );
  requireValue(
    shape.required.every((key) => keys.includes(key)),
    "missing-write-body-key",
  );
  requireValue(
    shape.alternatives.length === 0 ||
      shape.alternatives.some((option) => option.every((key) => keys.includes(key))),
    "missing-write-body-choice",
  );
  for (const [name, child] of Object.entries(shape.items)) {
    if (!Object.hasOwn(body, name)) continue;
    requireValue(Array.isArray(body[name]), "invalid-write-body-items");
    for (const item of body[name]) checkObject(item, child);
  }
}

function checkWriteBodies(contract, bodies) {
  for (const body of bodies) {
    if (body === undefined) requireValue(!contract?.required, "missing-write-body");
    else {
      requireValue(contract !== null, "unexpected-write-body");
      checkObject(body, contract.schema);
    }
  }
}

function emittedKeys(bodies) {
  const keys = bodies.map((body) => Object.keys(body ?? {}));
  const properties = sortedKeys(new Set(keys.flat()));
  return {
    properties,
    always: properties.filter((key) => keys.every((sample) => sample.includes(key))),
  };
}

function writeContract(operation, bodies) {
  const request = operation.requestBody;
  const contract =
    request === undefined
      ? null
      : {
          required: request.required === true,
          schema: objectShape(request.content?.["application/json"]?.schema),
        };
  checkWriteBodies(contract, bodies);
  return contract;
}

function exactKeys(names, keys) {
  return names.size === keys.length && keys.every((key) => names.has(key));
}

function collectRoute({ connections, writes, selected }, spec, methods, operation, identity) {
  if (CONNECTION_READS.has(identity))
    connections.set(identity, normalizedParameters(spec, methods, operation));
  if (REST_WRITES.has(identity))
    writes.set(identity, {
      parameters: normalizedParameters(spec, methods, operation),
      body: writeContract(operation, REST_WRITES.get(identity)),
      emitted: emittedKeys(REST_WRITES.get(identity)),
    });
  if (REGISTRY_READS.has(identity))
    selected.set(identity, normalizedParameters(spec, methods, operation));
}

function collectSource(spec) {
  requireValue(spec.openapi?.startsWith("3.0.") && spec.paths !== undefined, "invalid-source");
  const operations = new Map();
  const familyCounts = new Map();
  const selected = new Map();
  const connections = new Map();
  const writes = new Map();
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!METHODS.has(method)) continue;
      const identity = `${method.toUpperCase()} ${path}`;
      const family = operation.tags?.[0];
      requireValue(typeof family === "string" && family.length > 0, "missing-family");
      operations.set(identity, family);
      familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);
      collectRoute({ connections, writes, selected }, spec, methods, operation, identity);
    }
  }
  requireValue(selected.size === REGISTRY_READS.size, "missing-registry-read");
  requireValue(connections.size === CONNECTION_READS.size, "missing-connection-read");
  requireValue(writes.size === REST_WRITES.size, "missing-write-route");
  return {
    operations,
    familyCounts,
    selected,
    connections,
    writes,
    pathCount: Object.keys(spec.paths).length,
  };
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
    connectorRequests: sortedRecord(source.selected),
    connectionRequests: sortedRecord(source.connections),
    connectorWrites: sortedRecord(source.writes),
  };
}

function sortedRecord(map) {
  return Object.fromEntries(sortedKeys(map.keys()).map((key) => [key, map.get(key)]));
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
    schemaVersion: 2,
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
    for (const [expected, record] of [
      [REGISTRY_READS, source.connectorRequests],
      [CONNECTION_READS, source.connectionRequests],
      [REST_WRITES, source.connectorWrites],
    ]) {
      requireValue(
        record !== undefined &&
          exactKeys(expected, Object.keys(record)) &&
          Object.keys(record).every((key) => Object.hasOwn(manifest.operations[key] ?? {}, id)),
        "connector-route-set",
      );
    }
    for (const [identity, bodies] of REST_WRITES) {
      const record = source.connectorWrites[identity];
      checkWriteBodies(record.body, bodies);
      requireValue(
        JSON.stringify(record.emitted) === JSON.stringify(emittedKeys(bodies)),
        "write-emission-drift",
      );
    }
  }
  requireValue(digest(JSON.stringify(manifest)) === MANIFEST_SHA256, "manifest-drift");
}

// The registered Keiko routes by native identity, with the names of the operations behind them.
export function registeredRoutes() {
  const routes = new Map();
  const add = (identity, name) => routes.set(identity, [...(routes.get(identity) ?? []), name]);
  for (const { method, identity, tool } of githubReadOperations())
    if (method === "GET") add(identity, tool);
  for (const [identity, tools] of SECONDARY_READS) for (const tool of tools) add(identity, tool);
  for (const identity of CONNECTION_READS) add(identity, "connection-verification");
  for (const identity of REST_WRITES.keys())
    add(identity, READ_POST_NAMES.get(identity) ?? "governed-write");
  for (const [identity, names] of routes) routes.set(identity, sortedKeys(new Set(names)));
  return routes;
}

async function formatted(url, text) {
  const filepath = fileURLToPath(url);
  return format(text, { ...(await resolveConfig(filepath)), filepath });
}

async function accountingInputs(manifest) {
  const rules = JSON.parse(await readFile(RULES, "utf8"));
  return { manifest, rules, routes: registeredRoutes() };
}

async function ledgerModule(manifest, ledger) {
  const ids = manifest.sources.map(({ id }) => id);
  return formatted(LEDGER_MODULE, ledgerModuleText(ledger, ids));
}

async function writeLedger(manifest) {
  const ledger = buildLedger(await accountingInputs(manifest));
  await writeFile(LEDGER, await formatted(LEDGER, JSON.stringify(ledger)));
  await writeFile(LEDGER_MODULE, await ledgerModule(manifest, ledger));
  const readme = await readFile(README, "utf8");
  await writeFile(README, await formatted(README, replaceAccounting(readme, ledger)));
  return ledger;
}

// Every route the provider code can send must be a registered route, so it is graded executable.
// A route sent from a hand-missed place (a readback, a preflight) would otherwise be graded
// deferred and Chat would call a working operation not supported.
export function checkSentRoutes(manifest, routes, sources) {
  const uncovered = uncoveredSentRoutes(sources, Object.keys(manifest.operations), routes);
  requireValue(uncovered.length === 0, "sent-route-not-executable");
}

export async function readTrackedAccounting() {
  return { ledgerText: await readFile(LEDGER, "utf8"), readme: await readFile(README, "utf8") };
}

// Recomputes the ledger from the production registry and compares the recorded bytes: the ledger
// file and the README totals, as strings, so a stale artifact is rejected without touching disk.
export async function checkAccounting(manifest, recorded, sources) {
  const { ledgerText, readme } = recorded ?? (await readTrackedAccounting());
  const inputs = await accountingInputs(manifest);
  checkSentRoutes(manifest, inputs.routes, sources ?? (await providerSources()));
  checkLedger({ ledger: JSON.parse(ledgerText), ...inputs });
  const ledger = buildLedger(inputs);
  requireValue(ledgerText === (await formatted(LEDGER, JSON.stringify(ledger))), "ledger-bytes");
  requireValue(
    readme === (await formatted(README, replaceAccounting(readme, ledger))),
    "readme-accounting",
  );
  requireValue(
    (await readFile(LEDGER_MODULE, "utf8")) === (await ledgerModule(manifest, ledger)),
    "ledger-module",
  );
  return ledger;
}

export async function checkTrackedManifest() {
  const manifest = JSON.parse(await readFile(DESTINATION, "utf8"));
  validateGitHubOpenApiManifest(manifest);
  return manifest;
}

async function main([mode, directory]) {
  if (mode === "--check-offline" && directory === undefined) {
    const manifest = await checkTrackedManifest();
    reportInventory(manifest);
    reportAccounting(await checkAccounting(manifest));
    return;
  }
  if (mode === "--write-ledger" && directory === undefined) {
    const manifest = await checkTrackedManifest();
    reportAccounting(await writeLedger(manifest));
    return;
  }
  requireValue((mode === "--write" || mode === "--check") && Boolean(directory), "usage");
  const manifest = await buildGitHubOpenApiManifest(directory);
  if (mode === "--write") {
    const filepath = fileURLToPath(DESTINATION);
    const options = await resolveConfig(filepath);
    await writeFile(DESTINATION, await format(JSON.stringify(manifest), { ...options, filepath }));
  } else {
    const recorded = await checkTrackedManifest();
    requireValue(JSON.stringify(recorded) === JSON.stringify(manifest), "manifest-drift");
  }
  reportInventory(manifest);
}

function reportAccounting(ledger) {
  console.log(`github-api-accounting: PASS\n${accountingSection(ledger)}`);
}

function reportInventory(manifest) {
  console.log(
    `github-openapi-inventory: PASS across ${manifest.sources.length} sources and ${manifest.operationCount} operations.`,
  );
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2)).catch((error) => {
    const message =
      error instanceof TypeError &&
      (error.message.startsWith("GitHub OpenAPI inventory failed") ||
        error.message.startsWith("GitHub API accounting failed"))
        ? error.message
        : "GitHub OpenAPI inventory failed (input-unavailable)";
    console.log(message);
    process.exitCode = 1;
  });
}
