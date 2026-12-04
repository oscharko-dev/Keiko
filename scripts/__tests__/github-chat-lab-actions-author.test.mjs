import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIONS_BOT,
  AUTHOR_TOKEN,
  REVIEWER_TOKEN,
  SYNTHETIC_LAB,
  scriptedGitHubSeed,
} from "./support/github-lab-seed-fixture.mjs";
import { readFixtureRegistry } from "../testing/github-chat-lab/fixture-registry.mjs";
import { loadLabSession } from "../testing/github-chat-lab/lab-session.mjs";
import { preflight } from "../testing/github-chat-lab/preflight.mjs";
import { seedGitHubLab } from "../testing/github-chat-lab/seed.mjs";

const AUTHOR_WORKFLOW_PATH = ".github/workflows/keiko-lab-author.yml";
const NO_WAIT = { attempts: 3, intervalMs: 0 };
const cleanups = [];
afterEach(() => {
  for (const directory of cleanups.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function privateSession(session = {}) {
  const directory = mkdtempSync(join(homedir(), ".keiko-github-actions-author-"));
  cleanups.push(directory);
  writeFileSync(
    join(directory, "session.json"),
    JSON.stringify({
      version: 1,
      syntheticOnly: true,
      organization: "example-team",
      repository: SYNTHETIC_LAB.full_name,
      author: "github-actions",
      ...session,
    }),
    { mode: 0o600 },
  );
  return directory;
}

function fixture() {
  const directory = privateSession();
  writeFileSync(join(directory, "reviewer.token"), REVIEWER_TOKEN, { mode: 0o600 });
  const gitHub = scriptedGitHubSeed();
  return {
    directory,
    gitHub,
    reset: () =>
      seedGitHubLab(directory, "reset", { fetchImpl: gitHub.fetchImpl, authorPoll: NO_WAIT }),
    registry: () => readFixtureRegistry(directory, SYNTHETIC_LAB.id),
  };
}

/** A lab that completed one reset with two human credentials and then moves to the Actions author. */
async function switchedLab(prepare = () => undefined) {
  const directory = privateSession({ author: undefined });
  const gitHub = scriptedGitHubSeed();
  const options = { fetchImpl: gitHub.fetchImpl, authorPoll: NO_WAIT };
  writeFileSync(join(directory, "author.token"), AUTHOR_TOKEN, { mode: 0o600 });
  writeFileSync(join(directory, "reviewer.token"), REVIEWER_TOKEN, { mode: 0o600 });
  await seedGitHubLab(directory, "reset", options);
  const first = readFixtureRegistry(directory, SYNTHETIC_LAB.id).active;
  prepare({ directory, gitHub, first });
  rmSync(join(directory, "author.token"));
  const session = JSON.parse(readFileSync(join(directory, "session.json"), "utf8"));
  writeFileSync(
    join(directory, "session.json"),
    JSON.stringify({ ...session, author: "github-actions" }),
    { mode: 0o600 },
  );
  return {
    gitHub,
    first,
    reset: () => seedGitHubLab(directory, "reset", options),
    registry: () => readFixtureRegistry(directory, SYNTHETIC_LAB.id, { allowMissing: true }),
  };
}

function withoutRecordedAuthor({ directory, first }) {
  const { authorId: _authorId, ...legacy } = first;
  writeFileSync(
    join(directory, "fixture-registry.json"),
    JSON.stringify({ version: 1, repositoryId: SYNTHETIC_LAB.id, active: legacy }),
    { mode: 0o600 },
  );
}

describe("moving a completed lab from two credentials to the Actions author", () => {
  it.each([
    ["the recorded author", () => undefined],
    ["an older registry that names no author", withoutRecordedAuthor],
  ])("retires the previous generation with %s", async (_name, prepare) => {
    const lab = await switchedLab(prepare);
    await expect(lab.reset()).resolves.toMatchObject({ fixtureCount: 11, complete: true });
    const { active, pending } = lab.registry();
    expect(pending).toBeUndefined();
    expect(active.id).not.toBe(lab.first.id);
    expect(active.authorId).toBe(lab.gitHub.data.workflowIdentity.id);
    for (const { number } of Object.values(lab.first.pulls))
      expect(lab.gitHub.data.pulls.get(number)?.state).toBe("closed");
  });

  it("refuses before creating anything when the older generation has more than one author", async () => {
    const lab = await switchedLab((state) => {
      withoutRecordedAuthor(state);
      const foreign = state.gitHub.data.pulls.get(state.first.pulls.small.number);
      foreign.user = { id: 999, login: "someone-else" };
    });
    await expect(lab.reset()).rejects.toThrow("previous-fixture-identity-mismatch");
    expect(lab.gitHub.data.authorDispatches).toHaveLength(0);
    expect(lab.registry().pending).toBeUndefined();
  });

  it("refuses to resume a pending generation that another identity started", async () => {
    const lab = await switchedLab(({ directory, first }) => {
      writeFileSync(
        join(directory, "fixture-registry.json"),
        JSON.stringify({ version: 1, repositoryId: SYNTHETIC_LAB.id, pending: first }),
        { mode: 0o600 },
      );
    });
    await expect(lab.reset()).rejects.toThrow("pending-generation-author-changed");
    expect(lab.gitHub.data.authorDispatches).toHaveLength(0);
  });
});

describe("lab session with the GitHub Actions author", () => {
  it("operates with the reviewer credential alone", () => {
    const { directory } = fixture();
    expect(loadLabSession(directory)).toEqual({
      directory: expect.any(String),
      repository: SYNTHETIC_LAB.full_name,
      author: "github-actions",
      reviewerToken: REVIEWER_TOKEN,
    });
  });

  it("refuses an unknown author mode and a session without the reviewer credential", () => {
    const unknown = privateSession({ author: "someone-else" });
    writeFileSync(join(unknown, "reviewer.token"), REVIEWER_TOKEN, { mode: 0o600 });
    expect(() => loadLabSession(unknown)).toThrow("invalid-private-session");
    expect(() => loadLabSession(privateSession())).toThrow("reviewer-token-file-invalid");
  });

  it("refuses a leftover author credential and an unknown session field", () => {
    const { directory } = fixture();
    writeFileSync(join(directory, "author.token"), "synthetic-leftover-author-token", {
      mode: 0o600,
    });
    expect(() => loadLabSession(directory)).toThrow("invalid-private-session");

    const extra = privateSession({ endpoint: "https://example.invalid" });
    writeFileSync(join(extra, "reviewer.token"), REVIEWER_TOKEN, { mode: 0o600 });
    expect(() => loadLabSession(extra)).toThrow("invalid-private-session");
  });
});

describe("reset with the GitHub Actions identity as fixture author", () => {
  it("lets the workflow identity own every fixture and the reviewer account review them", async () => {
    const f = fixture();
    const first = await f.reset();
    const original = f.registry().active;
    const second = await f.reset();
    const current = f.registry().active;

    expect(first).toMatchObject({ fixtureCount: 11, accountCount: 2, complete: true });
    expect(second).toEqual(first);
    expect(current.id).not.toBe(original.id);
    expect(f.gitHub.data.files.has(AUTHOR_WORKFLOW_PATH)).toBe(true);
    expect(f.gitHub.data.authorDispatches).toHaveLength(22);
    const pulls = [...f.gitHub.data.pulls.values()];
    expect(pulls).toHaveLength(22);
    expect(pulls.every(({ user }) => user.id === ACTIONS_BOT.id)).toBe(true);
    const drafts = f.gitHub.data.authorDispatches.filter(({ draft }) => draft === "true");
    expect(drafts.map(({ title }) => title.split(": ")[1]).sort()).toEqual([
      "draft",
      "draft",
      "moving-head",
      "moving-head",
    ]);
    const reviewed = f.gitHub.data.pulls.get(current.pulls.reviewed.number);
    expect(reviewed.reviews.map(({ state }) => state).sort()).toEqual([
      "APPROVED",
      "CHANGES_REQUESTED",
      "COMMENTED",
    ]);
    expect(reviewed.reviews.every(({ user }) => user.id !== ACTIONS_BOT.id)).toBe(true);
    const pending = f.gitHub.data.pulls.get(current.pulls["pending-review"].number);
    expect(pending.reviews.map(({ state }) => state)).toEqual(["PENDING"]);
    expect(f.gitHub.data.pulls.get(current.pulls.small.number).requested).toHaveLength(1);
  });

  it("does not dispatch again for a fixture that the interrupted run already opened", async () => {
    const f = fixture();
    f.gitHub.interrupt("merge");
    await expect(f.reset()).rejects.toThrow("fixture-merge-refused");
    const opened = f.gitHub.data.pulls.size;
    const dispatched = f.gitHub.data.authorDispatches.length;
    expect(opened).toBeGreaterThan(1);
    expect(dispatched).toBe(opened);

    await expect(f.reset()).resolves.toMatchObject({ fixtureCount: 11, complete: true });
    expect(f.gitHub.data.pulls.size).toBe(11);
    expect(f.gitHub.data.authorDispatches).toHaveLength(11);
  });

  it("keeps one thread review when a run resumes after the review phase was interrupted", async () => {
    const f = fixture();
    f.gitHub.interrupt("publish");
    await expect(f.reset()).rejects.toThrow("moving-head-publication-refused");
    await expect(f.reset()).resolves.toMatchObject({ fixtureCount: 11, complete: true });

    const reviewed = f.gitHub.data.pulls.get(f.registry().active.pulls.reviewed.number);
    expect(reviewed.reviews.filter(({ state }) => state === "COMMENTED")).toHaveLength(1);
    expect(reviewed.threads).toHaveLength(2);
  });

  it("stops with a closed reason when GitHub refuses the author workflow dispatch", async () => {
    const f = fixture();
    f.gitHub.interrupt("author-dispatch");
    await expect(f.reset()).rejects.toThrow("fixture-author-dispatch-refused");
    expect(f.gitHub.data.pulls.size).toBe(0);
  });

  it("retries the dispatch while GitHub does not know the new workflow file yet", async () => {
    const f = fixture();
    f.gitHub.interrupt("author-unregistered");
    await expect(f.reset()).resolves.toMatchObject({ fixtureCount: 11, complete: true });
    expect(f.gitHub.data.authorDispatches).toHaveLength(11);
  });

  it("gives up with a closed reason when the workflow file never becomes dispatchable", async () => {
    const f = fixture();
    f.gitHub.data.authorWorkflowMissing = true;
    await expect(f.reset()).rejects.toThrow("fixture-author-dispatch-refused");
    expect(f.gitHub.data.authorDispatches).toHaveLength(0);
  });

  it("names a failed workflow run instead of waiting for a pull request", async () => {
    const f = fixture();
    f.gitHub.interrupt("author-run-failed");
    await expect(f.reset()).rejects.toThrow("fixture-author-workflow-failed");
    expect(f.gitHub.data.authorDispatches).toHaveLength(1);
    expect(f.gitHub.data.pulls.size).toBe(0);
  });

  it("follows the run of a retry while an earlier attempt's failed run is still listed", async () => {
    const f = fixture();
    f.gitHub.interrupt("author-run-failed");
    await expect(f.reset()).rejects.toThrow("fixture-author-workflow-failed");
    f.gitHub.interrupt("author-run-late");
    await expect(f.reset()).resolves.toMatchObject({ fixtureCount: 11, complete: true });
    const runs = f.gitHub.data.authorRuns;
    expect(runs[0]).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(runs[1]).toMatchObject({
      display_title: runs[0].display_title,
      status: "completed",
      conclusion: "success",
    });
  });

  it("stops with a closed reason when the running workflow opens no pull request in time", async () => {
    const f = fixture();
    f.gitHub.interrupt("author-run");
    await expect(f.reset()).rejects.toThrow("fixture-author-workflow-incomplete");
    expect(f.gitHub.data.authorDispatches).toHaveLength(1);
    expect(f.gitHub.data.pulls.size).toBe(0);
  });

  it("refuses a pull request that someone other than the workflow identity opened", async () => {
    const f = fixture();
    f.gitHub.data.workflowIdentity = { id: 201, login: "fixture-author" };
    await expect(f.reset()).rejects.toThrow("fixture-pull-identity-mismatch");
  });

  it("refuses an Actions identity that GitHub does not report as a bot", async () => {
    const f = fixture();
    f.gitHub.data.actionsBot = { ...ACTIONS_BOT, type: "User" };
    await expect(f.reset()).rejects.toThrow("actions-author-identity-invalid");
    expect(f.gitHub.data.authorDispatches).toHaveLength(0);
  });

  it("prepares the author phase alone and passes preflight after the reset", async () => {
    const f = fixture();
    const options = { fetchImpl: f.gitHub.fetchImpl, authorPoll: NO_WAIT };
    await expect(seedGitHubLab(f.directory, "author", options)).resolves.toMatchObject({
      fixtureCount: 11,
      complete: false,
    });
    expect(f.registry().pending).toBeDefined();
    await f.reset();

    const verdict = await preflight(loadLabSession(f.directory), { fetchImpl: f.gitHub.fetchImpl });
    expect(verdict.fixtures).toHaveLength(11);
    expect(verdict.author.id).toBe(ACTIONS_BOT.id);
    expect(verdict.reviewer.id).not.toBe(ACTIONS_BOT.id);
    expect(f.gitHub.data.authorDispatches).toHaveLength(11);
  });
});

const LAB_REPOSITORY = {
  full_name: SYNTHETIC_LAB.full_name,
  private: true,
  fork: false,
  archived: false,
  default_branch: "main",
  description: "Synthetic GitHub connector qualification lab",
};
const FIXTURE_INPUTS = {
  FIXTURE_HEAD: "keiko-lab/0123456789abcdef01234567/small",
  FIXTURE_BASE: "main",
  FIXTURE_TITLE: "Keiko synthetic fixture: small",
  FIXTURE_BODY: "Synthetic qualification pull request for small.\n",
  FIXTURE_DRAFT: "false",
};

/** Run the script of the checked-in workflow unchanged, against a scripted GitHub. */
function runAuthorWorkflow(script, { repository = LAB_REPOSITORY, inputs = {}, ...scenario } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "keiko-lab-author-workflow-"));
  cleanups.push(directory);
  const log = join(directory, "requests.jsonl");
  writeFileSync(log, "");
  const preload = new URL("./support/github-lab-author-workflow-fetch.mjs", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "--import", preload.href], {
    input: script,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      GITHUB_REPOSITORY: SYNTHETIC_LAB.full_name,
      GH_TOKEN: "synthetic-workflow-credential",
      KEIKO_LAB_FAKE_GITHUB: JSON.stringify({ repository, ...scenario }),
      KEIKO_LAB_FAKE_LOG: log,
      ...FIXTURE_INPUTS,
      ...inputs,
    },
  });
  const requests = readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
  return { status: child.status, posts: requests.filter(({ method }) => method === "POST") };
}

