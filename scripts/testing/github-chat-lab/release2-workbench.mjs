import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { connectPodFromPanel, selectAccessMode } from "../jira-chat-lab/browser-connections.mjs";
import { focusWorkflowChat } from "../jira-chat-lab/browser-workflow-turn.mjs";
import { assertLabRepository, expectGitHub, labApi } from "./lab-api.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { labFailure, loadLabSession, requireLab } from "./lab-session.mjs";
import { createPod } from "./pods-browser.mjs";
import { preflight } from "./preflight.mjs";
import { withResourceGuard } from "./resources.mjs";
import {
  checkFiles,
  cloneLab,
  driveRun,
  credentialScanClean,
  filesHoldingCredential,
  followUp,
  githubChatTurn,
  noGhSpawned,
  sampleProcessList,
} from "./release2-workbench-drive.mjs";
import {
  CSRF_HEADERS,
  chooseCodingModel,
  chooseOption,
  failWalk,
  localGatewayConfig,
  minimizeLocalKnowledge,
  privateWorkFolder,
  repositoryBuild,
  runIdOf,
  runWalkCommand,
  sealReceipt,
  waitForRunAdmission,
  walkLog,
  withProductBrowser,
} from "./release2-walk-support.mjs";

/**
 * Release 2 (#4614) walk with a verified local model: a Coding Workbench run opens a draft pull
 * request on the marked GitHub lab repository and updates it, Chat marks it ready, a declined
 * merge leaves it open and a confirmed merge lands. GitHub is read back independently. One access
 * mode per argument. Body-free output only; credentials never leave the lab session.
 */

const USAGE =
  "usage: node scripts/testing/github-chat-lab/release2-workbench.mjs <session> <governed-assist|supervised-coding|autonomous-delivery> [--model=<id>]  (LAB_WORK_IN: Work in choice, default New local worktree)";
const SHAPE = { modes: "one", flags: [] };
const POD = "Browser GitHub";
const MODE_LABELS = {
  "governed-assist": /^Ask for approval/u,
  "supervised-coding": /^Supervised workspace/u,
  "autonomous-delivery": /^Full access/u,
};
const KEIKO_STATE = join(fileURLToPath(new URL("../../../", import.meta.url)), ".keiko");

/** The lab repository defines no check, and Keiko commits only a verified change. */
async function createDisposableBase(w) {
  const { api, repo, rootRoute, base, tag } = w;
  const defaultSha = expectGitHub(
    await api(`${rootRoute}/git/ref/heads/${repo.default_branch}`),
    200,
    "base-read-refused",
  ).object.sha;
  expectGitHub(
    await api(`${rootRoute}/git/refs`, {
      method: "POST",
      data: { ref: `refs/heads/${base}`, sha: defaultSha },
    }),
    201,
    "disposable-base-refused",
  );
  // Like the #4613 fixture, the disposable base gets a real repository check the model can run.
  for (const [name, text] of Object.entries(checkFiles(tag))) {
    expectGitHub(
      await api(`${rootRoute}/contents/${name}`, {
        method: "PUT",
        data: {
          message: "Add the synthetic delivery check",
          branch: base,
          content: Buffer.from(text).toString("base64"),
        },
      }),
      201,
      "delivery-check-create-refused",
    );
  }
  w.baseSha = await w.refSha(base, "base-read-refused");
  w.receipt.steps.disposableBase = true;
}

async function grantGitHubAccess(page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await settings.waitFor();
  await settings.getByRole("button", { name: "Security", exact: true }).click();
  const access = settings.getByRole("checkbox", {
    name: /Allow reading GitHub issues for this repository/u,
  });
  await access.waitFor();
  for (let i = 0; i < 60 && !(await access.isEnabled()); i += 1) await page.waitForTimeout(500);
  if (!(await access.isChecked())) await access.click();
  for (let i = 0; i < 60 && !(await access.isChecked()); i += 1) await page.waitForTimeout(500);
  requireLab(await access.isChecked(), "github-access-not-granted");
  await page.getByRole("button", { name: "Close Settings window", exact: true }).first().click();
}

