// Times `keiko start` of published releases: the first start of a fresh installation and the one
// after it. The start timeout is raised far above the default, so a slow start is measured.
import { execSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";

const VERSIONS = ["1.8.2", "1.9.0"];
const ROUNDS = 5;
const env = { ...process.env, KEIKO_OS_KEYCHAIN: "off" };

function timed(bin, command, stateDir, cwd) {
  const flags = ["--host", "127.0.0.1", "--port", "4792", "--state-dir", stateDir];
  const extra = command === "start" ? ["--no-open", "--start-timeout", "240"] : [];
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [bin, command, ...flags, ...extra], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 300_000,
  });
  if (result.status !== 0) throw new Error(`keiko ${command} failed: ${result.stderr}`);
  return { startedAt, ms: Date.now() - startedAt };
}

function timeline(stateDir, since) {
  return activityLogLines(stateDir)
    .filter((line) => Date.parse(line.ts) >= since)
    .sort((left, right) => Date.parse(left.ts) - Date.parse(right.ts))
    .map((line) => `${Date.parse(line.ts) - since} ${line.op}`);
}

const results = [];
for (let round = 1; round <= ROUNDS; round += 1) {
  for (const version of round % 2 === 1 ? VERSIONS : VERSIONS.toReversed()) {
    const prefix = mkdtempSync(join(tmpdir(), "keiko-start-install-"));
    // SECURITY-SHELL-OK: the version is one of the two constants above.
    execSync(
      `npm install --prefix "${prefix}" --no-audit --no-fund @oscharko-dev/keiko@${version}`,
      {
        stdio: "ignore",
      },
    );
    const bin = join(prefix, "node_modules", "@oscharko-dev", "keiko", "dist", "cli", "index.js");
    const stateDir = mkdtempSync(join(homedir(), ".keiko-start-timing-"));
    const cwd = mkdtempSync(join(tmpdir(), "keiko-start-cwd-"));
    for (const start of ["first", "second"]) {
      const { startedAt, ms } = timed(bin, "start", stateDir, cwd);
      const lines = timeline(stateDir, startedAt);
      timed(bin, "stop", stateDir, cwd);
      results.push({ version, round, start, ms });
      console.log(JSON.stringify({ version, round, start, ms }));
      if (ms > 12_000)
        console.log(
          `SLOW ${JSON.stringify({ lines: lines.length, first: lines.slice(0, 50), last: lines.slice(-50) })}`,
        );
    }
  }
}
for (const version of VERSIONS) {
  for (const start of ["first", "second"]) {
    const times = results
      .filter((result) => result.version === version && result.start === start)
      .map((result) => result.ms)
      .sort((left, right) => left - right);
    console.log(
      `SUMMARY ${JSON.stringify({ version, start, minMs: times[0], medianMs: times[2], maxMs: times.at(-1) })}`,
    );
  }
}
