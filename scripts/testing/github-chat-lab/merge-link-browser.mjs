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
import {
  advanceMergeFixtureBase,
  mergeFixtureSuffix,
  mergeLinkFixture,
} from "./merge-link-fixtures.mjs";
import { walkGitHubTurn, withGitHubLabBrowser } from "./everyday-browser-context.mjs";
import { persistedTerminals } from "./everyday-browser-evidence.mjs";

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

async function verifyMerge(run, scenario, read, signal) {
  const decline = { ...scenario, decline: true };
  const refusedBefore = persistedTerminals(run.state, decline);
  const completedBefore = persistedTerminals(run.state, scenario);
  await walkGitHubTurn(run, decline, signal);
  requireLab((await read()).merged === false, "declined-merge-changed-github");
  requireLab(
    persistedTerminals(run.state, decline) === refusedBefore + 1,
    "merge-refusal-terminal-missing",
  );
  const { data: result } = await walkGitHubTurn(run, scenario, signal);
  const after = await read();
  requireLab(
    after.state === "closed" &&
      after.merged === true &&
      /^[a-f0-9]{40}$/u.test(after.merge_commit_sha) &&
      result.sha === after.merge_commit_sha &&
      result.number === after.number,
    "approved-merge-not-observed",
  );
  requireLab(
    persistedTerminals(run.state, scenario) === completedBefore + 1,
    "merge-completed-terminal-missing",
  );
}

async function verifyStaleBase(run, scenario, read, advance, signal) {
  const stale = {
    ...scenario,
    refusal: true,
    beforeDecision: async () => {
      await scenario.beforeDecision();
      await advance("pending-confirmation");
    },
  };
  const refusedBefore = persistedTerminals(run.state, stale);
  const { data } = await walkGitHubTurn(run, stale, signal);
  requireLab(data.reason === "pull-request-changed", "merge-moved-base-not-refused");
  const after = await read();
  requireLab(after.state === "open" && after.merged === false, "stale-merge-changed-github");
  requireLab(
    persistedTerminals(run.state, stale) === refusedBefore + 1,
    "stale-merge-refusal-terminal-missing",
  );
}

async function mergeWalk(options, access, mode, signal) {
  const api = access.reviewerApi;
  const target = await mergeLinkFixture(
    options.session,
    access.repository,
    api,
    mode,
    options.generation,
  );
  const read = () => nativePull(api, target);
  const live = await read();
  requireLab(live.state === "open" && live.merged === false, "merge-fixture-already-closed");
  const advance = (phase) => advanceMergeFixtureBase(api, target, phase);
  await advance("after-pull-opened");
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
    const checkStaleBase = mode === "autonomous-delivery";
    if (checkStaleBase) await verifyStaleBase(run, scenario, read, advance, signal);
    await verifyMerge(run, scenario, read, signal);
    return {
      tool: "github.merge-pull-request",
      state: mode,
      passed: true,
      nativeStatus: 200,
      persisted: true,
      baseAdvancedBeforeApproval: true,
      ...(checkStaleBase ? { staleBaseRefused: true } : {}),
    };
  });
}

async function main(args) {
  const generationArg = args.at(-1);
  const generation = generationArg?.startsWith("--generation=")
    ? generationArg.slice("--generation=".length)
    : undefined;
  const suffix = mergeFixtureSuffix(generation);
  const values = generation === undefined ? args : args.slice(0, -1);
  const [githubDirectory, configPath, model, mode, jiraDirectory] = values;
  requireLab(
    (values.length === 4 && MODES.includes(mode)) || (values.length === 5 && mode === "dual-link"),
    "usage-merge-browser-session-config-model-mode",
  );
  const modelFields = labModelEvidence(model, BROWSER_MODEL_ID);
  const session = loadLabSession(githubDirectory);
  return withLabLock(session.directory, () =>
    withResourceGuard(async (signal) => {
      const access = await preflight(session, { signal });
      const options = { session, configPath, model, generation };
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
      privateJson(
        join(session.directory, `release-2-4613-merge-${mode}-evidence${suffix}.json`),
        evidence,
      );
      return evidence;
    }),
  );
}
await runLabCommand(import.meta.url, OPERATION, main, browserFailure(import.meta.url, LabError));
