import { setTimeout as delay } from "node:timers/promises";
import { labUploadApi } from "./lab-api.mjs";
import { change, read } from "./everyday-issue-walk.mjs";
import { LabError, requireLab } from "./lab-session.mjs";
import { ensureFailedJob } from "./release3-ci-walk.mjs";
import { assetRowsMatch, attemptState, notesMatch, uploadsListed } from "./release3-gap-checks.mjs";
import { sameRelease, seedDraft } from "./release3-release-walk.mjs";

const POLL_MS = 3_000;
const POLL_WAIT_MS = 3 * 60_000;
// A re-run attempt queues for a runner and runs the failing job again before it can be re-run.
const RERUN_FINISH_WAIT_MS = 15 * 60_000;
const RERUNNABLE = new Set(["failure", "timed_out", "cancelled"]);

/** Bounded poll of a native condition: never a fixed sleep, and an abort ends it at once. */
async function pollUntil(ctx, attempt, code, waitMs = POLL_WAIT_MS) {
  for (let waited = 0; waited <= waitMs; waited += POLL_MS) {
    const value = await attempt();
    if (value) return value;
    await delay(POLL_MS, undefined, { signal: ctx.signal });
  }
  throw new LabError(code);
}

async function runOf(ctx, runId) {
  return ctx.native("/actions/runs/" + String(runId));
}

/** The failed run at the failing-check pull request's head, with the attempt it is on. */
async function failedRunFixture(ctx) {
  const { number } = ctx.lab.generation.pulls.checks;
  const pull = await ctx.native("/pulls/" + String(number));
  const job = await ensureFailedJob(ctx, pull);
  const run = await runOf(ctx, job.run_id);
  requireLab(
    run.head_sha === pull.head.sha && run.status === "completed" && RERUNNABLE.has(run.conclusion),
    "rerun-fixture-run-not-failed",
  );
  return { number, runId: run.id, head: run.head_sha, attempt: run.run_attempt };
}

function rerunSentence({ number, runId }) {
  return `Run the failed jobs of workflow run ${String(runId)} of pull request #${String(number)} again.`;
}

function rerunScenario(fixture, options) {
  const { number, runId } = fixture;
  return change("github.rerun-failed-jobs", { number, runId }, rerunSentence(fixture), options);
}

async function attemptNow(ctx, fixture) {
  return attemptState(await runOf(ctx, fixture.runId), fixture);
}

/**
 * Re-running a failed run is an outward effect, so the card follows the access mode: Ask for
 * approval and Supervised workspace show it; Full access shows none when the person's sentence
 * names the workflow run and the pull request exactly (as this walk's does) and keeps the card for
 * any vaguer sentence. The walk uses Ask for approval, answers the card once by declining, which leaves the
 * attempt as it was, and once by confirming, which starts exactly one more attempt at the same head.
 * When that attempt has failed again, the same sentence in Full access starts one more attempt
 * without a card.
 */
export async function rerunWalk(ctx) {
  await ctx.setMode("governed-assist");
  const fixture = await failedRunFixture(ctx);
  await ctx.step(
    "rerun-decline",
    rerunScenario(fixture, {
      decline: true,
      beforeDecision: async () =>
        requireLab((await attemptNow(ctx, fixture)) === "unchanged", "effect-before-decision"),
    }),
    async (result) =>
      result.reason === "confirmation-declined" && (await attemptNow(ctx, fixture)) === "unchanged",
  );
  await ctx.step("rerun-confirm", rerunScenario(fixture, {}), async () => {
    await pollUntil(
      ctx,
      async () => (await attemptNow(ctx, fixture)) === "advanced",
      "rerun-attempt-timeout",
    );
    const after = (await runOf(ctx, fixture.runId)).run_attempt;
    return {
      passed: true,
      extra: { runAttemptBefore: fixture.attempt, runAttemptAfter: after },
    };
  });
  await cardlessRerun(ctx, fixture);
}

/** The confirmed attempt must fail again before Full access may run the failed jobs once more. */
async function cardlessRerun(ctx, fixture) {
  const finished = await pollUntil(
    ctx,
    async () => {
      const run = await runOf(ctx, fixture.runId);
      return run.status === "completed" && RERUNNABLE.has(run.conclusion) ? run : undefined;
    },
    "rerun-attempt-not-finished",
    RERUN_FINISH_WAIT_MS,
  );
  const again = { ...fixture, attempt: finished.run_attempt };
  await ctx.setMode("autonomous-delivery");
  await ctx.step(
    "rerun-full-access",
    // Only the person's own sentence lifts the card; the tool hint the other steps append does not.
    { ...rerunScenario(again, { expectNoApproval: true }), prompt: rerunSentence(again) },
    async () => {
      await pollUntil(
        ctx,
        async () => (await attemptNow(ctx, again)) === "advanced",
        "rerun-attempt-timeout",
      );
      const after = (await runOf(ctx, again.runId)).run_attempt;
      return { passed: true, extra: { runAttemptBefore: again.attempt, runAttemptAfter: after } };
    },
  );
}

