// Reads and writes the blob report of one Vitest coverage shard (docs/qa/local-ci.md). Vitest stores
// it in the format of the `flatted` package: one array in which every object, array and string is an
// entry of its own and is referred to by its index. Node built-ins only.

/** The coverage map's place in the report: version, files, errors, coverage, duration, modules. */
export const COVERAGE = 3;
const FILES = 1;

/** The value a flatted text stands for. */
export function parseFlat(text) {
  const entries = JSON.parse(text);
  const built = new Map();
  const open = [];
  const valueAt = (reference) => {
    // Numbers, booleans and null stand for themselves; everything else is named by its index.
    if (typeof reference !== "string") return reference;
    const entry = entries[Number(reference)];
    if (entry === null || typeof entry !== "object") return entry;
    if (!built.has(entry)) {
      built.set(entry, Array.isArray(entry) ? [] : {});
      open.push(entry);
    }
    return built.get(entry);
  };
  const root = valueAt("0");
  for (let entry = open.pop(); entry !== undefined; entry = open.pop()) {
    const target = built.get(entry);
    // Keys are defined, not assigned: one named `__proto__` must stay a key.
    for (const [key, reference] of Object.entries(entry)) {
      const value = valueAt(reference);
      Object.defineProperty(target, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return root;
}

function isEntry(value) {
  return typeof value === "string" || (typeof value === "object" && value !== null);
}

/** The flatted text of `root`, byte for byte as Vitest writes it. */
export function stringifyFlat(root) {
  const indexes = new Map([[root, 0]]);
  const entries = [root];
  const reference = (value) => {
    if (!isEntry(value)) return JSON.stringify(value);
    if (!indexes.has(value)) indexes.set(value, entries.push(value) - 1);
    return `"${String(indexes.get(value))}"`;
  };
  const texts = [];
  // `entries` grows while it is walked: an entry is written after everything known before it.
  for (const entry of entries) {
    if (typeof entry === "string") texts.push(JSON.stringify(entry));
    else if (Array.isArray(entry)) texts.push(`[${entry.map(reference).join(",")}]`);
    else {
      const pairs = Object.entries(entry).filter(([, value]) => value !== undefined);
      const fields = pairs.map(([key, value]) => `${JSON.stringify(key)}:${reference(value)}`);
      texts.push(`{${fields.join(",")}}`);
    }
  }
  return `[${texts.join(",")}]`;
}

function outcomeOf(task) {
  // A test that never ran carries no result: skipped, todo, or left out by a filter.
  const state = task.result?.state ?? "skip";
  return state === "skip" || state === "todo" ? "skipped" : state;
}

/** Every test of a report as `file > suite > test`, with its outcome. Equal names are counted. */
export function testOutcomes(report, workspace) {
  const outcomes = new Map();
  const visit = (task, path) => {
    const name = `${path} > ${task.name}`;
    if (task.type === "suite") for (const inner of task.tasks) visit(inner, name);
    else {
      let own = name;
      let count = 1;
      while (outcomes.has(own)) {
        count += 1;
        own = `${name} (${String(count)})`;
      }
      outcomes.set(own, outcomeOf(task));
    }
  };
  for (const file of report[FILES]) {
    const path = file.filepath.replace(`${workspace}/`, "");
    for (const task of file.tasks) visit(task, path);
  }
  return outcomes;
}
