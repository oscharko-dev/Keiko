import { join } from "node:path";
import { privateJson } from "../jira-chat-lab/private-json.mjs";
import { BROWSER_MODEL_ID } from "./browser-model-fixture.mjs";
import { withGitHubLabBrowser } from "./everyday-browser-context.mjs";
import { expectGitHub, labApi } from "./lab-api.mjs";
import { labSourceFailure, runLabCommand } from "./lab-cli.mjs";
import { checkedLabEvidence, labModelEvidence } from "./lab-evidence.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { labFailure, labSessionSecrets, loadLabSession, requireLab } from "./lab-session.mjs";
import { preflight } from "./preflight.mjs";
import { withResourceGuard } from "./resources.mjs";
import { checkFailureWalk, jobLogWalk, reviewAuditWalk } from "./release3-ci-walk.mjs";
import { assetsWalk, notesWalk, rerunWalk, tagWalk } from "./release3-gap-walks.mjs";
import { release3Context } from "./release3-context.mjs";
import { receiptDigest } from "./release3-evidence.mjs";
import { windowWalk } from "./release3-window.mjs";
import {
  cleanupReleases,
  draftWalk,
  publishWalk,
  releaseReadWalk,
} from "./release3-release-walk.mjs";

const OPERATION = "github-release3-browser";
const DEFAULT_MODEL = "keiko-gemma4-31b-8bit";
const GROUPS = new Set([
  "all",
  "releases",
  "drafts",
  "publish",
  "checks",
  "joblog",
  "audit",
  "rerun",
  "tag",
  "assets",
  "notes",
  "window",
]);

function receipt(session, modelFields, group, cases, passed) {
  return checkedLabEvidence(
    {
      operation: OPERATION,
      ...modelFields,
      fixture: group,
      state: "per-case-mode",
      fixtureDigest: receiptDigest(cases),
      preflightComplete: true,
      cases,
      passed,
    },
    labSessionSecrets(session),
  );
}

const LATER_WALKS = Object.freeze([
  ["checks", checkFailureWalk],
  ["joblog", jobLogWalk],
  ["audit", reviewAuditWalk],
  ["window", windowWalk],
  ["rerun", rerunWalk],
  ["tag", tagWalk],
  ["assets", assetsWalk],
  ["notes", notesWalk],
]);

// `all` walks the release groups in one Chat and every later walk in a Chat of its own: in one Chat
// the model answered the job-log question from the check-failure answer before it and called
// nothing (lab walk, 2026-12-09).
const RELEASE_PART = "release-groups";
const RELEASE_GROUPS = Object.freeze(["releases", "drafts", "publish"]);

function chatParts(group) {
  return group === "all" ? [RELEASE_PART, ...LATER_WALKS.map(([name]) => name)] : [group];
}

async function walk(ctx, part) {
  const wants = (name) => part === name || (part === RELEASE_PART && RELEASE_GROUPS.includes(name));
  if (wants("releases")) await releaseReadWalk(ctx);
  const drafts = wants("drafts") || wants("publish") ? await draftWalk(ctx) : [];
  if (wants("publish")) await publishWalk(ctx, drafts);
  for (const [name, run] of LATER_WALKS) if (wants(name)) await run(ctx);
}

const CLEANUP_BUDGET_MS = 5 * 60 * 1000;

/**
 * Cleanup reads and deletes with its own client. It does not inherit the journey signal, which is
 * already aborted when the resource guard ended the walk, and it is bounded by its own budget.
 */
function cleanupContext(ctx) {
  const api = labApi(ctx.session.reviewerToken, {
    signal: globalThis.AbortSignal.timeout(CLEANUP_BUDGET_MS),
  });
  const native = async (suffix, options, status = 200) =>
    expectGitHub(await api(ctx.root + suffix, options), status, "native-readback-failed");
  return { ...ctx, api, native };
}

async function cleanedUp(ctx) {
  const { releases } = await cleanupReleases(cleanupContext(ctx));
  requireLab(releases === 0, "release-cleanup-incomplete");
}

/**
 * Cleanup runs even when a step failed, and a leftover prefixed release fails the receipt. The
 * walk's own failure is never replaced by a cleanup failure: that one is reported separately, as a
 * closed reason, and a cleanup failure alone still fails the run.
 */
async function walkAndClean(ctx, group) {
  let walked;
  try {
    await walk(ctx, group);
  } catch (error) {
    walked = { error };
  }
  try {
    await cleanedUp(ctx);
  } catch (error) {
    if (walked === undefined) throw error;
    process.stderr.write(
      JSON.stringify({ fixture: "release-cleanup", state: "failed", reason: labFailure(error) }) +
        "\n",
    );
  }
  if (walked !== undefined) throw walked.error;
}

function main([directory, configPath, group = "all", ...rest]) {
  requireLab(directory && configPath && !rest.length && GROUPS.has(group), "release3-arguments");
  const model = process.env.LAB_MODEL ?? DEFAULT_MODEL;
  requireLab(model !== BROWSER_MODEL_ID, "verified-local-model-required");
  const modelFields = labModelEvidence(model, BROWSER_MODEL_ID);
  const session = loadLabSession(directory);
  return withLabLock(session.directory, () =>
    withResourceGuard(async (signal) => {
      const verified = await preflight(session, { signal });
      const cases = [];
      const options = { session, configPath, model, mode: "governed-assist" };
      const evidence = (browser, passed) =>
        privateJson(
          join(browser.state, "release3-evidence.json"),
          receipt(session, modelFields, group, cases, passed),
        );
      let result;
      for (const part of chatParts(group)) {
        result = await withGitHubLabBrowser(options, async (browser) => {
          const record = () => evidence(browser, false);
          await walkAndClean(
            release3Context(verified, browser, session, signal, cases, record),
            part,
          );
          evidence(browser, true);
          return receipt(session, modelFields, group, cases, true);
        });
      }
      return result;
    }),
  );
}
await runLabCommand(import.meta.url, OPERATION, main, labSourceFailure);
