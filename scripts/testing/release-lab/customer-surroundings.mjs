// What else runs on a person's own computer while the Workbench works (#4931): programs that read
// every new file, an editor that follows the project, Git's own helpers, a busy processor. Each one is
// started for one way only and says at the end whether it did its part, so a way that ran without it
// counts as not measured.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, watch, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { promisify } from "node:util";
import { onBusyMachine } from "./customer-load.mjs";
import { otherProgram } from "./windows-file-identity.mjs";

const runGit = promisify(execFile);
const EDITOR_PAUSE_MS = 300;
const TRACKED_FILES = 10_000;

/** Opens every new or changed file below a folder for a while and shares it as `sharing` says. */
const readerScript = (folder, sharing, holdMs) => `
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Threading; using System.Collections.Concurrent;
public static class KeikoLabReader {
  public static int Opened;
  static readonly ConcurrentDictionary<string, bool> Busy = new ConcurrentDictionary<string, bool>();
  public static FileSystemWatcher Start(string folder, FileShare share, int holdMs) {
    ThreadPool.SetMinThreads(64, 64);
    var watcher = new FileSystemWatcher(folder);
    watcher.IncludeSubdirectories = true;
    watcher.InternalBufferSize = 65536;
    FileSystemEventHandler read = (sender, change) => ThreadPool.QueueUserWorkItem(state => {
      if (!Busy.TryAdd(change.FullPath, true)) return;
      try {
        using (var file = new FileStream(change.FullPath, FileMode.Open, FileAccess.Read, share)) {
          file.ReadByte(); Interlocked.Increment(ref Opened); Thread.Sleep(holdMs);
        }
      } catch (IOException) { } catch (UnauthorizedAccessException) { }
      finally { bool gone; Busy.TryRemove(change.FullPath, out gone); }
    });
    watcher.Created += read; watcher.Changed += read;
    watcher.Renamed += (sender, change) => read(sender, change);
    watcher.EnableRaisingEvents = true;
    return watcher;
  }
}
'@
$watcher = [KeikoLabReader]::Start('${folder.replaceAll("'", "''")}', '${sharing}', ${String(holdMs)})
'reading'
$null = [Console]::In.ReadLine()
$watcher.Dispose()
"opened $([KeikoLabReader]::Opened)"
`;

async function fileReader(folder, sharing, holdMs) {
  const { child, ended, says } = await otherProgram(
    readerScript(folder, sharing, holdMs),
    "reading",
  );
  return async () => {
    const took = says("opened ");
    child.stdin.end("\n");
    await ended;
    return (await took) && !(await says("opened 0"));
  };
}

const REFUSED =
  /permission denied|access is denied|unable to (?:create|write|unlink|rename)|could not (?:lock|write|open|rename)/iu;

/** Whether Git alone, without Keiko, can create worktrees beside the other program. */
export function plainGit(
  folder,
  git = (...args) => execFileSync("git", args, { stdio: "pipe", timeout: 60_000 }),
) {
  const root = mkdtempSync(join(folder, "plain-git-"));
  const person = ["-c", "user.name=Lab", "-c", "user.email=lab@example.invalid"];
  const answers = [];
  const attempt = (step, ...args) => {
    try {
      git("-C", root, ...args);
      answers.push(`${step} done`);
    } catch (error) {
      const refused = REFUSED.test(String(error.stderr ?? ""));
      answers.push(
        `${step} ${refused ? "refused" : "failed"} exit ${String(error.status ?? "none")}`,
      );
    }
  };
  attempt("init", "init", "--quiet");
  attempt("commit", ...person, "commit", "--quiet", "--allow-empty", "-m", "first");
  for (const name of ["one", "two", "three"])
    attempt("worktree", "worktree", "add", "--quiet", "-b", name, `${root}-${name}`);
  return answers;
}

/** Holds every new file so that nobody can rename or delete it for `holdMs`. */
async function scanner({ stateDir }, holdMs) {
  const folder = dirname(stateDir);
  const ends = await fileReader(folder, "ReadWrite", holdMs);
  process.stdout.write(`${JSON.stringify({ holdMs, plainGit: plainGit(folder) })}\n`);
  return ends;
}

const globalGit = (...args) => execFileSync("git", ["config", "--global", ...args]);

/**
 * An editor with the project open: it reads what changed and asks the person's own Git for the state
 * of the project and of the worktree again, with `more` commands of that Git behind it.
 */
