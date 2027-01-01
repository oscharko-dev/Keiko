import { getPriority } from "node:os";

// Measure at the reference scheduler priority. Never adjust the caller's priority.
export function requireNormalPriority(priority = getPriority) {
  const nice = priority();
  if (nice !== 0) throw new TypeError("performance measurement requires nice 0");
  return nice;
}
