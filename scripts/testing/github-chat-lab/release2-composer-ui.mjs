import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { listActivityLogFiles } from "@oscharko-dev/keiko-activity-log";
import { requireLab } from "./lab-session.mjs";
import {
  TERMINAL_RUN_STATES,
  chooseCodingModel,
  gitIn,
  readRunSnapshot,
  runIdOf,
  waitForRunAdmission,
  walkLog,
} from "./release2-walk-support.mjs";

const REPOSITORY_PICKER = "Choose coding repository";
const POLL_ATTEMPTS = 60;
const RUN_BUDGET_MS = 15 * 60_000;

export function refusalsLogged(directory) {
  const values = [];
  for (const file of listActivityLogFiles(directory)) {
    for (const row of readFileSync(file.path, "utf8").split("\n")) {
      const match = /"gitClientOperationRefusal":"([a-z-]+)"/u.exec(row);
      if (match) values.push(match[1]);
    }
  }
  return values;
}

export async function openMenu(page, wb) {
  const combo = wb.getByRole("combobox", { name: REPOSITORY_PICKER, exact: true });
  await combo.waitFor();
  await page.waitForFunction(
    (label) =>
      !globalThis.document.querySelector(`[aria-label="${label}"]`)?.hasAttribute("disabled"),
    REPOSITORY_PICKER,
  );
  await combo.click();
  const names = await page
    .getByRole("option")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
  return { combo, names };
}

export async function cloneAttempt(page, wb, url, destination) {
  await openMenu(page, wb);
  await page.getByRole("option", { name: "Clone repository…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.waitFor();
  await dialog.getByLabel("Repository URL").fill(url);
  await dialog.getByLabel("Clone to folder").fill(destination);
  await dialog.getByLabel("Clone to folder").press("Enter");
  return dialog;
}

export async function settledAlert(dialog) {
  const alert = dialog.getByRole("alert");
  await alert.waitFor({ timeout: 120_000 });
  return (await alert.innerText()).trim();
}

export async function closeDialog(dialog) {
  await dialog.press("Escape");
  await dialog.waitFor({ state: "detached" });
}

async function shownWithin(locator, name, extra) {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    if ((await extra(locator)) && (await locator.textContent())?.includes(name)) return true;
    await delay(500);
  }
  return false;
}

export function selected(wb, name) {
  const combo = wb.getByRole("combobox", { name: REPOSITORY_PICKER, exact: true });
  return shownWithin(combo, name, () => true);
}

export function branchShown(wb, branch) {
  const combo = wb.getByRole("combobox", { name: "Choose coding branch", exact: true });
  return shownWithin(combo, branch, (locator) => locator.isVisible());
}

/** The branch names the branch menu offers, from each option's accessible name, the menu closed. */
export async function offeredBranches(page, wb) {
  await wb.getByRole("combobox", { name: "Choose coding branch", exact: true }).click();
  const options = page.getByRole("listbox").filter({ visible: true }).last().getByRole("option");
  await options.first().waitFor({ timeout: 10_000 });
  const names = await options.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute("aria-label") ?? ""),
  );
  await page.keyboard.press("Escape");
  return names;
}