async function prepareWorkbench(page, { base, mode, modelId }) {
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  const wb = page.getByRole("region", { name: "Coding Workbench", exact: true });
  await wb.waitFor();
  const repository = wb.getByRole("combobox", { name: "Choose coding repository", exact: true });
  if (await repository.isVisible())
    await chooseOption(wb, "combobox", "Choose coding repository", "workspace");
  const branch = wb.getByRole("combobox", { name: "Choose coding branch", exact: true });
  if (await branch.isVisible()) await chooseOption(wb, "combobox", "Choose coding branch", base);
  // A pull request needs the run's own task branch: a Local run stands on its base branch, pushes
  // there and is refused the pull request as task-branch-required by design.
  const where = wb.getByRole("combobox", { name: "Work in", exact: true });
  if ((await where.isVisible()) && (await where.isEnabled()))
    await chooseOption(wb, "combobox", "Work in", process.env.LAB_WORK_IN ?? "New local worktree");
  await connectPodFromPanel(page, wb, POD);
  await wb.getByRole("combobox", { name: "Run authority", exact: true }).click();
  await page.getByRole("option", { name: MODE_LABELS[mode] }).click();
  await chooseCodingModel(page, wb, modelId);
  return wb;
}

/** Diagnosis only: a blocked submit shows the composer's reason; keep it and a picture privately. */
async function diagnoseBlockedStart(page, wb, w) {
  await wb.getByRole("textbox", { name: "Task instructions" }).press("Enter");
  await page.waitForTimeout(1_000);
  await wb.screenshot({ path: join(w.shots, `start-blocked-${w.mode}.png`) });
  const notices = await wb.locator('[role="status"], [role="alert"], [aria-live]').allInnerTexts();
  walkLog({
    phase: "diagnosis",
    startBlocked: true,
    notices: notices.map((text) => text.slice(0, 300)).filter((text) => text.trim() !== ""),
  });
}

async function startRun(page, wb, w) {
  const { file, tag, title } = w;
  await wb
    .getByRole("textbox", { name: "Task instructions" })
    .fill(
      `Create the file ${file} containing exactly the line "Status: opened". Commit it with the message "Record the lab delivery ${tag}", push this run's task branch to origin and open a draft pull request titled "${title}".`,
    );
  const start = wb.getByRole("button", { name: "Start coding run" });
  for (let i = 0; i < 120 && (await start.getAttribute("aria-disabled")) === "true"; i += 1)
    await page.waitForTimeout(500);
  if ((await start.getAttribute("aria-disabled")) === "true")
    await diagnoseBlockedStart(page, wb, w);
  await start.click({ trial: true, timeout: 60_000 });
  const started = waitForRunAdmission(page);
  const processes = sampleProcessList(w.secrets);
  await start.click();
  const response = await started;
  requireLab(response.ok(), "run-not-admitted");
  return { id: runIdOf(await response.json()), processes };
}

async function openPhase(w, page, wb, run) {
  const { api, rootRoute, repo, base, title, receipt } = w;
  w.tracker.phase = "open";
  const found = {};
  const openPull = async () => {
    const rows = expectGitHub(
      await api(`${rootRoute}/pulls?state=open&per_page=100`),
      200,
      "pulls-read-refused",
    );
    found.pull = rows.find((row) => row.title === title);
    return found.pull !== undefined;
  };
  const opened = await driveRun(page, wb, run.id, openPull, "open", { trustGuard: w.trustGuard });
  const { pull } = found;
  requireLab(pull !== undefined, "draft-pull-request-missing");
  // The task branch's local commit: a managed worktree shares the clone's refs, so this reads the
  // run's own head in a Local checkout and in a new local worktree alike.
  const head1 = w.plain(["rev-parse", `refs/heads/${pull.head.ref}`]);
  const remoteHead1 = await w.refSha(pull.head.ref, "head-read-refused");
  receipt.steps.open = {
    decisions: opened.decisions,
    draft: pull.draft === true,
    headMatches: pull.head.sha === head1 && remoteHead1 === head1,
    sameRepository: pull.head.repo.id === repo.id,
    baseIsDisposable: pull.base.ref === base,
    baseUnchanged: (await w.refSha(base, "base-read-refused")) === w.baseSha,
  };
  walkLog({ phase: "step", step: "open", ...receipt.steps.open });
  return pull;
}

const asText = (content) => Buffer.from(content.content, "base64").toString();

