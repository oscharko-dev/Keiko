import { validateGitRepositoryStatusResponse } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { expect, it } from "vitest";
import { gitStatus } from "./git-status.js";

it("identifies the checkout that enables commit, pull request and merge controls", () => {
  const status = gitStatus("/project", "main");
  expect(status.commitDraftOwner).toBeDefined();
  expect(validateGitRepositoryStatusResponse(status)).toEqual({ ok: true });
});

it("reports detached checkouts and counts a file edited again after staging", () => {
  const status = gitStatus("/project", undefined, [
    {
      path: "src/app.ts",
      indexStatus: "M",
      worktreeStatus: "M",
      staged: true,
      unstaged: true,
      conflicted: false,
      untracked: false,
    },
  ]);
  expect(status).toMatchObject({ detached: true, clean: false, stagedCount: 1, unstagedCount: 1 });
  expect(validateGitRepositoryStatusResponse(status)).toEqual({ ok: true });
});
