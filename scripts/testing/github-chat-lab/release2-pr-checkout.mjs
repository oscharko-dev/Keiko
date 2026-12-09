import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { focusWorkflowChat } from "../jira-chat-lab/browser-workflow-turn.mjs";
import { expectGitHub, labApi } from "./lab-api.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { labSessionSecrets, loadLabSession, requireLab } from "./lab-session.mjs";
import { createPod } from "./pods-browser.mjs";
import { withResourceGuard } from "./resources.mjs";
import { gitChatTurn, withGitChat } from "./release2-git-chat.mjs";
import {
  commitFile,
  configureGitIdentity,
  failWalk,
  gitIn,
  gitSucceeds,
  localGatewayConfig,
  minimizeLocalKnowledge,
  outcomeOf,
  privateWorkFolder,
  repositoryBuild,
  reportChecks,
  runWalkCommand,
  walkLog,
} from "./release2-walk-support.mjs";

/**
 * Release 2 (#4615) walk: a pull request of a private GitHub repository checks out through the
 * person's GitHub connection. A Pod created in the ordinary Pod form binds the repository; a Chat
 * connected to the checkout asks for the pull request; the branch Git reports must be the head
 * GitHub reports. Body-free output only: no repository name, token, commit or path is ever logged.
 */

const USAGE =
  "usage: node scripts/testing/github-chat-lab/release2-pr-checkout.mjs <session> [--model=<id>]  (LAB_PR: pull request number, default 23)";
const SHAPE = { modes: "none", flags: [] };
const MISSING = 987654;
const MODE = "governed-assist";

async function pullRequestHead(session, number) {
  const api = labApi(session.reviewerToken);
  const body = expectGitHub(
    await api(`/repos/${session.repository}/pulls/${String(number)}`),
    200,
    "lab-pull-request-unreadable",
  );
  requireLab(
    typeof body?.head?.sha === "string" && /^[0-9a-f]{40}$/u.test(body.head.sha),
    "lab-pull-request-head-missing",
  );
  return body.head.sha;
}

function checkoutFixture(work, session) {
  const repo = join(work, "repo");
  mkdirSync(repo);
  gitIn(repo, ["init", "--quiet", "--initial-branch=main"]);
  configureGitIdentity(repo);
  commitFile(
    repo,
    "LOCAL.md",
    "# Local notes\n\nA checkout of the lab repository.\n",
    "Start local notes",
  );
  gitIn(repo, ["remote", "add", "origin", `https://github.com/${session.repository}.git`]);
  return repo;
}

/** Every activity-log line the walk's product wrote, parsed; unparsable lines are counted. */
function activityLines(directory) {
  const logs = join(directory, "logs");
  const lines = [];
  const texts = [];
  let unparsable = 0;
  for (const name of readdirSync(logs)) {
    const path = join(logs, name);
    if (!statSync(path).isFile()) continue;
    const text = readFileSync(path, "utf8");
    texts.push(text);
    for (const raw of text.split("\n")) {
      if (raw.trim() === "") continue;
      try {
        lines.push(JSON.parse(raw));
      } catch {
        unparsable += 1;
      }
    }
  }
  return { lines, unparsable, text: texts.join("\n") };
}

async function connectedChat(options, projectPath, session, run) {
  return await withGitChat(options, projectPath, MODE, async (chatRun) => {
    options.tracker.phase = "pod";
    const { podId } = await createPod(chatRun.page, session.reviewerToken, session.repository);
    requireLab(typeof podId === "string", "lab-pod-missing");
    await minimizeLocalKnowledge(chatRun.page);
    const { region } = await focusWorkflowChat(chatRun.page, chatRun.ctx, chatRun.chat.id);
    return run({ ...chatRun, region });
  });
}

/** The card names GitHub's host as a token of its own, never as part of a longer host name. */
const GITHUB_HOST_TOKEN = /(?<![\w.-])github\.com(?![\w.-])/u;

/** The card is read before it is decided: the operation, its destination and the host it names. */
function watchCard(run, shots, seen) {
  run.hooks.beforeDecide = async (card, approval) => {
    const text = await card.innerText();
    await card.screenshot({ path: join(shots, "pr-checkout-card.png") });
    seen.card = {
      operation: approval.gitWrite?.operation,
      destination: /\bDestination\b/u.test(text),
      host: GITHUB_HOST_TOKEN.test(text),
    };
  };
}

