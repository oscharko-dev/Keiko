import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainModule } from "../../lib/is-main-module.mjs";

// True when this lab script was started directly. A checkout may be reached through a link, and Node
// can resolve `import.meta.url` (its default) or keep it as typed (`--preserve-symlinks-main`).
// Compare the real file on both sides, or a linked check skips its body and exits 0. The shared
// helper stays unchanged here because its source is part of the measured performance toolchain.
export function isLabEntryPoint(moduleUrl, entry = process.argv[1]) {
  if (entry === undefined || !moduleUrl.startsWith("file:")) return isMainModule(moduleUrl, entry);
  const module = pathToFileURL(realEntry(fileURLToPath(moduleUrl))).href;
  return isMainModule(module, realEntry(entry));
}

function realEntry(entry) {
  try {
    return realpathSync(entry);
  } catch (error) {
    // `node -` and embedded runtimes name an entry that is no file.
    if (["ENOENT", "ENOTDIR"].includes(error?.code)) return entry;
    throw error;
  }
}
