import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(import.meta.dirname, "../../docker/gates/install-if-empty.sh");
let root;

function put(name, content) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

/** Runs the script in a folder whose toolchain check ends with `exitCode` and whose npm only notes its call. */
function start(exitCode) {
  put("scripts/check-runtime-toolchain.mjs", `process.exit(${String(exitCode)});`);
  put("bin/npm", `#!/bin/sh\necho "$*" > "${join(root, "npm-calls")}"\n`);
  const path = [join(root, "bin"), dirname(process.execPath), process.env.PATH].join(delimiter);
  return spawnSync("bash", [SCRIPT], { cwd: root, env: { ...process.env, PATH: path } }).status;
}

const calls = () => join(root, "npm-calls");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gates-install-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("the first command in a gates container", () => {
  it("installs into an empty volume", () => {
    expect(start(0)).toBe(0);
    expect(readFileSync(calls(), "utf8")).toBe("ci --ignore-scripts\n");
  });

  it("does not install again", () => {
    put("node_modules/.bin/vitest", "");
    expect(start(0)).toBe(0);
    expect(existsSync(calls())).toBe(false);
  });

  it("stops on a stale image before it installs", () => {
    expect(start(3)).toBe(3);
    expect(existsSync(calls())).toBe(false);
  });
});
