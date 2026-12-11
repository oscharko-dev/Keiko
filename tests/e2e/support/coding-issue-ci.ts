import { join } from "node:path";
import { fixtureModeFile } from "./atomic-json-file.js";
import { e2eStateDir } from "./e2e-state-dir.js";

export const CI_PORT = 32588;
export const CI_OPERATIONS = [
  "observe-ci",
  "ci-repair",
  "ci-invalid-pr",
  "ci-invalid-head",
  "ci-force-fresh",
] as const;
export type CiFixtureOperation = (typeof CI_OPERATIONS)[number];
export const CI_MODES = [
  "pending",
  "failed",
  "ready",
  "visibility-unknown",
  "wrong-pr",
  "wrong-head",
] as const;
export type CiFixtureMode = (typeof CI_MODES)[number];
export function ciStateDir(): string {
  return e2eStateDir("coding-issue-ci-3388");
}
export function ciProviderPath(stateDir: string): string {
  return join(stateDir, "ci-provider.json");
}
/** The provider's counters; only the e2e server writes them. */
export interface CiProviderState {
  readonly reads: number;
  readonly rejectedTargets: number;
}
const ciModeFile = fixtureModeFile<CiFixtureMode>("ci-mode.json");
export const readCiMode = ciModeFile.read;
export const writeCiMode = ciModeFile.write;
export const ciModePath = ciModeFile.path;
