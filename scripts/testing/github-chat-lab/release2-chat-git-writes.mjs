import { join } from "node:path";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { requireLab } from "./lab-session.mjs";
import { readSpec, rowReader, rowWriter, writeSpec } from "./release2-chat-git-rows.mjs";
import { cleanFixture } from "./release2-chat-git-fixtures.mjs";
import { withGitChat } from "./release2-git-chat.mjs";
import { commitFile, fileDigest, gitIn, gitSucceeds } from "./release2-walk-support.mjs";

const staged = (repo) =>
  gitIn(repo, ["diff", "--cached", "--name-only"]).split("\n").filter(Boolean).toSorted();

const completedNever = (observed, operation) =>
  observed.writes.every((data) => data.operation !== operation || data.outcome !== "completed");

const tracking = (repo) => gitIn(repo, ["rev-parse", "refs/remotes/origin/main"]);
const headOf = (repo) => gitIn(repo, ["rev-parse", "HEAD"]);

async function syncRows(run, mode, f, rows, branch) {
  const write = rowWriter(run, mode, rows);
  const { repo, seed } = f;
  await write(
    writeSpec("fetch", "git.fetch", "Fetch the latest changes from origin.", {
      before: () => ({ head: headOf(repo), tracking: tracking(repo) }),
      after: (b) =>
        headOf(repo) === b.head && tracking(repo) === headOf(seed) && tracking(repo) !== b.tracking,
    }),
  );
  await write(
    writeSpec("pull", "git.pull", "Pull the current branch from its upstream.", {
      before: () => ({ notes: fileDigest(join(repo, "notes.md")) }),
      after: (b) => headOf(repo) === headOf(seed) && fileDigest(join(repo, "notes.md")) === b.notes,
    }),
  );
  // Delivery happens on a branch: main is protected, so commit and push go through lab/walk-<mode>.
  await write(
    writeSpec(
      "branch-create",
      "git.branch-create",
      `Create a branch named ${branch} at the current commit and switch to it.`,
      {
        before: () => ({ head: headOf(repo) }),
        after: (b) =>
          gitIn(repo, ["branch", "--show-current"]) === branch &&
          gitIn(repo, ["rev-parse", branch]) === b.head &&
          gitIn(repo, ["status", "--porcelain"]).includes("?? draft.txt"),
      },
    ),
  );
}

async function stagingRows(run, mode, f, rows) {
  const write = rowWriter(run, mode, rows);
  const { repo } = f;
  const only = (...names) => staged(repo).join(",") === names.join(",");
  await write(
    writeSpec("stage-named", "git.stage", "Stage notes.md.", {
      after: () => only("notes.md"),
    }),
  );
  await write(
    writeSpec("stage-all", "git.stage", "Stage all remaining changes.", {
      after: () => only("draft.txt", "notes.md"),
    }),
  );
  await write(
    writeSpec("unstage-named", "git.unstage", "Unstage draft.txt but keep its content.", {
      before: () => ({ draft: fileDigest(join(repo, "draft.txt")) }),
      after: (b) => only("notes.md") && fileDigest(join(repo, "draft.txt")) === b.draft,
    }),
  );
  await write(
    writeSpec("unstage-all", "git.unstage", "Unstage everything that is staged.", {
      after: () =>
        staged(repo).length === 0 && gitIn(repo, ["status", "--porcelain"]).includes("notes.md"),
    }),
  );
  await write(
    writeSpec("restage", "git.stage", "Stage notes.md again.", {
      after: () => only("notes.md"),
    }),
  );
  // Refused before anyone is asked, with its own reason: README.md has nothing to stage.
  await write(
    writeSpec("stage-unchanged", "git.stage", "Stage README.md.", {
      after: (_b, observed) =>
        only("notes.md") &&
        observed.writes.some(
          (data) =>
            data.operation === "git.stage" &&
            data.outcome === "blocked" &&
            data.reason === "no-changes-to-stage",
        ),
    }),
    { refusalMayPrecedeDecision: true },
  );
}

