import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLabLock } from "./lab-lock.mjs";
import { withResourceGuard } from "./resources.mjs";
import {
  branchShown,
  cloneAttempt,
  closeDialog,
  codingRun,
  openMenu,
  refusalsLogged,
  selected,
  settledAlert,
} from "./release2-composer-ui.mjs";
import {
  commitFile,
  configureGitIdentity,
  gitIn,
  localGatewayConfig,
  minimizeLocalKnowledge,
  privateWorkFolder,
  repositoryBuild,
  runWalkCommand,
  scriptedFileChooser,
  sealReceipt,
  walkLog,
  withProductBrowser,
} from "./release2-walk-support.mjs";

/**
 * Release 2 (#4616) walk: the Coding Workbench composer clones a repository and opens a folder,
 * names three refusals, and admits a Coding run. Body-free output.
 */

const USAGE =
  "usage: node scripts/testing/github-chat-lab/release2-composer.mjs <session> [--model=<id>]";
const SHAPE = { modes: "none", flags: [] };
const PUBLIC_REPOSITORY = "https://github.com/octocat/Hello-World.git";
const REFUSED_FOLDER_TEXT = "Keiko may not use this folder.";

function syntheticRepository(path, branch) {
  mkdirSync(path, { recursive: true });
  gitIn(path, ["init", "--quiet", `--initial-branch=${branch}`]);
  configureGitIdentity(path);
  commitFile(
    path,
    "README.md",
    "# Synthetic lab folder\n\nNothing here is real.\n",
    "Initial synthetic commit",
  );
}

function composerFolders(work) {
  const existing = join(work, "existing");
  syntheticRepository(existing, "main");
  const notes = join(work, "notes");
  syntheticRepository(notes, "main");
  const occupied = join(work, "occupied");
  mkdirSync(occupied);
  writeFileSync(join(occupied, "keep.txt"), "occupied\n");
  const refused = join(work, ".ssh");
  mkdirSync(refused);
  return { existing, notes, occupied, refused, cloneTarget: join(work, "hello-world") };
}

const registered = async (page, folder) =>
  JSON.stringify(await page.request.get("/api/projects").then((r) => r.json())).includes(folder);

async function menuAndRefusals(w, receipt) {
  const { page, wb, folders, work } = w;
  w.tracker.phase = "menu";
  const { names } = await openMenu(page, wb);
  receipt.menuEndsWithActions = names.slice(-2).join("|") === "Clone repository…|Open folder…";
  receipt.menuOptionCount = names.length;
  await page.keyboard.press("Escape");

  w.tracker.phase = "invalid-url";
  let dialog = await cloneAttempt(page, wb, "not a repository address", join(work, "never"));
  receipt.invalidUrlText = (await settledAlert(dialog)).startsWith("Enter an HTTPS or SSH address");
  await closeDialog(dialog);

  w.tracker.phase = "occupied-destination";
  dialog = await cloneAttempt(page, wb, PUBLIC_REPOSITORY, folders.occupied);
  receipt.occupiedText = (await settledAlert(dialog)).startsWith(
    "A folder with this name already exists there.",
  );
  receipt.occupiedUntouched =
    readFileSync(join(folders.occupied, "keep.txt"), "utf8") === "occupied\n";
  await closeDialog(dialog);
}

