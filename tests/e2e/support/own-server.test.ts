import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { choosePortForServer, recordServerErrors } from "./own-server.js";

const open: ReturnType<typeof createServer>[] = [];

afterEach(() => {
  for (const server of open.splice(0)) server.close();
});

describe("choosePortForServer", () => {
  it.each([0, 0.5, 0.999_999])("stays below the automatic ports (%s)", async (value) => {
    const draws = [value];
    const port = await choosePortForServer(() => draws.shift() ?? Math.random());
    expect(port).toBeGreaterThanOrEqual(24_000);
    expect(port).toBeLessThan(32_768);
  });

  it("never returns the same port twice", async () => {
    const draws = [0.25, 0.25, 0.26];
    const next = (): number => draws.shift() ?? 0.27;
    const first = await choosePortForServer(next);
    expect(await choosePortForServer(next)).not.toBe(first);
  });

  it("passes over a port that is in use", async () => {
    const taken = 24_000 + 6_000;
    const server = createServer();
    open.push(server);
    // Another program may hold the port already; then it is in use as well.
    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
      server.once("error", () => {
        resolve();
      });
      server.listen(taken, "127.0.0.1");
    });
    const draws = [0.75];
    expect(await choosePortForServer(() => draws.shift() ?? Math.random())).not.toBe(taken);
    expect(draws).toHaveLength(0);
  });

  it("gives up with a clear message when nothing is free", async () => {
    await choosePortForServer(() => 0.1).catch(() => undefined);
    await expect(choosePortForServer(() => 0.1)).rejects.toThrow("No free loopback port");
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
