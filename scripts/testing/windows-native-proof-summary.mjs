// The verdict on the Windows run of the real OpenCode suites, from its Vitest JSON report: counts per
// suite, and every case that did not pass with its reason. A case that did not run is accepted only
// when it is named here; anything else fails the run.
//   node scripts/testing/windows-native-proof-summary.mjs <report.json>

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

const BOUNDARY =
  "proves what the operating system refuses; this run has no installed gateway service";
const REFERENCES = "accepted external references are admitted on macOS only";
const LOCAL_MCP = "the native profile admits no local MCP server on Windows";
const MACOS_ONLY = "proves a macOS facility that Windows does not have";

/** Test title to the reason it cannot apply to a Windows run without an operating system boundary. */
export const NOT_APPLICABLE_ON_WINDOWS = new Map([
  [
    "retains native handshake and Read while kernel containment refuses an external symlink",
    BOUNDARY,
  ],
  ["keeps the policy plugin and configuration unwritable for the agent's own shell", BOUNDARY],
  [
    "evaluates the webfetch permission for a Code Mode fetch and keeps the kernel boundary",
    BOUNDARY,
  ],
  [
    "control: a verified directory on the PATH that the kernel does not open is passed over",
    BOUNDARY,
  ],
  [
    "control: without the protected root the agent's shell rewrites the policy plugin",
    "the control of the boundary case before it, in POSIX shell commands",
  ],
  ["never reads a credential file or a file a link leads to outside the workspace", BOUNDARY],
  [
    "starts under the current profile, answers info and exits cleanly on stdin EOF",
    "needs a second, older runtime binary; the Windows package carries one",
  ],
  ["denies an outside read-only file linked under a Git object name", BOUNDARY],
  ["gives a Full access shell child none of the linked file's bytes either", BOUNDARY],
  ["lets no shell child of the run create a hard link to a file outside the workspace", BOUNDARY],
  [
    "keeps a shell's writes inside the opened folder and its .env files unreadable, in every mode",
    BOUNDARY,
  ],
  [
    "refuses public, local-network and name-resolution connections from a shell below Full access before any traffic, and keeps loopback open",
    BOUNDARY,
  ],
  [
    "keeps what Keiko's own Git runs out of a shell's reach, and ordinary repository work in it",
    BOUNDARY,
  ],
  [
    "keeps the account's credential files and its home out of a shell's reach in every mode, while the account reads and writes them",
    BOUNDARY,
  ],
  [
    "lets a run's shell read the system trust bundle and nothing credential-named, in every mode",
    BOUNDARY,
  ],
  ["finds an accepted reference's ordinary match and none of its linked file's bytes", REFERENCES],
  ["reads an accepted reference in Full access and nothing it must not read or write", REFERENCES],
  ["asks before an external read in Supervised workspace, and a refusal reads nothing", REFERENCES],
  ["admits a registry-named MCP tool through Code Mode from an emptied environment", LOCAL_MCP],
  ["gives the first turn the tools of a server that takes 20 s to start", LOCAL_MCP],
  ["lists an admitted server's prompt as a command and runs it as a turn", LOCAL_MCP],
  ["refuses an MCP tool the registry does not name, and the server never runs it", LOCAL_MCP],
  ["asks before an admitted MCP read tool in Ask for approval", LOCAL_MCP],
  [
    "keeps the person's clipboard out of a shell's reach, to read and to write, in every mode",
    MACOS_ONLY,
  ],
  [
    "keeps a Keychain item out of a shell's reach in every mode, while the account itself reads it",
    MACOS_ONLY,
  ],
  ["leaves no launch secret readable in the runtime's exec environment", MACOS_ONLY],
  [
    "pins the KERN_PROCARGS2 limit: a run's shell reads another same-user process's exec environment, in every mode",
    MACOS_ONLY,
  ],
  ["refuses another terminal session's device to a run's shell, in every mode", MACOS_ONLY],
]);

function caseLine(result) {
  const named = NOT_APPLICABLE_ON_WINDOWS.get(result.title);
  if (named !== undefined && result.status !== "failed") {
    return { ok: true, text: `  NOT-APPLICABLE ${result.fullName}: ${named}` };
  }
  const detail = (result.failureMessages ?? []).join(" ").split("\n").slice(0, 3).join(" ");
  return { ok: false, text: `  ${result.status.toUpperCase()} ${result.fullName} ${detail}` };
}

/** The lines to print and whether the run proves what it claims. */
export function proofSummary(report) {
  const lines = [];
  let ok = true;
  let passed = 0;
  for (const file of report.testResults) {
    const results = file.assertionResults;
    const rest = results.filter((result) => result.status !== "passed");
    passed += results.length - rest.length;
    lines.push(
      `SUITE ${basename(file.name)} passed=${results.length - rest.length} other=${rest.length}`,
    );
    if (results.length === 0) {
      ok = false;
      lines.push(`  LOAD ${file.message ?? "the suite ran no case"}`);
    }
    for (const entry of rest.map(caseLine)) {
      ok &&= entry.ok;
      lines.push(entry.text);
    }
  }
  return { ok: ok && passed > 0, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = proofSummary(JSON.parse(readFileSync(process.argv[2], "utf8")));
  process.stdout.write(`${summary.lines.join("\n")}\n`);
  process.exitCode = summary.ok ? 0 : 1;
}
