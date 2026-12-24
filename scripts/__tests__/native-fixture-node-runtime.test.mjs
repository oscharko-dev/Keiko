import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installNodeRuntime } from "../../native/runtime-supervisor/linux/test-support.node-runtime.mjs";

const LIBRARY = "libnode.147.dylib";
const LINUX_LIBRARY = "libnode.so.147";

// Stands in for a Homebrew Node: it starts only with its library in `../lib`.
const LINKED_NODE = `#!/bin/sh
lib="$(/usr/bin/dirname "$0")/../lib"
[ -f "$lib/${LIBRARY}" ] || [ -f "$lib/${LINUX_LIBRARY}" ] || exit 134
`;

describe.skipIf(process.platform === "win32")("native fixture Node runtime", () => {
  let directory;
  let source;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "keiko-fixture-node-"));
    source = join(directory, "cellar/bin/node");
    mkdirSync(join(directory, "cellar/bin"), { recursive: true });
    writeFileSync(source, LINKED_NODE, { mode: 0o700 });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it.each([LIBRARY, LINUX_LIBRARY])("brings the shared library %s along", async (library) => {
    mkdirSync(join(directory, "cellar/lib/node_modules"), { recursive: true });
    writeFileSync(join(directory, "cellar/lib", library), "");
    writeFileSync(join(directory, "cellar/lib/other.dylib"), "");
    const root = join(directory, "copy");
    await expect(installNodeRuntime(source, root)).resolves.toBe(join(root, "bin/node"));
    expect(existsSync(join(root, "lib", library))).toBe(true);
    expect(existsSync(join(root, "lib/other.dylib"))).toBe(false);
  });

  it("finds the library behind a linked executable", async () => {
    mkdirSync(join(directory, "cellar/lib"));
    writeFileSync(join(directory, "cellar/lib", LIBRARY), "");
    mkdirSync(join(directory, "bin"));
    symlinkSync(source, join(directory, "bin/node"));
    const root = join(directory, "copy");
    await installNodeRuntime(join(directory, "bin/node"), root);
    expect(existsSync(join(root, "lib", LIBRARY))).toBe(true);
  });

  it("stops at once when the copied Node cannot start", async () => {
    await expect(installNodeRuntime(source, join(directory, "copy"))).rejects.toThrow(
      /does not start outside its installation; set KEIKO_NATIVE_TEST_NODE/u,
    );
  });

  it("copies a self-contained Node without a library folder", async () => {
    writeFileSync(source, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const root = join(directory, "copy");
    await installNodeRuntime(source, root);
    expect(existsSync(join(root, "lib"))).toBe(false);
  });
});
