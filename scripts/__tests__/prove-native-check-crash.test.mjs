import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../prove-native-check-crash.mjs", import.meta.url));

// The fixture's own child processes work in the folder their parent started them in. Nothing from
// the command line names a file or a database.
describe("the native check crash proof's child processes", () => {
  let folder;
  let elsewhere;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "crash-proof-folder-"));
    elsewhere = mkdtempSync(join(tmpdir(), "crash-proof-elsewhere-"));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  });

  const run = (role) =>
    spawnSync(process.execPath, [script, role, join(elsewhere, "other")], {
      cwd: folder,
      encoding: "utf8",
      timeout: 20_000,
    });

  it("lets the producer end on the marker in its own folder, whatever argument follows", () => {
    writeFileSync(join(folder, "ledger.sqlite.end"), "");
    const result = run("producer");
    expect(result.stdout).toBe("readydone");
    expect(result.status).toBe(0);
  });

  it("lets the supervisor wait for its own folder's markers only", () => {
    writeFileSync(join(folder, "ledger.sqlite.end"), "");
    writeFileSync(join(folder, "ledger.sqlite.end.exit"), "");
    const result = run("supervisor");
    expect(result.status).toBe(0);
  });
});