function editor({ stateDir }, folders, more = []) {
  const folder = dirname(stateDir);
  let timer;
  let answered = 0;
  const ask = async () => {
    for (const cwd of folders()) {
      for (const args of [["status", "--porcelain"], ...more]) await runGit("git", args, { cwd });
      answered += 1;
    }
  };
  let last = Promise.resolve();
  const follow = watch(folder, { recursive: true }, (_event, name) => {
    if (name === null) return;
    readFile(join(folder, name)).catch(() => undefined);
    clearTimeout(timer);
    // A worktree on its way in or out has no answer yet; the next change asks again.
    timer = setTimeout(() => {
      last = last.then(ask).catch(() => undefined);
    }, EDITOR_PAUSE_MS);
  });
  // A folder that is removed below the editor is no failure of the measurement.
  follow.on("error", () => undefined);
  return async () => {
    clearTimeout(timer);
    follow.close();
    await last;
    return answered > 0;
  };
}

/** The same editor with settings in the person's own Git account, taken back after the way. */
function editorWithGit(context, folders, { settings, more, proof }) {
  for (const [name, value] of settings) globalGit(name, value);
  const close = editor(context, folders, more);
  return async () => {
    try {
      const answered = await close();
      return (await proof(folders())) && answered;
    } finally {
      for (const [name] of settings) globalGit("--unset-all", name);
    }
  };
}

/** Git's own watcher is a program that stays; it must not outlive its way. */
async function stopWatchers(folders) {
  let ran = 0;
  for (const cwd of folders) {
    const stopped = await runGit("git", ["fsmonitor--daemon", "stop"], { cwd }).then(
      () => 1,
      () => 0,
    );
    ran += stopped;
  }
  return ran > 0;
}

async function busyProcessors() {
  let release;
  const over = new Promise((resolve) => {
    release = resolve;
  });
  let share;
  const load = onBusyMachine(
    () => over,
    (measured) => {
      share = measured;
    },
  );
  load.catch(() => undefined);
  return async () => {
    release();
    await load;
    return share >= 0.8;
  };
}

function commitAll(root, folder, message) {
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("add", folder);
  git("-c", "user.name=Lab", "-c", "user.email=lab@example.invalid", "commit", "-m", message);
}

/** Committed, so that every worktree of the project has these files as well. */
function addTrackedFiles(root) {
  for (let index = 0; index < TRACKED_FILES; index += 1) {
    const folder = join(root, "assets", String(Math.floor(index / 100)));
    if (index % 100 === 0) mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${String(index)}.txt`), `Entry ${String(index)}.\n`);
  }
  commitAll(root, "assets", "Add assets");
}

/** A project whose own tests are red whatever the task does. */
function addRedTest(root) {
  const test =
    'import { test } from "node:test";\ntest("red", () => { throw new Error("red"); });\n';
  writeFileSync(join(root, "test", "red.test.js"), test);
  commitAll(root, "test", "Add a red test");
}

/**
 * `start(context, folders)` answers what ends it and says whether it took part; `folders` names the
 * project and, once there is one, its worktree. Everything else is a trait of the project.
 */
export const SURROUNDINGS = Object.freeze({
  "file-index": {
    start: ({ stateDir }) => fileReader(dirname(stateDir), "ReadWrite, Delete", 2_000),
  },
  "file-scanner": { start: (context) => scanner(context, 400) },
  "file-scanner-brief": { start: (context) => scanner(context, 60) },
  editor: { start: async (context, folders) => editor(context, folders) },
  "git-watcher": {
    start: async (context, folders) =>
      editorWithGit(context, folders, {
        settings: [
          ["core.fsmonitor", "true"],
          ["core.untrackedCache", "true"],
        ],
        proof: stopWatchers,
      }),
  },
  "git-upkeep": {
    start: async (context, folders) =>
      editorWithGit(context, folders, {
        settings: [
          ["gc.auto", "1"],
          ["maintenance.auto", "true"],
        ],
        // The answer of the editor counts only once this command had run as well.
        more: [["maintenance", "run", "--auto", "--quiet"]],
        proof: async () => true,
      }),
  },
  "busy-processors": { start: busyProcessors },
  "many-files": { addFiles: addTrackedFiles },
  "red-tests": { addFiles: addRedTest },
  "folder-name": { folder: "Jörg & Söhne" },
});
