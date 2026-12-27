import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";
import { isSafeArtifactStageFileName } from "@oscharko-dev/keiko-security/fs-hardening";
import { installedDirectoryHelper } from "./custody.mjs";
import { installedBin, privateEnv } from "./installed-desktop.mjs";
import { PRESSURE } from "./retention.mjs";
import { assertPendingExport, assertTransientExport, check, mustReject } from "./proof.mjs";

function launch({ root, artifact }, supportId, destination) {
  const cliHome = join(root, "offline");
  const binary = installedBin(artifact);
  return spawn(
    process.execPath,
    [
      "--import",
      new URL("./pause-publication.mjs", import.meta.url).href,
      binary,
      "support",
      "export",
      "--state-dir",
      join(root, "quota"),
      "--correlation-id",
      supportId,
      "--out",
      destination,
    ],
    {
      env: {
        ...privateEnv(cliHome),
        ...PRESSURE,
        KEIKO_RELEASE_LAB_PUBLICATION: destination,
        KEIKO_RELEASE_LAB_HELPER: installedDirectoryHelper(binary),
      },
      cwd: cliHome,
      stdio: ["pipe", "ignore", "ignore", "pipe"],
    },
  );
}

function attemptFor(child, events) {
  const starts = events().filter(
    (line) => line.op === "support.report.started" && line.pid === child.pid,
  );
  check(starts.length === 1 && starts[0].correlationId, "desktop-cli-attempt");
  return { scope: "support.report", correlationId: starts[0].correlationId };
}

function publicationFile(destination, staged) {
  const entries = readdirSync(destination);
  const [name] = entries;
  check(entries.length === 1, "desktop-duplicate-export");
  check(
    staged ? isSafeArtifactStageFileName(name) : name.endsWith(".json"),
    "desktop-publication-state",
  );
  const file = join(destination, name);
  const bytes = readFileSync(file);
  check(bytes.length > 0, "desktop-empty-publication");
  return { file, hash: createHash("sha256").update(bytes).digest("hex") };
}

async function published(destination, staged, attempt, supportId, events) {
  const { file, hash } = publicationFile(destination, false);
  check(hash === staged.hash, "desktop-changed-publication");
  const digest = JSON.parse(readFileSync(file, "utf8")).integrity.reportDigest;
  const report = { file, digest, supportId };
  const completed = events();
  assertTransientExport(completed, attempt, report);
  await mustReject("desktop-serial-exports", () => assertPendingExport(completed, attempt));
  return report;
}

function closedResult(child) {
  let fault = false;
  const markFailed = () => {
    fault = true;
  };
  child.once("error", markFailed);
  child.stdin.once("error", markFailed);
  child.stdio[3].once("error", markFailed);
  return new Promise((resolve) => {
    child.once("close", (status) => resolve(fault ? -1 : status));
  });
}

export async function simultaneousExport(options, supportId, label, events, action) {
  const destination = join(options.root, label);
  const child = launch(options, supportId, destination);
  const result = closedResult(child);
  // Bound only the exporter's own work. The held phase belongs to the lab and may be slow.
  const bound = () => setTimeout(() => child.kill("SIGTERM"), 60000);
  let limit = bound();
  try {
    const marker = await Promise.race([once(child.stdio[3], "data"), result]);
    check(Array.isArray(marker) && marker[0].toString() === "P", "desktop-publication-missed");
    clearTimeout(limit);
    const attempt = attemptFor(child, events);
    assertPendingExport(events(), attempt);
    const staged = publicationFile(destination, true);
    const value = await action();
    assertPendingExport(events(), attempt);
    const held = publicationFile(destination, true);
    check(held.file === staged.file && held.hash === staged.hash, "desktop-stage-lost");
    limit = bound();
    child.stdin.end("R");
    check((await result) === 0, "desktop-cli-concurrent-export");
    const report = await published(destination, staged, attempt, supportId, events);
    return { report, value };
  } finally {
    clearTimeout(limit);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await result;
  }
}
