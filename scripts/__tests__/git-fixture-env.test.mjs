import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { gitFixtureEnv } from "../../tests/support/git-fixture-env.ts";

it("keeps local fixture commits and lightweight tags independent of the account configuration", () => {
  const cwd = mkdtempSync(join(tmpdir(), "keiko-git-fixture-env-"));
  const accountConfig = join(cwd, "account.gitconfig");
  const account = { ...gitFixtureEnv(), GIT_CONFIG_GLOBAL: accountConfig };
  const run = (env, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  try {
    writeFileSync(accountConfig, "[commit]\n gpgsign = true\n[tag]\n gpgsign = true\n");
    expect(run(account, "config", "--bool", "--get", "tag.gpgsign")).toBe("true");
    const isolated = gitFixtureEnv({ ...account, GIT_DIR: join(cwd, "different-repository") });
    run(isolated, "init", "--quiet", "--template=");
    run(isolated, "config", "user.name", "Fixture");
    run(isolated, "config", "user.email", "fixture@example.test");
    run(isolated, "commit", "--quiet", "--allow-empty", "-m", "fixture");
    run(isolated, "tag", "fixture");
    expect(run(isolated, "cat-file", "-t", "refs/tags/fixture")).toBe("commit");
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
