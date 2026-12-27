// The product's CLI, started from the built packages. The smoke lanes build the packages and the
// static UI but not the root `dist/cli`, so a journey that has to own and restart its server uses
// this launcher, which does what `src/cli/index.ts` does for the server command.
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  applyAuthoritativeInstallLayout,
  endLingeringUiProcess,
  installProcessGuards,
  runCli,
} from "@oscharko-dev/keiko-cli";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
applyAuthoritativeInstallLayout(process.env, {
  cliBinPath: fileURLToPath(import.meta.url),
  uiStaticRoot: resolve(ROOT, "dist", "ui", "static"),
  localStateAuditor: resolve(ROOT, "scripts", "lib", "local-state-audit.mjs"),
});
installProcessGuards();
process.exitCode = await runCli(
  process.argv.slice(2),
  {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  },
  process.env,
);
endLingeringUiProcess();
