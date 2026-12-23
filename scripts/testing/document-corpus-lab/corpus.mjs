// Document corpus lab (#4836): loads and validates the pinned corpus list before anything runs.
//
// The list holds only addresses, digests, sizes, terms and the expected outcome of each real public
// document; no document is ever committed. A list that breaks a rule stops the lab with exit code 2
// before a byte is downloaded or a job is started.
import { URL } from "node:url";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { isClosedCause } from "./outcome.mjs";

const CORPUS_SCHEMA_VERSION = 1;
export const MIN_ENTRIES = 40;
export const MAX_ENTRIES = 80;
export const PER_FILE_CEILING_BYTES = 256 * 1024 * 1024;
export const TOTAL_CEILING_BYTES = 2 * 1024 * 1024 * 1024;

// The properties issue #4836 names. Every one of them must be covered by at least one entry or declared uncovered with its reason.
export const REQUIRED_PROPERTIES = Object.freeze([
  "multilingual-cyrillic",
  "mixed-scripts",
  "repeated-headings",
  "rotated-pages",
  "identity-h-without-tounicode",
  "image-only-pages",
  "acroform",
  "xfa",
  "encrypted-user-password",
  "encrypted-owner-password-only",
  "linearized",
  "object-streams",
  "broken-xref",
  "large-docx",
  "large-xlsx",
  "large-pptx",
]);

// Further properties an entry may carry next to the required ones.
export const OPTIONAL_PROPERTIES = Object.freeze([
  "plain-text-pdf",
  "large-pdf",
  "right-to-left-script",
  "cjk-script",
  "indic-script",
]);

const EXTENSIONS = Object.freeze(["pdf", "docx", "xlsx", "pptx"]);

// `undecided` marks a document whose right outcome is really open: it is reported, never green.
const EXPECTED_OUTCOMES = Object.freeze(["indexed", "skipped-unsupported", "failed", "undecided"]);
/** Outcomes an entry may fix; any other observed outcome is a finding even for an undecided entry. */
export const DECIDABLE_OUTCOMES = Object.freeze(new Set(EXPECTED_OUTCOMES.slice(0, 3)));

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,63}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const KNOWN_PROPERTIES = new Set([...REQUIRED_PROPERTIES, ...OPTIONAL_PROPERTIES]);
const TEXT_FIELDS = ["licence", "rationale", "verifiedBy"];

