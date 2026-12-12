import { mkdtempSync, mkdirSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  makeGitHubFetchScratch,
  nativeFetchScratchRoot,
  sweepGitHubFetchScratch,
} from "./nativeFetchScratch.js";

it("reclaims only expired GitHub fetch scratch from this installation", async () => {
  const installation = mkdtempSync(join(tmpdir(), "keiko-fetch-cleanup-"));
  try {
    const root = nativeFetchScratchRoot(join(installation, "keiko.config.json"));
    const expired = await makeGitHubFetchScratch(root);
    const current = await makeGitHubFetchScratch(root);
    mkdirSync(join(root, "keep-unrelated"));
    const old = new Date("2026-01-01T00:00:00Z");
    const now = new Date("2026-01-02T00:01:00Z");
    utimesSync(expired, old, old);
    utimesSync(current, now, now);
    utimesSync(join(root, "keep-unrelated"), old, old);
    expect(sweepGitHubFetchScratch(root, now.valueOf())).toBe(1);
    expect(readdirSync(root).sort()).toEqual(
      [current.slice(root.length + 1), "keep-unrelated"].sort(),
    );
  } finally {
    rmSync(installation, { recursive: true, force: true });
  }
});
