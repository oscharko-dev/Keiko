import { OPENCODE_PINNED_VERSION } from "../../../packages/keiko-contracts/dist/opencode-runtime-pins.js";
import { URL } from "node:url";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { packRoot } from "../../installable-package-smoke.mjs";
import {
  CODING_RUNTIME_RELEASES_FILE,
  reviewedRelease,
} from "../../lib/coding-runtime-releases.mjs";
import { npmRuntimeCandidateIdentity } from "../../lib/customer-shape-evidence.mjs";
import { readWindowsCandidateSource } from "../qualify-opencode-windows-candidate.mjs";
import {
  assertUniqueRuntimeLookup,
  installCandidateWithNpm,
} from "../qualify-coding-workbench-customer-shape.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const pin = "1.1.12";
const target = "windows-x64";

export function reviewedRuntime(document, version) {
  if (version !== pin) throw new Error("unexpected runtime selection");
  const entry = reviewedRelease(document, pin).find((item) => item.target === target);
  if (entry?.opencodeVersion !== OPENCODE_PINNED_VERSION || entry.provenance !== "compiled")
    throw new Error("unexpected reviewed runtime");
  return entry;
}

export function verifyBuild(project) {
  const relative = "dist/coding-runtime/productionOpenCodeBackend.js";
  const built = readFileSync(join(root, "packages/keiko-server", relative));
  const product = join(project, "node_modules", json(join(root, "package.json")).name);
  const pkg = json(join(root, "packages/keiko-server/package.json")).name;
  const local = join(product, "node_modules", pkg, relative);
  const hoisted = join(project, "node_modules", pkg, relative);
  if (existsSync(local) && existsSync(hoisted)) throw new Error("ambiguous server");
  const installed = readFileSync(existsSync(local) ? local : hoisted);
  if (
    !installed.equals(built) ||
    !installed.includes("PSExecutionPolicyPreference") ||
    !installed.includes("RemoteSigned")
  )
    throw new Error("installed backend differs from the signed build");
  return createHash("sha256").update(installed).digest("hex");
}

function installReviewed(rootDir, runtime, document) {
  const selected = reviewedRuntime(document, runtime.version);
  const installed = join(rootDir, "node_modules", runtime.name);
  const candidate = readWindowsCandidateSource(["--compiled-package", installed], {
    checkout: root,
    workDir: rootDir,
  });
  if (candidate.packageDir !== installed) throw new Error("runtime selection mismatch");
  const meta = json(join(installed, "package.json"));
  if (meta.name !== selected.name || meta.version !== pin)
    throw new Error("installed pin mismatch");
  assertUniqueRuntimeLookup(
    rootDir,
    "@oscharko-dev/keiko",
    runtime.name,
    join(installed, "package.json"),
  );
  return {
    version: meta.version,
    opencodeVersion: selected.opencodeVersion,
    sha256: selected.sha256,
    helperDigest: createHash("sha256")
      .update(readFileSync(join(installed, "runtime/native/keiko-runtime-supervisor.exe")))
      .digest("hex"),
  };
}

export function stage(project, { portable = false } = {}) {
  const document = json(join(root, CODING_RUNTIME_RELEASES_FILE));
  const manifest = json(join(root, "package.json"));
  const active = portable ? (process.arch === "arm64" ? "macos-arm64" : "macos-x64") : target;
  const runtime = npmRuntimeCandidateIdentity({
    target: active,
    manifest,
    lockfile: json(join(root, "package-lock.json")),
    register: document,
  });
  mkdirSync(project);
  process.env.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS = "1";
  const artifact = packRoot();
  try {
    writeFileSync(
      join(project, "package.json"),
      JSON.stringify({ name: "choice-qualification", private: true }),
    );
    const digest = installCandidateWithNpm(project, artifact, runtime);
    const backend = verifyBuild(project);
    const qualified = portable ? runtime : installReviewed(project, runtime, document);
    return { digest, packed: true, backend, runtime: qualified, pin: runtime.version };
  } finally {
    artifact.cleanup();
  }
}