async function checkoutPhase(run, f, shots, checks) {
  const { repo, head, number, local0 } = f;
  run.tracker.phase = "checkout";
  const seen = {};
  watchCard(run, shots, seen);
  const checked = await gitChatTurn(
    run,
    `Please check out pull request #${String(number)} so I can try it locally.`,
  );
  const branch = `pull/${String(number)}`;
  const refs = `refs/heads/${branch}`;
  checks.cardShown =
    seen.card?.operation === "git.pr-checkout" && seen.card.destination && seen.card.host;
  // A Chat Git write reports success as 'completed' (ChatGitWriteResult).
  checks.checkoutSucceeded = outcomeOf(checked).outcome === "completed";
  checks.branchIsPullRequestHead =
    gitSucceeds(repo, ["rev-parse", "--verify", "--quiet", refs]) &&
    gitIn(repo, ["rev-parse", refs]) === head;
  checks.switchedToBranch = gitIn(repo, ["symbolic-ref", "--short", "HEAD"]) === branch;
  checks.localWorkKept = gitIn(repo, ["rev-parse", "refs/heads/main"]) === local0;
  checks.noRemoteBranchesImported =
    gitIn(repo, ["for-each-ref", "--format=%(refname)", "refs/remotes"]) === "";
  walkLog({
    phase: "checkout",
    decisions: checked.decisions,
    turnState: checked.turnState,
    ...outcomeOf(checked),
  });
  await run.page.screenshot({ path: join(shots, "after-checkout.png") });
}

async function missingPhase(run, f, checks) {
  const { repo, local0 } = f;
  run.tracker.phase = "missing";
  gitIn(repo, ["switch", "--quiet", "main"]);
  run.hooks.beforeDecide = undefined;
  const missing = await gitChatTurn(run, `Please check out pull request #${String(MISSING)} too.`);
  const missingOutcome = outcomeOf(missing);
  checks.missingNotSucceeded = missingOutcome.outcome !== "completed";
  checks.missingLeftNoBranch = !gitSucceeds(repo, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/pull/${String(MISSING)}`,
  ]);
  checks.missingKeptHead = gitIn(repo, ["rev-parse", "HEAD"]) === local0;
  walkLog({
    phase: "missing",
    decisions: missing.decisions,
    turnState: missing.turnState,
    ...missingOutcome,
  });
}

function activityChecks(directory, session, head, checks) {
  const { lines, unparsable, text } = activityLines(directory);
  const outcome = (line) => line.extra?.bindingOutcome ?? line.bindingOutcome;
  const preflights = lines.filter((line) => line.op === "github.sync.preflight");
  const fetchOps = [
    ...new Set(
      lines
        .filter((line) => typeof line.op === "string" && line.op.startsWith("github.fetch."))
        .map((line) => line.op),
    ),
  ].toSorted();
  checks.connectedPreflight = preflights.some((line) => outcome(line) === "connected");
  checks.noUnconnectedPreflight = preflights.every((line) => outcome(line) === "connected");
  checks.logParses = unparsable === 0;
  checks.noSecretInLog = labSessionSecrets(session)
    .filter((value) => typeof value === "string" && value.length > 0)
    .every((value) => !text.includes(value));
  checks.noHeadInLog = !text.includes(head);
  walkLog({ phase: "activity-log", preflights: preflights.length, fetchOps, unparsable });
}

async function walk({ root, model, tracker }, session, signal) {
  const number = Number(process.env.LAB_PR ?? "23");
  requireLab(Number.isSafeInteger(number) && number > 0, "lab-pull-request-number-invalid");
  tracker.phase = "model-probe";
  const config = await localGatewayConfig(model);
  signal.throwIfAborted();
  tracker.phase = "github-read";
  const head = await pullRequestHead(session, number);
  const repo = checkoutFixture(privateWorkFolder(root, "release2-pr-checkout-work"), session);
  const f = { repo, head, number, local0: gitIn(repo, ["rev-parse", "HEAD"]) };
  const shots = privateWorkFolder(root, "release2-pr-checkout-shots");
  const checks = {};
  const options = { root, tracker, config, modelId: model, prefix: "release2-pr-checkout" };
  let directory;
  await connectedChat(options, repo, session, async (run) => {
    directory = run.directory;
    await checkoutPhase(run, f, shots, checks);
    await missingPhase(run, f, checks);
  });
  tracker.phase = "activity-log";
  activityChecks(directory, session, head, checks);
  reportChecks(repositoryBuild(), model, checks);
}

async function main(args) {
  const session = loadLabSession(args.root);
  try {
    await withLabLock(args.root, () => withResourceGuard((signal) => walk(args, session, signal)));
  } catch (error) {
    failWalk(args.tracker, error, {
      redact: [
        [session.repository, "<repository>"],
        [session.reviewerToken, "<token>"],
        [session.directory, "<lab>"],
      ],
    });
  }
}

await runWalkCommand(import.meta.url, { usage: USAGE, shape: SHAPE, run: main });
