import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { choosePortForServer, recordServerErrors } from "./own-server.js";

const open: ReturnType<typeof createServer>[] = [];

afterEach(() => {
  for (const server of open.splice(0)) server.close();
});

describe("choosePortForServer", () => {
  it.each([0, 0.5, 0.999_999])("stays below the automatic ports (%s)", async (value) => {
    const port = await choosePortForServer(() => value);
    expect(port).toBeGreaterThanOrEqual(24_000);
    expect(port).toBeLessThan(32_768);
  });

  it("never returns the same port twice", async () => {
    const first = await choosePortForServer(() => 0.25);
    expect(await choosePortForServer(() => 0.25)).not.toBe(first);
  });

  it("passes over a port that is in use", async () => {
    const taken = (await choosePortForServer(() => 0.75)) + 1;
    const server = createServer();
    open.push(server);
    const settled = Promise.race([once(server, "listening"), once(server, "error")]);
    server.listen(taken, "127.0.0.1");
    await settled;
    expect(await choosePortForServer(() => 0.75)).toBeGreaterThan(taken);
  });
});

describe("recordServerErrors", () => {
  it("names the exit code and the end of stderr", async () => {
    const child = spawn(
      process.execPath,
      ["-e", 'process.stderr.write("x".repeat(9000) + "EADDRINUSE"); process.exitCode = 1;'],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const report = await recordServerErrors(child)();
    expect(report).toMatch(/^exit code 1, signal null: x+EADDRINUSE$/u);
    expect(report.length).toBeLessThan(4_100);
  });
});
