import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { gitCommitDraftOwner } from "./gitRoutes.js";

let root: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "keiko-draft-owner-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("gitCommitDraftOwner", () => {
  it("treats a folder without a marker as having no identity, silently", async () => {
    const report = vi.fn();
    await expect(gitCommitDraftOwner(root, report)).resolves.toBeUndefined();
    expect(report).not.toHaveBeenCalled();
  });

  it("reports a marker it could not look at", async () => {
    // A path no platform can look at: the failure is not "no marker".
    const file = join(root, "unreadable\0marker");
    const report = vi.fn();
    await expect(gitCommitDraftOwner(file, report)).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledOnce();
  });
});
