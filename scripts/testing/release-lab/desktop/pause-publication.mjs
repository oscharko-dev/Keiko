// Preload only in a disposable installed export. The publisher already holds
// the stage open when it invokes its directory helper. Delay that invocation,
// forwarding the original arguments, request, guards and result unchanged.
import { Buffer } from "node:buffer";
import children from "node:child_process";
import { readSync, realpathSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isMainThread } from "node:worker_threads";

function pause() {
  const release = Buffer.alloc(1);
  writeSync(3, "P");
  if (readSync(0, release, 0, 1, null) !== 1 || release.toString() !== "R")
    throw new Error("desktop-publication-not-released");
}

function holdNextLink(destination) {
  const { spawnSync } = children;
  let held = false;
  children.spawnSync = (command, args, options) => {
    if (
      !held &&
      command === process.execPath &&
      options?.cwd === destination &&
      args?.length === 1 &&
      realpathSync(args[0]) === process.env.KEIKO_RELEASE_LAB_HELPER &&
      JSON.parse(options.input).operation === "link"
    ) {
      held = true;
      pause();
    }
    return spawnSync(command, args, options);
  };
  syncBuiltinESMExports();
}

if (isMainThread && process.env.KEIKO_RELEASE_LAB_PUBLICATION)
  holdNextLink(process.env.KEIKO_RELEASE_LAB_PUBLICATION);
