// Vitest sees the transformed worker. A CLI launched by a test executes the
// original file in another VM. Their byte offsets are not interchangeable.
import v8 from "@vitest/coverage-v8";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const childEnvironment = "raw-node-subprocess";

// On a terminal interrupt Node can die writing its exit profile. Locate the
// last closed script in the native result array, including nested ranges and
// escaped names. JSON.parse still validates the entire retained prefix.
function depthChange(character) {
  if (character === "{" || character === "[") return 1;
  if (character === "}" || character === "]") return -1;
  return 0;
}

function completeScripts(raw) {
  let quoted = false;
  let depth = 0;
  let end = 0;
  for (const token of raw.matchAll(/\\.|["{}[\]]/gu)) {
    const character = token[0];
    if (character === '"') quoted = !quoted;
    if (quoted) continue;
    depth += depthChange(character);
    if (depth === 2 && character === "}") end = token.index + 1;
    if (depth === 1 && character === "]") break;
  }
  return end === 0 ? { result: [] } : JSON.parse(raw.slice(0, end) + "]}");
}

function atEndOfProfile(raw, error) {
  return (
    raw.startsWith('{"result":[{"scriptId":"') &&
    (error.message.startsWith("Unexpected end of JSON input") ||
      error.message.includes("at position " + raw.length + " (line "))
  );
}

function readProfile(path) {
  const raw = readFileSync(path, "utf8");
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (!atEndOfProfile(raw, error)) throw error;
    const profile = completeScripts(raw);
    process.emitWarning(
      "interrupted Node write: incomplete V8 profile, counting complete scripts only",
    );
    return profile;
  }
}

export function childProfiles(directory, root, receive) {
  for (const name of readdirSync(directory)) {
    if (!/^coverage-\d+-\d+-\d+\.json$/u.test(name)) continue;
    const profile = readProfile(join(directory, name));
    const result = profile.result.filter(({ url }) => {
      if (!url.startsWith("file://")) return false;
      const path = relative(root, fileURLToPath(url)).split(sep).join("/");
      return (
        path.startsWith("scripts/") &&
        /[.]m?js$/u.test(path) &&
        !path.includes("/node_modules/") &&
        !path.includes("/__tests__/")
      );
    });
    if (result.length) receive(name, { result });
    // The Vitest process may outlive this run in watch mode. Retire a complete
    // profile as soon as the provider owns it, keeping the worker directory live.
    rmSync(join(directory, name));
  }
}

export function assertComplete(provider, map, entries) {
  const mapped = new Set(map.files().map((file) => file.split(sep).join("/")));
  for (const entry of entries) {
    const path = fileURLToPath(entry.url);
    if (provider.isIncluded(path) && !mapped.has(path.split(sep).join("/")))
      throw new Error("subprocess coverage could not map a measured source");
  }
}

function collectChildren(provider, context, directory) {
  const transform = provider.transformFile.bind(provider);
  // Vitest merges V8 ranges within an environment, then merges the remapped
  // Istanbul maps across environments. Keep Vite's normal transform for parents.
  provider.transformFile = (path, project, environment) =>
    environment === childEnvironment ? null : transform(path, project, environment);
  const convert = provider.convertCoverage.bind(provider);
  provider.convertCoverage = async (coverage, project, environment) => {
    const map = await convert(coverage, project, environment);
    if (environment === childEnvironment) assertComplete(provider, map, coverage.result);
    return map;
  };
  const generate = provider.generateCoverage.bind(provider);
  provider.generateCoverage = async (options) => {
    childProfiles(directory, context.config.root, (name, coverage) => {
      provider.onAfterSuiteRun({ coverage, environment: childEnvironment, testFiles: [name] });
    });
    return generate(options);
  };
}

export default {
  ...v8,
  async getProvider() {
    const provider = await v8.getProvider();
    const initialize = provider.initialize.bind(provider);
    provider.initialize = async (context) => {
      await initialize(context);
      // Keep worker and shard profiles separate. The merge process consumes only mapped blobs.
      const directory = mkdtempSync(join(tmpdir(), "keiko-script-coverage-"));
      context.provide("scriptCoverageDirectory", directory);
      context.onClose(() => rmSync(directory, { recursive: true, force: true }));
      collectChildren(provider, context, directory);
    };
    return provider;
  },
};
