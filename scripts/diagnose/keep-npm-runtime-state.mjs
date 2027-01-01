// Diagnosis only, never for dev: keeps the test state of the npm runtime qualification before its
// own cleanup removes it. The qualification's flow and limits stay as they are.
import { readFileSync, writeFileSync } from "node:fs";

const file = "scripts/testing/qualify-coding-workbench-customer-shape.mjs";
const original = 'deferCleanup("scratch-cleanup", () => rmSync(scratch, { recursive: true, force: true }));';
const source = readFileSync(file, "utf8");
if (source.split(original).length !== 2) throw new Error("the cleanup line was not found once");
const patched = source.replace(
  original,
  'deferCleanup("scratch-cleanup", () => { keepDiagnosisState(stateDir); rmSync(scratch, { recursive: true, force: true }); });',
);
const keeper = `
import { copyFileSync as diagCopy, mkdirSync as diagMkdir, readdirSync as diagList, statSync as diagStat, writeFileSync as diagWrite } from "node:fs";
import { dirname as diagDir, join as diagJoin, relative as diagRel } from "node:path";
function keepDiagnosisState(stateDir) {
  const target = process.env.KEIKO_DIAG_DIR;
  const listing = [];
  const walk = (directory) => {
    for (const entry of diagList(directory, { withFileTypes: true })) {
      const path = diagJoin(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const name = diagRel(stateDir, path).replaceAll("\\\\", "/");
        const size = diagStat(path).size;
        listing.push(name + " " + size);
        const log = /(^|\\/)(activity|logs?)[^/]*\\/|\\.(log|jsonl|ndjson|out)$/iu.test(name);
        if (!log || /key|secret|vault|credential|token/iu.test(name) || size > 20_000_000) continue;
        diagMkdir(diagDir(diagJoin(target, "state", name)), { recursive: true });
        diagCopy(path, diagJoin(target, "state", name));
      }
    }
  };
  try {
    diagMkdir(target, { recursive: true });
    walk(stateDir);
    diagWrite(diagJoin(target, "state-files.txt"), listing.sort().join("\\n") + "\\n");
  } catch (error) {
    console.log("diagnosis state not kept: " + (error?.code ?? "unknown"));
  }
}
`;
writeFileSync(file, patched + keeper);
