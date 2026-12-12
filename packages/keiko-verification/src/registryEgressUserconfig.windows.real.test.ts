// #4673: the Windows qualification of the install's npm user configuration, nothing mocked. Keiko's
// owner-private DACL and its descriptor inspection run for real, and the npm that ships with this
// Node.js reads the proxy from the protected file. Runs only on a Windows host.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SecurityLogEvent } from "@oscharko-dev/keiko-security";
import { writeRegistryEgressUserconfig } from "./registryEgressUserconfig.js";

const parents: string[] = [];

afterEach(() => {
  for (const parent of parents.splice(0)) rmSync(parent, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("Windows npm user configuration custody", () => {
  it("protects the credential and npm still reads its proxy", () => {
    const parent = mkdtempSync(join(tmpdir(), "keiko-npm-userconfig-"));
    parents.push(parent);
    const events: SecurityLogEvent[] = [];
    const proxy = { url: "http://127.0.0.1:4873", credential: "d".repeat(64) };
    const userconfig = writeRegistryEgressUserconfig(parent, proxy, {
      securityLogSink: { write: (event): void => void events.push(event) },
    });
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    const read = execFileSync(
      process.execPath,
      [npmCli, "config", "get", "proxy", "--userconfig", userconfig],
      { encoding: "utf8", windowsHide: true },
    ).trim();
    expect(read).toBe(`http://keiko:${"d".repeat(64)}@127.0.0.1:4873/`);
    expect(events.filter((event) => event.level === "error")).toEqual([]);
  }, 60_000);
});
