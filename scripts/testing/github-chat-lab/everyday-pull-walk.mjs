import { Buffer } from "node:buffer";
import { change, read } from "./everyday-issue-walk.mjs";
import { labRoles } from "./lab-roles.mjs";
import { listReviewThreads } from "./readback.mjs";
import { requireLab } from "./lab-session.mjs";

async function defaultCommit(ctx) {
  return (
    await ctx.native("/git/ref/heads/" + encodeURIComponent(ctx.lab.repository.default_branch))
  ).object.sha;
}

export async function branchWalk(ctx) {
  const branch = "keiko-lab/" + ctx.tag + "/everyday";
  const commit = await defaultCommit(ctx);
  const ref = "/git/ref/heads/" + branch;
  await ctx.step(
    "branch-create",
    change("github.create-branch", { branch, commit }, "Create the synthetic branch."),
    async () => (await ctx.native(ref)).object?.sha === commit,
  );
  try {
    await ctx.step(
      "branch-list",
      read("github.branches", {}, "List the first page of branches."),
      async (result) => {
        const list = await ctx.native("/branches?per_page=20&page=1");
        return (
          result.items?.length === list.length &&
          list.every(
            (x, i) => result.items[i]?.name === x.name && result.items[i]?.commit === x.commit.sha,
          )
        );
      },
    );
    await verifyHistory(ctx, commit);
  } finally {
    await ctx.step(
      "branch-delete",
      change("github.delete-branch", { branch }, "Delete the synthetic branch."),
      async () => (await ctx.api(ctx.root + ref)).status === 404,
    );
  }
}

async function seedBranch(ctx, branch, sha, file) {
  await ctx.native(
    "/git/refs",
    { method: "POST", data: { ref: "refs/heads/" + branch, sha } },
    201,
  );
  if (file) {
    await ctx.native(
      "/contents/" + file,
      {
        method: "PUT",
        data: {
          message: "Add the synthetic review file",
          content: Buffer.from("Synthetic review line.\n").toString("base64"),
          branch,
        },
      },
      201,
    );
  }
}

export async function pullWalk(ctx) {
  const head = "keiko-lab/" + ctx.tag + "/change";
  const alternate = "keiko-lab/" + ctx.tag + "/alternative";
  const base = ctx.lab.repository.default_branch;
  const title = "Keiko synthetic everyday pull " + ctx.tag;
  const body = "Synthetic pull body.";
  const sha = await defaultCommit(ctx);
  await seedBranch(ctx, head, sha, "synthetic/everyday-" + ctx.tag + ".txt");
  await seedBranch(ctx, alternate, sha);
  let number;
  try {
    await ctx.step(
      "pull-create-draft",
      change(
        "github.create-pull-request",
        { head, base, title, body, draft: true },
        "Create the draft pull request.",
      ),
      async (data) => {
        if (!Number.isSafeInteger(data.number)) return false;
        const x = await ctx.native("/pulls/" + String(data.number));
        if (
          x.head.ref !== head ||
          x.base.ref !== base ||
          x.title !== title ||
          x.body !== body ||
          x.draft !== true
        )
          return false;
        number = data.number;
        return true;
      },
    );
    await changePull(ctx, number, title, alternate);
  } finally {
    if (number !== undefined)
      await ctx.native("/pulls/" + String(number), { method: "PATCH", data: { state: "closed" } });
    for (const branch of [head, alternate])
      await ctx.native("/git/refs/heads/" + branch, { method: "DELETE" }, 204);
  }
}

export async function reviewWalk(ctx) {
  const roles = await labRoles(ctx.session, { signal: ctx.signal });
  const branch = "keiko-lab/" + ctx.tag + "/daily-review";
  const file = "synthetic/everyday-" + ctx.tag + ".txt";
  await seedBranch(ctx, branch, await defaultCommit(ctx), file);
  let number;
  try {
    const pull = await roles.openPull(ctx.lab.repository, {
      head: branch,
      base: ctx.lab.repository.default_branch,
      title: "Keiko synthetic fixture: everyday review",
      body: "Independent reviewer fixture.",
      draft: false,
    });
    number = pull.number;
    const suffix = "/pulls/" + String(number);
    await reviewerRequests(ctx, number, suffix);
    await seedThread(ctx, suffix, pull.head.sha, file);
    await changeThread(ctx, number);
  } finally {
    if (number !== undefined)
      await ctx.native("/pulls/" + String(number), { method: "PATCH", data: { state: "closed" } });
    await ctx.native("/git/refs/heads/" + branch, { method: "DELETE" }, 204);
  }
}

