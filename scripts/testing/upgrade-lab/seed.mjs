// Upgrade lab (#4956): the data a person creates in the old version, through the interface, and the
// record of what the old version then shows for each item. The record is compared with what the new
// version shows; only its digests ever reach a result file.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchError } from "./session/bench-error.mjs";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

/** Every check, in the order the bench verifies them. */
export const CHECK_IDS = Object.freeze([
  "model-connection",
  "settings-server",
  "settings-browser",
  "chat",
  "repository",
  "knowledge-pod",
]);

export const SEED = Object.freeze({
  token: "upgrade-lab-token",
  chatTitle: "Upgrade lab chat",
  attachmentName: "upgrade-lab-notes.txt",
  // The attachment's own text: a chat request that holds it carried the attachment to the model.
  attachmentMarker: "UPGRADE_LAB_ATTACHMENT_7F3A",
  turns: Object.freeze([
    "Upgrade lab turn one: please read the attached notes.",
    "Upgrade lab turn two.",
    "Upgrade lab turn three.",
  ]),
  continueText: "Upgrade lab turn after the upgrade.",
  probeChatTitle: "Upgrade lab model probe",
  probeText: "Upgrade lab model probe.",
  fontSize: "17",
  tabSize: "4",
  gridSteps: 4,
  repositoryName: "sample-repo",
  repositoryFile: "src/marker.txt",
  repositoryMarker: "UPGRADE_LAB_REPO_FILE",
  podName: "Upgrade lab pod",
  podDocuments: Object.freeze(["lighthouse.md", "tides.md", "ferry.md"]),
  podDamagedDocument: "tides.md",
  podQuestion: "How often is the north lighthouse lamp serviced?",
});

// A fixed author and date make the repository's commit, and so its id, the same on every run.
const COMMIT_DATE = "2026-01-01T00:00:00Z";

function createRepository(path, env) {
  mkdirSync(join(path, "src"), { recursive: true });
  writeFileSync(join(path, "src", "marker.txt"), `Upgrade lab marker: ${SEED.repositoryMarker}\n`);
  writeFileSync(join(path, "README.md"), "# Upgrade lab sample\n");
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: path,
      env: { ...env, GIT_AUTHOR_DATE: COMMIT_DATE, GIT_COMMITTER_DATE: COMMIT_DATE },
      stdio: "ignore",
      windowsHide: true,
    });
  git("init", "-q", "-b", "main");
  git("-c", "core.autocrlf=false", "add", "-A");
  git(
    "-c",
    "user.name=Upgrade Lab",
    "-c",
    "user.email=upgrade-lab@example.invalid",
    "commit",
    "-q",
    "-m",
    "init",
  );
}

/** Copies the synthetic files into the sandbox: the attachment, the repository and the Pod files. */
export function writeFixtures(sandbox) {
  const attachment = join(sandbox.workDir, SEED.attachmentName);
  copyFileSync(join(FIXTURES, "attachment", SEED.attachmentName), attachment);
  const repositoryPath = join(sandbox.workDir, SEED.repositoryName);
  createRepository(repositoryPath, sandbox.env);
  const podFolder = join(sandbox.workDir, "pod-documents");
  mkdirSync(podFolder, { recursive: true });
  const podFiles = SEED.podDocuments.map((name) => {
    const target = join(podFolder, name);
    copyFileSync(join(FIXTURES, "pod", name), target);
    return resolve(target);
  });
  return {
    attachment,
    repositoryPath: resolve(repositoryPath),
    podFolder: resolve(podFolder),
    podFiles,
  };
}

/** The names the damage needs to find the seeded items in the store. */
export function seededNames(fixtures) {
  return {
    chatTitle: SEED.chatTitle,
    repositoryPath: fixtures.repositoryPath,
    podDamagedDocument: SEED.podDamagedDocument,
  };
}

function applicable(adapter, check) {
  return adapter.missing[check] === undefined;
}

/**
 * The browser keeps these settings itself: a reload proves the old version stored them, so a value
 * it never stored is a failed seed, not a loss of the new version.
 */
async function seedBrowserSettings(ui, page) {
  await ui.seedBrowserSettings(page, { gridSteps: SEED.gridSteps });
  // What a reopened Settings window shows once every key press has landed, before the reload.
  const seeded = await ui.readBrowserSettings(page);
  await ui.reloadWorkspace(page);
  // The page applies a stored theme in an effect after its first paint: wait for it, bounded.
  const kept = await ui.settles(page, async () => {
    const stored = await ui.readBrowserSettings(page);
    return stored?.theme === seeded?.theme && stored?.grid === seeded?.grid;
  });
  if (!kept) {
    throw new BenchError("seed", "the old version did not keep its browser settings over a reload");
  }
}

