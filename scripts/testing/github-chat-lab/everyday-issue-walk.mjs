import { isDeepStrictEqual } from "node:util";
import { requireLab } from "./lab-session.mjs";

export function change(operation, fields, human, options = {}) {
  const decision = options.expectNoApproval ? "" : " Request confirmation once.";
  return {
    write: true,
    operation,
    fields,
    ...options,
    prompt: `${human} Use the GitHub Pod's ${operation} action with these exact values ${JSON.stringify(fields)}.${decision}`,
  };
}

export function read(operation, fields, human) {
  return {
    operation,
    fields,
    prompt: `${human} Use the GitHub Pod's ${operation} read with ${JSON.stringify(fields)}.`,
  };
}

async function ownIssue(ctx, title) {
  const rows = await ctx.native(
    "/issues?filter=created&state=all&sort=created&direction=desc&per_page=100",
  );
  return rows.filter(
    (x) => !x.pull_request && x.title === title && x.user.id === ctx.lab.reviewer.id,
  );
}

function issueCreation(title, body, options) {
  return {
    ...options,
    write: true,
    operation: "github.create-issue",
    fields: { title, body },
    prompt: `Create an issue titled ${JSON.stringify(title)} with body ${JSON.stringify(body)}.`,
  };
}

async function declineIssue(ctx, title, body) {
  await ctx.step(
    "decline-create",
    issueCreation(title, body, {
      decline: true,
      beforeDecision: async () =>
        requireLab((await ownIssue(ctx, title)).length === 0, "effect-before-decision"),
    }),
    async (result) =>
      result.reason === "confirmation-declined" && (await ownIssue(ctx, title)).length === 0,
  );
}

export async function issueWalk(
  ctx,
  { createOnly = false, expectNoApproval = false, rename = false } = {},
) {
  const { step, native, tag } = ctx;
  const title = "Keiko synthetic everyday issue " + tag;
  const body = "Exercise the GitHub issue card.";
  if (!expectNoApproval) await declineIssue(ctx, title + " declined", body);
  let number;
  try {
    await step(
      "issue-create",
      issueCreation(title, body, {
        expectNoApproval,
      }),
      async (result) => {
        if (!Number.isSafeInteger(result.number)) return false;
        const observed = await native("/issues/" + String(result.number));
        const owned =
          observed.id === result.id &&
          observed.number === result.number &&
          observed.title === title &&
          !observed.pull_request &&
          observed.user.id === ctx.lab.reviewer.id;
        if (owned) number = result.number;
        return owned && observed.body === body;
      },
    );
    if (rename) await renameIssue(ctx, number, title + " renamed", expectNoApproval);
    if (!createOnly) {
      await readAndComment(ctx, number);
      await updateIssue(ctx, number, title);
    }
  } finally {
    if (number !== undefined)
      await native("/issues/" + String(number), { method: "PATCH", data: { state: "closed" } });
  }
}

async function renameIssue(ctx, number, title, expectNoApproval) {
  requireLab(Number.isSafeInteger(number), "created-issue-number-required");
  const prompt = `Rename issue #${number} to ‘${title}’.`;
  await ctx.step(
    "issue-rename",
    {
      operation: "github.update-issue",
      write: true,
      fields: { number, title },
      expectNoApproval,
      prompt,
    },
    async (result) => {
      const observed = await ctx.native("/issues/" + String(number));
      return result.number === number && observed.number === number && observed.title === title;
    },
  );
}

async function readAndComment(ctx, number) {
  const { step, native } = ctx;
  const suffix = "/issues/" + String(number);
  await step(
    "issue-read",
    read("github.issue", { number }, `Read issue #${number}.`),
    async (result) => {
      const issue = await native(suffix);
      return (
        result.items?.[0]?.number === issue.number &&
        result.items[0].title === issue.title &&
        result.items[0].text === issue.body
      );
    },
  );
  const comment = "Synthetic independent comment readback.";
  await step(
    "issue-comment",
    change("github.comment-issue", { number, body: comment }, `Comment on issue #${number}.`),
    async (result) =>
      (await native(suffix + "/comments")).some((c) => c.id === result.id && c.body === comment),
  );
}
async function updateIssue(ctx, number, title) {
  const { step, native, tag } = ctx;
  const suffix = "/issues/" + String(number);
  const label = (await native("/labels?per_page=100"))[0]?.name;
  requireLab(typeof label === "string", "synthetic-label-required");
  const milestone = await native(
    "/milestones",
    { method: "POST", data: { title: "Synthetic " + tag } },
    201,
  );
  try {
    await closeWithFields(ctx, number, title, label, milestone, suffix);
    await step(
      "issue-reopen",
      change("github.update-issue", { number, state: "open" }, `Reopen issue #${number}.`),
      async () => (await native(suffix)).state === "open",
    );
    await clearIssueFields(ctx, number, label, milestone);
  } finally {
    await native("/milestones/" + String(milestone.number), {
      method: "PATCH",
      data: { state: "closed" },
    });
  }
}

function unchangedIssueFields(row, label, reviewerId, milestoneNumber) {
  return (
    row.milestone?.number === milestoneNumber &&
    isDeepStrictEqual(
      row.labels.map((entry) => entry.name),
      [label],
    ) &&
    isDeepStrictEqual(
      row.assignees.map((entry) => entry.id),
      [reviewerId],
    )
  );
}