describe("the checked-in author workflow", () => {
  const source = fileURLToPath(
    new URL("../testing/github-chat-lab/author-fixture.workflow.yml", import.meta.url),
  );
  const workflow = readFileSync(source, "utf8");
  const [declaration, heredoc] = workflow.split("node --input-type=module <<'JS'");
  const script = heredoc.slice(0, heredoc.lastIndexOf("JS")).replaceAll(/^ {10}/gmu, "");

  it("opens exactly the requested fixture pull request in the marked private lab", () => {
    const run = runAuthorWorkflow(script, { inputs: { FIXTURE_DRAFT: "true" } });
    expect(run.status).toBe(0);
    expect(run.posts).toHaveLength(1);
    expect(JSON.parse(run.posts[0].body)).toEqual({
      head: FIXTURE_INPUTS.FIXTURE_HEAD,
      base: "main",
      title: FIXTURE_INPUTS.FIXTURE_TITLE,
      body: FIXTURE_INPUTS.FIXTURE_BODY,
      draft: true,
    });
  });

  it("leaves an existing pull request for the same branch alone", () => {
    const run = runAuthorWorkflow(script, { existing: [{ number: 7 }] });
    expect(run.status).toBe(0);
    expect(run.posts).toHaveLength(0);
  });

  it.each([
    ["an unmarked repository", { repository: { ...LAB_REPOSITORY, description: "Other" } }],
    ["a public repository", { repository: { ...LAB_REPOSITORY, private: false } }],
    ["a fork", { repository: { ...LAB_REPOSITORY, fork: true } }],
    ["an archived repository", { repository: { ...LAB_REPOSITORY, archived: true } }],
    ["a branch outside the fixture namespace", { inputs: { FIXTURE_HEAD: "release/next" } }],
    ["a base that is neither default nor merged-base", { inputs: { FIXTURE_BASE: "release" } }],
    ["a title without the fixture marker", { inputs: { FIXTURE_TITLE: "Ship it" } }],
    ["an oversized body", { inputs: { FIXTURE_BODY: "x".repeat(4001) } }],
    ["a draft flag that is not a boolean word", { inputs: { FIXTURE_DRAFT: "yes" } }],
    ["GitHub refusing the pull request", { createStatus: 403 }],
  ])("fails without opening anything for %s", (_case, scenario) => {
    const run = runAuthorWorkflow(script, scenario);
    expect(run.status).not.toBe(0);
    if (scenario.createStatus === undefined) expect(run.posts).toHaveLength(0);
  });

  it("accepts the merged fixture's own base branch", () => {
    const base = "keiko-lab/0123456789abcdef01234567/merged-base";
    const run = runAuthorWorkflow(script, { inputs: { FIXTURE_BASE: base } });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.posts[0].body).base).toBe(base);
  });

  it("hands every dispatch input to the script through the environment only", () => {
    expect(script).toBeDefined();
    expect(script).not.toContain("${{");
    for (const input of ["head", "base", "title", "body", "draft"])
      expect(declaration).toContain(`\${{ inputs.${input} }}`);
  });

  it("asks for pull-request write and nothing broader", () => {
    expect(declaration).toMatch(/permissions:\n {2}contents: read\n {2}pull-requests: write\n/u);
    expect(script).toContain('"Synthetic GitHub connector qualification lab"');
  });
});
