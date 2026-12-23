// An ordinary folder, no Git repository, in a new Workbench window whose list of projects does not
// arrive (#4931). Keiko cannot know there whether a worktree is possible, so a person who asks for one
// must not end in their own folder.
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import { WORKTREE_SHOWN, withPersonsWindow } from "./customer-window.mjs";

const FOLDER = "ordinary";
const FILE = "notes.txt";
const TEXT = "The person's own notes.\n";
const LIST = "/api/projects";
/** The window gives a list up after 15 seconds, so a later one never reaches it. */
const SLOW_MS = 12_000;
const SETTLE_MS = 15_000;

function ordinaryFolder({ repository }) {
  const folder = join(dirname(repository), FOLDER);
  mkdirSync(folder);
  writeFileSync(join(folder, FILE), TEXT);
  return realpathSync(folder);
}

const isUntouched = (folder) =>
  readdirSync(folder).join() === FILE && readFileSync(join(folder, FILE), "utf8") === TEXT;

/** The requests by which the window makes the person's folder its place of work. */
function boundFolders(page) {
  const bound = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "POST" && pathname.startsWith("/api/task-workspaces/"))
      bound.push(pathname);
  });
  return bound;
}

/**
 * Holds the list of projects back; `asked` and `arrived` count the window's requests and answers.
 * `boundBefore` is what the window had bound when the first answer that reached it went out.
 */
async function withholdList(page, slow, bound) {
  const list = { asked: 0, arrived: 0, boundBefore: undefined };
  await page.route(
    (url) => url.pathname === LIST,
    async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      list.asked += 1;
      if (!slow) return route.abort();
      await sleep(SLOW_MS);
      // A page that was left in the meantime no longer takes the answer.
      const answer = await route.fetch().catch(() => undefined);
      if (!answer?.ok()) return route.abort().catch(() => undefined);
      if (list.arrived === 0) list.boundBefore = [...bound];
      await route.fulfill({ response: answer }).then(
        () => (list.arrived += 1),
        () => undefined,
      );
    },
  );
  return list;
}

/** What "Work in" lets a person do; choosing waits until Keiko had time to act on it. */
async function askForWorktree(window, workbench) {
  const field = window.getByRole("combobox", { name: "Work in" });
  if (!(await field.isVisible())) return "not-shown";
  if (await field.isDisabled()) return "locked";
  try {
    await workbench.chooseOption(window.page(), "Work in", WORKTREE_SHOWN);
    return "chosen";
  } catch (error) {
    await window.page().keyboard.press("Escape");
    return error.message.includes("no option is labelled") ? "not-listed" : "broke";
  }
}

/** What the window shows and has asked the server for at this moment, then the person's choice. */
async function look({ window, workbench, watched: { list } }) {
  const { arrived } = list;
  const showsFolder = (await window.innerText()).includes(FOLDER);
  return { arrived, showsFolder, choice: await askForWorktree(window, workbench) };
}

/** The person opens the folder and asks for a worktree, and once more later. */
export async function useFolderWindow(server, { slow }) {
  const folder = ordinaryFolder(server);
  const session = await server.pair();
  const registered = await session.request("POST", LIST, { path: folder });
  const facts = await withPersonsWindow(server, folder, {
    watch: async (page) => {
      const bound = boundFolders(page);
      return { bound, list: await withholdList(page, slow, bound) };
    },
    work: async (person) => {
      const first = await look(person);
      await person.picture("without-the-list.png");
      await sleep(SETTLE_MS);
      const later = await look(person);
      await sleep(SETTLE_MS);
      await person.picture("at-the-end.png");
      const { bound, list } = person.watched;
      const { asked, boundBefore = bound } = list;
      return { first, later, asked, bound: boundBefore, text: await person.window.innerText() };
    },
  });
  return { ...facts, slow, registered: registered.status, untouched: isUntouched(folder) };
}
