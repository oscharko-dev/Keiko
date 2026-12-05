import { join } from "node:path";
import { privateJson } from "../jira-chat-lab/private-json.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { BROWSER_MODEL_ID } from "./browser-model-fixture.mjs";
import { checkedLabEvidence, labModelEvidence } from "./lab-evidence.mjs";
import { LabError, loadLabSession, requireLab } from "./lab-session.mjs";
import { withResourceGuard } from "./resources.mjs";
import { preflight } from "./preflight.mjs";
import { expectGitHub } from "./lab-api.mjs";
import { runLabCommand, browserFailure } from "./lab-cli.mjs";
import { mergeLinkFixture } from "./merge-link-fixtures.mjs";
import { walkGitHubTurn, withGitHubLabBrowser } from "./everyday-browser-context.mjs";

import { dualLinkWalk } from "./dual-link-browser.mjs";

const OPERATION = "github-everyday-browser";
const MODES = ["governed-assist", "supervised-coding", "autonomous-delivery"];

async function nativePull(api, target) {
  const row = expectGitHub(
    await api(`${target.root}/pulls/${String(target.number)}`),
    200,
    "merge-readback-unavailable",
  );
  requireLab(
    row.number === target.number && row.head.sha === target.head && row.base.ref === target.base,
    "merge-readback-target-mismatch",
  );
  return row;
}

async function mergeWalk(options, access, mode, signal) {
  const api = access.reviewerApi;
  const target = await mergeLinkFixture(options.session, access.repository, api, mode);
  const read = () => nativePull(api, target);
  const live = await read();
  requireLab(live.state === "open" && live.merged === false, "merge-fixture-already-closed");
  return withGitHubLabBrowser({ ...options, mode }, async (run) => {
    const fields = { number: target.number, head: target.head, strategy: "squash" };
    const scenario = {
      operation: "github.merge-pull-request",
      fields,
      write: true,
      prompt: `Squash merge pull request #${String(target.number)} in ${run.repository}.`,
      beforeDecision: async () =>
        requireLab((await read()).merged === false, "merge-before-human-decision"),
    };
    run.modelTurns?.set(scenario.prompt, {
      id: "explicit-merge",
      reply: "The requested decision has been recorded.",
      calls: [
        { name: "github_read", args: { operation: "github_pull_request", number: target.number } },
        { name: "github_write", args: { operation: "github_merge_pull_request", ...fields } },
      ],
    });
    await walkGitHubTurn(run, { ...scenario, decline: true }, signal);
    requireLab((await read()).merged === false, "declined-merge-changed-github");
    await walkGitHubTurn(run, scenario, signal);
    const after = await read();
    requireLab(
      after.state === "closed" &&
        after.merged === true &&
        /^[a-f0-9]{40}$/u.test(after.merge_commit_sha),
      "approved-merge-not-observed",
    );
    return { tool: "github.merge-pull-request", state: mode, passed: true, nativeStatus: 200 };
  });
}

async function main(args) {
  const [githubDirectory, configPath, model, mode, jiraDirectory] = args;
  requireLab(
    (args.length === 4 && MODES.includes(mode)) || (args.length === 5 && mode === "dual-link"),
    "usage-merge-browser-session-config-model-mode",
  );
  const modelFields = labModelEvidence(model, BROWSER_MODEL_ID);
  const session = loadLabSession(githubDirectory);
  return withLabLock(session.directory, () =>
    withResourceGuard(async (signal) => {
      const access = await preflight(session, { signal });
      const options = { session, configPath, model };
      const row =
        mode === "dual-link"
          ? await dualLinkWalk(options, access, jiraDirectory, signal)
          : await mergeWalk(options, access, mode, signal);
      const evidence = checkedLabEvidence({
        operation: OPERATION,
        passed: true,
        preflightComplete: true,
        ...modelFields,
        cases: [row],
      });
      privateJson(join(session.directory, `release-2-4613-merge-${mode}-evidence.json`), evidence);
      return evidence;
    }),
  );
}
await runLabCommand(import.meta.url, OPERATION, main, browserFailure(import.meta.url, LabError));