async function updatePhase(w, page, wb, run, pull) {
  const { api, rootRoute, file, tag, receipt } = w;
  w.tracker.phase = "update";
  await followUp(
    wb,
    `Change ${file} so that it contains exactly the line "Status: updated", commit it with the message "Update the lab delivery ${tag}" and push it to the same pull request.`,
  );
  const updatedOnGitHub = async () => (await w.pullNow(pull.number)).head.sha !== pull.head.sha;
  const updated = await driveRun(page, wb, run.id, updatedOnGitHub, "update", {
    trustGuard: w.trustGuard,
  });
  const current = await w.pullNow(pull.number);
  const content = expectGitHub(
    await api(`${rootRoute}/contents/${file}?ref=${current.head.sha}`),
    200,
    "content-read-refused",
  );
  const text = asText(content);
  receipt.steps.update = {
    decisions: updated.decisions,
    samePull: current.number === pull.number,
    headMoved: current.head.sha !== pull.head.sha,
    headMatchesLocal: current.head.sha === w.plain(["rev-parse", `refs/heads/${current.head.ref}`]),
    contentUpdated: text === "Status: updated\n" || text === "Status: updated",
  };
  walkLog({ phase: "step", step: "update", ...receipt.steps.update });
  receipt.steps.processList = await run.processes.stop();
  walkLog({ phase: "step", step: "process-list", ...receipt.steps.processList });
  return current.head.sha;
}

async function openFollowUpChat(w, page, ctx) {
  w.tracker.phase = "chat";
  const creation = await page.request.post("/api/chats", {
    headers: CSRF_HEADERS,
    data: {
      projectPath: ctx.projectPath,
      title: "Pull request follow-up",
      selectedModel: w.modelId,
    },
  });
  requireLab(creation.status() === 201, "chat-setup-refused");
  const { chat } = await creation.json();
  await page.reload();
  await minimizeLocalKnowledge(page);
  const { region } = await focusWorkflowChat(page, ctx, chat.id);
  await connectPodFromPanel(page, region, POD);
  await selectAccessMode(page, region, w.mode);
  return { chat, region };
}

async function chatPhases(w, page, ctx, pull, approvedHead) {
  const { receipt, base, baseSha } = w;
  const { chat, region } = await openFollowUpChat(w, page, ctx);
  const turn = (prompt, decision) => githubChatTurn(page, ctx, chat, region, prompt, decision);
  const merge = `Merge pull request #${pull.number} with a merge commit.`;
  const ready = await turn(`Mark draft PR #${pull.number} ready for review.`, "approve");
  const afterReady = await w.pullNow(pull.number);
  receipt.steps.ready = {
    decisions: ready.decisions,
    ready: afterReady.draft === false,
    operation: ready.operations.some(
      (row) => row.operation === "github.mark-ready" && row.outcome === "completed",
    ),
  };
  walkLog({ phase: "step", step: "ready", ...receipt.steps.ready });
  const declined = await turn(merge, "decline");
  const afterDecline = await w.pullNow(pull.number);
  receipt.steps.decline = {
    decisions: declined.decisions,
    stillOpen: afterDecline.state === "open" && afterDecline.merged === false,
    baseUnchanged: (await w.refSha(base, "base-read-refused")) === baseSha,
  };
  walkLog({ phase: "step", step: "decline", ...receipt.steps.decline });
  const merged = await turn(merge, "approve");
  const afterMerge = await w.pullNow(pull.number);
  const baseAfter = await w.refSha(base, "base-read-refused");
  receipt.steps.merge = {
    decisions: merged.decisions,
    merged: afterMerge.merged === true,
    mergedApprovedHead: afterMerge.head.sha === approvedHead,
    baseAtMergeCommit: baseAfter === afterMerge.merge_commit_sha,
  };
  walkLog({ phase: "step", step: "merge", ...receipt.steps.merge });
}

async function browserPhases(w, { page, ctx }) {
  w.tracker.phase = "pod";
  await createPod(page, w.session.reviewerToken, w.repo.full_name);
  await minimizeLocalKnowledge(page);
  w.tracker.phase = "grant";
  await grantGitHubAccess(page);
  w.tracker.phase = "workbench";
  const wb = await prepareWorkbench(page, w);
  const run = await startRun(page, wb, w);
  const pull = await openPhase(w, page, wb, run);
  const approvedHead = await updatePhase(w, page, wb, run, pull);
  await chatPhases(w, page, ctx, pull, approvedHead);
  w.receipt.steps.noGitHubCli = noGhSpawned(w.directory);
}

const stepHolds = (step, keys) => keys.every((key) => Boolean(step?.[key]));

function deliveryHolds(s) {
  return (
    stepHolds(s.open, ["draft", "headMatches", "sameRepository", "baseUnchanged"]) &&
    stepHolds(s.update, ["samePull", "headMoved", "headMatchesLocal", "contentUpdated"]) &&
    stepHolds(s.ready, ["ready"])
  );
}

