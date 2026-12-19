// The reviewed optional npm coding-runtime releases (docs/release/coding-runtime-npm-packages.json)
// and the product release gate that reads them. Kept apart from the runtime publisher so the
// product publisher can apply the gate without loading the runtime package builder.
import {
  isPlatformRuntimePackage,
  missingPlatformRuntimePackageNames,
} from "../release-workspace-policy.mjs";
import { compareStrings } from "./compare-strings.mjs";
import { sha256 } from "./digest.mjs";

export const CODING_RUNTIME_RELEASES_FILE = "docs/release/coding-runtime-npm-packages.json";
const VERSION = /^\d+\.\d+\.\d+$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const COMMIT = /^[a-f0-9]{40}$/u;
/**
 * How a reviewed package's OpenCode is approved: `compiled` carries the pin its Keiko build compiled
 * in; `signed` carries a newer release admitted by an owner-signed approval qualified against an
 * earlier pin (docs/coding-runtime/opencode-upgrade.md). The publisher checks it against the
 * package's receipt, and a Keiko release selects only `compiled` packages. A `signed` entry also
 * names `shippingCommit`, the Keiko release commit whose build qualified, signed and packed it: the
 * publisher verifies it under that build's contract, not under the pin `dev` compiles by then.
 */
const CODING_RUNTIME_PROVENANCES = Object.freeze(["compiled", "signed"]);

function hasPinnedBytes(entry) {
  return (
    SHA256.test(entry.sha256 ?? "") &&
    INTEGRITY.test(entry.integrity ?? "") &&
    Number.isSafeInteger(entry.sizeBytes) &&
    entry.sizeBytes > 0
  );
}

/** A known provenance; a signed one names its shipping commit, a compiled one none. */
function hasProvenance(entry) {
  if (!CODING_RUNTIME_PROVENANCES.includes(entry.provenance)) return false;
  return entry.provenance === "signed"
    ? COMMIT.test(entry.shippingCommit ?? "")
    : entry.shippingCommit === undefined;
}

/**
 * The companion and OpenCode pins a runtime package was built against, in its receipt's shape: the
 * secure-read helper, the Windows supervisor and step Node.js, the OpenCode payload and ripgrep. One
 * projection for the build's receipt (`build-coding-runtime-npm-package.mjs`) and for the pins a
 * releasing build compiles in (`coding-runtime-compiled-pins.mjs`), so the two cannot drift.
 */
export function compiledRuntimePins({ approval, helper, upstream, executableTreeSha256 }) {
  return {
    helper: {
      sha256: helper.sha256,
      sizeBytes: helper.sizeBytes,
      sourceCommit: approval.helperSourceCommit,
      sourceTreeSha256: approval.helperSourceTreeSha256,
      maxBytes: approval.helperMaxBytes,
    },
    ...(approval.runtimeSupervisor === undefined
      ? {}
      : { runtimeSupervisor: { ...approval.runtimeSupervisor } }),
    ...(approval.stepNode === undefined
      ? {}
      : { stepNode: { ...approval.stepNode, patchSha256s: [...approval.stepNode.patchSha256s] } }),
    opencode: {
      version: upstream.version,
      sourceCommit: upstream.commit,
      executableTreeSha256,
      licenseSha256: approval.licenseSha256,
      sbomSha256: approval.sbomSha256,
    },
    ripgrep: {
      version: approval.ripgrep.version,
      sourceCommit: approval.ripgrep.sourceCommit,
      archiveSha256: approval.ripgrep.archiveSha256,
      binarySha256: approval.ripgrep.binarySha256,
      licenseSha256: approval.ripgrep.licenseSha256,
    },
  };
}

// JSON with sorted keys; an absent (`undefined`) member is left out, as JSON.stringify does.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort(compareStrings)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

/**
 * The digest of a package's compiled pins (`compiledRuntimePins`), read from its receipt or from a
 * build's approvals: a reviewed compiled entry records it as `compiledPinSha256`, and a release
 * selects the package only when it equals the releasing build's (#4698 review).
 */
export function compiledPinIdentity(pins) {
  return sha256(
    canonicalJson({
      helper: pins?.helper,
      runtimeSupervisor: pins?.runtimeSupervisor,
      stepNode: pins?.stepNode,
      opencode: pins?.opencode,
      ripgrep: pins?.ripgrep,
    }),
  );
}

/** A compiled entry may record the identity of its compiled pins; a signed one never does. */
function hasCompiledPinIdentity(entry) {
  if (entry.compiledPinSha256 === undefined) return true;
  return entry.provenance === "compiled" && SHA256.test(entry.compiledPinSha256);
}

