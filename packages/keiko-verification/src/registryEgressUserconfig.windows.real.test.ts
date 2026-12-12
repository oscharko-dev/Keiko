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

// A proxy or npm option inherited from the host would shadow the file under test.
function npmEnvironmentWithoutProxyOverrides(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:npm_config_|https?_proxy$|no_proxy$)/iu.test(name),
    ),
  );
}

describe.skipIf(process.platform !== "win32")("Windows npm user configuration custody", () => {
  it("protects the credential and npm still reads its proxy", () => {
    const parent = mkdtempSync(join(tmpdir(), "keiko-npm-userconfig-"));
    parents.push(parent);
    const events: SecurityLogEvent[] = [];
    const proxy = { url: "http://127.0.0.1:4873", credential: "d".repeat(64) };
    const userconfig = writeRegistryEgressUserconfig(parent, proxy, {
      securityLogSink: { write: (event): void => void events.push(event) },
    }).path;
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    // npm refuses `config get` for a credential-bearing option, so the proof reads the redacted
    // listing: npm opened the protected file and parsed the proxy from it, credential masked.
    const listing = execFileSync(
      process.execPath,
      [npmCli, "config", "ls", "--userconfig", userconfig],
      {
        encoding: "utf8",
        windowsHide: true,
        env: npmEnvironmentWithoutProxyOverrides(),
      },
    );
    expect(listing).toContain('proxy = "http://keiko:***@127.0.0.1:4873/"');
    expect(listing).not.toContain("d".repeat(64));
    expect(events.filter((event) => event.level === "error")).toEqual([]);
  }, 60_000);
});
