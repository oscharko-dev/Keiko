import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

/**
 * A fixture mode with one writer, the spec, in its own file, so a mode change and the e2e server's
 * counter updates never replace each other's read-modify-write.
 */
export interface FixtureModeFile<Mode extends string> {
  readonly path: (stateDir: string) => string;
  readonly read: (stateDir: string) => Mode;
  readonly write: (stateDir: string, mode: Mode) => void;
}
export function fixtureModeFile<Mode extends string>(fileName: string): FixtureModeFile<Mode> {
  const path = (stateDir: string): string => join(stateDir, fileName);
  return {
    path,
    read: (stateDir): Mode =>
      (JSON.parse(readFileSync(path(stateDir), "utf8")) as { mode: Mode }).mode,
    write: (stateDir, mode): void => {
      writeJsonFileAtomically(path(stateDir), { mode });
    },
  };
}
