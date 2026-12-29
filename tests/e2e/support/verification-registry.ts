import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface Entry {
  readonly version: string;
  readonly integrity: string;
  readonly resolved: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

type Packages = Readonly<Record<string, Entry>>;

interface PinnedPackage {
  readonly entry: Entry;
  readonly path: string;
}

function readPackages(file: string): Packages {
  return (JSON.parse(readFileSync(file, "utf8")) as { packages: Packages }).packages;
}

// Follow npm's nearest installed dependency, including nested versions and the host's native
// optional bindings. An absent optional peer (e.g. a coverage plugin) is outside the journey.
function dependencyPaths(location: string, entry: Entry, installed: Packages): string[] {
  const paths = [];
  const dependencies = {
    ...entry.dependencies,
    ...entry.optionalDependencies,
    ...entry.peerDependencies,
  };
  for (const name of Object.keys(dependencies)) {
    if (entry.peerDependenciesMeta?.[name]?.optional === true) continue;
    const parents = location.split("/node_modules/");
    const choices = [];
    while (parents.length > 0) {
      choices.push(`${parents.join("/node_modules/")}/node_modules/${name}`);
      parents.pop();
    }
    const match = [...choices, `node_modules/${name}`].find((path) =>
      Object.hasOwn(installed, path),
    );
    if (match !== undefined) paths.push(match);
    else if (!entry.optionalDependencies?.[name])
      throw new Error(`Missing verification dependency: ${name}`);
  }
  return paths;
}

function pinnedPackage(entry: Entry, installed: Entry | undefined): PinnedPackage {
  const digest = /^sha512-([a-zA-Z0-9+/]{86}==)$/u.exec(entry.integrity)?.[1];
  if (
    !digest ||
    installed?.integrity !== entry.integrity ||
    !entry.resolved.startsWith("https://registry.npmjs.org/")
  ) {
    throw new Error("Editor verification needs the dependencies installed by npm ci.");
  }
  return { entry, path: `/${Buffer.from(digest, "base64").toString("hex")}.tgz` };
}

export function verificationPackages(): Map<string, PinnedPackage> {
  const locked = readPackages("package-lock.json");
  const installed = readPackages("node_modules/.package-lock.json");
  const packages = new Map<string, PinnedPackage>();
  const pending = new Set(["node_modules/vitest", "node_modules/typescript"]);
  for (const location of pending) {
    const entry = locked[location];
    if (!entry) throw new Error("Missing editor verification lock entry");
    packages.set(location, pinnedPackage(entry, installed[location]));
    for (const dependency of dependencyPaths(location, entry, installed)) pending.add(dependency);
  }
  return packages;
}

export function verificationLock(registry: string, manifest: string): string {
  const packages = Object.fromEntries(
    [...verificationPackages()].map(([location, { entry, path }]) => [
      location,
      { ...entry, resolved: new URL(path, registry).href },
    ]),
  );
  return JSON.stringify({
    lockfileVersion: 3,
    requires: true,
    packages: { "": JSON.parse(manifest) as unknown, ...packages },
  });
}

// npm's content-addressed store is read-only here. Never read a cache index, follow a
// registry URL, or serve bytes before checking them against the repository lock.
function cachedArchive(path: string): Buffer {
  const cache =
    process.env.npm_config_cache ??
    process.env.NPM_CONFIG_CACHE ??
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA ?? homedir(), "npm-cache")
      : join(process.env.HOME ?? homedir(), ".npm"));
  const hash = path.slice(1, -4);
  const bytes = readFileSync(
    join(
      cache,
      "_cacache",
      "content-v2",
      "sha512",
      hash.slice(0, 2),
      hash.slice(2, 4),
      hash.slice(4),
    ),
  );
  if (createHash("sha512").update(bytes).digest("hex") !== hash)
    throw new Error("Registry cache integrity mismatch");
  return bytes;
}

export function verificationRegistry(): { server: Server; packages: Map<string, PinnedPackage> } {
  const packages = verificationPackages();
  const allowed = new Set([...packages.values()].map(({ path }) => path));
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405).end();
    } else if (path === "/healthz" || path === "/" || path === "/-/ping") {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    } else if (allowed.has(path)) {
      try {
        const bytes = cachedArchive(path);
        response
          .writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": bytes.length,
          })
          .end(bytes);
      } catch {
        response.writeHead(500).end("Run npm ci to restore the locked verification packages.");
      }
    } else {
      response.writeHead(404).end();
    }
  });
  return { server, packages };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  verificationRegistry().server.listen(
    Number(process.env.KEIKO_E2E_VERIFICATION_REGISTRY_PORT),
    "127.0.0.1",
  );
}