/**
 * The chat with its attachment and turns. The reopened chat shows no attachment, so the attachment is
 * proven by use: the first turn must carry it to the model, and so must a later turn, from the
 * stored chat. A version that never sends it again is a failed seed, never a later loss.
 */
async function seedChat(ui, page, { attachment, markedRequests }) {
  // The count starts once the file is attached, so a request of the attaching itself is not counted.
  const marked = [];
  const note = () => {
    marked.push(markedRequests());
  };
  await ui.seedChat(page, {
    title: SEED.chatTitle,
    attachment,
    turns: SEED.turns,
    beforeFirstTurn: note,
    afterTurn: note,
  });
  if (marked.length !== SEED.turns.length + 1 || marked[1] <= marked[0]) {
    throw new BenchError("seed", "the old version did not send the attachment with the first turn");
  }
  if (marked.at(-1) <= marked.at(-2)) {
    throw new BenchError(
      "seed",
      "the old version did not send the stored attachment with a later turn",
    );
  }
}

/**
 * Creates every item the old version has, through its interface. `markedRequests()` counts the chat
 * requests that carried the attachment's marker.
 */
export async function seedThroughUi({ page, adapter, mockBaseUrl, fixtures, markedRequests }) {
  const { ui } = adapter;
  await ui.setupGateway(page, { baseUrl: mockBaseUrl, token: SEED.token });
  await ui.waitForWorkspace(page);
  await ui.closeAllWindows(page);
  if (applicable(adapter, "settings-server")) {
    await ui.seedServerSettings(page, { fontSize: SEED.fontSize, tabSize: SEED.tabSize });
  }
  if (applicable(adapter, "settings-browser")) await seedBrowserSettings(ui, page);
  // The chat is created before the repository is added, so it belongs to the start folder's project
  // and the repository's damage cannot reach it.
  if (applicable(adapter, "chat")) {
    await seedChat(ui, page, { attachment: fixtures.attachment, markedRequests });
  }
  if (applicable(adapter, "repository"))
    await ui.seedRepository(page, { path: fixtures.repositoryPath });
  if (applicable(adapter, "knowledge-pod")) {
    await ui.seedPod(page, {
      name: SEED.podName,
      documents: SEED.podDocuments.length,
      folder: fixtures.podFolder,
    });
  }
}

const READERS = Object.freeze({
  "model-connection": (ui, page) => ui.readModelConnection(page),
  "settings-server": (ui, page) => ui.readServerSettings(page),
  "settings-browser": (ui, page) => ui.readBrowserSettings(page),
  chat: (ui, page) => ui.readChat(page, { title: SEED.chatTitle }),
  repository: (ui, page) => ui.readRepository(page, { name: SEED.repositoryName }),
  "knowledge-pod": (ui, page) => ui.readPod(page, { name: SEED.podName }),
});

/** Reads one item as the version in front of the bench shows it. */
export function readItem(check, adapter, page) {
  return READERS[check](adapter.ui, page);
}

const userSetting = (setting, value) => setting?.value === value && setting.scope === "user";

function seededChat(record) {
  const turns = record?.turns ?? [];
  if (record?.title !== SEED.chatTitle || turns.length !== SEED.turns.length * 2) return false;
  return SEED.turns.every((turn, index) => {
    const answer = turns[index * 2 + 1];
    // A turn closed before its answer arrived is stored as cancelled, without the answer.
    return (
      turns[index * 2].startsWith(turn) && answer.length > 0 && !/\bcancell?ed\b/iu.test(answer)
    );
  });
}

/** Whether what the old version shows is what the bench seeded: a wrong read is no expectation. */
export const SEEDED = Object.freeze({
  "model-connection": (record) =>
    record?.connected === true &&
    record.model === "e2e-chat-model" &&
    record.active === true &&
    record.tools === true,
  "settings-server": (record) =>
    userSetting(record?.fontSize, SEED.fontSize) && userSetting(record?.tabSize, SEED.tabSize),
  "settings-browser": (record) =>
    record?.theme === "light" && typeof record.grid === "string" && record.grid !== "",
  chat: seededChat,
  repository: (record) =>
    record?.name === SEED.repositoryName &&
    record.branch === "main" &&
    /^init [0-9a-f]{7,40}$/u.test(record.head),
  "knowledge-pod": (record) =>
    record?.name === SEED.podName && record.documents === SEED.podDocuments.length,
});

/**
 * What the old version shows for every item it has, right after the seed. A record that does not
 * show the seed is a failed seed, never a later loss of the new version.
 */
export async function readExpected({ page, adapter }) {
  const expected = {};
  for (const check of CHECK_IDS) {
    if (!applicable(adapter, check)) continue;
    const record = await readItem(check, adapter, page); // NOSONAR typescript:S9382 -- one browser page, one read at a time
    if (!SEEDED[check](record)) {
      throw new BenchError("seed", `the old version does not show the seeded ${check}`);
    }
    expected[check] = record;
  }
  return expected;
}
