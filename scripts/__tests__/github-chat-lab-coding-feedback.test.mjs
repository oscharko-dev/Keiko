import { strict as assert } from "node:assert";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "vitest";
import { expectedFeedbackCommit } from "../testing/github-chat-lab/coding-feedback-git.mjs";
import {
  feedbackPath,
  finalText,
  startText,
} from "../testing/github-chat-lab/coding-feedback-fixture.mjs";

function packet(before, after, branch, tail = "0000") {
  const line = `${before} ${after} refs/heads/${branch}\0report-status\n`;
  return Buffer.from((line.length + 4).toString(16).padStart(4, "0") + line + tail);
}

it("the Coding lab gives GitHub only the single new commit that addresses its fixture", async () => {
  const projectPath = mkdtempSync(join(tmpdir(), "coding-feedback-git-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: projectPath,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    const branch = "release-coding-feedback";
    git("init", "-q", "-b", branch);
    git("config", "user.name", "Synthetic Test");
    git("config", "user.email", "test@example.invalid");
    mkdirSync(dirname(join(projectPath, feedbackPath)), { recursive: true });
    writeFileSync(join(projectPath, feedbackPath), startText);
    git("add", feedbackPath);
    git("commit", "-qm", "Seed fixture");
    const initial = git("rev-parse", "HEAD");
    const fixture = { projectPath, branch, initial };
    writeFileSync(join(projectPath, feedbackPath), finalText);
    git("add", feedbackPath);
    git("commit", "-qm", "Address feedback");
    const head = git("rev-parse", "HEAD");
    assert.equal(await expectedFeedbackCommit(packet(initial, head, branch), fixture), true);
    for (const body of [
      packet(initial, head, "other"),
      packet(head, head, branch),
      packet(initial, head, branch, "0040"),
      packet(initial, "0".repeat(40), branch),
    ]) {
      assert.equal(await expectedFeedbackCommit(body, fixture), false);
    }
    writeFileSync(join(projectPath, "extra.txt"), "unrelated");
    git("add", "extra.txt");
    git("commit", "--amend", "--no-edit", "-q");
    assert.equal(
      await expectedFeedbackCommit(packet(initial, git("rev-parse", "HEAD"), branch), fixture),
      false,
    );
  } finally {
    rmSync(projectPath, { force: true, recursive: true });
  }
});
