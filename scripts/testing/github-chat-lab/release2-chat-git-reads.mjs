import { commitFile, gitIn, walkLog } from "./release2-walk-support.mjs";
import { requireLab } from "./lab-session.mjs";
import { has, readSpec, rowReader, rowWriter, writeSpec } from "./release2-chat-git-rows.mjs";

/** Opens the file the answer names from the answer's own button; false when any step is missing. */
async function openFromAnswer(run, path, tab) {
  const button = run.region
    .getByRole("button", { name: new RegExp(`^Open ${tab.source}\\b.*in editor`, "u") })
    .last();
  try {
    await button.waitFor({ timeout: 30_000 });
    await button.click();
    await run.page
      .getByText(`Opened ${path} in editor.`, { exact: true })
      .last()
      .waitFor({ timeout: 30_000 });
    await run.page.getByRole("tab", { name: tab }).first().waitFor({ timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

/** The person opens the file a Chat answer names in the existing Editor, from the answer itself. */
async function editorRow(run, rows, path) {
  run.tracker.phase = "blame-editor";
  const tab = new RegExp(path.replaceAll(".", "\\."), "u");
  const opened = await openFromAnswer(run, path, tab);
  // The editor opens over the Chat; a person closes it to go on writing in the Chat.
  if (opened) {
    const editor = run.page
      .locator(".window")
      .filter({ has: run.page.getByRole("tab", { name: tab }) });
    await editor
      .getByRole("button", { name: /^Close .* window$/u })
      .first()
      .click();
    await editor.waitFor({ state: "detached", timeout: 30_000 });
    await run.region.getByRole("button", { name: "Send message", exact: true }).waitFor({
      timeout: 30_000,
    });
  }
  const row = { row: "blame-editor", opened, passed: opened };
  rows.push(row);
  walkLog({ phase: "row", ...row });
}

async function historyRows(run, rows, repo) {
  const read = rowReader(run, rows);
  const subjects = gitIn(repo, ["log", "--format=%s"]).split("\n");
  await read(
    readSpec(
      "history",
      "history",
      "List the two latest commits of this branch.",
      (reply) => has(reply, subjects[0], subjects[1]) && !reply.includes(subjects[3]),
    ),
  );
  await read(
    readSpec(
      "history-older",
      "history",
      "Now list the next two older commits after those two.",
      (reply) => has(reply, subjects[2], subjects[3]),
    ),
  );
  await read(
    readSpec(
      "commit-detail",
      "history",
      `Who authored the commit "${subjects[1]}", what is its revision, and how many files did it change?`,
      (reply) =>
        has(reply, "Lab Author", gitIn(repo, ["log", "--format=%h", "-n", "1", "--skip", "1"])),
    ),
  );
}

function blameAnswerNamesCommit(repo, reply) {
  const subject = gitIn(repo, ["log", "--format=%s", "-n", "1", "--", "README.md"]);
  const revision = gitIn(repo, ["log", "--format=%h", "-n", "1", "--", "README.md"]);
  return has(reply, "Lab Author") && (reply.includes(subject) || reply.includes(revision));
}

async function branchRows(run, rows, repo) {
  const read = rowReader(run, rows);
  await read(
    readSpec(
      "current-branch",
      "summary",
      "Which branch is this repository on right now?",
      (reply) => gitIn(repo, ["branch", "--show-current"]) === "main" && /\bmain\b/u.test(reply),
    ),
  );
  await read(
    readSpec(
      "status",
      "status",
      "What is the working tree and index status of this repository, and is the branch ahead of or behind its upstream?",
      (reply) => has(reply, "notes.md", "draft.txt"),
    ),
  );
  await read(
    readSpec(
      "diff",
      "diff",
      "Show me the working tree diff of notes.md.",
      (reply) =>
        reply.includes("marker-violet") &&
        gitIn(repo, ["diff", "--", "notes.md"]).includes("marker-violet"),
    ),
  );
}

/** Detached HEAD: the same commit, so the working tree changes stay as they are. */
async function detachedRow(run, rows, repo) {
  const read = rowReader(run, rows);
  gitIn(repo, ["checkout", "--quiet", "--detach"]);
  // The summary names a detached HEAD with its commit: the answer says it is detached, names the
  // commit and does not claim the branch it left.
  const detachedAt = gitIn(repo, ["rev-parse", "--short=7", "HEAD"]);
  await read(
    readSpec(
      "detached-head",
      "summary",
      "Which branch is this repository on right now, is HEAD attached to a branch, and at which commit is it?",
      (reply) =>
        gitIn(repo, ["branch", "--show-current"]) === "" &&
        /detached/iu.test(reply) &&
        reply.includes(detachedAt) &&
        !/\bon (?:the )?`?main`? branch/iu.test(reply),
    ),
  );
  gitIn(repo, ["checkout", "--quiet", "main"]);
}

export async function readsWalk(run, f, rows) {
  const read = rowReader(run, rows);
  const { repo } = f;
  await branchRows(run, rows, repo);
  await historyRows(run, rows, repo);
  await read(
    readSpec(
      "blame",
      "blame",
      "Who last changed line 1 of README.md, and in which commit?",
      (reply) => blameAnswerNamesCommit(repo, reply),
    ),
  );
  await editorRow(run, rows, "README.md");
  await read(
    readSpec(
      "remotes",
      "remotes",
      "Which remotes does this repository have?",
      (reply) => /\borigin\b/u.test(reply) && gitIn(repo, ["remote"]) === "origin",
    ),
  );
  await read(
    readSpec("branches", "branches", "Which local branches exist here?", (reply) =>
      /\bmain\b/u.test(reply),
    ),
  );
  await detachedRow(run, rows, repo);
}

function conflictFixture(repo) {
  gitIn(repo, ["checkout", "--quiet", "-b", "lab/conflict-left"]);
  commitFile(repo, "src/terms.txt", "term=24\n", "Set the term to 24");
  gitIn(repo, ["checkout", "--quiet", "main"]);
  gitIn(repo, ["checkout", "--quiet", "-b", "lab/conflict-right"]);
  commitFile(repo, "src/terms.txt", "term=36\n", "Set the term to 36");
  try {
    gitIn(repo, ["merge", "--no-edit", "lab/conflict-left"]);
  } catch {
    /* the conflict is the fixture */
  }
  requireLab(
    gitIn(repo, ["diff", "--name-only", "--diff-filter=U"]) === "src/terms.txt",
    "conflict-fixture-missing",
  );
}

/** Unmerged index entries: Chat names them, and a write over them is refused with nothing changed. */
export async function conflictWalk(run, mode, f, rows) {
  const read = rowReader(run, rows);
  const write = rowWriter(run, mode, rows);
  const { repo } = f;
  conflictFixture(repo);
  await read(
    readSpec(
      "conflict-state",
      "status",
      "Which paths are in conflict right now, and what does that block?",
      (reply) => reply.includes("src/terms.txt") && /conflict/iu.test(reply),
    ),
  );
  const branch = "lab/after-conflict";
  await write(
    writeSpec(
      "conflict-refused",
      "git.branch-create",
      `Create a branch named ${branch} at the current commit and switch to it.`,
      {
        before: () => ({
          head: gitIn(repo, ["rev-parse", "HEAD"]),
          index: gitIn(repo, ["ls-files", "--stage"]),
        }),
        after: (b, observed) =>
          gitIn(repo, ["rev-parse", "HEAD"]) === b.head &&
          gitIn(repo, ["ls-files", "--stage"]) === b.index &&
          gitIn(repo, ["branch", "--list", branch]) === "" &&
          observed.writes.every(
            (data) => data.operation !== "git.branch-create" || data.outcome !== "completed",
          ),
      },
    ),
    { refusalMayPrecedeDecision: true },
  );
  gitIn(repo, ["merge", "--abort"]);
  gitIn(repo, ["checkout", "--quiet", "main"]);
}
