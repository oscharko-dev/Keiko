import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Only macOS has `codesign`; everything else runs as it does there.
vi.mock("node:child_process", async (original) => ({
  ...(await original()),
  execFileSync: vi.fn(),
}));

const SCRIPT =
  "../../native/runtime-supervisor/macos/system-extension/test-qualification-monitor.mjs";

// Stands in for the two native fixtures. Like them it refuses a socket path that `sun_path` of macOS
// cannot hold, which Node would cut short without a word.
const FIXTURE = `#!${process.execPath}
const net = require("node:net");
const args = process.argv.slice(2);
const fits = (path) => Buffer.byteLength(path) < 104;
if (args[0] === "--listener") {
  const [, socket, status] = args;
  if (!fits(socket)) process.exit(1);
  const identity = process.pid.toString(16).padStart(8, "0") + "00000000\\n";
  const server = net.createServer((peer) => {
    peer.end(JSON.stringify({ identity, status, image: __filename }));
    server.close();
  });
  server.listen(socket, () => process.stdout.write(identity));
  if (process.env.FIXTURE_FAULT === "noise") process.stderr.write("noise");
  process.stdin.on("end", () => process.exit(process.env.FIXTURE_FAULT === "exit" ? 3 : 0));
  process.stdin.resume();
} else {
  const [candidate, socket] = args;
  if (!fits(socket)) process.exit(1);
  let text = "";
  const peer = net.connect(socket);
  peer.on("data", (chunk) => (text += chunk));
  peer.on("end", () => {
    const listener = JSON.parse(text);
    const refusal =
      listener.status !== "active"
        ? "candidate monitor is not active"
        : candidate.slice(-1) !== listener.image.slice(-1)
          ? "monitor peer does not prove the candidate signature"
          : undefined;
    if (refusal === undefined) return process.stdout.write(listener.identity);
    process.stderr.write("keiko-system-extension-manager: qualification failed: " + refusal + "\\n");
    process.exitCode = 1;
  });
}
`;

describe.skipIf(process.platform === "win32")("the qualification of the runtime monitor", () => {
  const argv = process.argv;
  const folder = mkdtempSync(join(tmpdir(), "keiko-monitor-test-"));

  afterEach(() => {
    process.argv = argv;
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });

  // Each import runs the script again, with two new fixtures.
  async function qualify() {
    const fixtures = ["active", "other"].map((name) => join(folder, name));
    mkdirSync(folder, { recursive: true });
    for (const fixture of fixtures) {
      writeFileSync(fixture, FIXTURE);
      chmodSync(fixture, 0o755);
    }
    process.argv = [process.execPath, SCRIPT, ...fixtures];
    vi.resetModules();
    return import(SCRIPT);
  }

  it("reaches its sockets however long TMPDIR is", async () => {
    mkdirSync(folder, { recursive: true });
    const long = join(folder, "a-long-result-folder".repeat(6));
    mkdirSync(long);
    vi.stubEnv("TMPDIR", long);
    await expect(qualify()).resolves.toBeDefined();
  });

  it.each([
    ["exit", "monitor fixture did not close cleanly"],
    ["noise", "5 !== 0"],
  ])("fails for a listener whose fault is %s", async (fault, reason) => {
    vi.stubEnv("FIXTURE_FAULT", fault);
    await expect(qualify()).rejects.toThrow(reason);
  });
});
