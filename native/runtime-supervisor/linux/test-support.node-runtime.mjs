import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

// A package manager may build Node against a shared library beside its `bin` directory. Homebrew
// loads it as `@loader_path/../lib/libnode.<abi>.dylib`. The nodejs.org binary has none.
const SHARED_NODE_LIBRARY = /^libnode\.(?:\d+\.dylib|so\.\d+)$/u;

async function sharedNodeLibraries(directory) {
  try {
    return (await readdir(directory)).filter((name) => SHARED_NODE_LIBRARY.test(name));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** Copy a Node executable to `<root>/bin/node` with the shared library it needs, and start it. */
export async function installNodeRuntime(source, root) {
  const executable = join(root, "bin/node");
  const libraries = join(dirname(await realpath(source)), "../lib");
  await mkdir(dirname(executable), { recursive: true, mode: 0o700 });
  await copyFile(source, executable);
  await chmod(executable, 0o700);
  for (const name of await sharedNodeLibraries(libraries)) {
    await mkdir(join(root, "lib"), { recursive: true, mode: 0o700 });
    await copyFile(join(libraries, name), join(root, "lib", name));
  }
  // Without this check, a Node that cannot start only shows up as an update that never arrives.
  try {
    await promisify(execFile)(executable, ["--version"], { env: {}, timeout: 30_000 });
  } catch (error) {
    throw new Error(
      "the copied Node.js does not start outside its installation; set KEIKO_NATIVE_TEST_NODE to a nodejs.org binary",
      { cause: error },
    );
  }
  return executable;
}
