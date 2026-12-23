// Upgrade lab (#4956): Knowledge Pods in the older "Local Knowledge" window (Keiko 1.5.15). A Pod is
// created with a name, connected to a folder by its path and indexed on request; its details open
// from the row's action menu. The bench reads the same record as in the newer Knowledge Pods
// window: the Pod's name and how many documents are indexed. Using a Pod happens only in the newer
// version, so this window needs no use function.
import { closeAllWindows, settled } from "./workspace-ui.mjs";

const WINDOW_TIMEOUT_MS = 60_000;
const INDEX_TIMEOUT_MS = 180_000;
// The list of Pods loads after the window opens: a Pod that has not appeared by then is missing.
const LIST_TIMEOUT_MS = 15_000;

async function localKnowledge(page) {
  await closeAllWindows(page);
  await page
    .getByRole("navigation", { name: "Primary workspace navigation" })
    .getByRole("button", { name: "Local Knowledge" })
    .click();
  const window = page.getByRole("region", { name: /^Local Knowledge(?: —|$)/u }).first();
  await window.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  // The window reopens where it was left; the list of Pods is one step back from a Pod's details.
  const back = window.getByRole("button", { name: "Back to Knowledge Pods" });
  if ((await back.count()) > 0) await back.click();
  await window
    .getByRole("heading", { name: "Knowledge Pods", level: 1 })
    .waitFor({ timeout: WINDOW_TIMEOUT_MS });
  return window;
}

/** `{ indexed, found }` from the Index status region, or undefined while it is not shown. */
async function indexedDocuments(window) {
  const status = window.getByRole("region", { name: "Index status" });
  if ((await status.count()) === 0) return undefined;
  const match = /Indexed documents\s*(\d+)\s*\/\s*(\d+)/u.exec(await status.innerText());
  return match === null ? undefined : { indexed: Number(match[1]), found: Number(match[2]) };
}

export async function seedPod(page, { name, documents, folder }) {
  const window = await localKnowledge(page);
  await window.getByRole("button", { name: "Create Knowledge Pod", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Create Knowledge Pod" });
  await dialog.getByRole("textbox", { name: "Knowledge Pod display name" }).fill(name);
  await dialog.getByRole("button", { name: "Create Knowledge Pod" }).click();
  await window.getByRole("heading", { name, level: 1 }).waitFor({ timeout: WINDOW_TIMEOUT_MS });
  await window.getByRole("textbox", { name: "Source path" }).fill(folder);
  await window.getByRole("button", { name: "Connect", exact: true }).click();
  await window.getByRole("button", { name: "Index this Knowledge Pod now" }).click();
  await settled(
    page,
    async () => (await indexedDocuments(window))?.indexed === documents,
    "the Knowledge Pod index",
    INDEX_TIMEOUT_MS,
  );
  await closeAllWindows(page);
}

export async function readPod(page, { name }) {
  const window = await localKnowledge(page);
  const actions = window.getByRole("button", {
    name: `Actions for Knowledge Pod ${name}`,
    exact: true,
  });
  const listed = await actions.waitFor({ timeout: LIST_TIMEOUT_MS }).then(
    () => true,
    () => false,
  );
  if (!listed) {
    await closeAllWindows(page);
    return undefined;
  }
  await actions.click();
  await page.getByRole("menuitem", { name: `Open details for Knowledge Pod ${name}` }).click();
  await window.getByRole("heading", { name, level: 1 }).waitFor({ timeout: WINDOW_TIMEOUT_MS });
  let counts;
  await settled(
    page,
    async () => {
      counts = await indexedDocuments(window);
      return counts !== undefined;
    },
    "the Knowledge Pod details",
  );
  await closeAllWindows(page);
  return { name, documents: counts.indexed };
}
