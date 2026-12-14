// The reviewed optional npm coding-runtime releases (docs/release/coding-runtime-npm-packages.json)
// and the product release gate that reads them. Kept apart from the runtime publisher so the
// product publisher can apply the gate without loading the runtime package builder.
import { compareStrings } from "./compare-strings.mjs";

export const CODING_RUNTIME_RELEASES_FILE = "docs/release/coding-runtime-npm-packages.json";
const CODING_RUNTIME_PACKAGE_PREFIX = "@oscharko-dev/keiko-coding-runtime-";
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
export const CODING_RUNTIME_PROVENANCES = Object.freeze(["compiled", "signed"]);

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

function checkedEntry(target, entry, version) {
  const valid =
    typeof entry?.name === "string" &&
    entry.tarball === `${entry.name.slice(1).replace("/", "-")}-${version}.tgz` &&
    hasPinnedBytes(entry) &&
    VERSION.test(entry.opencodeVersion ?? "") &&
    hasProvenance(entry);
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
 * ship the previous engine to every npm installation without a word. Every pinned runtime package
 * must be a reviewed, compiled version that carries the currently approved OpenCode. Returns the
 * failures.
 */
export function selectedCodingRuntimeFailures(rootManifest, document, currentOpenCodeVersion) {
  const failures = [];
  const pins = Object.entries(rootManifest?.optionalDependencies ?? {}).filter(([name]) =>
    name.startsWith(CODING_RUNTIME_PACKAGE_PREFIX),
  );
  if (pins.length === 0) failures.push("no optional npm coding-runtime package is pinned");
  for (const [name, version] of pins) {
    let entry;
    try {
      entry = reviewedRelease(document, version).find((candidate) => candidate.name === name);
    } catch (error) {
      failures.push(`${name}@${version}: ${error instanceof Error ? error.message : "unreadable"}`);
      continue;
    }
    if (entry === undefined) {
      failures.push(`${name}@${version} is not a reviewed runtime package`);
    } else if (entry.provenance !== "compiled") {
      // A signed package's approval is qualified against an earlier pin, and its helper and
      // supervisor are that pin's; a release that pins it could fail its own compiled pins even
      // where the OpenCode version matches (#4698 review).
      failures.push(
        `${name}@${version} is a signed runtime package: a release pins only a package that ` +
          "carries its build's own compiled OpenCode (docs/coding-runtime/opencode-upgrade.md)",
      );
    } else if (entry.opencodeVersion !== currentOpenCodeVersion) {
      failures.push(
        `${name}@${version} carries OpenCode ${entry.opencodeVersion}, but this release approves ` +
          `${currentOpenCodeVersion}: publish the runtime packages built from the current pin and ` +
          "select them first (docs/release/release-publish-workflow.md)",
      );
    }
  }
  return failures;
}
