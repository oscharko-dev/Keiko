#!/usr/bin/env node
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyAuthoritativeInstallLayout,
  endLingeringUiProcess,
  installProcessGuards,
  runCliInTrustedStateFolder,
  TRUST_FLAG,
} from "@oscharko-dev/keiko-cli";

if (process.platform === "win32") {
  process.title = "Keiko";
}

// Root package bin entry. This file remains the published executable target
// (`bin: dist/cli/index.js` in the root package.json) and is the only
// `src/cli/` file with a shebang.
//
// The bin entry is the authoritative reference point for three installation-
// dependent paths the cli package needs:
//   - the packaged UI static export at `dist/ui/static`, used by `keiko ui`;
//   - the bin executable path itself, used by `keiko start` when it re-execs
//     the cli as a detached child to serve the UI;
//   - the local-state auditor at `scripts/lib/local-state-audit.mjs`, used by
//     `keiko audit local-state` (KEIKO-0230). It stays a standalone,
//     builtins-only script with no package-graph edge, so the cli imports it
//     at runtime by path rather than depending on it.
// We surface all three via env vars before dispatch so the cli package does not
// have to deep-import the bin or know its own installation layout. The bin entry
// overwrites inherited values: its own location is the authoritative installation
// identity, and a stale parent environment must not redirect update attestation,
// UI assets, or the local-state auditor into another package tree.
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT_DIST = resolve(HERE, "..");
const PACKAGE_ROOT = resolve(ROOT_DIST, "..");
applyAuthoritativeInstallLayout(process.env, {
  cliBinPath: resolve(HERE, "index.js"),
  uiStaticRoot: resolve(ROOT_DIST, "ui", "static"),
  localStateAuditor: resolve(PACKAGE_ROOT, "scripts", "lib", "local-state-audit.mjs"),
});

// Process-level catch-alls: a stray async error outside any request must exit
// with one clean, redacted line instead of a raw stack. The logic lives in
// keiko-cli (unit-tested); the facade only installs it.
installProcessGuards();

// Await normalizes synchronous and asynchronous commands. Assigning exitCode preserves the result
// while letting detached-helper error handlers finish their lazy activity-log drain; process.exit()
// would truncate those late events.
process.exitCode = await runCliInTrustedStateFolder(
  process.argv.slice(2),
  {
    out: (text: string): void => {
      process.stdout.write(text);
    },
    err: (text: string): void => {
      process.stderr.write(text);
    },
  },
  process.env,
);

// Only the server command is ended like this: its teardown is complete here, while a short command
// may still drain the late log events named above.
if (process.argv.slice(2).find((arg) => arg !== TRUST_FLAG) === "ui") endLingeringUiProcess();
