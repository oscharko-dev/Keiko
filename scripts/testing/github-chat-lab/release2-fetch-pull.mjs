import { join } from "node:path";
import { pushDestinationText } from "../../../packages/keiko-server/dist/gitDelivery/gitDestinationReview.js";
import { withLabLock } from "./lab-lock.mjs";
import { withResourceGuard } from "./resources.mjs";
import { gitChatTurn, withGitChat } from "./release2-git-chat.mjs";
import {
  bareRemoteWithSeed,
  cloneWithIdentity,
  commitFile,
  configureGitIdentity,
  gitIn,
  gitSucceeds,
  localGatewayConfig,
  outcomeOf,
  privateWorkFolder,
  repositoryBuild,
  reportChecks,
  runWalkCommand,
  scriptedFileChooser,
  walkLog,
} from "./release2-walk-support.mjs";

/**
 * Release 2 (#4617) walk: the fetch and pull cards name where they read from, and a remote
 * re-pointed while the card is open is refused before the network. Ordinary UI, verified local
 * model, body-free output.
 */

const USAGE =
  "usage: node scripts/testing/github-chat-lab/release2-fetch-pull.mjs <session> [--model=<id>]";
const SHAPE = { modes: "none", flags: [] };
const MODE = "supervised-coding";

function syncFixture(work) {
  const { remote, seed } = bareRemoteWithSeed(work, {
    remoteName: "remote.git",
    seedName: "seed",
    files: [
      [
        "README.md",
        "# Lab ledger\n\nSynthetic repository for the fetch walk.\n",
        "Create the lab ledger",
      ],
    ],
  });
  const repo = cloneWithIdentity(work, remote, "repo");
  commitFile(seed, "upstream.txt", "upstream=1\n", "Record upstream change");
  gitIn(seed, ["push", "--quiet", "origin", "main"]);
  const elsewhere = join(work, "elsewhere.git");
  gitIn(work, ["clone", "--quiet", "--bare", remote, elsewhere]);
  const other = join(work, "other");
  gitIn(work, ["clone", "--quiet", elsewhere, other]);
  configureGitIdentity(other);
  commitFile(other, "elsewhere.txt", "elsewhere=1\n", "Commit only elsewhere");
  gitIn(other, ["push", "--quiet", "origin", "main"]);
  return {
    remote,
    repo,
    elsewhere,
    remoteHead: gitIn(seed, ["rev-parse", "HEAD"]),
    elsewhereHead: gitIn(other, ["rev-parse", "HEAD"]),
  };
}

/** What a Git card showed before it was decided: its operation and whether it names the destination. */
async function cardShows(card, operation, shown, shot) {
  const text = await card.innerText();
  await card.screenshot({ path: shot });
  return {
    operation,
    destinationLabel: /\bDestination\b/u.test(text),
    destinationValue: text.includes(shown),
  };
}

function recordCard(run, seen, shown, shot, afterShown) {
  run.hooks.beforeDecide = async (card, approval) => {
    seen.card = await cardShows(card, approval.gitWrite?.operation, shown, shot);
    await afterShown?.();
  };
}

async function fetchPhase(run, f, ctx, checks) {
  const { shown, shots, local0 } = ctx;
  run.tracker.phase = "fetch";
  const seen = {};
  recordCard(run, seen, shown, join(shots, "fetch-card.png"));
  const fetched = await gitChatTurn(
    run,
    "Fetch the latest changes from the remote, please. Do not pull yet.",
  );
  checks.fetchCardNamesDestination =
    seen.card?.operation === "git.fetch" &&
    seen.card.destinationLabel &&
    seen.card.destinationValue;
  checks.fetchReadBack =
    gitIn(f.repo, ["rev-parse", "refs/remotes/origin/main"]) === f.remoteHead &&
    gitIn(f.repo, ["rev-parse", "HEAD"]) === local0;
  walkLog({ phase: "fetch", decisions: fetched.decisions, ...outcomeOf(fetched) });
}

async function driftPhase(run, f, ctx, checks) {
  const { shown, shots } = ctx;
  run.tracker.phase = "drift";
  const seen = {};
  recordCard(run, seen, shown, join(shots, "drift-card.png"), () =>
    gitIn(f.repo, ["remote", "set-url", "origin", f.elsewhere]),
  );
  const drifted = await gitChatTurn(run, "Please fetch from the remote once more.");
  const driftOutcome = outcomeOf(drifted);
  checks.driftCardShown = seen.card?.operation === "git.fetch" && seen.card.destinationValue;
  checks.driftRefused =
    driftOutcome.outcome === "blocked" && driftOutcome.reason === "changed-since-review";
  checks.driftNothingFetched = !gitSucceeds(f.repo, [
    "cat-file",
    "-e",
    `${f.elsewhereHead}^{commit}`,
  ]);
  gitIn(f.repo, ["remote", "set-url", "origin", f.remote]);
  walkLog({ phase: "drift", decisions: drifted.decisions, ...driftOutcome });
}

async function pullPhase(run, f, ctx, checks) {
  const { shown, shots } = ctx;
  run.tracker.phase = "pull";
  const seen = {};
  recordCard(run, seen, shown, join(shots, "pull-card.png"));
  const pulled = await gitChatTurn(run, "Now pull the latest changes into my branch.");
  checks.pullCardNamesDestination =
    seen.card?.operation === "git.pull" && seen.card.destinationLabel && seen.card.destinationValue;
  checks.pullReadBack = gitIn(f.repo, ["rev-parse", "HEAD"]) === f.remoteHead;
  walkLog({ phase: "pull", decisions: pulled.decisions, ...outcomeOf(pulled) });
  await run.page.screenshot({ path: join(shots, "after-pull.png") });
}

async function walk({ root, model, tracker }, signal) {
  tracker.phase = "model-probe";
  const config = await localGatewayConfig(model);
  signal.throwIfAborted();
  const f = syncFixture(privateWorkFolder(root, "release2-fetch-pull-work"));
  const ctx = {
    shown: pushDestinationText(f.remote),
    shots: privateWorkFolder(root, "release2-fetch-pull-shots"),
    local0: gitIn(f.repo, ["rev-parse", "HEAD"]),
  };
  const checks = {};
  const options = {
    root,
    tracker,
    config,
    modelId: model,
    prefix: "release2-fetch-pull",
    product: { fileDialog: scriptedFileChooser().adapter },
  };
  await withGitChat(options, f.repo, MODE, async (run) => {
    await fetchPhase(run, f, ctx, checks);
    await driftPhase(run, f, ctx, checks);
    await pullPhase(run, f, ctx, checks);
  });
  reportChecks(repositoryBuild(), model, checks);
}

async function main(args) {
  await withLabLock(args.root, () => withResourceGuard((signal) => walk(args, signal)));
}

await runWalkCommand(import.meta.url, { usage: USAGE, shape: SHAPE, run: main });
