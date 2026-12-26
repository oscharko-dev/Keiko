import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { URL } from "node:url";
import { requireProof } from "../workbench/evidence.mjs";
import { hostCommand } from "../windows-command.mjs";
import {
  classifyDistTagResult,
  classifyRegistryVersionResult,
  REGISTRY_OBSERVATION_TIMEOUT_MS,
  registryVersionProbeArgs,
  verificationSucceeded,
  waitForVerifiedPackageState,
} from "../../../lib/npm-registry-observation.mjs";
import { reservation } from "./reservation.mjs";

// Read before the long publish. This process blocks its event loop, so it must look for its parent.
const lab = process.ppid;

// POSIX hands an orphan to another parent. Windows keeps the old id, whose process is then gone.
function requireLab() {
  requireProof(process.ppid === lab, "registry lab lost");
  try {
    process.kill(lab, 0);
  } catch (error) {
    requireProof(error.code === "EPERM", "registry lab lost");
  }
}

function privateEnvironment(registry) {
  const root = process.cwd();
  const url = new URL(registry);
  requireProof(
    url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      registry === "http://127.0.0.1:" + url.port + "/",
    "loopback registry",
  );
  const user = join(root, "lab.npmrc");
  const global = join(root, "global.npmrc");
  // The local service ignores authorization. npm requires this non-secret place holder.
  writeFileSync(user, "//" + url.host + "/:_authToken=local-fixture-only\n", {
    flag: "wx",
    mode: 0o600,
  });
  writeFileSync(global, "", { flag: "wx" });
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: root,
    USERPROFILE: root,
    npm_config_registry: registry,
    npm_config_cache: join(root, "cache"),
    npm_config_userconfig: user,
    npm_config_globalconfig: global,
    npm_config_ignore_scripts: "true",
    npm_config_fetch_retries: "0",
    npm_config_audit: "false",
    npm_config_update_notifier: "false",
  };
}

function npm(args, env) {
  const command = hostCommand("npm", [...args, "--registry", env.npm_config_registry]);
  return spawnSync(command.command, command.args, {
    env,
    encoding: "utf8",
    timeout: REGISTRY_OBSERVATION_TIMEOUT_MS,
    // SECURITY-SHELL-OK: hostCommand quotes the fixed npm arguments on Windows.
    shell: command.shell,
  });
}

function observe(pkg, env, policy) {
  const registry = env.npm_config_registry;
  const read = () => ({
    tag: classifyDistTagResult(npm(["view", pkg.name, "dist-tags.latest", "--prefer-online"], env)),
    version: classifyRegistryVersionResult(
      pkg,
      spawnSync("curl", registryVersionProbeArgs(pkg, registry), {
        env,
        encoding: "utf8",
        timeout: REGISTRY_OBSERVATION_TIMEOUT_MS,
      }),
    ),
  });
  requireLab();
  let waits = 0;
  let pending = 0;
  const state = waitForVerifiedPackageState({
    attempts: policy.attempts,
    pkg,
    read,
    onPending: () => {
      pending += 1;
    },
    wait: () => {
      waits += 1;
      const started = performance.now();
      const settled = globalThis.Atomics.wait(
        new Int32Array(new globalThis.SharedArrayBuffer(4)),
        0,
        0,
        policy.delay,
      );
      requireProof(settled === "timed-out", "registry wait result");
      requireLab();
      requireProof(performance.now() - started >= policy.delay, "registry elapsed wait");
    },
  });
  requireProof(waits === policy.attempts - 1 && pending === waits, "early verification");
  return {
    verified: verificationSucceeded(pkg, state),
    version: state.version.kind,
    tag: state.tag.kind,
  };
}

function restart(commit, version) {
  try {
    reservation(commit, version, (claim) => claim.release());
  } catch (error) {
    requireProof(
      error.message.includes("already reserved by another release operation"),
      "reservation failure",
    );
    return { blocked: true };
  }
  throw new Error("unresolved reservation lost");
}

function publish({ registry, pkg, commit, policy, retry }) {
  if (retry) return restart(commit, pkg.version);
  requireProof(
    /^keiko-lab-[a-f0-9]{24}$/u.test(pkg.name) && pkg.version === "1.0.0",
    "local package",
  );
  const env = privateEnvironment(registry);
  writeFileSync(
    "package.json",
    JSON.stringify({ name: pkg.name, version: pkg.version, files: ["index.js"] }),
    { flag: "wx" },
  );
  writeFileSync("index.js", "module.exports = true;\n", { flag: "wx" });
  return reservation(commit, pkg.version, (claim) => {
    const upload = npm(
      ["publish", ".", "--access", "public", "--tag", "latest", "--ignore-scripts"],
      env,
    );
    requireProof(upload.status === 0 && !upload.error, "npm loopback publish");
    const result = observe(pkg, env, policy);
    if (result.verified) claim.release();
    return result;
  });
}

// No CLI, registry argument or arbitrary package path. Only the dedicated lab parent starts this child.
if (process.send)
  process.once("message", (input) => {
    try {
      process.send(publish(input));
    } catch (error) {
      process.exitCode = 1;
      // Only the lab's own fixed reasons cross over, never npm output.
      const reason = error.constructor.name === "MissingProof" ? error.message : "publisher error";
      process.send({ failure: reason });
    } finally {
      process.disconnect();
    }
  });
