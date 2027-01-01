import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// ADR-0131 amendment (2026-11-21): the pre-push hook starts the local SonarQube from cold. A
// server that is still starting drops the status probe (curl exit 52), and under
// `set -euo pipefail` that failed probe ended the whole run before the wait loop could retry, so
// every cold-start scan failed while a warm server hid the defect.
const runner = resolve(import.meta.dirname, "..", "..", "docker", "gates", "run-sonar.sh");
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

/** A checkout holding what the runner reads before it starts the server. */
function checkout() {
  const root = scratch("keiko-sonar-cold-");
  mkdirSync(join(root, "docker", "gates"), { recursive: true });
  copyFileSync(runner, join(root, "docker", "gates", "run-sonar.sh"));
  mkdirSync(join(root, "node_modules", "@types", "node"), { recursive: true });
  writeFileSync(join(root, "node_modules", "@types", "node", "package.json"), "{}");
  mkdirSync(join(root, "packages", "keiko-contracts", "dist"), { recursive: true });
  writeFileSync(join(root, "packages", "keiko-contracts", "dist", "index.d.ts"), "");
  writeFileSync(join(root, "sonar-project.properties"), "sonar.exclusions=**/dist/**\n");
  spawnSync("git", ["init", "-q"], { cwd: root });
  return root;
}

function executable(dir, name, body) {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
}

/**
 * `docker` and `sleep` succeed at once. `curl` drops the first status probe the way a starting
 * server does, answers UP afterwards, and fails every other request, which stops the run right
 * after the wait loop without touching a real server.
 */
function fakeTools() {
  const bin = scratch("keiko-sonar-cold-bin-");
  const state = join(bin, "probes");
  const masks = join(bin, "masks");
  executable(bin, "docker", "exit 0");
  executable(bin, "sleep", "exit 0");
  executable(
    bin,
    "curl",
    [
      'case "$*" in',
      "  *api/system/status*)",
      `    count=$(cat "${state}" 2>/dev/null || echo 0); count=$((count + 1)); echo "$count" > "${state}"`,
      '    if [ "$count" -eq 1 ]; then exit 52; fi',
      '    echo \'{"status":"UP"}\'; exit 0 ;;',
      // Every other request records the mask the runner hands to what it starts.
      `  *) umask >> "${masks}"; exit 22 ;;`,
      "esac",
    ].join("\n"),
  );
  return bin;
}

function runRunner(bin) {
  return spawnSync("bash", [join(checkout(), "docker", "gates", "run-sonar.sh")], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      KEIKO_LOCAL_SONAR_NODE_MODULES_VOLUME: "",
    },
  });
}

describe("the local Sonar runner's cold start", () => {
  it("keeps waiting when the first status probe of a starting server fails", () => {
    const result = runRunner(fakeTools());

    expect(result.stdout).toContain("waiting for the server. up");
    expect(result.stderr).not.toContain("did not become ready");
  });

  // A scan that runs out of heap ends in the scanner's own log, which does not name the setting.
  it.skipIf(process.platform === "win32")("names the heap setting when the analysis fails", () => {
    const bin = fakeTools();
    executable(bin, "docker", 'case "$*" in *sonar.projectKey*) exit 7 ;; esac');
    executable(
      bin,
      "curl",
      [
        'case "$*" in',
        '  *api/system/status*) echo \'{"status":"UP"}\' ;;',
        "  *authentication/validate*) printf '{\"valid\":true}' ;;",
        '  *user_tokens/generate*) echo \'{"token":"t"}\' ;;',
        "esac",
      ].join("\n"),
    );

    const result = runRunner(bin);

    expect(result.status).toBe(7);
    expect(result.stderr).toContain("KEIKO_LOCAL_SONAR_NODE_MAXSPACE");
  });

  // The first run writes the server credential. A restrictive mask left set closed the generated
  // `.keiko` directories to the scanner's user, and every analysis of a fresh Linux checkout failed.
  it.skipIf(process.platform === "win32")(
    "keeps the restrictive mask to the credential it writes",
    () => {
      const bin = fakeTools();
      runRunner(bin);

      const masks = readFileSync(join(bin, "masks"), "utf8").trim().split("\n");
      expect(masks.filter((mask) => mask === "0077")).toEqual([]);
      expect(masks.length).toBeGreaterThan(0);
    },
  );
});
