import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { check } from "../desktop/proof.mjs";

const name = "is-number";
const version = "7.0.0";
const dependency = "node_modules/is-number";
const lock = fileURLToPath(new URL("../../../../package-lock.json", import.meta.url));

export const manifest = {
  name: "cold-verification",
  version: "1.0.0",
  private: true,
  dependencies: { [name]: version },
  scripts: {
    typecheck: "node check.js",
    test: "node --test verify.test.js",
    lint: "node lint.js",
    build: "node hold.js",
  },
};

export const clean = "module.exports = 42;\n";

function lockedPackage() {
  const entry = JSON.parse(readFileSync(lock, "utf8")).packages[dependency];
  check(
    entry.version === version &&
      entry.resolved === "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz" &&
      /^sha512-[A-Za-z0-9+/]{86}==$/u.test(entry.integrity),
    "fixture-lock",
  );
  return { version, resolved: entry.resolved, integrity: entry.integrity };
}

export function populate(root) {
  check(!existsSync(join(root, "node_modules")), "warm-tree");
  const packages = { "": manifest, [dependency]: lockedPackage() };
  const lockfile = {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    requires: true,
    packages,
  };
  const files = {
    "package-lock.json": JSON.stringify(lockfile),
    "check.js": 'require("node:assert").ok(require("is-number")(42));\n',
    "value.js": "module.exports = 41;\n",
    "verify.test.js": 'require("node:assert").equal(require("./value.js"), 42);\n',
    "lint.js":
      'if (require("./value.js") !== 42) { process.stderr.write("value.js\\n  1:1  error  lint finding  example-rule\\n"); process.exitCode = 1; }',
    "hold.js":
      'require("node:fs").writeFileSync("build-started", "yes", { flag: "wx" }); setInterval(() => undefined, 1000);',
  };
  for (const [file, text] of Object.entries(files)) {
    writeFileSync(join(root, file), text, { flag: "wx" });
  }
}

// A lab-owned observer counts just the pinned tarball, excluding startup/update traffic.
// Its private snapshot carries no request bodies, host names or credentials.
export function snapshot(path, port) {
  const file = lstatSync(path);
  check(file.isFile() && file.size > 0 && file.size <= 512, "proxy-counter-file");
  const row = JSON.parse(readFileSync(path, "utf8"));
  check(
    row.port === port && row.inspecting === true && row.fixture === "is-number@7.0.0",
    "proxy-fixture",
  );
  check(Number.isSafeInteger(row.tarballGets) && row.tarballGets >= 0, "proxy-count");
  return row.tarballGets;
}