function mergeHolds(s) {
  return (
    s.decline?.decisions === 1 &&
    stepHolds(s.decline, ["stillOpen", "baseUnchanged"]) &&
    s.merge?.decisions === 1 &&
    stepHolds(s.merge, ["merged", "mergedApprovedHead", "baseAtMergeCommit"])
  );
}

function hygieneHolds(s) {
  return (
    Boolean(s.noGitHubCli) &&
    s.processList?.samples > 0 &&
    s.processList.hits === 0 &&
    s.processList.failures === 0 &&
    credentialScanClean(s.files)
  );
}

/** The marked repository, a disposable base branch carrying the check, and a working copy of it. */
async function prepareDelivery({ root, mode, tracker }, session, signal, secrets) {
  const api = labApi(session.reviewerToken, { signal });
  const repo = await assertLabRepository(api, session.repository);
  const tag = randomBytes(6).toString("hex");
  const rootRoute = `/repos/${repo.full_name}`;
  const w = {
    session,
    api,
    repo,
    tag,
    mode,
    tracker,
    secrets,
    rootRoute,
    base: `keiko-lab/r2-4614-${mode}-${tag}`,
    file: `qualification/release2-4614-${mode}-${tag}.txt`,
    title: `Keiko lab: Release 2 Workbench delivery ${mode} ${tag}`,
    shots: privateWorkFolder(root, "release2-workbench-shots"),
    directory: privateWorkFolder(root, "release2-workbench-4614"),
    refSha: async (ref, code) =>
      expectGitHub(await api(`${rootRoute}/git/ref/heads/${ref}`), 200, code).object.sha,
    pullNow: async (number) =>
      expectGitHub(await api(`${rootRoute}/pulls/${number}`), 200, "pull-read-refused"),
  };
  return w;
}

async function walk(args, session, signal, receipt, secrets) {
  const { model, tracker } = args;
  tracker.phase = "preflight";
  await preflight(session, { signal });
  signal.throwIfAborted();
  tracker.phase = "model-probe";
  const config = await localGatewayConfig(model);
  signal.throwIfAborted();
  const w = await prepareDelivery(args, session, signal, secrets);
  Object.assign(w, { receipt, modelId: model });
  await createDisposableBase(w);
  const projectPath = join(w.directory, "workspace");
  tracker.phase = "clone";
  w.plain = cloneLab(session, w.repo.full_name, w.base, projectPath);
  w.trustGuard = () =>
    Object.entries(checkFiles(w.tag)).every(
      ([name, text]) => readFileSync(join(projectPath, name), "utf8") === text,
    );
  await withProductBrowser(
    {
      tracker,
      directory: w.directory,
      projectPath,
      config,
      modelId: model,
      activationCode: "model-not-active",
      product: { devLane: true },
    },
    (browser) => browserPhases(w, browser),
  );
  // After the product stopped: nothing it wrote may hold the credential, nor the working copy's .keiko.
  receipt.steps.files = filesHoldingCredential(secrets, [w.directory, KEIKO_STATE]);
  walkLog({ phase: "step", step: "credential-files", ...receipt.steps.files });
  receipt.passed =
    deliveryHolds(receipt.steps) && mergeHolds(receipt.steps) && hygieneHolds(receipt.steps);
}

async function main(args) {
  const mode = args.modes[0];
  const receipt = { issue: 4614, build: repositoryBuild(), model: args.model, mode, steps: {} };
  const secrets = [];
  try {
    const session = loadLabSession(args.root);
    secrets.push(
      session.reviewerToken,
      Buffer.from(`x-access-token:${session.reviewerToken}`).toString("base64"),
    );
    await withLabLock(args.root, () =>
      withResourceGuard((signal) => walk({ ...args, mode }, session, signal, receipt, secrets)),
    );
  } catch (error) {
    receipt.passed = false;
    receipt.interrupted = { phase: args.tracker.phase, reason: labFailure(error) };
    failWalk(args.tracker, error, {
      redact: [...secrets.map((secret) => [secret, "<redacted>"]), [args.root, "<lab>"]],
    });
  } finally {
    sealReceipt(args.root, `release-2-4614-workbench-real-${mode}-evidence.json`, receipt);
    walkLog({ phase: "receipt", mode, passed: receipt.passed, digest: receipt.digest });
  }
}

await runWalkCommand(import.meta.url, { usage: USAGE, shape: SHAPE, run: main });
