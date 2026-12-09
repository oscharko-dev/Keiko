import { Buffer } from "node:buffer";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { assertLabRepository, labApi } from "./lab-api.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { loadLabSession } from "./lab-session.mjs";
import { createPod } from "./pods-browser.mjs";
import {
  credentialScanClean,
  filesHoldingCredential,
  noGhSpawned,
} from "./release2-workbench-drive.mjs";
import { withResourceGuard } from "./resources.mjs";
import {
  branchShown,
  cloneAttempt,
  closeDialog,
  codingRun,
  offeredBranches,
  offersEveryBranch,
  openMenu,
  refusalsLogged,
  selected,
  settledAlert,
} from "./release2-composer-ui.mjs";
import {
  commitFile,
  configureGitIdentity,
  failWalk,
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
const REFUSED_FOLDER_TEXT = "Keiko may not use this folder.";

// Each folder names itself in its README's first heading, so a run's answer proves which folder
// it read: a run left on `existing` while `notes` is selected names the wrong heading.
function syntheticRepository(path, branch, heading) {
  mkdirSync(path, { recursive: true });
  gitIn(path, ["init", "--quiet", `--initial-branch=${branch}`]);
  configureGitIdentity(path);
  commitFile(
    path,
    "README.md",
    `# ${heading}\n\nNothing here is real.\n`,
    "Initial synthetic commit",
  );
}

export function composerFolders(work) {
  const existing = join(work, "existing");
  syntheticRepository(existing, "main", "Synthetic existing folder");
  const notes = join(work, "notes");
  syntheticRepository(notes, "main", "Synthetic notes folder");
  // A second local branch, so the branch menu must list more than the checked-out one.
  gitIn(notes, ["branch", "notes-draft"]);
  const occupied = join(work, "occupied");
  mkdirSync(occupied);
  writeFileSync(join(occupied, "keep.txt"), "occupied\n");
  const refused = join(work, ".ssh");
  mkdirSync(refused);
  return { existing, notes, occupied, refused, cloneTarget: join(work, "lab-clone") };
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
  dialog = await cloneAttempt(page, wb, w.labUrl, folders.occupied);
  receipt.occupiedText = (await settledAlert(dialog)).startsWith(
    "A folder with this name already exists there.",
  );
  receipt.occupiedUntouched =
    readFileSync(join(folders.occupied, "keep.txt"), "utf8") === "occupied\n";
  await closeDialog(dialog);
}

/** The README's first heading: the answer of a run that read this repository names it. */
export function firstHeading(folder) {
  const line = readFileSync(join(folder, "README.md"), "utf8")
    .split("\n")
    .find((row) => row.startsWith("# "));
  return line === undefined ? "" : line.slice(2).trim();
}

// The private lab repository is cloned through the GitHub Pod that holds it; a Coding run then
// works in the clone while it is selected.
async function cloneAndOpen(w, receipt) {
  const { page, wb, folders, chooser } = w;
  w.tracker.phase = "clone";
  const dialog = await cloneAttempt(page, wb, w.labUrl, folders.cloneTarget);
  await dialog.waitFor({ state: "detached", timeout: 180_000 });
  receipt.cloneSelected = await selected(wb, basename(folders.cloneTarget));
  const cloneBranch = gitIn(folders.cloneTarget, ["rev-parse", "--abbrev-ref", "HEAD"]);
  receipt.cloneBranchShown = await branchShown(wb, cloneBranch);
  receipt.cloneBranchesListed = offersEveryBranch(
    await offeredBranches(page, wb),
    folders.cloneTarget,
  );
  receipt.cloneRemoteMatches =
    gitIn(folders.cloneTarget, ["remote", "get-url", "origin"]) === w.labUrl;
  receipt.cloneRegistered = await registered(page, folders.cloneTarget);
  w.tracker.phase = "clone-coding-run";
  const heading = firstHeading(folders.cloneTarget);
  receipt.cloneHeadingKnown = heading.length > 0;
  receipt.cloneCodingRun = await codingRun(page, wb, {
    projectPath: folders.cloneTarget,
    modelId: w.modelId,
    heading,
  });

  w.tracker.phase = "open-folder";
  chooser.next = { cancelled: false, paths: [folders.notes] };
  await openMenu(page, wb);
  await page.getByRole("option", { name: "Open folder…", exact: true }).click();
  receipt.openSelected = await selected(wb, "notes");
  receipt.openBranchShown = await branchShown(wb, "main");
  receipt.openBranchesListed = offersEveryBranch(await offeredBranches(page, wb), folders.notes);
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
  w.tracker.phase = "pod";
  await createPod(page, w.session.reviewerToken, w.repo.full_name);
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
  receipt.codingRun = await codingRun(page, w.wb, {
    projectPath: w.folders.notes,
    modelId: w.modelId,
    heading: firstHeading(w.folders.notes),
  });
  w.tracker.phase = "activity-log";
  receipt.loggedRefusals = refusalsLogged(w.directory);
}

export const COMPOSER_FLAGS = [
  "menuEndsWithActions",
  "invalidUrlText",
  "occupiedText",
  "occupiedUntouched",
  "cloneSelected",
  "cloneBranchShown",
  "cloneBranchesListed",
  "cloneRemoteMatches",
  "cloneRegistered",
  "cloneHeadingKnown",
  "openSelected",
  "openBranchShown",
  "openBranchesListed",
  "openRegistered",
  "openNoDialogLeft",
  "refusedFolderText",
  "refusedFolderPathNotEchoed",
  "refusedFolderStillSelectedNotes",
  "noGitHubCli",
];
export const LOGGED_REFUSALS = ["repository-url-invalid", "destination-exists", "folder-denied"];

const runHolds = (run) =>
  run?.admitted === true &&
  run.boundToFolder === true &&
  run.state === "succeeded" &&
  run.answerNamesHeading === true &&
  run.unchanged === true;

/** Every observation the walk requires, read from the sealed receipt alone. */
export function composerHolds(receipt) {
  return (
    COMPOSER_FLAGS.every((flag) => receipt[flag] === true) &&
    receipt.chooserOpened > 0 &&
    runHolds(receipt.cloneCodingRun) &&
    runHolds(receipt.codingRun) &&
    LOGGED_REFUSALS.every((code) => receipt.loggedRefusals?.includes(code)) &&
    credentialScanClean(receipt.credentialFiles)
  );
}

async function walk({ root, model, tracker }, session, signal) {
  tracker.phase = "model-probe";
  const config = await localGatewayConfig(model);
  signal.throwIfAborted();
  const repo = await assertLabRepository(
    labApi(session.reviewerToken, { signal }),
    session.repository,
  );
  const receipt = { issue: 4616, model, build: repositoryBuild() };
  const work = privateWorkFolder(root, "release2-composer-work");
  const directory = privateWorkFolder(root, "release2-composer-4616");
  const folders = composerFolders(work);
  const chooser = scriptedFileChooser();
  const labUrl = `https://github.com/${repo.full_name}.git`;
  const w = { tracker, work, directory, folders, chooser, modelId: model, session, repo, labUrl };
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
  // After the product stopped: neither its state nor the clone may hold the Pod's credential.
  const secrets = [
    session.reviewerToken,
    Buffer.from(`x-access-token:${session.reviewerToken}`).toString("base64"),
  ];
  receipt.credentialFiles = filesHoldingCredential(secrets, [directory, work]);
  receipt.noGitHubCli = noGhSpawned(directory);
  receipt.passed = composerHolds(receipt);
  sealReceipt(root, "release-2-4616-composer-evidence.json", receipt);
  walkLog({ phase: "receipt", ...receipt });
}

async function main(args) {
  const session = loadLabSession(args.root);
  try {
    await withLabLock(args.root, () => withResourceGuard((signal) => walk(args, session, signal)));
  } catch (error) {
    // The Pod's token is the one secret this walk holds; a failure line never carries it.
    failWalk(args.tracker, error, {
      redact: [
        [session.reviewerToken, "<redacted>"],
        [args.root, "<lab>"],
      ],
    });
  }
}

await runWalkCommand(import.meta.url, { usage: USAGE, shape: SHAPE, run: main });
