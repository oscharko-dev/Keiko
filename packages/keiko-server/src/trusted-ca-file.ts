import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Certificate authorities as one PEM file for a tool that takes them by path. The file is named by
 * the SHA-256 of its content, so concurrent callers write the same bytes to the same name; it is
 * written atomically with owner-only access and reused when present. Throws when it cannot be
 * written: the caller knows what that means for its tool.
 */
export function writeTrustedCaFile(
  stateDir: string,
  folder: string,
  certificates: readonly string[],
): string {
  const pem = certificates.join("\n");
  const digest = createHash("sha256").update(pem).digest("hex");
  const directory = join(stateDir, folder);
  const target = join(directory, `ca-${digest}.pem`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (statSync(target, { throwIfNoEntry: false })?.isFile() === true) return target;
  const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, `${pem}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return target;
}
