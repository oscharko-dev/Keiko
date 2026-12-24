import pins from "./pins.json" with { type: "json" };

// These helpers perform observations or choose the actual installed subjects.
// Review a helper's behavior before changing its binding.
const SOURCES = proofPinMap("sources");

export function proofPinMap(group) {
  const entries = pins[group];
  const result = new Map(entries);
  if (result.size !== entries.length) throw new Error("duplicate proof pin in " + group);
  return result;
}

export function requireProofSource(path, file) {
  const pin = SOURCES.get(path);
  if (!pin) throw new Error("unreviewed installed proof dependency " + path);
  return file(path, pin);
}
