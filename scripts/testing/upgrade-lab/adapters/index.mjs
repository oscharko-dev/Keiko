// Upgrade lab (#4956): picks the adapter of a product version. Every adapter names the half-open
// range it covers; a version outside all of them is a bench failure, never a guess.
import { BenchError } from "../session/bench-error.mjs";
import { EXACT_VERSION } from "../session/version.mjs";
import paired from "./v1.5-paired.mjs";
import unpaired from "./v1.5-unpaired.mjs";
import connection from "./v1.6.mjs";
import current from "./v1.7.mjs";

export const ADAPTERS = Object.freeze([unpaired, paired, connection, current]);

/** `[major, minor, patch, prerelease]`; a prerelease sorts before its release. */
export function parseVersion(value) {
  const match = EXACT_VERSION.exec(typeof value === "string" ? value : "");
  if (match === null) throw new BenchError("unknown-version-range", "not an exact product version");
  // BigInt: SemVer sets no upper bound, and a Number rounds two large parts to one.
  return [BigInt(match[1]), BigInt(match[2]), BigInt(match[3]), match[4]];
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  if (a[3] === b[3]) return 0;
  if (a[3] === undefined) return 1;
  if (b[3] === undefined) return -1;
  return comparePrerelease(a[3].split("."), b[3].split("."));
}

const NUMERIC = /^\d+$/u;
const sign = (value) => (value > 0 ? 1 : value < 0 ? -1 : 0);

/** SemVer 11.4: numeric identifiers by value and below text ones, text ones by code unit. */
function compareIdentifier(left, right) {
  const leftNumeric = NUMERIC.test(left);
  const rightNumeric = NUMERIC.test(right);
  if (leftNumeric && rightNumeric) return sign(BigInt(left) - BigInt(right));
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** SemVer 11.4: identifier by identifier; with an equal start the longer list is the later. */
function comparePrerelease(left, right) {
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const order = compareIdentifier(left[index], right[index]);
    if (order !== 0) return order;
  }
  return sign(left.length - right.length);
}

/**
 * `from` <= version < `below`. A prerelease of `below` itself (2.0.0-rc.1 for a range below 2.0.0)
 * already belongs to the next line and is outside the range: no adapter guesses at it.
 */
export function inRange(version, range) {
  const core = parseVersion(version).slice(0, 3).join(".");
  return compareVersions(version, range.from) >= 0 && compareVersions(core, range.below) < 0;
}

export function adapterFor(version, adapters = ADAPTERS) {
  const matches = adapters.filter((adapter) => inRange(version, adapter.range));
  if (matches.length !== 1) {
    throw new BenchError("unknown-version-range", `no adapter covers Keiko ${String(version)}`);
  }
  return matches[0];
}