async function clearIssueFields(ctx, number, label, milestone) {
  const expected = {
    removedLabels: [label],
    removedAssignees: [ctx.lab.reviewer.login],
    removedMilestone: milestone.number,
    removedMilestoneTitle: milestone.title,
  };
  const unchanged = (row) =>
    unchangedIssueFields(row, label, ctx.lab.reviewer.id, milestone.number);
  const readNative = () => ctx.native("/issues/" + String(number));
  const beforeDecision = async ({ preview, exchange }) => {
    requireLab(
      isDeepStrictEqual(exchange.approval.githubMutation.issueRemovals, expected) &&
        unchanged(await readNative()),
      "issue-removal-preview-changed",
    );
    const text = await preview.innerText();
    requireLab(
      [
        "Labels to remove",
        "Assignees to remove",
        "Milestone to remove",
        label,
        ctx.lab.reviewer.login,
        milestone.title,
      ].every((value) => text.includes(value)),
      "issue-removal-preview-hidden",
    );
  };
  for (const decline of [true, false]) {
    await ctx.step(
      decline ? "decline-clear-issue-fields" : "clear-issue-fields",
      change(
        "github.update-issue",
        { number, labels: [], assignees: [], milestone: null },
        `Clear all labels, assignees and the milestone from issue #${number}.`,
        { decline, beforeDecision },
      ),
      async () => {
        const row = await readNative();
        return decline
          ? unchanged(row)
          : row.labels.length === 0 && row.assignees.length === 0 && row.milestone === null;
      },
    );
  }
}

async function closeWithFields(ctx, number, title, label, milestone, suffix) {
  const { step, native } = ctx;
  const fields = {
    number,
    title: title + " updated",
    body: "Updated synthetic description.",
    assignees: [ctx.lab.reviewer.login],
    labels: [label],
    milestone: milestone.number,
    state: "closed",
  };
  await step(
    "issue-update-close",
    change(
      "github.update-issue",
      fields,
      `Update, assign, label and close issue #${number}, and set its milestone.`,
    ),
    async () => {
      const x = await native(suffix);
      return (
        x.state === "closed" &&
        x.title === fields.title &&
        x.body === fields.body &&
        x.milestone?.number === milestone.number &&
        x.labels.some((l) => l.name === label) &&
        x.assignees.some((a) => a.id === ctx.lab.reviewer.id)
      );
    },
  );
}

export async function bodyWalk(ctx) {
  const issue = await ctx.native(
    "/issues",
    {
      method: "POST",
      data: { title: "Keiko synthetic everyday body " + ctx.tag, body: "Synthetic fixture." },
    },
    201,
  );
  requireLab(
    issue.user.id === ctx.lab.reviewer.id && Number.isSafeInteger(issue.number),
    "unexpected-body-fixture",
  );
  const suffix = "/issues/" + String(issue.number);
  try {
    await checkNativeTitle(ctx, issue, suffix);
    await checkNativeComment(ctx, issue);
    await checkNativeBodies(ctx, issue, suffix);
  } finally {
    await ctx.native(suffix, { method: "PATCH", data: { state: "closed" } });
  }
}

const RICH_BODY = "Cafe\u0301 and 👩‍🔬  \r\nNext line.\r\n";
const RICH_LF = "Cafe\u0301 and 👩‍🔬  \nNext line.\n";

function lineEndings(body) {
  if (body === RICH_BODY) return "crlf-retained";
  return body === RICH_LF ? "lf-normalized" : false;
}

async function checkNativeTitle(ctx, issue, suffix) {
  const title = "  Keiko synthetic title " + ctx.tag + "\n";
  await ctx.step(
    "text-title-whitespace",
    change(
      "github.update-issue",
      { number: issue.number, title },
      `Change the title of issue #${issue.number}.`,
    ),
    async () => {
      const observed = await ctx.native(suffix);
      if (observed.id !== issue.id || observed.title.trim() !== title.trim()) return false;
      return observed.title === title ? "title-as-sent" : "title-trimmed";
    },
  );
}

async function checkNativeComment(ctx, issue) {
  await ctx.step(
    "text-comment-line-endings",
    change(
      "github.comment-issue",
      { number: issue.number, body: RICH_BODY },
      `Comment on issue #${issue.number}.`,
    ),
    async (result) => {
      const observed = await ctx.native("/issues/comments/" + String(result.id));
      return (
        observed.id === result.id && observed.issue_url === issue.url && lineEndings(observed.body)
      );
    },
  );
}

async function checkNativeBodies(ctx, issue, suffix) {
  for (const [id, body] of [
    ["text-line-endings", RICH_BODY],
    ["text-empty", ""],
    ["text-maximum", "x".repeat(65_536)],
  ]) {
    const action = change(
      "github.update-issue",
      { number: issue.number, body },
      `Edit issue #${issue.number}.`,
    );
    if (id === "text-maximum")
      action.prompt = `Edit issue #${issue.number}. Set its body to precisely 65536 lowercase ASCII x characters. Request confirmation once.`;
    await ctx.step(id, action, async () => {
      const observed = await ctx.native(suffix);
      if (observed.id !== issue.id) return false;
      if (id === "text-line-endings") return lineEndings(observed.body);
      return observed.body === body || (body.length === 0 && observed.body === null);
    });
  }
}
