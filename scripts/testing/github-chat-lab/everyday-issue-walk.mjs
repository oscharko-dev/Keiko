import { requireLab } from "./lab-session.mjs";

export function change(operation, fields, human, options = {}) {
  return {
    write: true,
    operation,
    fields,
    ...options,
    prompt: `${human} Use the GitHub Pod's ${operation} action with these exact values ${JSON.stringify(fields)}. Request confirmation once.`,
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

export async function issueWalk(ctx) {
  const { step, native, tag } = ctx;
  const title = "Keiko synthetic everyday issue " + tag;
  const denied = title + " declined";
  const body = "Exercise the GitHub issue card.";
  await step(
    "decline-create",
    change("github.create-issue", { title: denied, body }, "Create the synthetic issue.", {
      decline: true,
      beforeDecision: async () =>
        requireLab((await ownIssue(ctx, denied)).length === 0, "effect-before-decision"),
    }),
    async (result) =>
      result.reason === "confirmation-declined" && (await ownIssue(ctx, denied)).length === 0,
  );
  let number;
  try {
    await step(
      "issue-create",
      change("github.create-issue", { title, body }, "Create the synthetic issue."),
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
    await readAndComment(ctx, number);
    await updateIssue(ctx, number, title);
  } finally {
    if (number !== undefined)
      await native("/issues/" + String(number), { method: "PATCH", data: { state: "closed" } });
  }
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
  } finally {
    await native("/milestones/" + String(milestone.number), {
      method: "PATCH",
      data: { state: "closed" },
    });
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
