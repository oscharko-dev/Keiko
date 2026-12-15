// The runtime-package pins this checkout compiles in, per npm target: the approval its server build
// carries, with the pinned ripgrep and the catalog's OpenCode release. The runtime package builder
// packs and verifies against them, and the product release gate compares a selected package's
// reviewed `compiledPinSha256` with them (#4698 review). Reads the built server package
// (`npm run build:packages`), as both callers do.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { portableTargetByName } from "../portable-runtime.mjs";
import {
  ripgrepRuntimeApproval,
  ripgrepRuntimeTargetKey,
} from "../../packages/keiko-server/src/coding-runtime/ripgrepRuntime.ts";
import { compiledPinIdentity, compiledRuntimePins } from "./coding-runtime-releases.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SIDECAR_NAME = "opencode-compatible";

async function npmLaneApprovals() {
  const { NPM_LANE_RUNTIME_APPROVALS } =
    await import("../../packages/keiko-server/dist/coding-runtime/npmLaneRuntimeApprovals.js");
  return NPM_LANE_RUNTIME_APPROVALS;
}

/** The approval compiled into this checkout for one target, with its pinned ripgrep. */
export async function loadRuntimeApproval(target) {
  const approval = (await npmLaneApprovals())[target];
  const portableTarget = portableTargetByName(target);
  if (approval === undefined || portableTarget === undefined) {
    throw new TypeError("unsupported npm runtime package target");
  }
  const ripgrep = ripgrepRuntimeApproval(
    ripgrepRuntimeTargetKey(portableTarget.nodePlatform, portableTarget.nodeArchitecture),
  );
  if (ripgrep === undefined) throw new TypeError("unsupported npm runtime package target");
  return { ...approval, ripgrep };
}

/** The OpenCode release the catalog approves; refused when the compiled approval names another. */
export function compiledUpstream(approval) {
  const catalog = JSON.parse(
    readFileSync(join(repoRoot, "portable-runtime-approvals.json"), "utf8"),
  );
  const upstream = catalog.sidecarRuntimes.find(
    (runtime) => runtime.name === SIDECAR_NAME,
  )?.upstream;
  if (upstream?.version !== approval.upstreamVersion) throw new Error("OpenCode approval is stale");
  return upstream;
}

/** The `compiledPinIdentity` a package compiled from this approval (`loadRuntimeApproval`) carries. */
export function approvalCompiledPinIdentity(approval) {
  return compiledPinIdentity(
    compiledRuntimePins({
      approval,
      helper: { sha256: approval.helperSha256, sizeBytes: approval.helperSizeBytes },
      upstream: compiledUpstream(approval),
      executableTreeSha256: approval.executableTreeSha256,
    }),
  );
}

/** Package name to `compiledPinIdentity` of the pins this checkout compiles in, for every target. */
export async function currentCompiledPinIdentities() {
  const targets = Object.keys(await npmLaneApprovals());
  const approvals = await Promise.all(targets.map((target) => loadRuntimeApproval(target)));
  return new Map(
    approvals.map((approval) => [approval.packageName, approvalCompiledPinIdentity(approval)]),
  );
}
