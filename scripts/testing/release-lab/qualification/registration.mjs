import { join } from "node:path";
import { registerProblems, REGISTER_PATH } from "../../../check-instrument-register.mjs";
import { readJson, repo } from "./installed.mjs";

export function registrationProblems() {
  const parent = readJson(join(repo, REGISTER_PATH));
  const additions = readJson(join(repo, "docs/qa/instruments/release-lab/entries.json"));
  const combined = { ...parent, instruments: [...parent.instruments, ...additions.instruments] };
  return [...registerProblems(additions, repo), ...registerProblems(combined, repo)];
}