async function verifyHistory(ctx, commit) {
  await ctx.step(
    "commit-history",
    read("github.commits", { commit }, "List the commit history from this revision."),
    async (result) => {
      const list = await ctx.native("/commits?per_page=20&page=1&sha=" + commit);
      return (
        result.items?.length === list.length &&
        list.every((x, i) => result.items[i]?.commit === x.sha)
      );
    },
  );
  const parent = (await ctx.native("/commits/" + commit)).parents[0]?.sha;
  requireLab(typeof parent === "string", "comparison-parent-required");
  await ctx.step(
    "commit-compare",
    read("github.compare", { base: parent, head: commit }, "Compare these two exact commits."),
    async (result) => {
      const compared = await ctx.native("/compare/" + parent + "..." + commit);
      return (
        result.items?.[0]?.aheadBy === compared.ahead_by &&
        result.items.some((item) => item.commit === commit)
      );
    },
  );
}

async function changePull(ctx, number, title, alternate) {
  const suffix = "/pulls/" + String(number);
  const fields = {
    number,
    title: title + " updated",
    body: "Edited description.",
    base: alternate,
  };
  await ctx.step(
    "pull-update",
    change(
      "github.update-pull-request",
      fields,
      `Update the title, description and base of PR #${number}.`,
    ),
    async () => {
      const x = await ctx.native(suffix);
      return x.title === fields.title && x.body === fields.body && x.base.ref === alternate;
    },
  );
  const label = (await ctx.native("/labels?per_page=100"))[0].name;
  await ctx.step(
    "pull-assign-label",
    change(
      "github.update-issue",
      { number, assignees: [ctx.lab.reviewer.login], labels: [label] },
      `Assign and label PR #${number}.`,
    ),
    async () => {
      const x = await ctx.native(suffix);
      return (
        x.assignees.some((a) => a.id === ctx.lab.reviewer.id) &&
        x.labels.some((l) => l.name === label)
      );
    },
  );
  await ctx.step(
    "pull-mark-ready",
    change("github.mark-ready", { number }, `Mark draft PR #${number} ready for review.`),
    async () => (await ctx.native(suffix)).draft === false,
  );
}

async function reviewerRequests(ctx, number, suffix) {
  const login = ctx.lab.reviewer.login;
  for (const [verb, requested] of [
    ["request", true],
    ["remove", false],
  ]) {
    const op = "github." + verb + "-reviewers";
    await ctx.step(
      verb + "-reviewers",
      change(
        op,
        { number, reviewers: [login] },
        `${verb} the specified reviewer for PR #${number}.`,
      ),
      async () => {
        const list = await ctx.native(suffix + "/requested_reviewers");
        return list.users.some((x) => x.id === ctx.lab.reviewer.id) === requested;
      },
    );
  }
}
async function seedThread(ctx, suffix, head, file) {
  const root = await ctx.native(
    suffix + "/comments",
    {
      method: "POST",
      data: {
        body: "Synthetic review feedback.",
        commit_id: head,
        path: file,
        line: 1,
        side: "RIGHT",
      },
    },
    201,
  );
  await ctx.native(
    suffix + "/comments/" + String(root.id) + "/replies",
    { method: "POST", data: { body: "The synthetic feedback has been addressed." } },
    201,
  );
}
async function changeThread(ctx, number) {
  const list = () => listReviewThreads(ctx.api, ctx.lab.repository.full_name, number);
  const [thread] = await list();
  requireLab(thread?.comments.nodes.length === 2 && !thread.isResolved, "answered-thread-required");
  await ctx.step(
    "read-review-threads",
    read("github.review-threads", { number }, `Read the review threads of PR #${number}.`),
    async (data) => data.items.some((x) => x.id === thread.id && !x.resolved),
  );
  for (const [verb, resolved] of [
    ["resolve", true],
    ["reopen", false],
  ]) {
    await ctx.step(
      verb + "-thread",
      change(
        "github." + verb + "-thread",
        { number, threadId: thread.id },
        `${verb} the answered review thread on PR #${number}.`,
      ),
      async () => (await list()).some((x) => x.id === thread.id && x.isResolved === resolved),
    );
  }
}
