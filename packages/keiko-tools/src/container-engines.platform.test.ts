// A Docker that answers but runs Windows containers cannot run the Linux step image: it counts as
// not installed, so the step goes to the host's next backend and is never reported as a failed check.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localDockerEngineAnswer } from "./container-engines.js";

const servers: Server[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise((resolve) => server.close(resolve));
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function engine(ostype: string | undefined): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), "keiko-ostype-"));
  folders.push(folder);
  const server = createServer((_request, response) => {
    response.writeHead(200, ostype === undefined ? {} : { Ostype: ostype });
    response.end("OK");
  });
  servers.push(server);
  const path = join(folder, "engine.sock");
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return path;
}

// The named pipe form is exercised with a socket path behind the same `npipe://` prefix.
describe.skipIf(process.platform === "win32")("an engine for another container platform", () => {
  it.each(["unix://", "npipe://"])(
    "is not served for Windows containers over %s",
    async (scheme) => {
      const path = await engine("windows");
      expect(await localDockerEngineAnswer(`${scheme}${path}`)).toBe("foreign-platform");
    },
  );

  it.each(["unix://", "npipe://"])("is served for Linux containers over %s", async (scheme) => {
    const path = await engine("linux");
    expect(await localDockerEngineAnswer(`${scheme}${path}`)).toBe("answered");
  });

  it("keeps a resolved named pipe that cannot be asked", async () => {
    expect(await localDockerEngineAnswer("npipe:////./pipe/keiko-absent", 200)).toBe("answered");
  });
});
