import { isDeepStrictEqual } from "node:util";

// Each control alters one observation on the live record. e.g. a surviving child
// leaves the real terminal state intact. The same comparator judges both readings.
function infect(observed, good, bad) {
  if (!Array.isArray(good)) return bad;
  const fault = [...observed];
  const index = good.findIndex((value, i) => value !== bad[i]);
  if (index < 0) throw new Error("unchanged fault");
  fault[index] = bad[index];
  return fault;
}

function exact(good, bad) {
  return {
    good,
    accept: (value) => isDeepStrictEqual(value, good),
    fault: (value) => infect(value, good, bad),
  };
}
const yes = exact(true, false);

export const cases = {
  installed: yes,
  mode: exact(["default", "default", "default"], ["wrong", "default", "default"]),
  notice: yes,
  restart: yes,
  legacy: yes,
  policy: yes,
  policyMode: yes,
  scriptStarter: yes,
  guidance: yes,
  search: yes,
  read: yes,
  edit: yes,
  create: yes,
  terminal: exact([true, true], [true, false]),
  failingTest: yes,
  repair: yes,
  passingTest: yes,
  undo: exact([true, true], [true, false]),
  packagePrompt: exact(0, 1),
  restore: exact([true, true], [false, true]),
  stop: exact(["cancelled", 0], ["cancelled", 1]),
  second: yes,
  trust: exact([1, 0, 1], [1, 1, 1]),
  browser: exact([true, "unconfined-run", true], [true, "paired", true]),
  children: yes,
  permissions: yes,
  macApprovalParity: yes,
};

export function proof(key, value) {
  return Object.hasOwn(cases, key) && cases[key].accept(value);
}

function checksFor(mode, windows, upgrade) {
  const expected = { ...cases };
  if (!upgrade) delete expected.legacy;
  if (!mode) return expected;
  if (mode.id !== "supervised-coding") expected.trust = exact([0, 0, 0], [1, 0, 0]);
  expected.mode = exact([mode.id, mode.id, mode.id], [mode.id, "wrong-mode", mode.id]);
  if (windows) return expected;
  const local = new Set([
    "browser",
    "policy",
    "legacy",
    "trust",
    "guidance",
    "notice",
    "restart",
    "scriptStarter",
    "search",
    "policyMode",
  ]);
  return Object.fromEntries(Object.entries(expected).filter(([name]) => !local.has(name)));
}
export function receipt({ mode, windows = true, upgrade = true } = {}) {
  const expected = checksFor(mode, windows, upgrade);
  const results = Object.fromEntries(
    Object.keys(expected).map((key) => [key, { actual: "not run", fault: "not run" }]),
  );
  function check(key, value) {
    if (!Object.hasOwn(results, key)) throw new Error("unregistered check");
    const row = results[key];
    if (row.actual !== "not run" || !expected[key].accept(value)) {
      row.actual = "failed";
      throw new Error(key);
    }
    row.actual = "passed";
    row.observed = value;
    const detected = !expected[key].accept(expected[key].fault(value));
    row.fault = detected ? "passed" : "failed";
    if (!detected) throw new Error(key);
  }
  function complete() {
    return Object.values(results).every((row) => row.actual === "passed" && row.fault === "passed");
  }
  async function measure(key, action) {
    try {
      return await action();
    } catch (error) {
      const row = results[key];
      if (row.actual === "not run") row.actual = "failed";
      throw error;
    }
  }
  return { results, check, measure, complete };
}
