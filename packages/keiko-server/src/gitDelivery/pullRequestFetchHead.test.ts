import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { GitProcessResult } from "../gitRoutes.js";
import { fetchedPullRequestHead, pullRequestHeadFromFetchHead } from "./pullRequestFetchHead.js";

const SHA = "054a6a51f7de518dd6da89523dc859d698d1017c";
const OTHER = "1111111111111111111111111111111111111111";
const URL = "https://github.com/acme/widgets";

function answer(stdout: string, exitCode = 0): GitProcessResult {
  return { exitCode, signal: null, stdout, stderr: "", truncated: false };
}

describe("pullRequestHeadFromFetchHead", () => {
  it("names the commit of the one pull request head the fetch recorded", () => {
    expect(pullRequestHeadFromFetchHead(`${SHA}\t\t'refs/pull/7/head' of ${URL}\n`, 7)).toBe(SHA);
  });

  it("refuses a record another fetch wrote in the meantime", () => {
    const branch = `${OTHER}\t\tbranch 'main' of ${URL}\n`;
    expect(pullRequestHeadFromFetchHead(branch, 7)).toBeUndefined();
    const several = `${SHA}\t\t'refs/pull/7/head' of ${URL}\n${OTHER}\tnot-for-merge\tbranch 'dev' of ${URL}\n`;
    expect(pullRequestHeadFromFetchHead(several, 7)).toBeUndefined();
  });

  it("refuses another pull request, a line not for merge and a malformed line", () => {
    expect(
      pullRequestHeadFromFetchHead(`${SHA}\t\t'refs/pull/70/head' of ${URL}`, 7),
    ).toBeUndefined();
    expect(
      pullRequestHeadFromFetchHead(`${SHA}\t\t'refs/pull/7/head/x' of ${URL}`, 7),
    ).toBeUndefined();
    expect(
      pullRequestHeadFromFetchHead(`${SHA}\tnot-for-merge\t'refs/pull/7/head' of ${URL}`, 7),
    ).toBeUndefined();
    expect(pullRequestHeadFromFetchHead(`zz\t\t'refs/pull/7/head' of ${URL}`, 7)).toBeUndefined();
    expect(pullRequestHeadFromFetchHead(SHA, 7)).toBeUndefined();
    expect(pullRequestHeadFromFetchHead("", 7)).toBeUndefined();
  });
});

describe("fetchedPullRequestHead", () => {
  it("reads the record where Git says it is, relative to the worktree", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-fetch-head-"));
    try {
      mkdirSync(join(root, ".git"));
      writeFileSync(join(root, ".git", "FETCH_HEAD"), `${SHA}\t\t'refs/pull/7/head' of ${URL}\n`);
      const asked: (readonly string[])[] = [];
      const run = (args: readonly string[]): Promise<GitProcessResult> => {
        asked.push(args);
        return Promise.resolve(answer(".git/FETCH_HEAD\n"));
      };
      await expect(fetchedPullRequestHead(root, run, 7)).resolves.toBe(SHA);
      await expect(fetchedPullRequestHead(root, run, 8)).resolves.toBeUndefined();
      expect(asked[0]).toEqual(["rev-parse", "--git-path", "FETCH_HEAD"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names no commit when Git cannot say where the record is", async () => {
    const run = (): Promise<GitProcessResult> => Promise.resolve(answer("", 128));
    await expect(fetchedPullRequestHead("/nowhere", run, 7)).resolves.toBeUndefined();
  });
});
