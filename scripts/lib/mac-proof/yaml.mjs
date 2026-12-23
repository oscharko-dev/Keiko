// The YAML parser of the signing process: the release dev's lockfile pins, checked against its
// digest. The checkout's installed packages are ignored by Git, so an install from another branch
// would otherwise run beside the signing key.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const REGISTRY = "https://registry.npmjs.org/yaml/-/";
const CURL = "--proto =https --tlsv1.2 --fail --silent --show-error --location --max-time 120";

export function download(url, target) {
  // No shell. The address is one dev's lockfile pins below the registry, the target an absolute path
  // inside a permitted folder.
  execFileSync("/usr/bin/curl", [...CURL.split(" "), "--output", target, url]); // NOSONAR jssecurity:S8705 -- see above
}

/** The `parse` of the YAML release `lockfile` pins, unpacked into `directory`. */
export function pinnedParser({ lockfile, directory, fetch = download }) {
  const pinned = JSON.parse(lockfile).packages?.["node_modules/yaml"] ?? {};
  const { resolved = "", integrity = "" } = pinned;
  if (!resolved.startsWith(REGISTRY) || !integrity.startsWith("sha512-")) {
    throw new Error("dev's lockfile pins no YAML parser");
  }
  const archive = join(directory, "yaml.tgz");
  fetch(resolved, archive);
  // `directory` is the run's output folder, which the caller confines to the permitted folders.
  const digest = createHash("sha512").update(readFileSync(archive)).digest("base64"); // NOSONAR jssecurity:S8707 -- see above
  if (`sha512-${digest}` !== integrity) {
    throw new Error("the YAML parser does not match the digest dev's lockfile pins");
  }
  execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", directory]); // NOSONAR jssecurity:S8705 -- no shell, the same confined folder
  return createRequire(join(directory, "package", "package.json"))("./dist/index.js").parse;
}
