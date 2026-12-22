// Temporary: asks the installed package of a candidate on real NTFS as a standard account.
// 1. Changes one existing file three times and prints the creation times and leftovers.
// 2. Times each step that prepares the private copy of the helper after a run lost it.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const [installed, logFile] = process.argv.slice(2);
const modules = join(installed, "node_modules", "@oscharko-dev");
const bundled = join(modules, "keiko", "node_modules", "@oscharko-dev");
const load = (name, file) => import(pathToFileURL(join(bundled, name, "dist", file)).href);
const lines = [];
const print = (value) => {
  lines.push(typeof value === "string" ? value : JSON.stringify(value));
  console.log(lines.at(-1));
  if (logFile) writeFileSync(logFile, `${lines.join("\n")}\n`);
};
const born = (path) => {
  const { birthtimeNs, ctimeNs, mtimeNs, ino } = lstatSync(path, { bigint: true });
  return {
    birth: String(birthtimeNs),
    ctime: String(ctimeNs),
    mtime: String(mtimeNs),
    id: String(ino),
  };
};
const causes = (error) => {
  const chain = [];
  for (let at = error; at instanceof Error && chain.length < 6; at = at.cause)
    chain.push(`${at.name}${at.code ? ` ${at.code}` : ""}: ${at.message}`);
  return chain;
};

function plainNames(root) {
  const [target, aside, next] = ["plain.txt", "aside.tmp", "next.tmp"].map((name) =>
    join(root, name),
  );
  writeFileSync(target, "old\n");
  const old = born(target).birth;
  return async () => {
    await sleep(500);
    writeFileSync(next, "new\n");
    const source = born(next).birth;
    renameSync(target, aside);
    closeSync(openSync(target, "wx"));
    const placeholder = born(target).birth;
    renameSync(next, target);
    print({
      plain: "rename away, placeholder, rename over",
      old,
      source,
      placeholder,
      result: born(target).birth,
      keepsSource: born(target).birth === source,
    });
    rmSync(aside);
  };
}

async function edits(root) {
  const { applyPatch } = await load("keiko-tools", "index.js");
  const file = join(root, "existing.txt");
  writeFileSync(file, "line 0\n");
  print({ created: born(file) });
  for (const [turn, wait] of [
    [1, 0],
    [2, 3_000],
    [3, 20_000],
    [4, 0],
    [5, 0],
  ]) {
    await sleep(wait);
    const before = born(file);
    const diff = `--- a/existing.txt\n+++ b/existing.txt\n@@ -1 +1 @@\n-line ${turn - 1}\n+line ${turn}\n`;
    let answer;
    let rollback;
    const began = performance.now();
    try {
      answer = applyPatch({ root }, diff, {
        applyEnabled: true,
        signal: new globalThis.AbortController().signal,
        onRollback: (outcome) => {
          rollback = outcome;
        },
      });
    } catch (error) {
      answer = { failed: causes(error) };
    }
    print({
      edit: turn,
      waitedMs: wait,
      ms: Math.round(performance.now() - began),
      answer,
      rollback,
      before,
      after: existsSync(file) ? born(file) : "missing",
      content: existsSync(file) ? readFileSync(file, "utf8").trim() : "missing",
      names: readdirSync(root).map((name) => name.replace(/[0-9a-f-]{36}/u, "<id>")),
    });
  }
}

async function timed(steps, name, action) {
  const began = performance.now();
  try {
    return await action();
  } finally {
    steps[name] = Math.round(performance.now() - began);
  }
}

function reconcile(program) {
  return new Promise((resolve) => {
    const child = spawn(program, ["--reconcile", randomBytes(16).toString("hex")], {
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
    });
    for (const stream of child.stdio) stream?.on("error", () => undefined).resume?.();
    child.once("error", (error) => resolve(`error ${error.code}`));
    child.once("exit", (code) => resolve(`exit ${code}`));
  });
}

async function helperCopies() {
  const { prepareVerifiedHelperExecutionCopy } = await load(
    "keiko-server",
    "coding-runtime/nativeRuntimeProcessBackend.js",
  );
  const { prepareWindowsHelperCopyCustody } = await load(
    "keiko-server",
    "coding-runtime/windowsHelperCopyCustody.js",
  );
  const { assertWindowsLocalVolumeAsync } = await load("keiko-security", "windows-local-volume.js");
  const runtime = join(modules, "keiko-coding-runtime-win32-x64");
  const name = readdirSync(runtime, { recursive: true }).find((entry) =>
    entry.endsWith("keiko-runtime-supervisor.exe"),
  );
  const helper = join(runtime, name);
  const digest = createHash("sha256").update(readFileSync(helper)).digest("hex");
  const signal = new globalThis.AbortController().signal;
  for (let turn = 1; turn <= 10; turn += 1) {
    const steps = { turn };
    const correlationId = randomUUID();
    try {
      const copy = await timed(steps, "wholeCopy", () =>
        prepareVerifiedHelperExecutionCopy(helper, digest, { signal, correlationId }),
      );
      steps.answer = await timed(steps, "helperAnswer", () => reconcile(copy.path));
      await timed(steps, "cleanup", () => copy.cleanup());
      await timed(steps, "aloneLocalVolume", () =>
        assertWindowsLocalVolumeAsync(homedir(), signal, {}),
      );
      await timed(steps, "aloneVolumeAndFolders", () =>
        prepareWindowsHelperCopyCustody(signal, correlationId),
      );
    } catch (error) {
      steps.failed = causes(error);
    }
    print(steps);
  }
}

const root = mkdtempSync(join(homedir(), "keiko-lab-"));
try {
  print({
    platform: process.platform,
    node: process.version,
    package:
      dirname(bundled) !== "" &&
      JSON.parse(readFileSync(join(modules, "keiko", "package.json"), "utf8")).version,
  });
  await plainNames(root)();
  await edits(root);
  if (process.platform === "win32") await helperCopies();
} catch (error) {
  print({ broke: causes(error) });
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
