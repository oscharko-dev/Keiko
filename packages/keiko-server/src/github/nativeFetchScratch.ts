import { lstatSync, readdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { dirname, join } from "node:path";

const MAX_SCRATCH_AGE_MS = 24 * 60 * 60 * 1000;
const SCRATCH_PREFIX = "fetch-";

export function nativeFetchScratchRoot(configPath: string): string {
  return join(dirname(configPath), "github-native-fetch");
}

/** An earlier process cannot own a fetch for a full day. Sweep only this installation's scratch. */
export function sweepGitHubFetchScratch(root: string, now: number): number {
  const metadata = lstatSync(root, { throwIfNoEntry: false });
  if (metadata === undefined) return 0;
  if (!metadata.isDirectory()) throw new Error("GitHub fetch scratch unavailable");
  let removed = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^fetch-[a-zA-Z0-9]{6}$/u.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const current = lstatSync(directory, { throwIfNoEntry: false });
    if (current?.isDirectory() !== true || now - current.mtimeMs < MAX_SCRATCH_AGE_MS) continue;
    rmSync(directory, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

export async function makeGitHubFetchScratch(root: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error("GitHub fetch scratch unavailable");
  return await mkdtemp(join(root, SCRATCH_PREFIX));
}
