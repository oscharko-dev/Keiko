// Preload of the nightly whole-project SonarCloud scan (sonar-dev-analysis.yml): makes the SonarJS
// bridge release the parsed TypeScript files it has cached once the next program is built.
//
// SonarJS (observed with 14.7.0.46738) keeps every parsed SourceFile in a process-wide cache until
// the whole analysis ends, so the bridge heap grows with the size of the repository across all
// programs. On `dev` it passes the 13504 MiB ceiling and the nightly analysis fails with "Node.js
// process running out of memory" (first on 2026-12-29). Measured on cf25bd39: 11156 MiB still held
// after a forced GC before the last programs, then out of memory; with the cache released per
// program the same scan finished, at most 9450 MiB in use at any sample. SonarSource confirmed the
// defect and works on its own change (SonarJS pull request 8631; report:
// https://community.sonarsource.com/t/192709). Delete this file and its workflow lines once the
// analyzer SonarCloud serves no longer needs it.
//
// The change fits one analyzer build only, named below by version and checksum. SonarCloud serves
// the analyzer at scan time: any other build is loaded unchanged, the scan says so, and the workflow
// raises a warning on the run. It then behaves exactly as without this file. The analyzed files do
// not change; a later program parses a shared file again.

import { createHash } from "node:crypto";
import Module from "node:module";
import { basename } from "node:path";

const BRIDGE = "server.cjs";
const NOTICE = "keiko-sonar-bridge:";

/** The one analyzer build this preload changes: sonar-javascript-plugin 14.7.0.46738. */
export const ANALYZER = {
  version: "14.7.0.46738",
  sha256: "d6edccb5218011dfd0bc13e90850b092bdf3e8df6802d4b3e7c81e0aa628f6fe",
  // The statement that follows the creation of a configured program, before its files are analyzed.
  programBuilt: "av(`Analyzing ${G.length} file(s) from tsconfig ",
  // `xI` is the bridge's file cache, `DQr` the key under which it holds parsed SourceFiles.
  release: "for(const p of [...xI.pathsWithData(DQr)])xI.deleteData(p,DQr);",
};

/** The source to compile for one CommonJS module; only that analyzer build is ever changed. */
export function bridgeSource(source, filename, write, analyzer = ANALYZER) {
  if (basename(filename) !== BRIDGE) return source;
  const parts = source.split(analyzer.programBuilt);
  if (createHash("sha256").update(source).digest("hex") !== analyzer.sha256 || parts.length !== 2) {
    write(`${NOTICE} not analyzer ${analyzer.version}; its source file cache is left as it is\n`);
    return source;
  }
  write(`${NOTICE} parsed source files are released after each TypeScript program\n`);
  return parts.join(`${analyzer.release}${analyzer.programBuilt}`);
}

/** Hooks the CommonJS loader of this thread, which is how Node.js loads the analyzer bridge. */
export function install(analyzer = ANALYZER) {
  const compile = Module.prototype._compile;
  Module.prototype._compile = function compileBridge(content, filename, ...rest) {
    const write = (text) => process.stdout.write(text);
    const source = bridgeSource(content, filename, write, analyzer);
    return compile.call(this, source, filename, ...rest);
  };
}

install();