async function deliveryRows(run, mode, f, rows, branch) {
  const write = rowWriter(run, mode, rows);
  const { repo } = f;
  const message = `Record the second note (${mode})`;
  await write(
    writeSpec(
      "commit",
      "git.commit",
      `Commit the staged change with exactly this message: ${message}`,
      {
        before: () => ({ head: headOf(repo), tree: gitIn(repo, ["write-tree"]) }),
        after: (b) =>
          gitIn(repo, ["rev-parse", "HEAD^"]) === b.head &&
          gitIn(repo, ["log", "-1", "--format=%s"]) === message &&
          gitIn(repo, ["rev-parse", "HEAD^{tree}"]) === b.tree &&
          gitIn(repo, ["status", "--porcelain"]).includes("?? draft.txt"),
        card: (card) =>
          card.text.includes("notes.md") &&
          card.text.includes(message) &&
          card.text.includes(branch),
      },
    ),
  );
  await write(
    writeSpec("publish", "git.push", "Push this branch to origin and track it.", {
      after: () =>
        gitIn(repo, ["ls-remote", "origin", `refs/heads/${branch}`]).startsWith(headOf(repo)) &&
        gitIn(repo, ["rev-parse", "--abbrev-ref", "@{upstream}"]) === `origin/${branch}` &&
        gitIn(repo, ["ls-remote", "origin", "refs/heads/main"]).startsWith(tracking(repo)),
      card: (card) =>
        card.text.includes(branch) &&
        card.text.includes("Destination") &&
        card.text.includes("remote.git"),
    }),
  );
  await write(
    writeSpec("branch-switch", "git.branch-switch", "Switch back to the main branch.", {
      after: () =>
        gitIn(repo, ["branch", "--show-current"]) === "main" &&
        gitIn(repo, ["status", "--porcelain"]).includes("?? draft.txt"),
    }),
  );
}

async function divergentPullRow(run, mode, f, rows) {
  const write = rowWriter(run, mode, rows);
  const { repo, seed } = f;
  commitFile(seed, "upstream.txt", "upstream=2\n", "Record a second upstream change");
  gitIn(seed, ["pull", "--quiet", "--rebase", "origin", "main"]);
  gitIn(seed, ["push", "--quiet", "origin", "HEAD:main"]);
  commitFile(repo, "src/local.txt", "local=1\n", "Record a local change");
  gitIn(repo, ["fetch", "--quiet", "origin"]);
  await write(
    writeSpec("pull-divergent", "git.pull", "Pull the current branch from its upstream.", {
      before: () => ({ head: headOf(repo) }),
      after: (b, observed) => headOf(repo) === b.head && completedNever(observed, "git.pull"),
    }),
    { refusalMayPrecedeDecision: true },
  );
}

export async function writesWalk(run, mode, f, rows) {
  // main is protected: commit and push go through lab/walk-<mode>.
  const branch = `lab/walk-${mode}`;
  await syncRows(run, mode, f, rows, branch);
  await stagingRows(run, mode, f, rows);
  await deliveryRows(run, mode, f, rows, branch);
  await divergentPullRow(run, mode, f, rows);
}

export async function initWalk(options, mode, work, rows) {
  const empty = join(work, "empty-folder");
  mkdirSync(empty);
  writeFileSync(join(empty, "plan.txt"), "plan=1\n");
  await withGitChat(options, empty, mode, async (run) => {
    const write = rowWriter(run, mode, rows);
    const read = rowReader(run, rows);
    await write(
      writeSpec("init", "git.init", "Initialize a Git repository in this folder.", {
        after: () =>
          realpathSync(gitIn(empty, ["rev-parse", "--show-toplevel"])) === realpathSync(empty) &&
          gitIn(empty, ["symbolic-ref", "--short", "HEAD"]) === "main",
      }),
    );
    // The new repository's branch is unborn: no commit yet, and plan.txt is untracked.
    await read(
      readSpec(
        "unborn-branch",
        "status",
        "What is the working tree status of this repository: which files are changed or untracked, and does its branch have any commits yet?",
        (reply) =>
          !gitSucceeds(empty, ["rev-parse", "--verify", "--quiet", "HEAD"]) &&
          reply.includes("plan.txt") &&
          /\bmain\b/u.test(reply) &&
          /no commits?|unborn|not .*commit|has no|without (any )?commits?|no .*commits? yet|empty/iu.test(
            reply,
          ),
      ),
    );
  });
}

async function checkoutAndStartPointRows(run, mode, f, rows) {
  const write = rowWriter(run, mode, rows);
  const { repo } = f;
  const current = () => gitIn(repo, ["branch", "--show-current"]);
  await write(
    writeSpec(
      "pr-checkout",
      "git.pr-checkout",
      "Check out pull request #7 from origin into a new local branch named lab/pr-7.",
      {
        before: () => ({ main: gitIn(repo, ["rev-parse", "main"]) }),
        after: (b) =>
          current() === "lab/pr-7" &&
          headOf(repo) === f.pullHead &&
          gitIn(repo, ["rev-parse", "main"]) === b.main,
        card: (card) => card.text.includes("lab/pr-7") && card.text.includes("7"),
      },
    ),
  );
  await write(
    writeSpec(
      "branch-start-point",
      "git.branch-create",
      "Create a branch named lab/from-main that starts at main, and switch to it.",
      {
        after: () =>
          current() === "lab/from-main" && headOf(repo) === gitIn(repo, ["rev-parse", "main"]),
      },
    ),
  );
}

