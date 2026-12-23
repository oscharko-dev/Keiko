// Packs the files the coverage jobs upload for their way through Git (docs/qa/local-ci.md). The nine
// blob reports of a run are 900 MB, and most of that is one description of every source file that each
// of them repeats. The pack keeps the descriptions of each package in a file of their own. Jobs that
// loaded the same files write the same bytes there, so Git stores them once, and again only for a
// package that changed. Whoever unpacks compares the digest of the file: the pack decides how the bytes travel,
// never what they are. Node built-ins only.

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { compareStrings } from "../compare-strings.mjs";
import { COVERAGE, parseFlat, stringifyFlat } from "./blob.mjs";

const LEVEL = 12;
const LARGEST_FILE = 512 * 1024 * 1024;
const COUNTERS = ["s", "f", "b"];

function compress(text) {
  const params = {
    [constants.ZSTD_c_compressionLevel]: LEVEL,
    [constants.ZSTD_c_checksumFlag]: 1,
  };
  return zstdCompressSync(text, { params });
}

function decompress(bytes) {
  return zstdDecompressSync(bytes, { maxOutputLength: LARGEST_FILE });
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The package a source file belongs to, as the name of its shared description. */
function groupOf(path) {
  // Only a plain name: it becomes the name of a file.
  return /\/packages\/([\w.-]+)\//u.exec(path)?.[1] ?? "root";
}

/** One source file's entry without its counters, which keep their places. */
function descriptionOf(entry) {
  return JSON.stringify({ ...entry, s: null, f: null, b: null });
}

/** The descriptions of a report's source files, one sorted list per package. */
function describe(report) {
  const groups = new Map();
  for (const [path, entry] of Object.entries(report[COVERAGE])) {
    const group = groupOf(path);
    if (!groups.has(group)) groups.set(group, new Set());
    groups.get(group).add(descriptionOf(entry));
  }
  // Sorted, so that equal descriptions make equal bytes in every job.
  return new Map([...groups].map(([group, texts]) => [group, [...texts].toSorted(compareStrings)]));
}

/** Where each description lies, as `text -> [group, index]`. */
function placesIn(groups) {
  return new Map(
    [...groups].flatMap(([group, texts]) => texts.map((text, index) => [text, [group, index]])),
  );
}

function split(report, places) {
  const counters = Object.entries(report[COVERAGE]).map(([path, entry]) => [
    path,
    ...places.get(descriptionOf(entry)),
    ...COUNTERS.map((key) => Object.values(entry[key])),
  ]);
  return { rest: stringifyFlat(report.with(COVERAGE, null)), counters };
}

function join({ rest, counters }, texts) {
  const report = parseFlat(rest);
  const entries = counters.map(([path, group, index, ...values]) => {
    const entry = JSON.parse(texts.get(group)[index]);
    for (const [place, key] of COUNTERS.entries()) entry[key] = { ...values[place] };
    return [path, entry];
  });
  report[COVERAGE] = Object.fromEntries(entries);
  return Buffer.from(stringifyFlat(report));
}

const isObject = (value) => typeof value === "object" && value !== null;

function reportIn(bytes) {
  try {
    const report = parseFlat(bytes.toString("utf8"));
    return Array.isArray(report) && isObject(report[COVERAGE]) ? report : undefined;
  } catch {
    // Not a blob report, such as an LCOV file: it travels as it is.
    return undefined;
  }
}

/** The packed form of a report, or undefined when it would not come back byte for byte. */
function packReport(bytes) {
  const report = reportIn(bytes);
  const counted = (entry) => isObject(entry) && COUNTERS.every((key) => isObject(entry[key]));
  if (report === undefined || !Object.values(report[COVERAGE]).every(counted)) return undefined;
  const groups = describe(report);
  const parts = split(report, placesIn(groups));
  if (!join(parts, groups).equals(bytes)) return undefined;
  const shared = [...groups].map(([group, texts]) => [group, compress(JSON.stringify(texts))]);
  return {
    kind: "report",
    bytes: compress(JSON.stringify(parts)),
    shared: Object.fromEntries(shared),
  };
}

/** Packs one file into `{ kind, bytes, shared }`; `shared` maps a package to its descriptions. */
export function pack(bytes) {
  return packReport(bytes) ?? { kind: "plain", bytes: compress(bytes), shared: {} };
}

/** The bytes of one packed file. The caller compares their digest with the signed one. */
export function unpack({ kind, bytes, shared }) {
  if (kind !== "report") return decompress(bytes);
  const texts = new Map(
    Object.entries(shared).map(([name, content]) => [name, JSON.parse(decompress(content))]),
  );
  return join(JSON.parse(decompress(bytes)), texts);
}
