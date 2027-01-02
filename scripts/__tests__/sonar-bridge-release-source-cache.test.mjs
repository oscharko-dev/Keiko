import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import Module from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { afterAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const preload = join(root, "scripts/sonar-bridge-release-source-cache.mjs");

// Importing the preload installs it; put the loader back so that it changes nothing in this worker.
const compile = Module.prototype._compile;
const { ANALYZER, bridgeSource } = await import("../sonar-bridge-release-source-cache.mjs");
Module.prototype._compile = compile;

// The shape of the bundle around the change: a cache, and the statement after a built program.
const bundle = [
  "const DQr = Symbol('parsed');",
  "const xI = { held: new Set(), pathsWithData: () => [...xI.held], deleteData: (p) => xI.held.delete(p) };",
  "const av = () => heldAtAnalysis.push(xI.held.size);",
  "const heldAtAnalysis = [];",
  "for (const G of [['a.ts'], ['b.ts']]) {",
  "  G.forEach((file) => xI.held.add(file));",
  "  av(`Analyzing ${G.length} file(s) from tsconfig x`);",
  "}",
  "heldAtAnalysis",
].join("\n");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const pinned = (source) => ({ ...ANALYZER, sha256: sha256(source) });

function transform(source, filename = "/x/server.cjs", analyzer = pinned(source)) {
  const notices = [];
  const result = bridgeSource(source, filename, (text) => notices.push(text), analyzer);
  return { result, notices };
}

describe("release of the analyzer's parsed files", () => {
  it("releases them before the files of each built program are analyzed", () => {
    expect([...runInNewContext(bundle)]).toEqual([1, 2]);

    const { result, notices } = transform(bundle);

    expect([...runInNewContext(result)]).toEqual([0, 0]);
    expect(notices).toEqual([
      "keiko-sonar-bridge: parsed source files are released after each TypeScript program\n",
    ]);
  });

  it.each([
    ["another analyzer build", `${bundle}\n`, pinned(bundle)],
    ["a pinned build without the statement", "1;", pinned("1;")],
    ["a pinned build with the statement twice", bundle + bundle, pinned(bundle + bundle)],
  ])("leaves %s unchanged and says so", (_name, source, analyzer) => {
    const { result, notices } = transform(source, "/x/server.cjs", analyzer);

    expect(result).toBe(source);
    expect(notices).toEqual([
      `keiko-sonar-bridge: not analyzer ${ANALYZER.version}; its source file cache is left as it is\n`,
    ]);
    // The analysis log check fails a run on this word; an unchanged analyzer must not turn red.
    expect(notices.join("")).not.toMatch(/warn/iu);
  });

  it("touches no other module", () => {
    expect(transform(bundle, "/x/other.cjs")).toEqual({ result: bundle, notices: [] });
  });

  it("pins one build by version and checksum", () => {
    expect(ANALYZER.version).toBe("14.7.0.46738");
    expect(ANALYZER.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("the preload in a Node.js process", () => {
  const directory = mkdtempSync(join(tmpdir(), "keiko-sonar-bridge-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it("sees the bridge in the main thread and in its worker thread", () => {
    const bridge = join(directory, "server.cjs");
    writeFileSync(
      bridge,
      "const { Worker, isMainThread } = require('node:worker_threads');\n" +
        "if (isMainThread) new Worker(__filename);\n",
    );

    const output = execFileSync(process.execPath, [bridge], {
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    });

    expect(output.match(/keiko-sonar-bridge: not analyzer/gu)).toHaveLength(2);
  });

  it("runs the changed source of the pinned build, not the one on disk", () => {
    const bridge = join(directory, "pinned", "server.cjs");
    const source = `${bundle.slice(0, bundle.lastIndexOf("heldAtAnalysis"))}console.log(String(heldAtAnalysis));\n`;
    mkdirSync(dirname(bridge));
    writeFileSync(bridge, source);
    const loader = join(directory, "loader.mjs");
    writeFileSync(
      loader,
      `import { ANALYZER, install } from ${JSON.stringify(pathToFileURL(preload).href)};\n` +
        `install({ ...ANALYZER, sha256: ${JSON.stringify(sha256(source))} });\n`,
    );

    const output = execFileSync(
      process.execPath,
      [`--import=${pathToFileURL(loader).href}`, bridge],
      { encoding: "utf8" },
    );

    expect(output).toContain("keiko-sonar-bridge: parsed source files are released");
    expect(output).toContain("\n0,0\n");
  });
});

describe("the nightly whole-project scan", () => {
  const workflow = readFileSync(join(root, ".github/workflows/sonar-dev-analysis.yml"), "utf8");

  it("preloads this workflow revision's release before the scan and warns when it did not apply", () => {
    expect(workflow).toContain(
      'git show "$GITHUB_SHA:scripts/sonar-bridge-release-source-cache.mjs"',
    );
    expect(workflow).toContain(
      'export NODE_OPTIONS="--import=$RUNNER_TEMP/sonar-bridge-release.mjs"',
    );
    expect(workflow).toContain(
      'grep -qF "keiko-sonar-bridge: parsed source files are released" "$RUNNER_TEMP/sonar-scanner.log"',
    );
    expect(workflow).toContain('grep -qF "keiko-sonar-bridge: not analyzer"');
    expect(workflow.match(/::warning title=Analyzer memory preload/gu)).toHaveLength(2);
    expect(workflow.indexOf("export NODE_OPTIONS=")).toBeLessThan(
      workflow.indexOf("for attempt in 1 2 3; do"),
    );
    expect(workflow).toMatch(/\n\s+fi\n\s+exit "\$scanner_status"\n/u);
  });
});