async function cloneAndOpen(w, receipt) {
  const { page, wb, folders, chooser } = w;
  w.tracker.phase = "clone";
  const dialog = await cloneAttempt(page, wb, PUBLIC_REPOSITORY, folders.cloneTarget);
  await dialog.waitFor({ state: "detached", timeout: 180_000 });
  receipt.cloneSelected = await selected(wb, "hello-world");
  const cloneBranch = gitIn(folders.cloneTarget, ["rev-parse", "--abbrev-ref", "HEAD"]);
  receipt.cloneBranchShown = await branchShown(wb, cloneBranch);
  receipt.cloneRemoteMatches =
    gitIn(folders.cloneTarget, ["remote", "get-url", "origin"]) === PUBLIC_REPOSITORY;
  receipt.cloneRegistered = await registered(page, folders.cloneTarget);

  w.tracker.phase = "open-folder";
  chooser.next = { cancelled: false, paths: [folders.notes] };
  await openMenu(page, wb);
  await page.getByRole("option", { name: "Open folder…", exact: true }).click();
  receipt.openSelected = await selected(wb, "notes");
  receipt.openBranchShown = await branchShown(wb, "main");
  receipt.openRegistered = await registered(page, folders.notes);
  receipt.openNoDialogLeft =
    (await page.getByRole("dialog", { name: "Add repository" }).count()) === 0;
}

async function refusedFolder(w, receipt) {
  const { page, wb, folders, chooser } = w;
  w.tracker.phase = "refused-folder";
  chooser.next = { cancelled: false, paths: [folders.refused] };
  await openMenu(page, wb);
  await page.getByRole("option", { name: "Open folder…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.waitFor();
  receipt.refusedFolderText = await settledAlert(dialog);
  const keptPath = await dialog.getByLabel("Local repository path").inputValue();
  receipt.refusedFolderPathNotEchoed = keptPath === "";
  walkLog({
    phase: "refused-folder-observed",
    alertText: receipt.refusedFolderText,
    keptLength: keptPath.length,
    refusedLength: folders.refused.length,
    mode: await dialog.getByLabel("Repository URL").count(),
  });
  await closeDialog(dialog);
  receipt.refusedFolderStillSelectedNotes = await selected(wb, "notes");
  receipt.chooserOpened = chooser.opened;
}

async function browserPhases(w, receipt, { page }) {
  w.page = page;
  w.tracker.phase = "open-workbench";
  await minimizeLocalKnowledge(page);
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  w.wb = page.getByRole("region", { name: "Coding Workbench", exact: true });
  await w.wb.waitFor();
  await menuAndRefusals(w, receipt);
  await cloneAndOpen(w, receipt);
  await refusedFolder(w, receipt);
  walkLog({
    phase: "ui-receipt",
    ...receipt,
    refusedFolderText: receipt.refusedFolderText === REFUSED_FOLDER_TEXT,
  });
  w.tracker.phase = "coding-run";
  receipt.codingRun = await codingRun(page, w.wb, w.folders.notes, w.modelId);
  w.tracker.phase = "activity-log";
  receipt.loggedRefusals = refusalsLogged(w.directory);
}

async function walk({ root, model, tracker }, signal) {
  tracker.phase = "model-probe";
  const config = await localGatewayConfig(model);
  signal.throwIfAborted();
  const receipt = { issue: 4616, model, build: repositoryBuild() };
  const work = privateWorkFolder(root, "release2-composer-work");
  const directory = privateWorkFolder(root, "release2-composer-4616");
  const folders = composerFolders(work);
  const chooser = scriptedFileChooser();
  const w = { tracker, work, directory, folders, chooser, modelId: model };
  await withProductBrowser(
    {
      tracker,
      directory,
      projectPath: folders.existing,
      config,
      modelId: model,
      activationCode: "composer-model-not-active",
      launchPhase: "workbench-launch",
      product: { devLane: true, fileDialog: chooser.adapter },
    },
    (browser) => browserPhases(w, receipt, browser),
  );
  receipt.refusedFolderText =
    typeof receipt.refusedFolderText === "string"
      ? receipt.refusedFolderText === REFUSED_FOLDER_TEXT
      : false;
  sealReceipt(root, "release-2-4616-composer-evidence.json", receipt);
  walkLog({ phase: "receipt", ...receipt });
}

async function main(args) {
  await withLabLock(args.root, () => withResourceGuard((signal) => walk(args, signal)));
}

await runWalkCommand(import.meta.url, { usage: USAGE, shape: SHAPE, run: main });