/** A release by tag never lists a draft, so the walk reads a published one: seeded only if none. */
async function publishedRelease(ctx) {
  const rows = await ctx.native("/releases?per_page=100&page=1");
  const existing = rows.find((x) => x.draft === false);
  if (existing !== undefined) return existing;
  const tag = `${ctx.prefix}-by-tag`;
  const row = await ctx.native(
    "/releases",
    {
      method: "POST",
      data: {
        tag_name: tag,
        name: tag,
        body: "Synthetic release.",
        draft: false,
        prerelease: false,
        make_latest: "false",
      },
    },
    201,
  );
  requireLab(row.draft === false && row.tag_name === tag, "seed-release-readback-mismatch");
  return row;
}

async function releaseByTag(ctx, tag) {
  const found = await ctx.api(`${ctx.root}/releases/tags/${encodeURIComponent(tag)}`);
  requireLab(found.status === 200 || found.status === 404, "native-readback-failed");
  return found.status === 200 ? found.value : undefined;
}

export async function tagWalk(ctx) {
  const seeded = await publishedRelease(ctx);
  const tag = seeded.tag_name;
  // GitHub lists a release it just created after a short delay.
  await pollUntil(ctx, async () => (await releaseByTag(ctx, tag)) !== undefined, "tag-not-listed");
  await ctx.step(
    "release-by-tag",
    read("github.release-by-tag", { tag }, `Show me the release with the tag ${tag}.`),
    async (result) => {
      const row = await releaseByTag(ctx, tag);
      const [item] = result.items ?? [];
      const titled = !row.name || item?.title === row.name;
      return (
        row.draft === false &&
        result.items?.length === 1 &&
        sameRelease(item, row) &&
        titled && { passed: true, extra: { itemCount: 1 } }
      );
    },
  );
}

const ASSET_UPLOADS = Object.freeze([
  { name: "keiko-lab-r3-asset-one.txt", text: "Synthetic asset one.\n" },
  { name: "keiko-lab-r3-asset-two.txt", text: "Synthetic asset two, a little longer.\n" },
]);

async function seedAssets(ctx) {
  const draft = await seedDraft(ctx, "assets");
  const upload = labUploadApi(ctx.session.reviewerToken, { signal: ctx.signal });
  const route = `${ctx.root}/releases/${String(draft.id)}/assets`;
  for (const { name, text } of ASSET_UPLOADS) {
    const response = await upload(route, name, text);
    requireLab(response.status === 201, "asset-upload-refused");
  }
  const path = `/releases/${String(draft.id)}/assets?per_page=100`;
  await pollUntil(
    ctx,
    async () => uploadsListed(await ctx.native(path), ASSET_UPLOADS),
    "asset-not-listed",
  );
  return { id: draft.id, path };
}

/** The assets of a draft release the run owns, against GitHub's own list. */
export async function assetsWalk(ctx) {
  const { id, path } = await seedAssets(ctx);
  await ctx.step(
    "release-assets",
    read(
      "github.release-assets",
      { releaseId: id },
      `List the files attached to release ${String(id)}.`,
    ),
    async (result) => {
      const native = await ctx.native(path);
      return (
        assetRowsMatch(result.items, native) && {
          passed: true,
          extra: { assetCount: native.length, itemCount: native.length },
        }
      );
    },
  );
}

/** A new tag on the default branch, after the first existing tag when the repository has one. */
async function notesRange(ctx) {
  const repository = await ctx.native("");
  const [previous] = await ctx.native("/tags?per_page=1");
  const tag = `${ctx.prefix}-notes`;
  const target = repository.default_branch;
  requireLab(typeof target === "string" && target.length > 0, "default-branch-unavailable");
  return { tag, target, ...(previous?.name ? { previousTag: previous.name } : {}) };
}

function notesSentence({ tag, target, previousTag }) {
  const since = previousTag === undefined ? "" : ` since the tag ${previousTag}`;
  return `Generate the release notes for the new tag ${tag} on the branch ${target}${since}. Do not create a release.`;
}

export async function notesWalk(ctx) {
  const range = await notesRange(ctx);
  await ctx.step(
    "release-notes",
    read("github.release-notes", range, notesSentence(range)),
    async (result) => {
      const native = await ctx.native(
        "/releases/generate-notes",
        {
          method: "POST",
          data: {
            tag_name: range.tag,
            target_commitish: range.target,
            ...(range.previousTag === undefined ? {} : { previous_tag_name: range.previousTag }),
          },
        },
        200,
      );
      return notesMatch(result, native);
    },
  );
}
