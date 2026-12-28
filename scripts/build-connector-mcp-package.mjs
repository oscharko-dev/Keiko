import { execFileSync } from "node:child_process";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { rolldown } from "rolldown";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import {
  descriptorIsSatisfied,
  manifestRuntimeEdges,
  resolveLockfileEdge,
} from "./lib/runtime-requirements.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, ".keiko", "standalone-mcp");
const workspace = join(root, "packages");
const entryDirectory = join(workspace, "keiko-connector-mcp", "dist");
const entries = { "keiko-jira-mcp": "jira.js", "keiko-github-mcp": "github.js" };
const logMutationHelper = "safe-artifact-directory-mutation";
const logMutationFile = `${logMutationHelper}.js`;
const packageFiles = [
  "*.mjs",
  logMutationFile,
  "README.md",
  "LICENSE",
  "NOTICE",
  "TRADEMARKS.md",
  "npm-shrinkwrap.json",
];
const internal = "@oscharko-dev/keiko-";
const forbiddenModule = /(?:^|\/)keiko-(?:server|ui|cli|editor)(?:\/|$)/u;
const allowedDependencies = new Set([
  "@modelcontextprotocol/server",
  "ajv",
  "ajv-formats",
  "marked",
]);

async function manifest(path) {
  return JSON.parse(await readFile(join(path, "package.json"), "utf8"));
}

function packageName(specifier) {
  return specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
}

/** Admits only the approved runtime imports and refuses any product-only workspace module. */
export function emittedDependencies(chunks) {
  const generated = new Set(chunks.map(({ fileName }) => fileName));
  const imports = new Set();
  for (const chunk of chunks) {
    if (chunk.type !== "chunk") throw new Error("The connector bundle emitted an unexpected asset");
    const modules = Object.keys(chunk.modules).map((id) => id.replaceAll("\\", "/"));
    if (modules.some((id) => forbiddenModule.test(id)))
      throw new Error("The connector bundle reached a product-only package");
    for (const specifier of [...chunk.imports, ...chunk.dynamicImports]) {
      if (isBuiltin(specifier) || generated.has(specifier.replace(/^\.\//u, ""))) continue;
      const name = packageName(specifier);
      if (!allowedDependencies.has(name))
        throw new Error(`The connector bundle has a forbidden import: ${specifier}`);
      imports.add(name);
    }
  }
  return [...imports].sort((left, right) => left.localeCompare(right, "en"));
}

async function exactDependencies(names, rootManifest) {
  const directories = await readdir(workspace, { withFileTypes: true });
  const workspaces = await Promise.all(
    directories
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("keiko-"))
      .map(({ name }) => manifest(join(workspace, name))),
  );
  return Object.fromEntries(
    names.map((name) => {
      const versions = new Set(
        [rootManifest, ...workspaces].flatMap(({ dependencies }) =>
          dependencies?.[name] === undefined ? [] : [dependencies[name]],
        ),
      );
      const [version] = versions;
      if (versions.size !== 1 || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version))
        throw new Error(`The connector bundle requires one pinned version for ${name}`);
      return [name, version];
    }),
  );
}

function pinnedDependency(packages, origin, requirement) {
  const path = resolveLockfileEdge(packages, origin, requirement.name);
  const entry = packages.get(path);
  if (
    entry === undefined ||
    !descriptorIsSatisfied(requirement, entry.version) ||
    entry.dev === true ||
    entry.hasInstallScript === true ||
    !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/u.test(entry.integrity ?? "") ||
    !entry.resolved?.startsWith("https://registry.npmjs.org/")
  )
    throw new Error(
      `The connector runtime dependency is not pinned and install-safe: ${requirement.name}`,
    );
  return { path, entry };
}

export function connectorShrinkwrap(lock, { name, version, engines, dependencies }) {
  const all = new Map(Object.entries(lock.packages));
  const scoped = new Map([["", { name, version, engines, dependencies }]]);
  for (const [origin, manifest] of scoped) {
    for (const requirement of manifestRuntimeEdges(manifest)) {
      const { path, entry } = pinnedDependency(all, origin, requirement);
      if (!scoped.has(path)) scoped.set(path, entry);
    }
  }
  const packages = Object.fromEntries(
    [...scoped].sort(([left], [right]) => left.localeCompare(right, "en")),
  );
  return { name, version, lockfileVersion: 3, requires: true, packages };
}

async function writeShrinkwrap(staging, published) {
  const lock = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
  const shrinkwrap = connectorShrinkwrap(lock, published);
  await writeFile(join(staging, "npm-shrinkwrap.json"), `${JSON.stringify(shrinkwrap, null, 2)}\n`);
}

async function bundle(directory) {
  const build = await rolldown({
    input: {
      ...Object.fromEntries(
        Object.entries(entries).map(([name, file]) => [name, join(entryDirectory, file)]),
      ),
      // The Activity Log launches this helper by its fixed filename beside the bundle.
      [logMutationHelper]: join(workspace, "keiko-security", "dist", logMutationFile),
    },
    platform: "node",
    external: (id) => !id.startsWith(internal) && !/^(?:[./]|[A-Za-z]:)/u.test(id),
    onwarn: (warning) => {
      throw new Error(`Connector bundle warning: ${warning.code}`);
    },
  });
  try {
    const result = await build.write({
      dir: directory,
      format: "esm",
      entryFileNames: ({ name }) => (name === logMutationHelper ? "[name].js" : "[name].mjs"),
      chunkFileNames: "shared-[hash].mjs",
    });
    await Promise.all(
      Object.keys(entries).map((name) => chmod(join(directory, `${name}.mjs`), 0o755)),
    );
    return emittedDependencies(result.output);
  } finally {
    await build.close();
  }
}

export async function buildConnectorPackage(destination = output) {
  await mkdir(destination, { recursive: true });
  const staging = await mkdtemp(join(destination, ".candidate-"));
  try {
    const rootManifest = await manifest(root);
    const dependencies = await exactDependencies(await bundle(staging), rootManifest);
    const published = {
      name: "@oscharko-dev/keiko-mcp-connectors",
      version: rootManifest.version,
      description: "Standalone Jira and GitHub MCP servers from Keiko.",
      type: "module",
      license: rootManifest.license,
      repository: rootManifest.repository,
      engines: rootManifest.engines,
      bin: Object.fromEntries(Object.keys(entries).map((name) => [name, `./${name}.mjs`])),
      files: packageFiles,
      dependencies,
      publishConfig: { access: "public", provenance: true },
    };
    await writeFile(join(staging, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
    await writeShrinkwrap(staging, published);
    await copyFile(join(root, "docs", "standalone-connector-mcp.md"), join(staging, "README.md"));
    await Promise.all(
      ["LICENSE", "NOTICE", "TRADEMARKS.md"].map((name) =>
        copyFile(join(root, name), join(staging, name)),
      ),
    );
    const npm = hostNpmInvocation(resolveHostExecutable("npm"));
    const packed = execFileSync(
      npm.command,
      [
        ...npm.args,
        "pack",
        staging,
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        destination,
      ],
      { cwd: root, encoding: "utf8", timeout: 120_000 },
    );
    return JSON.parse(packed)[0];
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (startedDirectly(import.meta)) {
  const artifact = await buildConnectorPackage();
  process.stdout.write(`Packed ${artifact.filename} (SHA-512 integrity ${artifact.integrity}).\n`);
}
