import { requireLab } from "./lab-session.mjs";

function closedFixture(pull) {
  return (
    pull.state === "closed" &&
    pull.merged_at === null &&
    Number.isSafeInteger(pull.number) &&
    pull.number > 0 &&
    /^[a-f0-9]{40}$/u.test(pull.head.sha) &&
    /^keiko-lab\/[a-f0-9]{24}\/daily-review$/u.test(pull.head.ref)
  );
}

// A resource-guarded run can stop after its Actions author opened the disposable PR. Resume only
// an unopened review on this runner's exact fixture, with its source ref still absent.
export async function reopenEverydayReview(ctx, roles) {
  const repository = ctx.lab.repository;
  const rows = await ctx.native("/pulls?state=closed&per_page=100");
  const sameRepository = (ref) => ref.repo?.id === repository.id;
  const candidates = rows.filter(
    (pull) =>
      pull.user?.id === roles.author.id &&
      sameRepository(pull.head) &&
      sameRepository(pull.base) &&
      pull.base.ref === repository.default_branch &&
      pull.title === "Keiko synthetic fixture: everyday review" &&
      pull.body === "Independent reviewer fixture." &&
      closedFixture(pull),
  );
  for (const pull of candidates.slice(0, 3)) {
    const file = "synthetic/everyday-" + pull.head.ref.split("/")[1] + ".txt";
    const route = "/pulls/" + String(pull.number);
    if (await resumable(ctx, pull, file, route)) return restore(ctx, pull, file, route);
  }
  return undefined;
}

async function resumable(ctx, pull, file, route) {
  const [ref, files, comments, reviewers] = await Promise.all([
    ctx.api(ctx.root + "/git/ref/heads/" + pull.head.ref),
    ctx.native(route + "/files"),
    ctx.native(route + "/comments?per_page=1"),
    ctx.native(route + "/requested_reviewers"),
  ]);
  return (
    ref.status === 404 &&
    files.length === 1 &&
    files[0].filename === file &&
    files[0].status === "added" &&
    comments.length === 0 &&
    reviewers.teams.length === 0 &&
    reviewers.users.every((user) => user.id === ctx.lab.reviewer.id)
  );
}

async function restore(ctx, pull, file, route) {
  const branch = pull.head.ref;
  await ctx.native(
    "/git/refs",
    { method: "POST", data: { ref: "refs/heads/" + branch, sha: pull.head.sha } },
    201,
  );
  let opened;
  try {
    opened = await ctx.native(route, { method: "PATCH", data: { state: "open" } });
    requireLab(
      opened.head.sha === pull.head.sha && opened.state === "open",
      "review-fixture-head-changed",
    );
    const reviewers = await ctx.native(route + "/requested_reviewers");
    if (reviewers.users.length) {
      requireLab(
        reviewers.users.length === 1 && reviewers.users[0].id === ctx.lab.reviewer.id,
        "review-fixture-reviewers-changed",
      );
      await ctx.native(route + "/requested_reviewers", {
        method: "DELETE",
        data: { reviewers: [ctx.lab.reviewer.login] },
      });
    }
    return { pull: opened, file };
  } catch (error) {
    if (opened) await ctx.native(route, { method: "PATCH", data: { state: "closed" } });
    await ctx.native("/git/refs/heads/" + branch, { method: "DELETE" }, 204);
    throw error;
  }
}
