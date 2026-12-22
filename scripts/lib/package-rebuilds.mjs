// Tells which repository commands build the packages again (docs/qa/local-ci.md).
//
// A build rewrites every `dist` folder. A command that loads the packages meanwhile reads half-written
// files and fails, so such a command must not run next to another one. The build can be hidden behind
// npm scripts, workspaces, Node scripts, their imports and the programs they start. All of them are
// read, and any mention of a build outside a comment counts: a false hit only costs time, a missed one
// makes a correct tree red by chance.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const BUILD = /build:packages|build-packages\.mjs|\btsc -b\b|"-b"|"run",\s*"build"|next build/u;
const SCOPE = "@oscharko-dev/";
const NPM_RUN =
  /npm (?:(?:--workspace|--prefix|-w)[ =](?<before>\S+) )?run (?:-s )?(?<name>[\w:-]+)(?: (?:--workspace|-w)[ =](?<after>\S+))?/gu;
const SPAWNED_RUN = /"run",\s*"(?<name>[\w:-]+)"/gu;
const SCRIPT_FILE = /\bscripts\/[\w./-]+\.mjs/gu;
const SPAWNED_FILE = /execPath,\s*\[\s*"(?<file>scripts\/[\w./-]+\.mjs)"/gu;
const IMPORT = /(?:from|import) "(?<file>\.[^"]+\.mjs)"/gu;

function folderOf(workspace, folder) {
  if (workspace === undefined) return folder;
  return workspace.startsWith(SCOPE) ? join("packages", workspace.slice(SCOPE.length)) : ".";
}

/** The npm scripts a command or a Node script starts, with those npm adds before and after each. */
function npmScripts(root, { text, folder, file }) {
  // In a source file `npm run x` is a message to the reader, not a start.
  const named = [...text.matchAll(file === undefined ? NPM_RUN : SPAWNED_RUN)].map(
    ({ groups }) => ({
      name: groups.name,
      folder: folderOf(groups.before ?? groups.after, folder),
    }),
  );
  return named.flatMap(({ name, folder: at }) => {
    const manifest = join(root, at, "package.json");
    const scripts = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).scripts : {};
    return [`pre${name}`, name, `post${name}`]
      .filter((key) => scripts?.[key] !== undefined)
      .map((key) => ({ id: `${at} ${key}`, text: scripts[key], folder: at }));
  });
}

function scriptPaths({ text, file }) {
  if (file === undefined) return [...text.matchAll(SCRIPT_FILE)].map(([path]) => path);
  return [
    ...[...text.matchAll(SPAWNED_FILE)].map(({ groups }) => groups.file),
    ...[...text.matchAll(IMPORT)].map(({ groups }) => join(dirname(file), groups.file)),
  ];
}

/** The Node scripts a command names, or a Node script imports or starts, without their comments. */
function nodeScripts(root, entry) {
  return scriptPaths(entry)
    .filter((path) => existsSync(join(root, path)))
    .map((path) => {
      const lines = readFileSync(join(root, path), "utf8").split("\n");
      const source = lines.filter((line) => !/^(?:\/\/|\*)/u.test(line.trimStart())).join("\n");
      return { id: path, text: source, folder: ".", file: path };
    });
}

/** True when the command, or anything it starts in the checkout at `root`, builds the packages. */
export function rebuildsPackages(command, root) {
  const seen = new Set();
  const open = [{ text: command, folder: "." }];
  for (const entry of open) {
    if (BUILD.test(entry.text)) return true;
    for (const next of [...npmScripts(root, entry), ...nodeScripts(root, entry)]) {
      if (!seen.has(next.id)) open.push(next);
      seen.add(next.id);
    }
  }
  return false;
}
