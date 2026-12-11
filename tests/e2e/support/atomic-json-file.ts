import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Replaces a fixture state file in one rename, so a reader in the other process (the e2e server
 * or the spec) never parses a half-written file.
 */
export function writeJsonFileAtomically(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.next`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