export class CorpusError extends Error {
  constructor(problems) {
    super(`corpus list is invalid: ${problems.join("; ")}`);
    this.name = "CorpusError";
    this.problems = problems;
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function httpsUrl(value) {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
    return url;
  } catch {
    return undefined;
  }
}

// A malformed percent-escape names no file: the entry is refused as a list problem, not a crash.
function decodedName(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** The file extension the address names, lower case; undefined when it names none we index. */
export function extensionOf(address) {
  const url = httpsUrl(address);
  if (url === undefined) return undefined;
  const name = decodedName(url.pathname.split("/").pop() ?? "");
  if (name === undefined) return undefined;
  const dot = name.lastIndexOf(".");
  const extension = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  return EXTENSIONS.includes(extension) ? extension : undefined;
}

/** The name a document gets in a job's folder: its id and the extension of its address. */
export function fileNameFor(entry) {
  return `${entry.id}.${extensionOf(entry.url)}`;
}

function checkExpected(expected, where, problems) {
  if (!isPlainObject(expected) || !EXPECTED_OUTCOMES.includes(expected.outcome)) {
    problems.push(`${where}: expected.outcome must be one of ${EXPECTED_OUTCOMES.join(", ")}`);
    return;
  }
  const hasCause = expected.cause !== undefined;
  // The cause must be one the product can report, so a typo refuses the list instead of standing
  // as a permanent finding.
  if (expected.outcome === "failed" && !(hasCause && isClosedCause(expected.cause))) {
    problems.push(`${where}: a failed expectation needs a closed cause code`);
  }
  if (expected.outcome !== "failed" && hasCause) {
    problems.push(`${where}: only a failed expectation carries a cause`);
  }
}

function checkProperties(entry, where, problems) {
  const properties = entry.properties;
  if (!Array.isArray(properties) || properties.length === 0) {
    problems.push(`${where}: properties must be a non-empty list`);
    return;
  }
  for (const property of properties) {
    if (!KNOWN_PROPERTIES.has(property)) problems.push(`${where}: unknown property ${property}`);
  }
  if (new Set(properties).size !== properties.length) {
    problems.push(`${where}: a property is listed twice`);
  }
}

function checkSize(entry, where, problems) {
  const size = entry.sizeBytes;
  if (!Number.isSafeInteger(size) || size <= 0 || size > PER_FILE_CEILING_BYTES) {
    problems.push(`${where}: sizeBytes must be a whole number from 1 to ${PER_FILE_CEILING_BYTES}`);
  }
}

function checkText(entry, where, problems) {
  for (const field of TEXT_FIELDS) {
    if (typeof entry[field] !== "string" || entry[field].trim() === "") {
      problems.push(`${where}: ${field} must be a non-empty text`);
    }
  }
}

function checkAddresses(entry, where, problems) {
  if (httpsUrl(entry.url) === undefined) problems.push(`${where}: url must be an https address`);
  else if (extensionOf(entry.url) === undefined) {
    problems.push(`${where}: url must name a ${EXTENSIONS.join("/")} file`);
  }
  if (httpsUrl(entry.termsUrl) === undefined) {
    problems.push(`${where}: termsUrl must be an https address`);
  }
}

function checkEntry(entry, index, problems) {
  const where = `entry ${String(index)}`;
  if (!isPlainObject(entry)) {
    problems.push(`${where}: must be an object`);
    return;
  }
  if (typeof entry.id !== "string" || !ID_PATTERN.test(entry.id)) {
    problems.push(`${where}: id must match ${ID_PATTERN.source}`);
  }
  if (typeof entry.sha256 !== "string" || !SHA256_PATTERN.test(entry.sha256)) {
    problems.push(`${where}: sha256 must be 64 lower-case hex digits`);
  }
  checkAddresses(entry, where, problems);
  checkSize(entry, where, problems);
  checkText(entry, where, problems);
  checkProperties(entry, where, problems);
  checkExpected(entry.expected, where, problems);
}

function checkUnique(documents, field, problems) {
  const seen = new Set();
  for (const entry of documents) {
    const value = entry?.[field];
    if (typeof value !== "string") continue;
    if (seen.has(value)) problems.push(`duplicate ${field} ${value}`);
    seen.add(value);
  }
}

/**
 * A required property no source with clear terms of its own could cover is declared in
 * `uncoveredProperties` with its reason, so the gap stays visible in every result instead of
 * being filled with a file whose terms are not clear.
 */
function checkUncovered(uncovered, covered, problems) {
  if (!Array.isArray(uncovered)) {
    problems.push("uncoveredProperties must be a list");
    return new Set();
  }
  const declared = new Set();
  uncovered.forEach((item, index) => {
    const where = `uncoveredProperties ${String(index)}`;
    if (!REQUIRED_PROPERTIES.includes(item?.property)) {
      problems.push(`${where}: names no required property`);
      return;
    }
    if (typeof item.reason !== "string" || item.reason.trim() === "") {
      problems.push(`${where}: needs a reason`);
    }
    if (declared.has(item.property)) {
      problems.push(`${where}: ${item.property} is declared twice`);
    }
    if (covered.has(item.property)) {
      problems.push(`${where}: an entry covers ${item.property}, so it is not uncovered`);
    }
    declared.add(item.property);
  });
  return declared;
}

function checkCoverage(raw, problems) {
  const covered = new Set(raw.documents.flatMap((entry) => entry?.properties ?? []));
  const declared = checkUncovered(raw.uncoveredProperties ?? [], covered, problems);
  for (const property of REQUIRED_PROPERTIES) {
    if (!covered.has(property) && !declared.has(property)) {
      problems.push(`no entry covers the property ${property}`);
    }
  }
}

function checkTotals(documents, problems) {
  const count = documents.length;
  if (count < MIN_ENTRIES || count > MAX_ENTRIES) {
    problems.push(
      `the list holds ${String(count)} entries; ${String(MIN_ENTRIES)} to ${String(MAX_ENTRIES)} are allowed`,
    );
  }
  const total = documents.reduce(
    (sum, entry) => sum + (Number.isSafeInteger(entry?.sizeBytes) ? entry.sizeBytes : 0),
    0,
  );
  if (total > TOTAL_CEILING_BYTES) {
    problems.push(
      `the declared sizes add up to ${String(total)} bytes, over ${String(TOTAL_CEILING_BYTES)}`,
    );
  }
}

/** Every rule the list breaks, as body-free problem lines; an empty list means it is valid. */
export function validateCorpus(raw) {
  if (!isPlainObject(raw) || raw.schemaVersion !== CORPUS_SCHEMA_VERSION) {
    return [`schemaVersion must be ${String(CORPUS_SCHEMA_VERSION)}`];
  }
  if (!Array.isArray(raw.documents)) return ["documents must be a list"];
  const problems = [];
  raw.documents.forEach((entry, index) => {
    checkEntry(entry, index, problems);
  });
  checkUnique(raw.documents, "id", problems);
  checkUnique(raw.documents, "sha256", problems);
  checkUnique(raw.documents, "url", problems);
  checkCoverage(raw, problems);
  checkTotals(raw.documents, problems);
  return problems;
}

/** Parses and validates the list text; throws CorpusError when it breaks a rule. */
export function parseCorpus(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CorpusError(["the list is not valid JSON"]);
  }
  const problems = validateCorpus(raw);
  if (problems.length > 0) throw new CorpusError(problems);
  return {
    schemaVersion: raw.schemaVersion,
    documents: raw.documents,
    uncoveredProperties: raw.uncoveredProperties ?? [],
    // Line endings are normalized so a Windows checkout and a Linux one name the same list.
    digest: createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex"),
  };
}

export function loadCorpus(path) {
  return parseCorpus(readFileSync(path, "utf8"));
}
