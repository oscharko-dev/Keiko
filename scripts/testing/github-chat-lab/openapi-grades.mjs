import { createHash } from "node:crypto";

// Deterministic grading of every inventory operation on every deployment. Pure functions: the
// caller supplies the manifest, the rule table and the registered Keiko routes.
export const GRADES = ["executable", "deferred", "unavailable", "not-planned"];
const SEPARATOR = "|";
const ABSENT = "absent-from-description";

function fail(code) {
  throw new TypeError(`GitHub API accounting failed (${code})`);
}

function require(condition, code) {
  if (!condition) fail(code);
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function sortedKeys(values) {
  return [...values].sort((left, right) => (left < right ? -1 : Number(left > right)));
}

function pathOf(identity) {
  return identity.slice(identity.indexOf(" ") + 1);
}

function pathRuleMatches(rule, identity, family) {
  if (!rule.families.includes(family)) return false;
  const path = pathOf(identity);
  return (
    (rule.identities ?? []).includes(identity) ||
    (rule.prefixes ?? []).some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) ||
    (rule.segments ?? []).some((segment) => path.split("/").includes(segment))
  );
}

function checkRule(rule, code) {
  require(GRADES.includes(rule.grade) && rule.grade !== "executable", code);
  require(typeof rule.reason === "string" && rule.reason.trim() !== "", code);
}

const SELECTORS = ["identities", "prefixes", "segments"];

function nonEmptyStrings(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item !== "")
  );
}

// A path rule needs an id, known families and at least one selector; supplied selectors must be
// well-formed, so a typo can never turn a rule into one that silently never applies.
function checkPathRule(rule, knownFamilies) {
  checkRule(rule, "path-rule");
  require(typeof rule.id === "string" && /^[a-z-]+$/.test(rule.id), "path-rule");
  require(nonEmptyStrings(rule.families), "path-rule-families");
  require(rule.families.every((family) => knownFamilies.has(family)), "path-rule-families");
  const supplied = SELECTORS.filter((name) => rule[name] !== undefined);
  require(supplied.length > 0, "path-rule-selector");
  require(supplied.every((name) => nonEmptyStrings(rule[name])), "path-rule-selector");
}

export function validateRules(rules, manifest) {
  require(rules.schemaVersion === 1, "rules-schema");
  const families = new Set();
  for (const source of Object.values(manifest.operations))
    for (const family of Object.values(source)) families.add(family);
  for (const family of families) {
    require(Object.hasOwn(rules.families, family), "family-without-rule");
    checkRule(rules.families[family], "family-rule");
  }
  require(Object.keys(rules.families).every((family) => families.has(family)), "unused-family");
  for (const rule of rules.pathRules) checkPathRule(rule, families);
}

function ruleFor(rules, identity, family) {
  const path = rules.pathRules.find((rule) => pathRuleMatches(rule, identity, family));
  if (path !== undefined) return { grade: path.grade, key: `path:${path.id}`, text: path.reason };
  const entry = rules.families[family];
  return { grade: entry.grade, key: `family:${family}`, text: entry.reason };
}

// routes: Map<identity, string[]> of the registered Keiko operation names behind the route.
export function gradeOperation({ rules, routes }, identity, family) {
  if (family === undefined)
    return {
      grade: "unavailable",
      key: ABSENT,
      text: "The deployment's official description does not contain this operation.",
    };
  const names = routes.get(identity);
  if (names !== undefined)
    return {
      grade: "executable",
      key: `keiko:${names.join("+")}`,
      text: `Registered Keiko operation ${names.join(", ")}.`,
    };
  return ruleFor(rules, identity, family);
}

export function buildLedger({ manifest, rules, routes }) {
  validateRules(rules, manifest);
  const ids = manifest.sources.map(({ id }) => id);
  const reasons = new Map();
  const operations = {};
  const counts = Object.fromEntries(
    ids.map((id) => [id, Object.fromEntries(GRADES.map((grade) => [grade, 0]))]),
  );
  for (const [identity, variants] of Object.entries(manifest.operations)) {
    operations[identity] = Object.fromEntries(
      ids.map((id) => {
        const { grade, key, text } = gradeOperation({ rules, routes }, identity, variants[id]);
        reasons.set(key, text);
        counts[id][grade] += 1;
        return [id, `${grade}${SEPARATOR}${key}`];
      }),
    );
  }
  return {
    schemaVersion: 1,
    inventorySha256: manifest.inventorySha256,
    rulesSha256: sha256(JSON.stringify(rules)),
    grades: GRADES,
    counts,
    reasons: Object.fromEntries(sortedKeys(reasons.keys()).map((key) => [key, reasons.get(key)])),
    operations,
  };
}

function checkEntry(ledger, entry, executable) {
  require(typeof entry === "string" && entry.includes(SEPARATOR), "missing-grade");
  const [grade, key] = entry.split(SEPARATOR);
  require(GRADES.includes(grade), "unknown-grade");
  const reason = ledger.reasons[key];
  require(typeof reason === "string" && reason.trim() !== "", "missing-reason");
  if (executable !== undefined) require((grade === "executable") === executable, "route-grade");
  return grade;
}

// Structural, fail-closed check of a recorded ledger against the manifest and registered routes.
function checkLedgerStructure({ ledger, manifest, routes }) {
  require(ledger.inventorySha256 === manifest.inventorySha256, "ledger-inventory");
  require(JSON.stringify(ledger.grades) === JSON.stringify(GRADES), "ledger-grade-set");
  const keys = Object.keys(ledger.operations);
  require(keys.length === manifest.operationCount &&
    keys.every((key) => key in manifest.operations), "ledger-operations");
  for (const [identity, variants] of Object.entries(manifest.operations)) {
    for (const { id } of manifest.sources) {
      const executable = Object.hasOwn(variants, id) && routes.has(identity);
      checkEntry(ledger, ledger.operations[identity]?.[id], executable);
    }
  }
  for (const identity of routes.keys())
    require(identity in manifest.operations, "route-without-operation");
}

export function checkLedger({ ledger, manifest, rules, routes }) {
  checkLedgerStructure({ ledger, manifest, routes });
  require(JSON.stringify(ledger) ===
    JSON.stringify(buildLedger({ manifest, rules, routes })), "ledger-drift");
}

const BEGIN = "<!-- accounting:begin -->";
const END = "<!-- accounting:end -->";

export function accountingSection(ledger) {
  const rows = Object.entries(ledger.counts).map(
    ([id, count]) =>
      `| ${id} | ${GRADES.map((grade) => String(count[grade])).join(" | ")} | ${String(
        GRADES.reduce((sum, grade) => sum + count[grade], 0),
      )} |`,
  );
  return [
    BEGIN,
    `| Deployment | ${GRADES.join(" | ")} | total |`,
    `| --- | ${[...GRADES, "total"].map(() => "---:").join(" | ")} |`,
    ...rows,
    END,
  ].join("\n");
}

export function replaceAccounting(readme, ledger) {
  const start = readme.indexOf(BEGIN);
  const stop = readme.indexOf(END);
  require(start !== -1 && stop > start, "readme-markers");
  return readme.slice(0, start) + accountingSection(ledger) + readme.slice(stop + END.length);
}
