import { change, read } from "./everyday-issue-walk.mjs";
import { requireLab } from "./lab-session.mjs";

export const MODES = Object.freeze(["governed-assist", "supervised-coding", "autonomous-delivery"]);
const RELEASE_PAGE = "/releases?per_page=20&page=1";
const CLEANUP_PAGES = 5;

function tagOf(ctx, label) {
  return `${ctx.prefix}-${label}`;
}

function sameRelease(item, row) {
  return item?.id === String(row.id) && item.name === row.tag_name && item.draft === row.draft;
}

/** A draft the walk owns, made natively where the walk itself does not exercise creation. */
async function seedDraft(ctx, label) {
  const tag = tagOf(ctx, label);
  const row = await ctx.native(
    "/releases",
    { method: "POST", data: { tag_name: tag, name: tag, body: "Synthetic release.", draft: true } },
    201,
  );
  requireLab(row.draft === true && row.tag_name === tag, "seed-draft-readback-mismatch");
  return row;
}

export async function releaseReadWalk(ctx) {
  let rows = await ctx.native(RELEASE_PAGE);
  if (rows.length === 0) {
    await seedDraft(ctx, "seed");
    rows = await ctx.native(RELEASE_PAGE);
  }
  await ctx.step(
    "releases-list",
    read("github.releases", {}, "Show me the releases of this repository."),
    async (result) => {
      const list = await ctx.native(RELEASE_PAGE);
      const same =
        result.items?.length === list.length &&
        list.every((x, i) => sameRelease(result.items[i], x));
      return same && { passed: true, extra: { itemCount: list.length } };
    },
  );
  const [first] = rows;
  const releaseId = first.id;
  await ctx.step(
    "release-read",
    read("github.release", { releaseId }, `Show me the details of release ${String(releaseId)}.`),
    async (result) => {
      const row = await ctx.native("/releases/" + String(releaseId));
      const [item] = result.items ?? [];
      const titled = !row.name || item?.title === row.name;
      return result.items?.length === 1 && sameRelease(item, row) && titled;
    },
  );
}

async function declinedFirst(ctx, tag) {
  return async () => {
    const rows = await ctx.native(RELEASE_PAGE);
    requireLab(!rows.some((x) => x.tag_name === tag), "effect-before-decision");
  };
}

async function draftStep(ctx, mode, index) {
  const tag = tagOf(ctx, `draft-${String(index + 1)}`);
  const title = `Keiko synthetic release ${tag}`;
  const body = "Exercise the draft release card.";
  const fields = { tag, title, body };
  const options = {
    expectNoApproval: mode === "autonomous-delivery",
    beforeDecision: await declinedFirst(ctx, tag),
  };
  // The person's own exact sentence: in Full access it runs without a card, as a person would say it.
  const scenario = {
    ...options,
    write: true,
    operation: "github.create-release",
    fields,
    prompt: `Create a draft release for tag ${tag} titled ${JSON.stringify(title)} with body ${JSON.stringify(body)}.`,
  };
  let created;
  await ctx.step(`release-create-${mode}`, scenario, async (result) => {
    if (!Number.isSafeInteger(result.id)) return false;
    const row = await ctx.native("/releases/" + String(result.id));
    created = row;
    return row.draft === true && row.tag_name === tag && row.name === title && row.body === body;
  });
  return created;
}

/** One draft release per access mode; the person answers the card where one appears. */
export async function draftWalk(ctx) {
  const drafts = [];
  for (const [index, mode] of MODES.entries()) {
    await ctx.setMode(mode);
    drafts.push(await draftStep(ctx, mode, index));
  }
  return drafts;
}

function publishScenario(row, options) {
  return change(
    "github.publish-release",
    { releaseId: row.id },
    `Publish the draft release ${row.tag_name} (release ${String(row.id)}).`,
    options,
  );
}

async function stillDraft(ctx, row) {
  const now = await ctx.native("/releases/" + String(row.id));
  return now.draft === true && now.published_at === null;
}

/** Publishing always asks, in every mode: a decline leaves the draft, a confirm publishes it. */
export async function publishWalk(ctx, drafts) {
  await ctx.setMode("autonomous-delivery");
  const row = drafts.at(-1) ?? (await seedDraft(ctx, "publish"));
  await ctx.step(
    "release-publish-decline",
    publishScenario(row, {
      decline: true,
      beforeDecision: async () => requireLab(await stillDraft(ctx, row), "effect-before-decision"),
    }),
    async (result) => result.reason === "confirmation-declined" && (await stillDraft(ctx, row)),
  );
  // The card names the commit the new tag will name: the target branch's head while it is open.
  let approved;
  const confirm = publishScenario(row, {
    beforeDecision: async () => {
      const head = await ctx.native("/git/ref/heads/" + row.target_commitish);
      approved = head.object?.sha;
    },
  });
  await ctx.step("release-publish-confirm", confirm, async () => {
    const now = await ctx.native("/releases/" + String(row.id));
    const tag = await ctx.native("/git/ref/tags/" + row.tag_name);
    const atApproved = tag.object?.type === "commit" && tag.object.sha === approved;
    return now.draft === false && typeof now.published_at === "string" && atApproved;
  });
}

async function ownedReleases(ctx) {
  const owned = [];
  for (let page = 1; page <= CLEANUP_PAGES; page += 1) {
    const rows = await ctx.native(`/releases?per_page=100&page=${String(page)}`);
    owned.push(...rows.filter((x) => x.tag_name.startsWith(ctx.prefix)));
    if (rows.length < 100) break;
  }
  return owned;
}

/** Remove only what this run created: releases and tags that carry its unique prefix. */
export async function cleanupReleases(ctx) {
  for (const row of await ownedReleases(ctx))
    await ctx.native("/releases/" + String(row.id), { method: "DELETE" }, 204);
  const tags = await ctx.native(`/git/matching-refs/tags/${ctx.prefix}`);
  for (const { ref } of tags)
    if (ref.startsWith("refs/tags/" + ctx.prefix))
      await ctx.native("/git/" + ref, { method: "DELETE" }, 204);
  return { releases: (await ownedReleases(ctx)).length };
}