/** Whether the menu offers exactly the folder's local branches, each once, as Git lists them. */
export function offersEveryBranch(offered, folder) {
  const local = gitIn(folder, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
    .split("\n")
    .filter((name) => name.length > 0);
  const sorted = (names) => [...names].sort().join("\n");
  return local.length > 0 && offered.length === local.length && sorted(offered) === sorted(local);
}

/** Why a Start button stays disabled: the model, the readiness and the composer's own hint, closed words only. */
async function logStartDisabled(page, wb, start, modelId) {
  const models = wb.getByRole("combobox", { name: "Coding model" });
  const id = await start.getAttribute("aria-describedby");
  const note =
    id === null
      ? ""
      : await page
          .locator(`[id="${id}"]`)
          .textContent({ timeout: 2000 })
          .catch(() => "");
  const ready = await page.request
    .get("/api/coding-workbench/runtime/readiness?requestedMode=governed-assist")
    .then((r) => r.json())
    .catch(() => ({}));
  const known = Object.fromEntries(
    Object.entries(ready).filter(
      ([key, value]) =>
        /^(?:ready|runtimeAvailable|runtimeUnavailableReason|sourceClass|code|status|reason)$/u.test(
          key,
        ) &&
        (typeof value === "boolean" ||
          (typeof value === "string" && /^[a-z-]{1,60}$/u.test(value))),
    ),
  );
  walkLog({
    phase: "start-disabled",
    modelSelected: ((await models.textContent().catch(() => "")) ?? "").includes(modelId),
    readiness: known,
    hint: (note ?? "")
      .toLowerCase()
      .split(/[^a-z]+/u)
      .filter((word) => word.length > 2)
      .slice(0, 30),
    codeSetup: await wb
      .getByRole("region", { name: "Code setup" })
      .isVisible()
      .catch(() => false),
  });
}

/**
 * Whether a run start request was made for `folder`: its `expectedWorkspace.root` is the folder
 * the Workbench showed, and the server admits a start only in exactly that folder.
 */
export function startRequestedIn(body, folder) {
  const root = body?.expectedWorkspace?.root;
  if (typeof root !== "string" || root.length === 0) return false;
  const canonical = (path) => (existsSync(path) ? realpathSync(path) : resolve(path));
  return canonical(root) === canonical(folder);
}

async function startAdmittedRun(page, wb, modelId) {
  const start = wb.getByRole("button", { name: "Start coding run" });
  await chooseCodingModel(page, wb, modelId);
  try {
    await start.click({ trial: true, timeout: 60_000 });
  } catch (error) {
    await logStartDisabled(page, wb, start, modelId);
    throw error;
  }
  const started = waitForRunAdmission(page);
  await start.click();
  const response = await started;
  requireLab(response.ok(), "composer-run-not-admitted");
  return { id: runIdOf(await response.json()), request: response.request().postDataJSON() };
}

/** Declines every permission the read-only run asks for, until the run settles. */
async function settleRun(page, wb, id) {
  const deadline = Date.now() + RUN_BUDGET_MS;
  let state = "unknown";
  let permissionsDeclined = 0;
  while (Date.now() < deadline) {
    const snapshot = await readRunSnapshot(page, id);
    if (snapshot.state !== state) {
      state = snapshot.state;
      walkLog({ phase: "coding-run-state", state });
    }
    if (snapshot.pendingPermission) {
      const deny = wb.getByRole("button", { name: /^(Deny|Decline|Reject)/u }).first();
      if (await deny.isVisible().catch(() => false)) {
        await deny.click();
        permissionsDeclined += 1;
      }
    }
    if (TERMINAL_RUN_STATES.has(snapshot.state)) break;
    await delay(1500);
  }
  return { state, permissionsDeclined };
}

/**
 * A read-only Coding run in the selected repository: it must be started for that folder, answer,
 * and change nothing. `heading` is that repository's README heading, which no other
 * repository of the walk carries, so a matching answer proves which folder it read.
 */
export async function codingRun(page, wb, { projectPath, modelId, heading }) {
  const before = gitIn(projectPath, ["status", "--porcelain"]);
  const head = gitIn(projectPath, ["rev-parse", "HEAD"]);
  await wb
    .getByRole("textbox", { name: "Task instructions" })
    .fill(
      "Read README.md in this repository and tell me its first heading. Do not change any file.",
    );
  const { id, request } = await startAdmittedRun(page, wb, modelId);
  const { state, permissionsDeclined } = await settleRun(page, wb, id);
  // The read tool's collapsed output holds the README too; only a visible match is the answer.
  const answerNamesHeading =
    state === "succeeded" &&
    (await wb
      .getByText(heading)
      .filter({ visible: true })
      .first()
      .waitFor({ timeout: 30_000 })
      .then(
        () => true,
        () => false,
      ));
  return {
    admitted: true,
    boundToFolder: startRequestedIn(request, projectPath),
    state,
    permissionsDeclined,
    answerNamesHeading,
    unchanged:
      gitIn(projectPath, ["status", "--porcelain"]) === before &&
      gitIn(projectPath, ["rev-parse", "HEAD"]) === head,
  };
}