function checkedEntry(target, entry, version) {
  const valid =
    typeof entry?.name === "string" &&
    entry.tarball === `${entry.name.slice(1).replace("/", "-")}-${version}.tgz` &&
    hasPinnedBytes(entry) &&
    VERSION.test(entry.opencodeVersion ?? "") &&
    hasProvenance(entry) &&
    hasCompiledPinIdentity(entry);
  if (!valid) throw new TypeError(`reviewed ${target} entry for ${version} is malformed`);
  return { target, ...entry };
}

/**
 * One version is packed by one checkout, so its entries share one provenance and, when signed, one
 * shipping commit; a mixed version is a malformed register.
 */
function assertOnePackingBuild(entries, version) {
  const builds = new Set(
    entries.map((entry) => `${entry.provenance}:${entry.shippingCommit ?? ""}`),
  );
  if (builds.size !== 1) {
    throw new TypeError(`reviewed entries for ${version} name more than one packing build`);
  }
}

/** The reviewed pins of one version, by target; any other version or shape is refused. */
export function reviewedRelease(document, version) {
  if (!VERSION.test(version)) throw new TypeError(`runtime version ${version} is not x.y.z`);
  const release = document?.schemaVersion === 1 ? document.releases?.[version] : undefined;
  const targets = Object.keys(release ?? {}).sort(compareStrings);
  if (targets.length === 0) throw new TypeError(`runtime version ${version} was never reviewed`);
  const entries = targets.map((target) => checkedEntry(target, release[target], version));
  assertOnePackingBuild(entries, version);
  return entries;
}

/**
 * The product release gate for the optional npm coding runtimes. A product release installs the
 * runtime packages its manifest pins, not the OpenCode the checkout approves, so a release cut
 * after an OpenCode upgrade but before the new runtime packages are published and selected would
 * ship the previous engine to every npm installation without a word. The manifest must pin each
 * compiled target whose first publication is no longer pending. Every pin must select a reviewed,
 * compiled version that carries the currently approved OpenCode, built against
 * exactly the companion pins this build compiles in (`currentCompiledPins`, package name to
 * `compiledPinIdentity`): a package that carries the same OpenCode but an older helper, supervisor
 * or step Node.js would fail the installed build's own companion verification. Returns the
 * failures.
 */
export function selectedCodingRuntimeFailures(
  rootManifest,
  document,
  currentOpenCodeVersion,
  currentCompiledPins,
) {
  const pins = new Map(
    Object.entries(rootManifest?.optionalDependencies ?? {}).filter(([name]) =>
      isPlatformRuntimePackage(name),
    ),
  );
  if (pins.size === 0) return ["no optional npm coding-runtime package is pinned"];

  const failures = [];
  for (const name of missingPlatformRuntimePackageNames(pins, currentCompiledPins?.keys())) {
    failures.push(`${name} is required by this build but missing from optionalDependencies`);
  }
  for (const [name, version] of pins) {
    const failure = selectedPinFailure(name, version, document, {
      currentOpenCodeVersion,
      currentCompiledPins,
    });
    if (failure !== undefined) failures.push(failure);
  }
  return failures;
}

function selectedPinFailure(name, version, document, current) {
  let entry;
  try {
    entry = reviewedRelease(document, version).find((candidate) => candidate.name === name);
  } catch (error) {
    return `${name}@${version}: ${error instanceof Error ? error.message : "unreadable"}`;
  }
  if (entry === undefined) return `${name}@${version} is not a reviewed runtime package`;
  if (entry.provenance !== "compiled") {
    // A signed package's approval is qualified against an earlier pin, and its helper and
    // supervisor are that pin's; a release that pins it could fail its own compiled pins even
    // where the OpenCode version matches (#4698 review).
    return (
      `${name}@${version} is a signed runtime package: a release pins only a package that ` +
      "carries its build's own compiled OpenCode (docs/coding-runtime/opencode-upgrade.md)"
    );
  }
  if (entry.opencodeVersion !== current.currentOpenCodeVersion) {
    return (
      `${name}@${version} carries OpenCode ${entry.opencodeVersion}, but this release approves ` +
      `${current.currentOpenCodeVersion}: publish the runtime packages built from the current pin ` +
      "and select them first (docs/release/release-publish-workflow.md)"
    );
  }
  const companions = compiledPinFailure(entry, current.currentCompiledPins?.get(name));
  return companions === undefined ? undefined : `${name}@${version} ${companions}`;
}

function compiledPinFailure(entry, current) {
  if (current === undefined) return "has no compiled pins in this build";
  if (entry.compiledPinSha256 === undefined) {
    return (
      "records no compiledPinSha256: a release pins only a package whose reviewed entry names the " +
      "companion pins it was built against (docs/release/release-publish-workflow.md)"
    );
  }
  return entry.compiledPinSha256 === current
    ? undefined
    : "was built against other companion pins (helper, supervisor, step Node.js, OpenCode payload " +
        "or ripgrep) than this build compiles in: publish runtime packages built from this checkout";
}
