import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { connectorShrinkwrap, emittedDependencies } from "./build-connector-mcp-package.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { permittedNewPath } from "./lib/json-argument.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const bin = "keiko-mcp-ask-human";
const entry = `${bin}.mjs`;
const mutationHelper = "safe-artifact-directory-mutation.js";
const referenceStyles = [
  "keiko-tokens.css",
  "keiko-semantic-tokens.css",
  "surface-tokens.css",
  "surface-tokens-states.css",
  "components.css",
];
const notices = ["LICENSE", "NOTICE", "TRADEMARKS.md"];
const allowedWorkspaces = new Set([
  "keiko-activity-log",
  "keiko-ask-human",
  "keiko-ask-human-mcp",
  "keiko-contracts",
  "keiko-mcp",
  "keiko-security",
]);

const allowedRuntimeImports = new Set(["@modelcontextprotocol/server", "ajv", "ajv-formats"]);

// Both the built-in server and the standalone distribution must reach the same compiled owner.
const ownerEntry = fileURLToPath(import.meta.resolve("@oscharko-dev/keiko-ask-human"));
const ownerModule = join(dirname(ownerEntry), "owner.js").replaceAll("\\", "/");

export function assertAskHumanModuleGraph(chunks) {
  let includesOwner = false;
  for (const chunk of chunks) {
    if (chunk.type !== "chunk")
      throw new Error("The Ask Human bundle emitted an unexpected asset.");
    for (const id of Object.keys(chunk.modules)) {
      const path = id.replaceAll("\\", "/");
      if (path === ownerModule) includesOwner = true;
      const match = /(?:^|\/)(?:packages\/|node_modules\/@oscharko-dev\/)(keiko-[^/]+)\//u.exec(
        path,
      );
      if (match !== null && !allowedWorkspaces.has(match[1]))
        throw new Error("The Ask Human bundle reached a product-only workspace.");
    }
  }
  const imports = emittedDependencies(chunks);
  if (imports.some((name) => !allowedRuntimeImports.has(name)))
    throw new Error("The Ask Human bundle reached a forbidden runtime import.");
  if (!includesOwner) throw new Error("The Ask Human bundle is missing the shared request owner.");
  return imports;
}

export function askHumanPackageManifest(product, lock, imports) {
  const dependencies = Object.fromEntries(
    imports.map((name) => {
      const version = lock.packages[`node_modules/${name}`]?.version;
      if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(version))
        throw new Error(`The Ask Human bundle requires a pinned version of ${name}.`);
      return [name, version];
    }),
  );
  return {
    name: "@oscharko-dev/keiko-mcp-ask-human",
    version: product.version,
    description: "Ask Human for standalone MCP clients.",
    type: "module",
    license: product.license,
    repository: product.repository,
    engines: product.engines,
    bin: { [bin]: `./${entry}` },
    files: [
      "*.mjs",
      mutationHelper,
      "design-system",
      "README.md",
      "npm-shrinkwrap.json",
      ...notices,
    ],
    dependencies,
    publishConfig: { access: "public", provenance: true },
  };
}

async function emitBundle(staging) {
  const build = await rolldown({
    input: {
      [bin]: join(root, "packages/keiko-ask-human-mcp/dist/entry.js"),
      "safe-artifact-directory-mutation": join(
        root,
        "packages/keiko-security/dist",
        mutationHelper,
      ),
    },
    platform: "node",
    external: (id) => !id.startsWith("@oscharko-dev/keiko-") && !/^(?:[./]|[A-Za-z]:)/u.test(id),
    onwarn: (warning) => {
      throw new Error(`Ask Human bundle warning: ${warning.code}`);
    },
  });
  try {
    const bundle = await build.write({
      dir: staging,
      format: "esm",
      entryFileNames: ({ name }) => (name === bin ? entry : mutationHelper),
      chunkFileNames: "shared-[hash].mjs",
    });
    await chmod(join(staging, entry), 0o755);
    return assertAskHumanModuleGraph(bundle.output);
  } finally {
    await build.close();
  }
}

async function copyAssets(staging) {
  const designAssets = join(staging, "design-system");
  await mkdir(designAssets);
  await Promise.all([
    ...notices.map((file) => copyFile(join(root, file), join(staging, file))),
    ...referenceStyles.map((file) =>
      copyFile(join(root, "design-system", file), join(designAssets, file)),
    ),
    copyFile(join(root, "docs/standalone-ask-human-mcp.md"), join(staging, "README.md")),
  ]);
}

export async function writeAskHumanCandidate(staging, product, lock, imports) {
  const manifest = askHumanPackageManifest(product, lock, imports);
  const shrinkwrap = connectorShrinkwrap(lock, manifest);
  await Promise.all([
    writeFile(join(staging, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`),
    writeFile(join(staging, "npm-shrinkwrap.json"), `${JSON.stringify(shrinkwrap, null, 2)}\n`),
    copyAssets(staging),
  ]);
  return manifest;
}

function pack(staging, destination) {
  const npm = hostNpmInvocation(resolveHostExecutable("npm"));
  const result = execFileSync(
    npm.command,
    [...npm.args, "pack", staging, "--ignore-scripts", "--json", "--pack-destination", destination],
    { cwd: root, encoding: "utf8", timeout: 120_000 },
  );
  return JSON.parse(result)[0];
}

export async function buildAskHumanPackage(
  destination = join(root, "dist/standalone-ask-human-mcp"),
) {
  const directory = resolve(destination);
  await mkdir(directory, { recursive: true });
  const staging = await mkdtemp(join(directory, ".candidate-"));
  try {
    const [productText, lockText] = await Promise.all([
      readFile(join(root, "package.json"), "utf8"),
      readFile(join(root, "package-lock.json"), "utf8"),
    ]);
    const imports = await emitBundle(staging);
    await writeAskHumanCandidate(staging, JSON.parse(productText), JSON.parse(lockText), imports);
    return pack(staging, directory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * The command-line entry: the destination argument is untrusted input and must lie in the working
 * directory, the home folder or the temporary folder (SonarCloud jssecurity:S8707).
 */
export async function runAskHumanBuild(argv, io, build = buildAskHumanPackage) {
  const argument = argv[2];
  const destination = argument === undefined ? undefined : permittedNewPath(argument);
  if (argument !== undefined && destination === undefined) {
    io.error(
      "build-ask-human-mcp-package: FAIL the destination must lie in the working directory, the home folder or the temporary folder",
    );
    return 1;
  }
  const artifact = await build(destination);
  io.log(`Packed ${artifact.filename} (SHA-512 integrity ${artifact.integrity}).`);
  return 0;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await runAskHumanBuild(process.argv, console);
}