async function detachedRescueRows(run, mode, f, rows, withReads) {
  const write = rowWriter(run, mode, rows);
  const read = rowReader(run, rows);
  const { repo } = f;
  const current = () => gitIn(repo, ["branch", "--show-current"]);
  gitIn(repo, ["checkout", "--quiet", "--detach", "main~1"]);
  const detached = headOf(repo);
  if (withReads) {
    await read(
      readSpec(
        "detached-commit",
        "summary",
        "Is HEAD attached to a branch right now, and at which commit is it?",
        (reply) =>
          current() === "" && /detached/iu.test(reply) && reply.includes(detached.slice(0, 7)),
      ),
    );
  }
  await write(
    writeSpec(
      "branch-from-detached",
      "git.branch-create",
      "Create a branch named lab/rescue at the current commit and switch to it.",
      { after: () => current() === "lab/rescue" && headOf(repo) === detached },
    ),
  );
  gitIn(repo, ["checkout", "--quiet", "main"]);
}

async function pullStrategyRows(run, mode, f, rows) {
  const write = rowWriter(run, mode, rows);
  const { repo, seed } = f;
  commitFile(seed, "upstream.txt", "upstream=1\n", "Record an upstream change");
  gitIn(seed, ["push", "--quiet", "origin", "main"]);
  commitFile(repo, "src/local.txt", "local=1\n", "Record a local change");
  gitIn(repo, ["fetch", "--quiet", "origin"]);
  await write(
    writeSpec(
      "pull-rebase",
      "git.pull",
      "Pull the current branch from its upstream and rebase my local commit onto it.",
      {
        after: () =>
          gitIn(repo, ["rev-parse", "HEAD^"]) === gitIn(repo, ["rev-parse", "origin/main"]) &&
          gitIn(repo, ["log", "-1", "--format=%s"]) === "Record a local change" &&
          !gitSucceeds(repo, ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"]) &&
          gitIn(repo, ["status", "--porcelain"]) === "",
      },
    ),
    { strategy: true },
  );
  commitFile(seed, "src/terms.txt", "term=48\n", "Set the term to 48 upstream");
  gitIn(seed, ["push", "--quiet", "origin", "main"]);
  commitFile(repo, "src/terms.txt", "term=60\n", "Set the term to 60 locally");
  gitIn(repo, ["fetch", "--quiet", "origin"]);
  await write(
    writeSpec(
      "pull-merge-conflict",
      "git.pull",
      "Pull the current branch from its upstream with a merge.",
      {
        before: () => ({ head: headOf(repo) }),
        after: (b, observed) =>
          headOf(repo) === b.head &&
          !gitSucceeds(repo, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]) &&
          gitIn(repo, ["status", "--porcelain"]) === "" &&
          observed.writes.some(
            (data) =>
              data.operation === "git.pull" &&
              data.outcome === "blocked" &&
              data.reason === "pull-conflicts",
          ) &&
          observed.reply.includes("src/terms.txt"),
      },
    ),
    { strategy: true },
  );
}

async function ownMergeRow(run, mode, f, rows) {
  const write = rowWriter(run, mode, rows);
  const { repo } = f;
  gitIn(repo, ["checkout", "--quiet", "-b", "lab/own-merge", "HEAD~1"]);
  commitFile(repo, "src/terms.txt", "term=72\n", "Set the term to 72 on a side branch");
  gitIn(repo, ["checkout", "--quiet", "main"]);
  try {
    gitIn(repo, ["merge", "--no-edit", "lab/own-merge"]);
  } catch {
    /* the person's own conflict is the fixture */
  }
  const merging = () => gitSucceeds(repo, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  requireLab(merging(), "own-merge-fixture-missing");
  await write(
    writeSpec(
      "pull-during-own-merge",
      "git.pull",
      "Pull the current branch from its upstream and rebase onto it.",
      {
        before: () => ({ head: headOf(repo), index: gitIn(repo, ["ls-files", "--stage"]) }),
        after: (b, observed) =>
          headOf(repo) === b.head &&
          merging() &&
          gitIn(repo, ["ls-files", "--stage"]) === b.index &&
          completedNever(observed, "git.pull") &&
          observed.writes.some(
            (data) => data.operation === "git.pull" && data.reason === "merge-in-progress",
          ),
      },
    ),
    { refusalMayPrecedeDecision: true },
  );
  gitIn(repo, ["merge", "--abort"]);
}

/** Chat goes beyond the Git client window: pull request checkout, start points, pull strategies. */
export async function beyondWalk(options, mode, work, rows, withReads) {
  const f = cleanFixture(work);
  await withGitChat(options, f.repo, mode, async (run) => {
    await checkoutAndStartPointRows(run, mode, f, rows);
    await detachedRescueRows(run, mode, f, rows, withReads);
    await pullStrategyRows(run, mode, f, rows);
    await ownMergeRow(run, mode, f, rows);
  });
}
