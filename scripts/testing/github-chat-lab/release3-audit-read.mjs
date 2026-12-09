import { Buffer } from "node:buffer";
import { GITHUB_REVIEW_TEMPLATE_DIRECTORY } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { LabError, requireLab } from "./lab-session.mjs";
import {
  AUDIT_PULLS_MAX,
  auditPulls,
  parseTemplateFiles,
  recordedTemplateReads,
  withRecordedTemplates,
} from "./release3-audit.mjs";

const TEMPLATE_FILE = /^[\p{L}\p{M}\p{N} _.-]{1,180}\.md$/iu;
const REVIEWS_PAGE = 100;

function encodedPath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function defaultCommit(ctx) {
  const rows = await ctx.native("/commits?per_page=1");
  const sha = rows?.[0]?.sha;
  requireLab(/^[0-9a-f]{40}$/iu.test(sha ?? ""), "default-commit-unavailable");
  return sha;
}

async function templateTexts(ctx, commit) {
  const directory = GITHUB_REVIEW_TEMPLATE_DIRECTORY;
  const listed = await ctx.api(`${ctx.root}/contents/${encodedPath(directory)}?ref=${commit}`);
  if (listed.status === 404) return [];
  requireLab(listed.status === 200 && Array.isArray(listed.value), "template-list-failed");
  const paths = listed.value
    .filter(
      (entry) =>
        entry?.type === "file" &&
        TEMPLATE_FILE.test(entry.name) &&
        entry.path === `${directory}/${entry.name}`,
    )
    .map((entry) => entry.path)
    .sort((left, right) => (left < right ? -1 : 1));
  const texts = [];
  for (const path of paths) {
    const file = await ctx.native(`/contents/${encodedPath(path)}?ref=${commit}`);
    requireLab(file?.encoding === "base64", "template-read-failed");
    texts.push({ path, text: Buffer.from(file.content, "base64").toString("utf8") });
  }
  return texts;
}

/** A template file at the commit a review recorded; a commit or file that cannot be read is skipped. */
async function recordedTexts(ctx, reads) {
  const texts = [];
  for (const { commit, path } of reads) {
    const file = await ctx.api(`${ctx.root}/contents/${encodedPath(path)}?ref=${commit}`);
    if (file.status === 200 && file.value?.encoding === "base64")
      texts.push({
        commit,
        path,
        text: Buffer.from(file.value.content, "base64").toString("utf8"),
      });
  }
  return texts;
}

// The product reads up to three pages of 100 reviews, oldest first, and audits the newest 20 of
// what it read; the oracle reads the same pages in order so the omitted counts agree.
const REVIEW_PAGES_MAX = 3;

async function pullWithReviews(ctx, number) {
  const rows = [];
  for (let page = 1; page <= REVIEW_PAGES_MAX; page += 1) {
    const batch = await ctx.native(
      `/pulls/${String(number)}/reviews?per_page=${REVIEWS_PAGE}&page=${String(page)}`,
    );
    requireLab(Array.isArray(batch), "review-list-failed");
    rows.push(...batch);
    if (batch.length < REVIEWS_PAGE) break;
  }
  return {
    number,
    reviews: rows.map((row) => ({
      id: row.id,
      state: row.state,
      body: typeof row.body === "string" ? row.body : "",
    })),
  };
}

function pullPage(ctx, page) {
  return ctx.native(`/pulls?state=all&per_page=${String(AUDIT_PULLS_MAX)}&page=${String(page)}`);
}

/** The page of pull requests (all states, as the audit lists them) that holds this pull request. */
export async function pageHoldingPull(ctx, number, maxPage) {
  for (let page = 1; page <= maxPage; page += 1) {
    const list = await pullPage(ctx, page);
    requireLab(Array.isArray(list), "pull-list-failed");
    if (list.some((row) => row.number === number)) return page;
    if (list.length < AUDIT_PULLS_MAX) break;
  }
  throw new LabError("audit-fixture-page-missing");
}

/**
 * How many pages of pull requests the repository has now, thirty a page: the first page shorter
 * than thirty is the last, and an empty page after a full one ends the count before it.
 */
export async function auditPageCount(ctx, maxPage) {
  // One page past the limit is read too: exactly `maxPage` full pages end at an empty page.
  for (let page = 1; page <= maxPage + 1; page += 1) {
    const list = await pullPage(ctx, page);
    requireLab(Array.isArray(list), "pull-list-failed");
    if (list.length < AUDIT_PULLS_MAX) {
      const pages = list.length === 0 ? page - 1 : page;
      requireLab(pages <= maxPage, "audit-page-limit");
      return pages;
    }
  }
  throw new LabError("audit-page-limit");
}

/** The valid review templates on the default branch now, with the commit they were read at. */
export async function defaultBranchTemplates(ctx) {
  const commit = await defaultCommit(ctx);
  return { commit, templates: parseTemplateFiles(await templateTexts(ctx, commit), commit) };
}

/** The audit of one page of pull requests (all states), computed from GitHub alone. */
export async function independentReviewAudit(ctx, page = 1) {
  const { templates } = await defaultBranchTemplates(ctx);
  const list = await pullPage(ctx, page);
  requireLab(Array.isArray(list), "pull-list-failed");
  const pulls = [];
  for (const { number } of list) pulls.push(await pullWithReviews(ctx, number));
  const recorded = await recordedTexts(ctx, recordedTemplateReads(pulls, templates));
  return {
    ...auditPulls(pulls, withRecordedTemplates(templates, recorded)),
    templateCount: templates.length,
  };
}
