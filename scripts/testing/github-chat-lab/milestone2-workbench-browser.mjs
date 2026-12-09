import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { connectPodFromPanel } from "../jira-chat-lab/browser-connections.mjs";
import { assertLabRepository, labApi } from "./lab-api.mjs";
import { readFixtureRegistry } from "./fixture-registry.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { loadLabSession } from "./lab-session.mjs";
import { createPod } from "./pods-browser.mjs";
import { withResourceGuard } from "./resources.mjs";
import { observeToolShapes } from "./milestone2-workbench-observer.mjs";
import { reviewWalk, threadWalk } from "./milestone2-workbench-walks.mjs";
import {
  chooseOption,
  failWalk,
  localGatewayConfig,
  minimizeLocalKnowledge,
  privateWorkFolder,
  runWalkCommand,
  walkLog,
  withProductBrowser,
} from "./release2-walk-support.mjs";

/**
 * Milestone 2 Workbench walk with a verified local model, through the ordinary UI: a Coding run on
 * a disposable folder reaches the GitHub review card (or, with KEIKO_LAB_WORKBENCH_TASK=thread, the
 * review thread card) in the chosen access mode, and the person declines it. GitHub is read back
 * before and after: nothing changes. Body-free output only.
 */

const USAGE =
  "usage: node scripts/testing/github-chat-lab/milestone2-workbench-browser.mjs <session> [governed-assist|supervised-coding|autonomous-delivery] [--model=<id>]  (KEIKO_LAB_WORKBENCH_TASK=thread: thread card; KEIKO_LAB_REQUIRE_REVIEW_TITLE=1: review title required)";
const SHAPE = { modes: "optional", flags: [] };
const POD = "Browser GitHub";
const MODE_LABELS = {
  "governed-assist": "Ask for approval",
  "supervised-coding": "Supervised workspace",
  "autonomous-delivery": "Full access",
};

function prepareRepository(path) {
  mkdirSync(path, { mode: 0o700 });
  execFileSync("git", ["init", "-q", "--initial-branch=main", path], { stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-C",
      path,
      "-c",
      "user.name=Synthetic Lab",
      "-c",
      "user.email=synthetic@invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "Initial synthetic task",
    ],
    { stdio: "ignore" },
  );
}

async function openWorkbench(page, tracker) {
  tracker.phase = "workbench-local-knowledge";
  await minimizeLocalKnowledge(page, { required: true });
  tracker.phase = "workbench-window";
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  const workbench = page.getByRole("region", { name: "Coding Workbench", exact: true });
  await workbench.waitFor();
  tracker.phase = "workbench-repository";
  const repoPicker = workbench.getByRole("combobox", {
    name: "Choose coding repository",
    exact: true,
  });
  const branchPicker = workbench.getByRole("combobox", {
    name: "Choose coding branch",
    exact: true,
  });
  walkLog({
    phase: "workbench-surface",
    state: await workbench.getAttribute("data-state"),
    setupVisible: await workbench
      .getByRole("region", { name: "Code setup", exact: true })
      .isVisible(),
    repoPickerVisible: await repoPicker.isVisible(),
    branchPickerVisible: await branchPicker.isVisible(),
    composerVisible: await workbench
      .getByRole("textbox", { name: "Task instructions" })
      .isVisible(),
  });
  if (await repoPicker.isVisible())
    await chooseOption(workbench, "combobox", "Choose coding repository", "workspace");
  if (await branchPicker.isVisible())
    await chooseOption(workbench, "combobox", "Choose coding branch", "main");
  return workbench;
}

async function readyComposer(page, workbench, tracker) {
  tracker.phase = "workbench-bind";
  await connectPodFromPanel(page, workbench, POD);
  const composer = workbench.getByRole("textbox", { name: "Task instructions" });
  const start = workbench.getByRole("button", { name: "Start coding run" });
  await composer.waitFor();
  walkLog({
    phase: "workbench-readiness",
    ordinaryUI: true,
    devLane: true,
    composerVisible: await composer.isVisible(),
    startVisible: await start.isVisible(),
    state: await workbench.getAttribute("data-state"),
  });
  return { composer, start };
}

async function selectAuthority(page, workbench, mode, tracker) {
  if (mode === "governed-assist") return;
  tracker.phase = `workbench-select-${mode}`;
  const authority = workbench.getByRole("combobox", { name: "Run authority", exact: true });
  await authority.click();
  await page.getByRole("option", { name: new RegExp(`^${MODE_LABELS[mode]}`, "u") }).click();
  await authority.filter({ hasText: MODE_LABELS[mode] }).waitFor();
}

async function browserWalk(c, { page }) {
  const { tracker, mode, root, session } = c;
  await createPod(page, session.reviewerToken, session.repository);
  const workbench = await openWorkbench(page, tracker);
  const { composer, start } = await readyComposer(page, workbench, tracker);
  await selectAuthority(page, workbench, mode, tracker);
  const api = labApi(session.reviewerToken);
  const repository = await assertLabRepository(api, session.repository);
  const pull = readFixtureRegistry(root, repository.id).active.pulls.reviewed.number;
  const context = { ...c, page, workbench, composer, start, api, pull };
  if (process.env.KEIKO_LAB_WORKBENCH_TASK === "thread") await threadWalk(context);
  else await reviewWalk(context);
}

async function walk({ root, model, tracker, modes }, signal) {
  const session = loadLabSession(root);
  const mode = modes[0] ?? "governed-assist";
  tracker.phase = "model-probe";
  const config = await localGatewayConfig(model, { maxOutputTokens: 2048 });
  signal.throwIfAborted();
  const directory = privateWorkFolder(root, "milestone2-workbench");
  const projectPath = join(directory, "workspace");
  prepareRepository(projectPath);
  const shots = privateWorkFolder(root, "milestone2-workbench-shots");
  await withProductBrowser(
    {
      tracker,
      directory,
      projectPath,
      config,
      modelId: model,
      activationCode: "local-model-activation-failed",
      seal: false,
      launchPhase: "workbench-verified-dev-lane",
      pairPhase: "workbench-verified-dev-lane",
      product: { devLane: true, hostEnvironment: false },
    },
    (browser) => browserWalk({ root, session, mode, tracker, shots }, browser),
  );
}

async function main(args) {
  const restoreFetch = observeToolShapes();
  try {
    await withLabLock(args.root, () => withResourceGuard((signal) => walk(args, signal)));
  } catch (error) {
    failWalk(args.tracker, error, { message: false });
  } finally {
    restoreFetch();
  }
}

await runWalkCommand(import.meta.url, { usage: USAGE, shape: SHAPE, run: main });
